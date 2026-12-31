/*
 * Minimal zero-header SQLite 3 FFI shim for Yuki's native Blood server.
 *
 * Design:
 * - Default (dynamic mode, `#ifndef YUKI_SQLITE_STATIC`):
 *   Loads the system SQLite shared library dynamically via POSIX dlopen/dlsym:
 *     * Linux:  libsqlite3.so.0 (fallback: libsqlite3.so)
 *     * macOS:  Homebrew sqlite (/opt/homebrew, /usr/local), then /usr/lib/libsqlite3.dylib
 *   after checking YUKI_SQLITE_LIB (fail-closed) and a bundled sibling library
 *   beside the resolved executable.
 *   If a candidate opens via dlopen() but lacks any required symbol, dlclose()
 *   is called and the loader falls back to the next candidate.
 * - Static musl mode (`#ifdef YUKI_SQLITE_STATIC`):
 *   Binds directly to statically linked `sqlite3_*` amalgamation symbols with
 *   zero `dlopen`/`dlsym` dependency (for Alpine/musl static builds per S5 §5.1),
 *   preserving the exact 3-branch `yuki_sqlite_open_readonly` and C authorizer.
 * - Avoids compile-time dependency on sqlite3.h or unversioned libsqlite3.so
 *   (-devel / -dev packages), while keeping a flat C ABI boundary.
 * - Uses SQLITE_TRANSIENT for text binds so Blood slice buffers never dangle
 *   past the FFI call.
 * - Enforces single-statement prepare_v2 (rejecting trailing SQL via pzTail and
 *   rejecting empty/whitespace SQL) and distinguishes SQL NULL from empty string.
 */

#ifndef YUKI_SQLITE_STATIC
#include <dlfcn.h>
#include <pthread.h>
#if defined(__APPLE__)
#include <mach-o/dyld.h>
#endif
#endif
#include <errno.h>
#include <limits.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

typedef struct sqlite3 sqlite3;
typedef struct sqlite3_stmt sqlite3_stmt;
typedef void (*sqlite3_destructor_type)(void *);

#define YUKI_SQLITE_TRANSIENT ((sqlite3_destructor_type)(intptr_t)-1)
#define YUKI_SQLITE_TYPE_NULL 5

/* Standard SQLite 3 result, open flag, and authorizer ABI constants. */
#define YUKI_SQLITE_OK 0
#define YUKI_SQLITE_DENY 1
#define YUKI_SQLITE_READONLY 8
#define YUKI_SQLITE_CANTOPEN 14

#define YUKI_SQLITE_OPEN_READONLY 0x00000001
#define YUKI_SQLITE_OPEN_READWRITE 0x00000002
#define YUKI_SQLITE_OPEN_URI 0x00000040
#define YUKI_SQLITE_OPEN_FULLMUTEX 0x00010000

#define YUKI_SQLITE_FCNTL_FILE_POINTER 7
#define YUKI_SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE 1006

/* Stable prefix of SQLite's public VFS interface through sqlite3_io_methods.xRead. */
typedef struct sqlite3_file sqlite3_file;
typedef struct {
    int iVersion;
    int (*xClose)(sqlite3_file *);
    int (*xRead)(sqlite3_file *, void *, int, int64_t);
} sqlite_io_prefix;
struct sqlite3_file {
    const sqlite_io_prefix *pMethods;
};

#define YUKI_SQLITE_PRAGMA 19
#define YUKI_SQLITE_READ 20
#define YUKI_SQLITE_SELECT 21
#define YUKI_SQLITE_TRANSACTION 22
#define YUKI_SQLITE_FUNCTION 31
#define YUKI_SQLITE_RECURSIVE 33

/* Negative error codes reserved by this shim (SQLite codes are >= 0). */
#define YUKI_SQLITE_ERR_UNAVAILABLE (-1)
#define YUKI_SQLITE_ERR_BAD_ARG (-2)
#define YUKI_SQLITE_ERR_OOM (-3)
#define YUKI_SQLITE_ERR_EMBEDDED_NUL (-4)
#define YUKI_SQLITE_ERR_TRAILING_SQL (-5)
#define YUKI_SQLITE_ERR_EMPTY_SQL (-6)
#define YUKI_SQLITE_ERR_NULL_COLUMN (-7)

typedef const char *(*fn_libversion)(void);
typedef int (*fn_libversion_number)(void);
typedef int (*fn_open_v2)(const char *, sqlite3 **, int, const char *);
typedef int (*fn_file_control)(sqlite3 *, const char *, int, void *);
typedef int (*fn_db_config)(sqlite3 *, int, ...);
typedef int (*fn_close_v2)(sqlite3 *);
typedef int (*fn_busy_timeout)(sqlite3 *, int);
typedef int (*fn_exec)(sqlite3 *, const char *, int (*)(void *, int, char **, char **), void *, char **);
typedef void (*fn_free)(void *);
typedef int (*fn_prepare_v2)(sqlite3 *, const char *, int, sqlite3_stmt **, const char **);
typedef int (*fn_step)(sqlite3_stmt *);
typedef int (*fn_reset)(sqlite3_stmt *);
typedef int (*fn_clear_bindings)(sqlite3_stmt *);
typedef int (*fn_finalize)(sqlite3_stmt *);
typedef int (*fn_bind_int64)(sqlite3_stmt *, int, int64_t);
typedef int (*fn_bind_text)(sqlite3_stmt *, int, const char *, int, sqlite3_destructor_type);
typedef int (*fn_bind_null)(sqlite3_stmt *, int);
typedef int (*fn_column_type)(sqlite3_stmt *, int);
typedef int64_t (*fn_column_int64)(sqlite3_stmt *, int);
typedef const unsigned char *(*fn_column_text)(sqlite3_stmt *, int);
typedef int (*fn_column_bytes)(sqlite3_stmt *, int);
typedef const char *(*fn_errmsg)(sqlite3 *);
typedef int (*sqlite3_auth_callback)(void *, int, const char *, const char *, const char *, const char *);
typedef int (*fn_set_authorizer)(sqlite3 *, sqlite3_auth_callback, void *);

typedef struct {
    void *handle;
    int ready;
    fn_libversion libversion;
    fn_libversion_number libversion_number;
    fn_open_v2 open_v2;
    fn_file_control file_control;
    fn_db_config db_config;
    fn_close_v2 close_v2;
    fn_busy_timeout busy_timeout;
    fn_exec exec;
    fn_free free;
    fn_prepare_v2 prepare_v2;
    fn_step step;
    fn_reset reset;
    fn_clear_bindings clear_bindings;
    fn_finalize finalize;
    fn_bind_int64 bind_int64;
    fn_bind_text bind_text;
    fn_bind_null bind_null;
    fn_column_type column_type;
    fn_column_int64 column_int64;
    fn_column_text column_text;
    fn_column_bytes column_bytes;
    fn_errmsg errmsg;
    fn_set_authorizer set_authorizer;
} sqlite_api_t;

#ifndef YUKI_SQLITE_STATIC

static pthread_once_t g_init_once = PTHREAD_ONCE_INIT;
static sqlite_api_t g_api;

static void *load_sym(void *h, const char *name) {
    return dlsym(h, name);
}

static int try_load_candidate(const char *path) {
    void *h = dlopen(path, RTLD_LAZY | RTLD_LOCAL);
    if (h == NULL) {
        return 0;
    }

    sqlite_api_t tmp;
    memset(&tmp, 0, sizeof(tmp));
    tmp.handle = h;
    tmp.libversion = (fn_libversion)load_sym(h, "sqlite3_libversion");
    tmp.libversion_number = (fn_libversion_number)load_sym(h, "sqlite3_libversion_number");
    tmp.open_v2 = (fn_open_v2)load_sym(h, "sqlite3_open_v2");
    tmp.file_control = (fn_file_control)load_sym(h, "sqlite3_file_control");
    tmp.db_config = (fn_db_config)load_sym(h, "sqlite3_db_config");
    tmp.close_v2 = (fn_close_v2)load_sym(h, "sqlite3_close_v2");
    tmp.busy_timeout = (fn_busy_timeout)load_sym(h, "sqlite3_busy_timeout");
    tmp.exec = (fn_exec)load_sym(h, "sqlite3_exec");
    tmp.free = (fn_free)load_sym(h, "sqlite3_free");
    tmp.prepare_v2 = (fn_prepare_v2)load_sym(h, "sqlite3_prepare_v2");
    tmp.step = (fn_step)load_sym(h, "sqlite3_step");
    tmp.reset = (fn_reset)load_sym(h, "sqlite3_reset");
    tmp.clear_bindings = (fn_clear_bindings)load_sym(h, "sqlite3_clear_bindings");
    tmp.finalize = (fn_finalize)load_sym(h, "sqlite3_finalize");
    tmp.bind_int64 = (fn_bind_int64)load_sym(h, "sqlite3_bind_int64");
    tmp.bind_text = (fn_bind_text)load_sym(h, "sqlite3_bind_text");
    tmp.bind_null = (fn_bind_null)load_sym(h, "sqlite3_bind_null");
    tmp.column_type = (fn_column_type)load_sym(h, "sqlite3_column_type");
    tmp.column_int64 = (fn_column_int64)load_sym(h, "sqlite3_column_int64");
    tmp.column_text = (fn_column_text)load_sym(h, "sqlite3_column_text");
    tmp.column_bytes = (fn_column_bytes)load_sym(h, "sqlite3_column_bytes");
    tmp.errmsg = (fn_errmsg)load_sym(h, "sqlite3_errmsg");
    tmp.set_authorizer = (fn_set_authorizer)load_sym(h, "sqlite3_set_authorizer");

    if (tmp.libversion && tmp.libversion_number && tmp.open_v2 && tmp.close_v2 &&
        tmp.file_control && tmp.db_config && tmp.busy_timeout && tmp.exec && tmp.free &&
        tmp.prepare_v2 && tmp.step && tmp.reset &&
        tmp.clear_bindings && tmp.finalize &&
        tmp.bind_int64 && tmp.bind_text && tmp.bind_null &&
        tmp.column_type && tmp.column_int64 &&
        tmp.column_text && tmp.column_bytes &&
        tmp.errmsg && tmp.set_authorizer) {
        tmp.ready = 1;
        g_api = tmp;
        return 1;
    }

    (void)dlclose(h);
    return 0;
}

static int build_sibling_lib_path(char *out, size_t out_cap, const char *lib_name) {
    char exe_buf[PATH_MAX];
    const char *exe_path = exe_buf;
    size_t exe_len = 0;
#if defined(__APPLE__)
    char resolved_buf[PATH_MAX];
    uint32_t sz = (uint32_t)sizeof(exe_buf);
    if (_NSGetExecutablePath(exe_buf, &sz) != 0) {
        char *dyn = (sz > 0) ? (char *)malloc((size_t)sz) : NULL;
        if (dyn == NULL) {
            return 0;
        }
        if (_NSGetExecutablePath(dyn, &sz) != 0) {
            free(dyn);
            return 0;
        }
        char *rp = realpath(dyn, resolved_buf);
        free(dyn);
        if (rp == NULL) {
            return 0;
        }
        exe_path = resolved_buf;
        exe_len = strlen(exe_path);
    } else {
        if (realpath(exe_buf, resolved_buf) != NULL) {
            exe_path = resolved_buf;
        }
        exe_len = strlen(exe_path);
    }
#else
    ssize_t n = readlink("/proc/self/exe", exe_buf, sizeof(exe_buf) - 1);
    if (n <= 0 || (size_t)n >= sizeof(exe_buf)) {
        return 0;
    }
    exe_buf[n] = '\0';
    exe_len = (size_t)n;
#endif
    const char *slash = NULL;
    for (size_t i = exe_len; i > 0; --i) {
        if (exe_path[i - 1] == '/') {
            slash = &exe_path[i - 1];
            break;
        }
    }
    if (slash == NULL) {
        return 0;
    }
    size_t dir_len = (size_t)(slash - exe_path) + 1;
    size_t name_len = strlen(lib_name);
    if (dir_len + name_len + 1 > out_cap) {
        return 0;
    }
    memcpy(out, exe_path, dir_len);
    memcpy(out + dir_len, lib_name, name_len);
    out[dir_len + name_len] = '\0';
    return 1;
}

static void init_sqlite_api_impl(void) {
    memset(&g_api, 0, sizeof(g_api));

    /* 1. Explicit override: strictly fail-closed (never silently fall back). */
    const char *env_lib = getenv("YUKI_SQLITE_LIB");
    if (env_lib != NULL && env_lib[0] != '\0') {
        (void)try_load_candidate(env_lib);
        return;
    }

    /* 2. Bundled sibling library beside the yuki-server executable. */
    char sibling[PATH_MAX];
#if defined(__APPLE__)
    if (build_sibling_lib_path(sibling, sizeof(sibling), "libsqlite3.dylib") &&
        try_load_candidate(sibling)) {
        return;
    }
    static const char *const candidates[] = {
        "/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib",
        "/usr/local/opt/sqlite/lib/libsqlite3.dylib",
        "/usr/lib/libsqlite3.dylib",
        "libsqlite3.dylib",
        NULL
    };
#else
    if (build_sibling_lib_path(sibling, sizeof(sibling), "libsqlite3.so.0") &&
        try_load_candidate(sibling)) {
        return;
    }
    static const char *const candidates[] = {
        "libsqlite3.so.0",
        "libsqlite3.so",
        NULL
    };
#endif
    /* 3. System libsqlite3 fallback. */
    for (size_t i = 0; candidates[i] != NULL; ++i) {
        if (try_load_candidate(candidates[i])) {
            return;
        }
    }
}

static int ensure_api(void) {
    pthread_once(&g_init_once, init_sqlite_api_impl);
    return g_api.ready;
}

#else /* YUKI_SQLITE_STATIC */

/*
 * Direct-linked SQLite 3 prototypes for Alpine/musl static builds (`-DYUKI_SQLITE_STATIC=1`
 * compiled alongside vendored `sqlite3.c` amalgamation >= 3.51.3). Preserves the exact
 * 3-branch `yuki_sqlite_open_readonly` and C `sqlite3_set_authorizer` with zero `dlopen`.
 */
extern const char *sqlite3_libversion(void);
extern int sqlite3_libversion_number(void);
extern int sqlite3_open_v2(const char *, sqlite3 **, int, const char *);
extern int sqlite3_file_control(sqlite3 *, const char *, int, void *);
extern int sqlite3_db_config(sqlite3 *, int, ...);
extern int sqlite3_close_v2(sqlite3 *);
extern int sqlite3_busy_timeout(sqlite3 *, int);
extern int sqlite3_exec(sqlite3 *, const char *, int (*)(void *, int, char **, char **), void *, char **);
extern void sqlite3_free(void *);
extern int sqlite3_prepare_v2(sqlite3 *, const char *, int, sqlite3_stmt **, const char **);
extern int sqlite3_step(sqlite3_stmt *);
extern int sqlite3_reset(sqlite3_stmt *);
extern int sqlite3_clear_bindings(sqlite3_stmt *);
extern int sqlite3_finalize(sqlite3_stmt *);
extern int sqlite3_bind_int64(sqlite3_stmt *, int, int64_t);
extern int sqlite3_bind_text(sqlite3_stmt *, int, const char *, int, sqlite3_destructor_type);
extern int sqlite3_bind_null(sqlite3_stmt *, int);
extern int sqlite3_column_type(sqlite3_stmt *, int);
extern int64_t sqlite3_column_int64(sqlite3_stmt *, int);
extern const unsigned char *sqlite3_column_text(sqlite3_stmt *, int);
extern int sqlite3_column_bytes(sqlite3_stmt *, int);
extern const char *sqlite3_errmsg(sqlite3 *);
extern int sqlite3_set_authorizer(sqlite3 *, sqlite3_auth_callback, void *);

static const sqlite_api_t g_api = {
    NULL,
    1,
    sqlite3_libversion,
    sqlite3_libversion_number,
    sqlite3_open_v2,
    sqlite3_file_control,
    sqlite3_db_config,
    sqlite3_close_v2,
    sqlite3_busy_timeout,
    sqlite3_exec,
    sqlite3_free,
    sqlite3_prepare_v2,
    sqlite3_step,
    sqlite3_reset,
    sqlite3_clear_bindings,
    sqlite3_finalize,
    sqlite3_bind_int64,
    sqlite3_bind_text,
    sqlite3_bind_null,
    sqlite3_column_type,
    sqlite3_column_int64,
    sqlite3_column_text,
    sqlite3_column_bytes,
    sqlite3_errmsg,
    sqlite3_set_authorizer,
};

static int ensure_api(void) {
    return 1;
}

#endif /* YUKI_SQLITE_STATIC */

static int32_t copy_cstr_out(const char *src, uint8_t *dst, size_t dst_cap) {
    if (src == NULL) {
        return 0;
    }
    size_t n = strlen(src);
    if (dst != NULL && dst_cap > 0) {
        size_t take = n < dst_cap ? n : dst_cap;
        if (take > 0) {
            memcpy(dst, src, take);
        }
        return (int32_t)take;
    }
    return 0;
}

static char *dup_cstr_checked(const uint8_t *ptr, size_t len, int32_t *err_out) {
    if (len > 0 && ptr == NULL) {
        *err_out = YUKI_SQLITE_ERR_BAD_ARG;
        return NULL;
    }
    if (len > 0 && memchr(ptr, '\0', len) != NULL) {
        *err_out = YUKI_SQLITE_ERR_EMBEDDED_NUL;
        return NULL;
    }
    char *buf = (char *)malloc(len + 1);
    if (buf == NULL) {
        *err_out = YUKI_SQLITE_ERR_OOM;
        return NULL;
    }
    if (len > 0) {
        memcpy(buf, ptr, len);
    }
    buf[len] = '\0';
    *err_out = 0;
    return buf;
}

static int is_ascii_ws(char c) {
    return c == ' ' || c == '\t' || c == '\r' || c == '\n' || c == '\f' || c == '\v';
}

static int tail_has_extra_sql(const char *tail, const char *end) {
    if (tail == NULL || tail >= end) {
        return 0;
    }
    const char *p = tail;
    while (p < end && is_ascii_ws(*p)) {
        ++p;
    }
    if (p < end && *p == ';') {
        ++p;
        while (p < end && is_ascii_ws(*p)) {
            ++p;
        }
    }
    return p < end;
}

int32_t yuki_sqlite_init(void) {
    return ensure_api() ? 0 : YUKI_SQLITE_ERR_UNAVAILABLE;
}

int32_t yuki_sqlite_version(uint8_t *out, size_t out_cap) {
    if (!ensure_api()) {
        return YUKI_SQLITE_ERR_UNAVAILABLE;
    }
    return copy_cstr_out(g_api.libversion(), out, out_cap);
}

int32_t yuki_sqlite_libversion_number(void) {
    if (!ensure_api()) {
        return YUKI_SQLITE_ERR_UNAVAILABLE;
    }
    return (int32_t)g_api.libversion_number();
}

int32_t yuki_sqlite_open(
    const uint8_t *path,
    size_t path_len,
    int32_t flags,
    uint64_t *out_db
) {
    if (!ensure_api()) {
        return YUKI_SQLITE_ERR_UNAVAILABLE;
    }
    if (out_db == NULL) {
        return YUKI_SQLITE_ERR_BAD_ARG;
    }
    *out_db = 0;

    int32_t copy_err = 0;
    char *cpath = dup_cstr_checked(path, path_len, &copy_err);
    if (cpath == NULL) {
        return copy_err;
    }

    sqlite3 *db = NULL;
    int rc = g_api.open_v2(cpath, &db, (int)flags, NULL);
    free(cpath);
    if (rc != 0) {
        if (db != NULL) {
            (void)g_api.close_v2(db);
        }
        return (int32_t)rc;
    }
    *out_db = (uint64_t)(uintptr_t)db;
    return 0;
}

static int ascii_tolower(int c) {
    if (c >= 'A' && c <= 'Z') {
        return c + ('a' - 'A');
    }
    return c;
}

static int ascii_streq_ci(const char *a, const char *b) {
    if (a == NULL || b == NULL) {
        return 0;
    }
    while (*a != '\0' && *b != '\0') {
        if (ascii_tolower((unsigned char)*a) != ascii_tolower((unsigned char)*b)) {
            return 0;
        }
        ++a;
        ++b;
    }
    return *a == '\0' && *b == '\0';
}

static int is_allowed_ro_pragma(const char *name, const char *arg) {
    if (name == NULL) {
        return 0;
    }
    /* Read-only integrity/schema inspection pragmas and connection-local busy_timeout. */
    if (ascii_streq_ci(name, "integrity_check") ||
        ascii_streq_ci(name, "quick_check") ||
        ascii_streq_ci(name, "foreign_key_check") ||
        ascii_streq_ci(name, "table_info") ||
        ascii_streq_ci(name, "table_xinfo") ||
        ascii_streq_ci(name, "index_list") ||
        ascii_streq_ci(name, "index_info") ||
        ascii_streq_ci(name, "busy_timeout")) {
        return 1;
    }
    /* query_only: permit read or enabling ON/1/true/yes; NEVER disabling. */
    if (ascii_streq_ci(name, "query_only")) {
        if (arg == NULL ||
            ascii_streq_ci(arg, "1") ||
            ascii_streq_ci(arg, "on") ||
            ascii_streq_ci(arg, "true") ||
            ascii_streq_ci(arg, "yes")) {
            return 1;
        }
        return 0;
    }
    /* Getter-only pragmas: deny any setter argument to prevent on-disk header mutation. */
    if (arg == NULL &&
        (ascii_streq_ci(name, "journal_mode") ||
         ascii_streq_ci(name, "user_version") ||
         ascii_streq_ci(name, "schema_version") ||
         ascii_streq_ci(name, "page_size") ||
         ascii_streq_ci(name, "page_count") ||
         ascii_streq_ci(name, "freelist_count") ||
         ascii_streq_ci(name, "database_list"))) {
        return 1;
    }
    return 0;
}

static int yuki_sqlite_ro_authorizer(
    void *user_data,
    int action,
    const char *p1,
    const char *p2,
    const char *db_name,
    const char *trigger_or_view
) {
    (void)user_data;
    (void)db_name;
    (void)trigger_or_view;

    switch (action) {
        case YUKI_SQLITE_SELECT:
        case YUKI_SQLITE_READ:
        case YUKI_SQLITE_FUNCTION:
        case YUKI_SQLITE_RECURSIVE:
            return YUKI_SQLITE_OK;
        case YUKI_SQLITE_TRANSACTION:
            if (ascii_streq_ci(p1, "BEGIN") || ascii_streq_ci(p1, "ROLLBACK")) {
                return YUKI_SQLITE_OK;
            }
            return YUKI_SQLITE_DENY;
        case YUKI_SQLITE_PRAGMA:
            return is_allowed_ro_pragma(p1, p2) ? YUKI_SQLITE_OK : YUKI_SQLITE_DENY;
        default:
            return YUKI_SQLITE_DENY;
    }
}

/*
 * Read through SQLite's own handle. Closing a separate POSIX fd for the same inode
 * would release every database lock held by this process, including other connections'.
 */
static int is_wal_header_file(sqlite3 *db) {
    sqlite3_file *file = NULL;
    uint8_t hdr[20];
    if (g_api.file_control(db, "main", YUKI_SQLITE_FCNTL_FILE_POINTER, &file) != YUKI_SQLITE_OK ||
        file == NULL || file->pMethods == NULL || file->pMethods->xRead == NULL ||
        file->pMethods->xRead(file, hdr, sizeof(hdr), 0) != YUKI_SQLITE_OK) {
        return 0;
    }
    static const uint8_t magic[16] = {
        'S','Q','L','i','t','e',' ','f','o','r','m','a','t',' ','3','\0'
    };
    if (memcmp(hdr, magic, sizeof(magic)) != 0) {
        return 0;
    }
    return (hdr[18] == 2U && hdr[19] == 2U) ? 1 : 0;
}

/*
 * Returns 1 if `<base_path>-wal` exists with size > 0, OR `<base_path>-shm` exists,
 * OR stat fails with anything other than ENOENT (fail-safe against missing uncheckpointed WAL).
 */
static int wal_sidecars_active_at(const char *base_path) {
    size_t len = strlen(base_path);
    char *side = (char *)malloc(len + 5);
    if (side == NULL) {
        return 1;
    }
    memcpy(side, base_path, len);

    memcpy(side + len, "-wal", 5);
    struct stat st;
    if (stat(side, &st) == 0) {
        if (st.st_size > 0) {
            free(side);
            return 1;
        }
    } else if (errno != ENOENT) {
        free(side);
        return 1;
    }

    memcpy(side + len, "-shm", 5);
    if (stat(side, &st) == 0) {
        free(side);
        return 1;
    } else if (errno != ENOENT) {
        free(side);
        return 1;
    }

    free(side);
    return 0;
}

static int is_uri_path_unreserved(unsigned char c) {
    return (c >= 'A' && c <= 'Z') ||
           (c >= 'a' && c <= 'z') ||
           (c >= '0' && c <= '9') ||
           c == '-' || c == '.' || c == '_' || c == '~' || c == '/';
}

/* Builds `file://<RFC-3986-escaped-abs-path>?mode=ro&immutable=1`. Caller frees result. */
static char *build_immutable_ro_uri(const char *abs_path) {
    if (abs_path == NULL || abs_path[0] != '/') {
        return NULL;
    }
    static const char prefix[] = "file://";
    static const char suffix[] = "?mode=ro&immutable=1";
    static const char hex[] = "0123456789ABCDEF";

    size_t plen = strlen(abs_path);
    if (plen > (SIZE_MAX - sizeof(prefix) - sizeof(suffix)) / 3) {
        return NULL;
    }
    size_t cap = (sizeof(prefix) - 1) + plen * 3 + (sizeof(suffix) - 1) + 1;
    char *uri = (char *)malloc(cap);
    if (uri == NULL) {
        return NULL;
    }
    size_t out = 0;
    memcpy(uri + out, prefix, sizeof(prefix) - 1);
    out += sizeof(prefix) - 1;
    for (size_t i = 0; i < plen; ++i) {
        unsigned char c = (unsigned char)abs_path[i];
        if (is_uri_path_unreserved(c)) {
            uri[out++] = (char)c;
        } else {
            uri[out++] = '%';
            uri[out++] = hex[(c >> 4) & 0x0FU];
            uri[out++] = hex[c & 0x0FU];
        }
    }
    memcpy(uri + out, suffix, sizeof(suffix) - 1);
    out += sizeof(suffix) - 1;
    uri[out] = '\0';
    return uri;
}

static int enforce_readonly_guards(sqlite3 *db) {
    char *raw_err = NULL;
    /* query_only and the authorizer govern SQL, not the last connection's WAL cleanup. */
    int rc = g_api.db_config(db, YUKI_SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, 1, (int *)NULL);
    if (rc != YUKI_SQLITE_OK) {
        return rc;
    }
    rc = g_api.exec(db, "PRAGMA query_only = ON;", NULL, NULL, &raw_err);
    if (raw_err != NULL) {
        g_api.free(raw_err);
    }
    if (rc != YUKI_SQLITE_OK) {
        return rc;
    }
    return g_api.set_authorizer(db, yuki_sqlite_ro_authorizer, NULL);
}

/*
 * Safe cross-platform read-only open (handles macOS system SQLite 3.51.0 WAL VFS refusal
 * without misusing `immutable=1` on active/uncheckpointed WAL files):
 *   - Branch A (offline clean-closed WAL single file + !live_wal_reader):
 *       RFC-3986 escaped `file://<escaped>?mode=ro&immutable=1` with OPEN_URI (zero -shm/-wal creation).
 *   - Branch B (active/uncheckpointed WAL or live_wal_reader != 0):
 *       NEVER `immutable=1`; open READWRITE (NO CREATE!) + PRAGMA query_only=ON + C read-only authorizer,
 *       with fallback to READONLY if parent dir/file is read-only (EACCES/EROFS/CANTOPEN).
 *   - Branch C (rollback journal 0x01, 0x01 or other):
 *       OPEN_READONLY + PRAGMA query_only=ON + C read-only authorizer (zero header/SHA-256 mutation).
 */
int32_t yuki_sqlite_open_readonly(
    const uint8_t *path,
    size_t path_len,
    int32_t live_wal_reader,
    uint64_t *out_db
) {
    if (!ensure_api()) {
        return YUKI_SQLITE_ERR_UNAVAILABLE;
    }
    if (out_db == NULL) {
        return YUKI_SQLITE_ERR_BAD_ARG;
    }
    *out_db = 0;

    int32_t copy_err = 0;
    char *cpath = dup_cstr_checked(path, path_len, &copy_err);
    if (cpath == NULL) {
        return copy_err;
    }

    sqlite3 *db = NULL;
    int rc = g_api.open_v2(
        cpath, &db, YUKI_SQLITE_OPEN_READONLY | YUKI_SQLITE_OPEN_FULLMUTEX, NULL
    );

    int special = (cpath[0] == '\0' ||
                   strcmp(cpath, ":memory:") == 0 ||
                   strncmp(cpath, "file:", 5) == 0);
    if (rc == YUKI_SQLITE_OK && db != NULL && !special && is_wal_header_file(db)) {
        char resolved[PATH_MAX];
        const char *canon = realpath(cpath, resolved);
        int sidecars_active = wal_sidecars_active_at(cpath);
        if (!sidecars_active && canon != NULL && strcmp(canon, cpath) != 0) {
            sidecars_active = wal_sidecars_active_at(canon);
        }

        if (!sidecars_active && live_wal_reader == 0) {
            /* Branch A: offline clean-closed WAL single file. */
            const char *uri_target = canon != NULL ? canon : (cpath[0] == '/' ? cpath : NULL);
            char *uri = uri_target != NULL ? build_immutable_ro_uri(uri_target) : NULL;
            if (uri != NULL) {
                (void)g_api.close_v2(db);
                db = NULL;
                rc = g_api.open_v2(
                    uri,
                    &db,
                    YUKI_SQLITE_OPEN_READONLY | YUKI_SQLITE_OPEN_URI | YUKI_SQLITE_OPEN_FULLMUTEX,
                    NULL
                );
                free(uri);
            }
        } else {
            /* Branch B: active/uncheckpointed WAL or live concurrent reader. */
            (void)g_api.close_v2(db);
            db = NULL;
            errno = 0;
            rc = g_api.open_v2(
                cpath,
                &db,
                YUKI_SQLITE_OPEN_READWRITE | YUKI_SQLITE_OPEN_FULLMUTEX,
                NULL
            );
            int open_errno = errno;
            if (rc != YUKI_SQLITE_OK &&
                (rc == YUKI_SQLITE_CANTOPEN ||
                 rc == YUKI_SQLITE_READONLY ||
                 open_errno == EACCES ||
                 open_errno == EROFS)) {
                if (db != NULL) {
                    (void)g_api.close_v2(db);
                    db = NULL;
                }
                rc = g_api.open_v2(
                    cpath,
                    &db,
                    YUKI_SQLITE_OPEN_READONLY | YUKI_SQLITE_OPEN_FULLMUTEX,
                    NULL
                );
            }
        }
    }

    free(cpath);
    if (rc != YUKI_SQLITE_OK || db == NULL) {
        if (db != NULL) {
            (void)g_api.close_v2(db);
        }
        return rc != YUKI_SQLITE_OK ? (int32_t)rc : YUKI_SQLITE_CANTOPEN;
    }

    int guard_rc = enforce_readonly_guards(db);
    if (guard_rc != YUKI_SQLITE_OK) {
        (void)g_api.close_v2(db);
        return (int32_t)guard_rc;
    }

    *out_db = (uint64_t)(uintptr_t)db;
    return YUKI_SQLITE_OK;
}

int32_t yuki_sqlite_close(uint64_t db_raw) {
    if (!ensure_api()) {
        return YUKI_SQLITE_ERR_UNAVAILABLE;
    }
    if (db_raw == 0) {
        return 0;
    }
    sqlite3 *db = (sqlite3 *)(uintptr_t)db_raw;
    return (int32_t)g_api.close_v2(db);
}

int32_t yuki_sqlite_busy_timeout(uint64_t db_raw, int32_t ms) {
    if (!ensure_api()) {
        return YUKI_SQLITE_ERR_UNAVAILABLE;
    }
    if (db_raw == 0) {
        return YUKI_SQLITE_ERR_BAD_ARG;
    }
    sqlite3 *db = (sqlite3 *)(uintptr_t)db_raw;
    return (int32_t)g_api.busy_timeout(db, (int)ms);
}

int32_t yuki_sqlite_exec(
    uint64_t db_raw,
    const uint8_t *sql,
    size_t sql_len,
    uint8_t *err_buf,
    size_t err_cap,
    uint32_t *err_len_out
) {
    if (err_len_out != NULL) {
        *err_len_out = 0;
    }
    if (!ensure_api()) {
        return YUKI_SQLITE_ERR_UNAVAILABLE;
    }
    if (db_raw == 0) {
        return YUKI_SQLITE_ERR_BAD_ARG;
    }
    int32_t copy_err = 0;
    char *csql = dup_cstr_checked(sql, sql_len, &copy_err);
    if (csql == NULL) {
        return copy_err;
    }

    sqlite3 *db = (sqlite3 *)(uintptr_t)db_raw;
    char *raw_err = NULL;
    int rc = g_api.exec(db, csql, NULL, NULL, &raw_err);
    free(csql);
    if (raw_err != NULL) {
        int32_t wrote = copy_cstr_out(raw_err, err_buf, err_cap);
        if (err_len_out != NULL && wrote > 0) {
            *err_len_out = (uint32_t)wrote;
        }
        g_api.free(raw_err);
    } else if (rc != 0) {
        int32_t wrote = copy_cstr_out(g_api.errmsg(db), err_buf, err_cap);
        if (err_len_out != NULL && wrote > 0) {
            *err_len_out = (uint32_t)wrote;
        }
    }
    return (int32_t)rc;
}

int32_t yuki_sqlite_prepare(
    uint64_t db_raw,
    const uint8_t *sql,
    size_t sql_len,
    uint64_t *out_stmt
) {
    if (!ensure_api()) {
        return YUKI_SQLITE_ERR_UNAVAILABLE;
    }
    if (db_raw == 0 || out_stmt == NULL) {
        return YUKI_SQLITE_ERR_BAD_ARG;
    }
    *out_stmt = 0;
    if (sql_len > 0 && sql == NULL) {
        return YUKI_SQLITE_ERR_BAD_ARG;
    }
    if (sql_len > 0 && memchr(sql, '\0', sql_len) != NULL) {
        return YUKI_SQLITE_ERR_EMBEDDED_NUL;
    }
    if (sql_len > (size_t)INT32_MAX) {
        return YUKI_SQLITE_ERR_BAD_ARG;
    }

    sqlite3 *db = (sqlite3 *)(uintptr_t)db_raw;
    sqlite3_stmt *stmt = NULL;
    const char *src = sql_len == 0 ? "" : (const char *)sql;
    const char *tail = NULL;
    int rc = g_api.prepare_v2(db, src, (int)sql_len, &stmt, &tail);
    if (rc != 0) {
        if (stmt != NULL) {
            (void)g_api.finalize(stmt);
        }
        return (int32_t)rc;
    }
    if (stmt == NULL) {
        return YUKI_SQLITE_ERR_EMPTY_SQL;
    }
    if (tail_has_extra_sql(tail, src + sql_len)) {
        (void)g_api.finalize(stmt);
        return YUKI_SQLITE_ERR_TRAILING_SQL;
    }
    *out_stmt = (uint64_t)(uintptr_t)stmt;
    return 0;
}

int32_t yuki_sqlite_bind_int64(uint64_t stmt_raw, int32_t idx, int64_t val) {
    if (!ensure_api()) {
        return YUKI_SQLITE_ERR_UNAVAILABLE;
    }
    if (stmt_raw == 0) {
        return YUKI_SQLITE_ERR_BAD_ARG;
    }
    return (int32_t)g_api.bind_int64((sqlite3_stmt *)(uintptr_t)stmt_raw, (int)idx, val);
}

int32_t yuki_sqlite_bind_text(
    uint64_t stmt_raw,
    int32_t idx,
    const uint8_t *val,
    size_t val_len
) {
    if (!ensure_api()) {
        return YUKI_SQLITE_ERR_UNAVAILABLE;
    }
    if (stmt_raw == 0 || (val_len > 0 && val == NULL) || val_len > (size_t)INT32_MAX) {
        return YUKI_SQLITE_ERR_BAD_ARG;
    }
    const char *src = val_len == 0 ? "" : (const char *)val;
    return (int32_t)g_api.bind_text(
        (sqlite3_stmt *)(uintptr_t)stmt_raw,
        (int)idx,
        src,
        (int)val_len,
        YUKI_SQLITE_TRANSIENT
    );
}

int32_t yuki_sqlite_bind_null(uint64_t stmt_raw, int32_t idx) {
    if (!ensure_api()) {
        return YUKI_SQLITE_ERR_UNAVAILABLE;
    }
    if (stmt_raw == 0) {
        return YUKI_SQLITE_ERR_BAD_ARG;
    }
    return (int32_t)g_api.bind_null((sqlite3_stmt *)(uintptr_t)stmt_raw, (int)idx);
}

int32_t yuki_sqlite_step(uint64_t stmt_raw) {
    if (!ensure_api()) {
        return YUKI_SQLITE_ERR_UNAVAILABLE;
    }
    if (stmt_raw == 0) {
        return YUKI_SQLITE_ERR_BAD_ARG;
    }
    return (int32_t)g_api.step((sqlite3_stmt *)(uintptr_t)stmt_raw);
}

int32_t yuki_sqlite_reset(uint64_t stmt_raw) {
    if (!ensure_api()) {
        return YUKI_SQLITE_ERR_UNAVAILABLE;
    }
    if (stmt_raw == 0) {
        return YUKI_SQLITE_ERR_BAD_ARG;
    }
    return (int32_t)g_api.reset((sqlite3_stmt *)(uintptr_t)stmt_raw);
}

int32_t yuki_sqlite_clear_bindings(uint64_t stmt_raw) {
    if (!ensure_api()) {
        return YUKI_SQLITE_ERR_UNAVAILABLE;
    }
    if (stmt_raw == 0) {
        return YUKI_SQLITE_ERR_BAD_ARG;
    }
    return (int32_t)g_api.clear_bindings((sqlite3_stmt *)(uintptr_t)stmt_raw);
}

int32_t yuki_sqlite_finalize(uint64_t stmt_raw) {
    if (!ensure_api()) {
        return YUKI_SQLITE_ERR_UNAVAILABLE;
    }
    if (stmt_raw == 0) {
        return 0;
    }
    return (int32_t)g_api.finalize((sqlite3_stmt *)(uintptr_t)stmt_raw);
}

int32_t yuki_sqlite_column_is_null(uint64_t stmt_raw, int32_t col) {
    if (!ensure_api()) {
        return YUKI_SQLITE_ERR_UNAVAILABLE;
    }
    if (stmt_raw == 0) {
        return YUKI_SQLITE_ERR_BAD_ARG;
    }
    int ty = g_api.column_type((sqlite3_stmt *)(uintptr_t)stmt_raw, (int)col);
    return ty == YUKI_SQLITE_TYPE_NULL ? 1 : 0;
}

int64_t yuki_sqlite_column_int64(uint64_t stmt_raw, int32_t col) {
    if (!ensure_api() || stmt_raw == 0) {
        return 0;
    }
    return g_api.column_int64((sqlite3_stmt *)(uintptr_t)stmt_raw, (int)col);
}

int32_t yuki_sqlite_column_bytes(uint64_t stmt_raw, int32_t col) {
    if (!ensure_api()) {
        return YUKI_SQLITE_ERR_UNAVAILABLE;
    }
    if (stmt_raw == 0) {
        return YUKI_SQLITE_ERR_BAD_ARG;
    }
    sqlite3_stmt *stmt = (sqlite3_stmt *)(uintptr_t)stmt_raw;
    if (g_api.column_type(stmt, (int)col) == YUKI_SQLITE_TYPE_NULL) {
        return YUKI_SQLITE_ERR_NULL_COLUMN;
    }
    (void)g_api.column_text(stmt, (int)col);
    return (int32_t)g_api.column_bytes(stmt, (int)col);
}

int32_t yuki_sqlite_column_text(
    uint64_t stmt_raw,
    int32_t col,
    uint8_t *out,
    size_t out_cap
) {
    if (!ensure_api()) {
        return YUKI_SQLITE_ERR_UNAVAILABLE;
    }
    if (stmt_raw == 0) {
        return YUKI_SQLITE_ERR_BAD_ARG;
    }
    sqlite3_stmt *stmt = (sqlite3_stmt *)(uintptr_t)stmt_raw;
    if (g_api.column_type(stmt, (int)col) == YUKI_SQLITE_TYPE_NULL) {
        return YUKI_SQLITE_ERR_NULL_COLUMN;
    }
    const unsigned char *txt = g_api.column_text(stmt, (int)col);
    int len = g_api.column_bytes(stmt, (int)col);
    if (txt == NULL || len <= 0) {
        return 0;
    }
    size_t n = (size_t)len;
    if (out != NULL && out_cap > 0) {
        size_t take = n < out_cap ? n : out_cap;
        memcpy(out, txt, take);
    }
    return (int32_t)n;
}

int32_t yuki_sqlite_errmsg(uint64_t db_raw, uint8_t *out, size_t out_cap) {
    if (!ensure_api() || db_raw == 0) {
        return 0;
    }
    return copy_cstr_out(g_api.errmsg((sqlite3 *)(uintptr_t)db_raw), out, out_cap);
}
