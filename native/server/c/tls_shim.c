/*
 * Minimal zero-header OpenSSL 3 TLS client FFI shim for Yuki's native Blood server.
 *
 * Design:
 * - Loads OpenSSL 3 dynamically via POSIX dlopen/dlsym with ZERO external TLS headers
 *   and ZERO link-time library dependencies so:
 *     * Linux ELF DT_NEEDED remains strictly [libc.so.6]
 *     * macOS otool -L remains strictly [/usr/lib/libSystem.B.dylib]
 * - Candidate search order:
 *     1. YUKI_TLS_LIB environment variable (strictly fail-closed; never falls back)
 *     2. Bundled sibling beside the resolved yuki-server executable:
 *        libssl.3.dylib (macOS) / libssl.so.3 (Linux)
 *     3. Platform OpenSSL 3 paths:
 *        * macOS: /opt/homebrew/opt/openssl@3/lib/libssl.3.dylib,
 *                 /usr/local/opt/openssl@3/lib/libssl.3.dylib,
 *                 libssl.3.dylib
 *        * Linux: libssl.so.3
 * - Security invariants (always enforced, never disableable):
 *     * TLS >= 1.2 (SSL_CTRL_SET_MIN_PROTO_VERSION = TLS1_2_VERSION = 0x0303)
 *     * SSL_VERIFY_PEER strictly enforced + post-handshake SSL_get_verify_result() == 0
 *     * DNS hostnames: SNI (SSL_CTRL_SET_TLSEXT_HOSTNAME) + RFC 6125 SSL_set1_host()
 *     * IPv4/IPv6 literals: no SNI per RFC 6066 s3 + X509_VERIFY_PARAM_set1_ip_asc()
 *     * Optional CA override via explicit ca_file arg or YUKI_TLS_CA_FILE env var
 *       (for isolated loopback tests / custom enterprise roots; fails closed if unreadable)
 */

#include <arpa/inet.h>
#include <dlfcn.h>
#include <errno.h>
#include <limits.h>
#include <pthread.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#if defined(__APPLE__)
#include <mach-o/dyld.h>
#endif

typedef struct ssl_ctx_st SSL_CTX;
typedef struct ssl_st SSL;
typedef struct ssl_method_st SSL_METHOD;
typedef struct x509_verify_param_st X509_VERIFY_PARAM;

/* OpenSSL 3 stable public ABI constants (zero external headers). */
#define YUKI_SSL_VERIFY_PEER 0x01
#define YUKI_SSL_CTRL_MODE 33
#define YUKI_SSL_MODE_ENABLE_PARTIAL_WRITE 0x00000001L
#define YUKI_SSL_MODE_ACCEPT_MOVING_WRITE_BUFFER 0x00000002L
#define YUKI_SSL_CTRL_SET_TLSEXT_HOSTNAME 55
#define YUKI_TLSEXT_NAMETYPE_HOST_NAME 0L
#define YUKI_SSL_CTRL_SET_MIN_PROTO_VERSION 123
#define YUKI_TLS1_2_VERSION 0x0303L

#define YUKI_SSL_ERROR_SSL 1
#define YUKI_SSL_ERROR_WANT_READ 2
#define YUKI_SSL_ERROR_WANT_WRITE 3
#define YUKI_SSL_ERROR_SYSCALL 5
#define YUKI_SSL_ERROR_ZERO_RETURN 6

#define YUKI_OPENSSL_VERSION 0

/* Shim status/error codes (0 = OK, >0 = non-blocking status/EOF, <0 = error). */
#define YUKI_TLS_OK 0
#define YUKI_TLS_WANT_READ 1
#define YUKI_TLS_WANT_WRITE 2
#define YUKI_TLS_EOF 3

#define YUKI_TLS_ERR_UNAVAILABLE (-1)
#define YUKI_TLS_ERR_BAD_ARG (-2)
#define YUKI_TLS_ERR_OOM (-3)
#define YUKI_TLS_ERR_CA_LOAD (-4)
#define YUKI_TLS_ERR_HANDSHAKE (-5)
#define YUKI_TLS_ERR_VERIFY (-6)
#define YUKI_TLS_ERR_IO (-7)
#define YUKI_TLS_ERR_CONFIG (-8)

typedef const SSL_METHOD *(*fn_tls_client_method)(void);
typedef SSL_CTX *(*fn_ssl_ctx_new)(const SSL_METHOD *);
typedef void (*fn_ssl_ctx_free)(SSL_CTX *);
typedef int (*fn_ssl_ctx_set_default_verify_paths)(SSL_CTX *);
typedef int (*fn_ssl_ctx_load_verify_locations)(SSL_CTX *, const char *, const char *);
typedef void (*fn_ssl_ctx_set_verify)(SSL_CTX *, int, int (*)(int, void *));
typedef long (*fn_ssl_ctx_ctrl)(SSL_CTX *, int, long, void *);
typedef SSL *(*fn_ssl_new)(SSL_CTX *);
typedef void (*fn_ssl_free)(SSL *);
typedef int (*fn_ssl_set_fd)(SSL *, int);
typedef long (*fn_ssl_ctrl)(SSL *, int, long, void *);
typedef int (*fn_ssl_set1_host)(SSL *, const char *);
typedef X509_VERIFY_PARAM *(*fn_ssl_get0_param)(SSL *);
typedef int (*fn_ssl_connect)(SSL *);
typedef int (*fn_ssl_read)(SSL *, void *, int);
typedef int (*fn_ssl_write)(SSL *, const void *, int);
typedef int (*fn_ssl_get_error)(const SSL *, int);
typedef int (*fn_ssl_shutdown)(SSL *);
typedef long (*fn_ssl_get_verify_result)(const SSL *);
typedef const char *(*fn_ssl_get_version)(const SSL *);

typedef int (*fn_x509_verify_param_set1_ip_asc)(X509_VERIFY_PARAM *, const char *);
typedef const char *(*fn_x509_verify_cert_error_string)(long);
typedef unsigned long (*fn_err_get_error)(void);
typedef void (*fn_err_error_string_n)(unsigned long, char *, size_t);
typedef const char *(*fn_openssl_version)(int);

typedef struct {
    void *ssl_handle;
    void *crypto_handle;
    int ready;
    fn_tls_client_method tls_client_method;
    fn_ssl_ctx_new ssl_ctx_new;
    fn_ssl_ctx_free ssl_ctx_free;
    fn_ssl_ctx_set_default_verify_paths ssl_ctx_set_default_verify_paths;
    fn_ssl_ctx_load_verify_locations ssl_ctx_load_verify_locations;
    fn_ssl_ctx_set_verify ssl_ctx_set_verify;
    fn_ssl_ctx_ctrl ssl_ctx_ctrl;
    fn_ssl_new ssl_new;
    fn_ssl_free ssl_free;
    fn_ssl_set_fd ssl_set_fd;
    fn_ssl_ctrl ssl_ctrl;
    fn_ssl_set1_host ssl_set1_host;
    fn_ssl_get0_param ssl_get0_param;
    fn_ssl_connect ssl_connect;
    fn_ssl_read ssl_read;
    fn_ssl_write ssl_write;
    fn_ssl_get_error ssl_get_error;
    fn_ssl_shutdown ssl_shutdown;
    fn_ssl_get_verify_result ssl_get_verify_result;
    fn_ssl_get_version ssl_get_version;
    fn_x509_verify_param_set1_ip_asc x509_verify_param_set1_ip_asc;
    fn_x509_verify_cert_error_string x509_verify_cert_error_string;
    fn_err_get_error err_get_error;
    fn_err_error_string_n err_error_string_n;
    fn_openssl_version openssl_version;
} tls_api_t;

typedef struct {
    SSL_CTX *ctx;
    SSL *ssl;
    int owns_ctx;
    char last_err[256];
} yuki_tls_conn_t;

static pthread_once_t g_tls_init_once = PTHREAD_ONCE_INIT;
static tls_api_t g_tls;
static pthread_mutex_t g_default_ctx_mu = PTHREAD_MUTEX_INITIALIZER;
static SSL_CTX *g_default_ctx = NULL;

static void *tls_load_sym(void *h, const char *name) {
    return h != NULL ? dlsym(h, name) : NULL;
}

static void *tls_try_open_companion_crypto(const char *ssl_path) {
    /* Try sibling libcrypto in the same directory as ssl_path first, then standard soname. */
    if (ssl_path != NULL) {
        const char *slash = strrchr(ssl_path, '/');
        if (slash != NULL) {
            size_t dir_len = (size_t)(slash - ssl_path) + 1;
#if defined(__APPLE__)
            static const char crypto_name[] = "libcrypto.3.dylib";
#else
            static const char crypto_name[] = "libcrypto.so.3";
#endif
            if (dir_len + sizeof(crypto_name) <= PATH_MAX) {
                char buf[PATH_MAX];
                memcpy(buf, ssl_path, dir_len);
                memcpy(buf + dir_len, crypto_name, sizeof(crypto_name));
                void *ch = dlopen(buf, RTLD_LAZY | RTLD_LOCAL);
                if (ch != NULL) {
                    return ch;
                }
            }
        }
    }
#if defined(__APPLE__)
    static const char *const fallback[] = {
        "/opt/homebrew/opt/openssl@3/lib/libcrypto.3.dylib",
        "/usr/local/opt/openssl@3/lib/libcrypto.3.dylib",
        "libcrypto.3.dylib",
        NULL
    };
#else
    static const char *const fallback[] = {
        "libcrypto.so.3",
        NULL
    };
#endif
    for (size_t i = 0; fallback[i] != NULL; ++i) {
        void *ch = dlopen(fallback[i], RTLD_LAZY | RTLD_LOCAL);
        if (ch != NULL) {
            return ch;
        }
    }
    return NULL;
}

static int tls_try_load_candidate(const char *path) {
    void *h = dlopen(path, RTLD_LAZY | RTLD_LOCAL);
    if (h == NULL) {
        return 0;
    }

    tls_api_t tmp;
    memset(&tmp, 0, sizeof(tmp));
    tmp.ssl_handle = h;
    tmp.tls_client_method = (fn_tls_client_method)tls_load_sym(h, "TLS_client_method");
    tmp.ssl_ctx_new = (fn_ssl_ctx_new)tls_load_sym(h, "SSL_CTX_new");
    tmp.ssl_ctx_free = (fn_ssl_ctx_free)tls_load_sym(h, "SSL_CTX_free");
    tmp.ssl_ctx_set_default_verify_paths =
        (fn_ssl_ctx_set_default_verify_paths)tls_load_sym(h, "SSL_CTX_set_default_verify_paths");
    tmp.ssl_ctx_load_verify_locations =
        (fn_ssl_ctx_load_verify_locations)tls_load_sym(h, "SSL_CTX_load_verify_locations");
    tmp.ssl_ctx_set_verify = (fn_ssl_ctx_set_verify)tls_load_sym(h, "SSL_CTX_set_verify");
    tmp.ssl_ctx_ctrl = (fn_ssl_ctx_ctrl)tls_load_sym(h, "SSL_CTX_ctrl");
    tmp.ssl_new = (fn_ssl_new)tls_load_sym(h, "SSL_new");
    tmp.ssl_free = (fn_ssl_free)tls_load_sym(h, "SSL_free");
    tmp.ssl_set_fd = (fn_ssl_set_fd)tls_load_sym(h, "SSL_set_fd");
    tmp.ssl_ctrl = (fn_ssl_ctrl)tls_load_sym(h, "SSL_ctrl");
    tmp.ssl_set1_host = (fn_ssl_set1_host)tls_load_sym(h, "SSL_set1_host");
    tmp.ssl_get0_param = (fn_ssl_get0_param)tls_load_sym(h, "SSL_get0_param");
    tmp.ssl_connect = (fn_ssl_connect)tls_load_sym(h, "SSL_connect");
    tmp.ssl_read = (fn_ssl_read)tls_load_sym(h, "SSL_read");
    tmp.ssl_write = (fn_ssl_write)tls_load_sym(h, "SSL_write");
    tmp.ssl_get_error = (fn_ssl_get_error)tls_load_sym(h, "SSL_get_error");
    tmp.ssl_shutdown = (fn_ssl_shutdown)tls_load_sym(h, "SSL_shutdown");
    tmp.ssl_get_verify_result = (fn_ssl_get_verify_result)tls_load_sym(h, "SSL_get_verify_result");
    tmp.ssl_get_version = (fn_ssl_get_version)tls_load_sym(h, "SSL_get_version");

    /* Resolve libcrypto helper symbols through libssl's DT_NEEDED tree first. */
    tmp.x509_verify_param_set1_ip_asc =
        (fn_x509_verify_param_set1_ip_asc)tls_load_sym(h, "X509_VERIFY_PARAM_set1_ip_asc");
    tmp.x509_verify_cert_error_string =
        (fn_x509_verify_cert_error_string)tls_load_sym(h, "X509_verify_cert_error_string");
    tmp.err_get_error = (fn_err_get_error)tls_load_sym(h, "ERR_get_error");
    tmp.err_error_string_n = (fn_err_error_string_n)tls_load_sym(h, "ERR_error_string_n");
    tmp.openssl_version = (fn_openssl_version)tls_load_sym(h, "OpenSSL_version");

    if (tmp.x509_verify_param_set1_ip_asc == NULL || tmp.err_get_error == NULL) {
        void *ch = tls_try_open_companion_crypto(path);
        if (ch != NULL) {
            tmp.crypto_handle = ch;
            if (tmp.x509_verify_param_set1_ip_asc == NULL) {
                tmp.x509_verify_param_set1_ip_asc =
                    (fn_x509_verify_param_set1_ip_asc)tls_load_sym(ch, "X509_VERIFY_PARAM_set1_ip_asc");
            }
            if (tmp.x509_verify_cert_error_string == NULL) {
                tmp.x509_verify_cert_error_string =
                    (fn_x509_verify_cert_error_string)tls_load_sym(ch, "X509_verify_cert_error_string");
            }
            if (tmp.err_get_error == NULL) {
                tmp.err_get_error = (fn_err_get_error)tls_load_sym(ch, "ERR_get_error");
            }
            if (tmp.err_error_string_n == NULL) {
                tmp.err_error_string_n = (fn_err_error_string_n)tls_load_sym(ch, "ERR_error_string_n");
            }
            if (tmp.openssl_version == NULL) {
                tmp.openssl_version = (fn_openssl_version)tls_load_sym(ch, "OpenSSL_version");
            }
        }
    }

    if (tmp.tls_client_method && tmp.ssl_ctx_new && tmp.ssl_ctx_free &&
        tmp.ssl_ctx_set_default_verify_paths && tmp.ssl_ctx_load_verify_locations &&
        tmp.ssl_ctx_set_verify && tmp.ssl_ctx_ctrl &&
        tmp.ssl_new && tmp.ssl_free && tmp.ssl_set_fd &&
        tmp.ssl_ctrl && tmp.ssl_set1_host && tmp.ssl_get0_param &&
        tmp.ssl_connect && tmp.ssl_read && tmp.ssl_write &&
        tmp.ssl_get_error && tmp.ssl_shutdown && tmp.ssl_get_verify_result &&
        tmp.x509_verify_param_set1_ip_asc) {
        tmp.ready = 1;
        g_tls = tmp;
        return 1;
    }

    if (tmp.crypto_handle != NULL) {
        (void)dlclose(tmp.crypto_handle);
    }
    (void)dlclose(h);
    return 0;
}

static int tls_build_sibling_lib_path(char *out, size_t out_cap, const char *lib_name) {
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

static void init_tls_api_impl(void) {
    memset(&g_tls, 0, sizeof(g_tls));

    /* 1. Explicit override: strictly fail-closed (never silently fall back). */
    const char *env_lib = getenv("YUKI_TLS_LIB");
    if (env_lib != NULL && env_lib[0] != '\0') {
        (void)tls_try_load_candidate(env_lib);
        return;
    }

    /* 2. Bundled sibling library beside the yuki-server executable. */
    char sibling[PATH_MAX];
#if defined(__APPLE__)
    if (tls_build_sibling_lib_path(sibling, sizeof(sibling), "libssl.3.dylib") &&
        tls_try_load_candidate(sibling)) {
        return;
    }
    static const char *const candidates[] = {
        "/opt/homebrew/opt/openssl@3/lib/libssl.3.dylib",
        "/usr/local/opt/openssl@3/lib/libssl.3.dylib",
        "libssl.3.dylib",
        NULL
    };
#else
    if (tls_build_sibling_lib_path(sibling, sizeof(sibling), "libssl.so.3") &&
        tls_try_load_candidate(sibling)) {
        return;
    }
    static const char *const candidates[] = {
        "libssl.so.3",
        NULL
    };
#endif
    /* 3. System / Homebrew OpenSSL 3 fallback. */
    for (size_t i = 0; candidates[i] != NULL; ++i) {
        if (tls_try_load_candidate(candidates[i])) {
            return;
        }
    }
}

static int tls_ensure_api(void) {
    pthread_once(&g_tls_init_once, init_tls_api_impl);
    return g_tls.ready;
}

static void tls_clear_err_queue(void) {
    if (g_tls.err_get_error != NULL) {
        while (g_tls.err_get_error() != 0UL) {
            /* drain stale thread-local OpenSSL errors */
        }
    }
}

static void tls_capture_err(yuki_tls_conn_t *conn, const char *fallback) {
    if (conn == NULL) {
        return;
    }
    if (g_tls.err_get_error != NULL && g_tls.err_error_string_n != NULL) {
        unsigned long code = g_tls.err_get_error();
        if (code != 0UL) {
            g_tls.err_error_string_n(code, conn->last_err, sizeof(conn->last_err));
            conn->last_err[sizeof(conn->last_err) - 1] = '\0';
            return;
        }
    }
    (void)snprintf(conn->last_err, sizeof(conn->last_err), "%s", fallback);
}

static char *tls_dup_cstr_checked(const uint8_t *ptr, size_t len) {
    if (len > 0 && ptr == NULL) {
        return NULL;
    }
    if (len > 0 && memchr(ptr, '\0', len) != NULL) {
        return NULL;
    }
    char *buf = (char *)malloc(len + 1);
    if (buf == NULL) {
        return NULL;
    }
    if (len > 0) {
        memcpy(buf, ptr, len);
    }
    buf[len] = '\0';
    return buf;
}

static int tls_is_ip_literal(const char *host) {
    unsigned char addr[16];
    if (inet_pton(AF_INET, host, addr) == 1) {
        return 1;
    }
    if (inet_pton(AF_INET6, host, addr) == 1) {
        return 1;
    }
    return 0;
}

static int32_t tls_copy_cstr_out(const char *src, uint8_t *dst, size_t dst_cap) {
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

int32_t yuki_tls_init(void) {
    return tls_ensure_api() ? YUKI_TLS_OK : YUKI_TLS_ERR_UNAVAILABLE;
}

int32_t yuki_tls_version(uint8_t *out, size_t out_cap) {
    if (!tls_ensure_api()) {
        return YUKI_TLS_ERR_UNAVAILABLE;
    }
    if (g_tls.openssl_version == NULL) {
        return tls_copy_cstr_out("OpenSSL 3 (dlopen)", out, out_cap);
    }
    return tls_copy_cstr_out(g_tls.openssl_version(YUKI_OPENSSL_VERSION), out, out_cap);
}

static int tls_configure_ctx(SSL_CTX *ctx, const char *ca_path) {
    /* Enforce TLS >= 1.2 unconditionally. */
    if (g_tls.ssl_ctx_ctrl(ctx, YUKI_SSL_CTRL_SET_MIN_PROTO_VERSION, YUKI_TLS1_2_VERSION, NULL) != 1L) {
        return YUKI_TLS_ERR_CONFIG;
    }

    /* Safe non-blocking partial & moving buffer writes. */
    (void)g_tls.ssl_ctx_ctrl(
        ctx,
        YUKI_SSL_CTRL_MODE,
        YUKI_SSL_MODE_ENABLE_PARTIAL_WRITE | YUKI_SSL_MODE_ACCEPT_MOVING_WRITE_BUFFER,
        NULL
    );

    /* Always verify peer certificate chain — NEVER disable verification. */
    g_tls.ssl_ctx_set_verify(ctx, YUKI_SSL_VERIFY_PEER, NULL);

    int ca_ok = 0;
    if (ca_path != NULL) {
        ca_ok = g_tls.ssl_ctx_load_verify_locations(ctx, ca_path, NULL);
    } else {
        ca_ok = g_tls.ssl_ctx_set_default_verify_paths(ctx);
    }
    return ca_ok == 1 ? YUKI_TLS_OK : YUKI_TLS_ERR_CA_LOAD;
}

static int tls_get_default_ctx(SSL_CTX **out_ctx) {
    pthread_mutex_lock(&g_default_ctx_mu);
    if (g_default_ctx != NULL) {
        *out_ctx = g_default_ctx;
        pthread_mutex_unlock(&g_default_ctx_mu);
        return YUKI_TLS_OK;
    }
    const SSL_METHOD *method = g_tls.tls_client_method();
    if (method == NULL) {
        pthread_mutex_unlock(&g_default_ctx_mu);
        return YUKI_TLS_ERR_CONFIG;
    }
    SSL_CTX *ctx = g_tls.ssl_ctx_new(method);
    if (ctx == NULL) {
        pthread_mutex_unlock(&g_default_ctx_mu);
        return YUKI_TLS_ERR_OOM;
    }
    int cfg_rc = tls_configure_ctx(ctx, NULL);
    if (cfg_rc != YUKI_TLS_OK) {
        g_tls.ssl_ctx_free(ctx);
        pthread_mutex_unlock(&g_default_ctx_mu);
        return cfg_rc;
    }
    g_default_ctx = ctx;
    *out_ctx = ctx;
    pthread_mutex_unlock(&g_default_ctx_mu);
    return YUKI_TLS_OK;
}

int32_t yuki_tls_client_new(
    int32_t fd,
    const uint8_t *host,
    size_t host_len,
    const uint8_t *ca_file,
    size_t ca_file_len,
    uint64_t *out_conn
) {
    if (!tls_ensure_api()) {
        return YUKI_TLS_ERR_UNAVAILABLE;
    }
    if (fd < 0 || out_conn == NULL || host == NULL || host_len == 0) {
        return YUKI_TLS_ERR_BAD_ARG;
    }
    *out_conn = 0;

    char *chost = tls_dup_cstr_checked(host, host_len);
    if (chost == NULL) {
        return YUKI_TLS_ERR_BAD_ARG;
    }

    char *cca = NULL;
    if (ca_file_len > 0) {
        cca = tls_dup_cstr_checked(ca_file, ca_file_len);
        if (cca == NULL) {
            free(chost);
            return YUKI_TLS_ERR_BAD_ARG;
        }
    }

    const char *ca_path = cca;
    if (ca_path == NULL) {
        const char *env_ca = getenv("YUKI_TLS_CA_FILE");
        if (env_ca != NULL && env_ca[0] != '\0') {
            ca_path = env_ca;
        }
    }

    tls_clear_err_queue();
    SSL_CTX *ctx = NULL;
    int owns_ctx = 0;
    if (ca_path == NULL) {
        /* Share a single verified system-trust SSL_CTX (TLS >= 1.2, SSL_VERIFY_PEER);
         * per-SSL SNI & hostname/IP SAN verification remain strictly per-connection. */
        int drc = tls_get_default_ctx(&ctx);
        if (drc != YUKI_TLS_OK) {
            free(chost);
            return drc;
        }
    } else {
        const SSL_METHOD *method = g_tls.tls_client_method();
        if (method == NULL) {
            free(cca);
            free(chost);
            return YUKI_TLS_ERR_CONFIG;
        }
        ctx = g_tls.ssl_ctx_new(method);
        if (ctx == NULL) {
            free(cca);
            free(chost);
            return YUKI_TLS_ERR_OOM;
        }
        int cfg_rc = tls_configure_ctx(ctx, ca_path);
        free(cca);
        if (cfg_rc != YUKI_TLS_OK) {
            g_tls.ssl_ctx_free(ctx);
            free(chost);
            return cfg_rc;
        }
        owns_ctx = 1;
    }

    SSL *ssl = g_tls.ssl_new(ctx);
    if (ssl == NULL) {
        if (owns_ctx) {
            g_tls.ssl_ctx_free(ctx);
        }
        free(chost);
        return YUKI_TLS_ERR_OOM;
    }

    if (g_tls.ssl_set_fd(ssl, (int)fd) != 1) {
        g_tls.ssl_free(ssl);
        if (owns_ctx) {
            g_tls.ssl_ctx_free(ctx);
        }
        free(chost);
        return YUKI_TLS_ERR_CONFIG;
    }

    /* Enforce peer identity verification (RFC 6125 hostname + SNI, or IP SAN without SNI per RFC 6066). */
    int id_ok = 0;
    if (tls_is_ip_literal(chost)) {
        X509_VERIFY_PARAM *param = g_tls.ssl_get0_param(ssl);
        if (param != NULL && g_tls.x509_verify_param_set1_ip_asc(param, chost) == 1) {
            id_ok = 1;
        }
    } else {
        long sni_ok = g_tls.ssl_ctrl(
            ssl,
            YUKI_SSL_CTRL_SET_TLSEXT_HOSTNAME,
            YUKI_TLSEXT_NAMETYPE_HOST_NAME,
            (void *)chost
        );
        int host_ok = g_tls.ssl_set1_host(ssl, chost);
        if (sni_ok == 1L && host_ok == 1) {
            id_ok = 1;
        }
    }
    free(chost);

    if (!id_ok) {
        g_tls.ssl_free(ssl);
        if (owns_ctx) {
            g_tls.ssl_ctx_free(ctx);
        }
        return YUKI_TLS_ERR_CONFIG;
    }

    yuki_tls_conn_t *conn = (yuki_tls_conn_t *)calloc(1, sizeof(yuki_tls_conn_t));
    if (conn == NULL) {
        g_tls.ssl_free(ssl);
        if (owns_ctx) {
            g_tls.ssl_ctx_free(ctx);
        }
        return YUKI_TLS_ERR_OOM;
    }
    conn->ctx = ctx;
    conn->ssl = ssl;
    conn->owns_ctx = owns_ctx;
    *out_conn = (uint64_t)(uintptr_t)conn;
    return YUKI_TLS_OK;
}

int32_t yuki_tls_handshake(uint64_t conn_raw) {
    if (!tls_ensure_api()) {
        return YUKI_TLS_ERR_UNAVAILABLE;
    }
    if (conn_raw == 0) {
        return YUKI_TLS_ERR_BAD_ARG;
    }
    yuki_tls_conn_t *conn = (yuki_tls_conn_t *)(uintptr_t)conn_raw;
    tls_clear_err_queue();
    errno = 0;

    int rc = g_tls.ssl_connect(conn->ssl);
    if (rc == 1) {
        long vr = g_tls.ssl_get_verify_result(conn->ssl);
        if (vr != 0L) {
            const char *vmsg = g_tls.x509_verify_cert_error_string != NULL
                ? g_tls.x509_verify_cert_error_string(vr)
                : "certificate verification failed";
            (void)snprintf(conn->last_err, sizeof(conn->last_err), "cert verify failed (%ld): %s", vr, vmsg);
            return YUKI_TLS_ERR_VERIFY;
        }
        conn->last_err[0] = '\0';
        return YUKI_TLS_OK;
    }

    int saved_errno = errno;
    int err = g_tls.ssl_get_error(conn->ssl, rc);
    if (err == YUKI_SSL_ERROR_WANT_READ) {
        return YUKI_TLS_WANT_READ;
    }
    if (err == YUKI_SSL_ERROR_WANT_WRITE) {
        return YUKI_TLS_WANT_WRITE;
    }
    if (err == YUKI_SSL_ERROR_ZERO_RETURN) {
        (void)snprintf(conn->last_err, sizeof(conn->last_err), "peer closed during TLS handshake");
        return YUKI_TLS_EOF;
    }
    if (err == YUKI_SSL_ERROR_SYSCALL) {
        if (rc == 0 && saved_errno == 0) {
            (void)snprintf(conn->last_err, sizeof(conn->last_err), "peer closed during TLS handshake");
            return YUKI_TLS_EOF;
        }
        if (saved_errno == EINTR || saved_errno == EAGAIN || saved_errno == EWOULDBLOCK) {
            return YUKI_TLS_WANT_READ;
        }
    }
    long vr = g_tls.ssl_get_verify_result(conn->ssl);
    if (vr != 0L) {
        const char *vmsg = g_tls.x509_verify_cert_error_string != NULL
            ? g_tls.x509_verify_cert_error_string(vr)
            : "certificate verification failed";
        (void)snprintf(conn->last_err, sizeof(conn->last_err), "cert verify failed (%ld): %s", vr, vmsg);
        return YUKI_TLS_ERR_VERIFY;
    }
    tls_capture_err(conn, "TLS handshake failed");
    return YUKI_TLS_ERR_HANDSHAKE;
}

int32_t yuki_tls_read(
    uint64_t conn_raw,
    uint8_t *buf,
    size_t cap,
    uint32_t *out_n
) {
    if (out_n != NULL) {
        *out_n = 0;
    }
    if (!tls_ensure_api()) {
        return YUKI_TLS_ERR_UNAVAILABLE;
    }
    if (conn_raw == 0 || out_n == NULL || (cap > 0 && buf == NULL)) {
        return YUKI_TLS_ERR_BAD_ARG;
    }
    if (cap == 0) {
        return YUKI_TLS_OK;
    }
    yuki_tls_conn_t *conn = (yuki_tls_conn_t *)(uintptr_t)conn_raw;
    int want = cap > (size_t)INT_MAX ? INT_MAX : (int)cap;
    tls_clear_err_queue();
    errno = 0;

    int n = g_tls.ssl_read(conn->ssl, buf, want);
    if (n > 0) {
        *out_n = (uint32_t)n;
        return YUKI_TLS_OK;
    }
    int saved_errno = errno;
    int err = g_tls.ssl_get_error(conn->ssl, n);
    if (err == YUKI_SSL_ERROR_WANT_READ) {
        return YUKI_TLS_WANT_READ;
    }
    if (err == YUKI_SSL_ERROR_WANT_WRITE) {
        return YUKI_TLS_WANT_WRITE;
    }
    if (err == YUKI_SSL_ERROR_ZERO_RETURN) {
        return YUKI_TLS_EOF;
    }
    if (err == YUKI_SSL_ERROR_SYSCALL) {
        if (n == 0) {
            return YUKI_TLS_EOF;
        }
        if (saved_errno == EAGAIN || saved_errno == EWOULDBLOCK || saved_errno == EINTR) {
            return YUKI_TLS_WANT_READ;
        }
    }
    tls_capture_err(conn, "TLS read failed");
    return YUKI_TLS_ERR_IO;
}

int32_t yuki_tls_write(
    uint64_t conn_raw,
    const uint8_t *buf,
    size_t len,
    uint32_t *out_n
) {
    if (out_n != NULL) {
        *out_n = 0;
    }
    if (!tls_ensure_api()) {
        return YUKI_TLS_ERR_UNAVAILABLE;
    }
    if (conn_raw == 0 || out_n == NULL || (len > 0 && buf == NULL)) {
        return YUKI_TLS_ERR_BAD_ARG;
    }
    if (len == 0) {
        return YUKI_TLS_OK;
    }
    yuki_tls_conn_t *conn = (yuki_tls_conn_t *)(uintptr_t)conn_raw;
    int want = len > (size_t)INT_MAX ? INT_MAX : (int)len;
    tls_clear_err_queue();
    errno = 0;

    int n = g_tls.ssl_write(conn->ssl, buf, want);
    if (n > 0) {
        *out_n = (uint32_t)n;
        return YUKI_TLS_OK;
    }
    int saved_errno = errno;
    int err = g_tls.ssl_get_error(conn->ssl, n);
    if (err == YUKI_SSL_ERROR_WANT_WRITE) {
        return YUKI_TLS_WANT_WRITE;
    }
    if (err == YUKI_SSL_ERROR_WANT_READ) {
        return YUKI_TLS_WANT_READ;
    }
    if (err == YUKI_SSL_ERROR_ZERO_RETURN) {
        return YUKI_TLS_EOF;
    }
    if (err == YUKI_SSL_ERROR_SYSCALL &&
        (saved_errno == EAGAIN || saved_errno == EWOULDBLOCK || saved_errno == EINTR)) {
        return YUKI_TLS_WANT_WRITE;
    }
    tls_capture_err(conn, "TLS write failed");
    return YUKI_TLS_ERR_IO;
}

int32_t yuki_tls_last_error(uint64_t conn_raw, uint8_t *out, size_t out_cap) {
    if (conn_raw == 0) {
        return 0;
    }
    yuki_tls_conn_t *conn = (yuki_tls_conn_t *)(uintptr_t)conn_raw;
    return tls_copy_cstr_out(conn->last_err, out, out_cap);
}

int32_t yuki_tls_close(uint64_t conn_raw) {
    if (conn_raw == 0) {
        return YUKI_TLS_OK;
    }
    yuki_tls_conn_t *conn = (yuki_tls_conn_t *)(uintptr_t)conn_raw;
    if (tls_ensure_api() && conn->ssl != NULL) {
        /* Best-effort close_notify; caller owns the underlying socket FD. */
        (void)g_tls.ssl_shutdown(conn->ssl);
        g_tls.ssl_free(conn->ssl);
        conn->ssl = NULL;
    }
    if (tls_ensure_api() && conn->ctx != NULL && conn->owns_ctx) {
        g_tls.ssl_ctx_free(conn->ctx);
        conn->ctx = NULL;
    }
    free(conn);
    return YUKI_TLS_OK;
}

/* ============================================================================
 * Audited OpenSSL 3 libcrypto dlopen E2EE Primitives (Zero External Headers)
 *
 * Provides X25519, Ed25519, SHA-256, RFC 5869 HKDF-SHA256, and AES-256-GCM
 * via OpenSSL 3's libcrypto.so.3 / libcrypto.3.dylib so production Relay E2EE
 * never relies on Blood's unaudited std.crypto while preserving BLOOD_OFFLINE=1
 * and strict [libc.so.6] / [libSystem.B.dylib] link dependencies.
 * ============================================================================ */

typedef struct evp_pkey_st EVP_PKEY;
typedef struct evp_pkey_ctx_st EVP_PKEY_CTX;
typedef struct evp_md_st EVP_MD;
typedef struct evp_md_ctx_st EVP_MD_CTX;
typedef struct evp_cipher_st EVP_CIPHER;
typedef struct evp_cipher_ctx_st EVP_CIPHER_CTX;
typedef struct engine_st ENGINE;

/* Stable OpenSSL 3 public ABI constants (verified against OpenSSL 3 headers). */
#define YUKI_EVP_PKEY_X25519 1034
#define YUKI_EVP_PKEY_ED25519 1087
#define YUKI_EVP_CTRL_AEAD_SET_IVLEN 0x9
#define YUKI_EVP_CTRL_AEAD_GET_TAG 0x10
#define YUKI_EVP_CTRL_AEAD_SET_TAG 0x11

#define YUKI_TLS_ERR_CRYPTO_FAIL (-9)
#define YUKI_TLS_ERR_CRYPTO_LOW_ORDER (-10)
#define YUKI_TLS_ERR_CRYPTO_AUTH (-11)

typedef EVP_PKEY *(*fn_evp_pkey_new_raw_private_key)(int, ENGINE *, const unsigned char *, size_t);
typedef EVP_PKEY *(*fn_evp_pkey_new_raw_public_key)(int, ENGINE *, const unsigned char *, size_t);
typedef int (*fn_evp_pkey_get_raw_public_key)(const EVP_PKEY *, unsigned char *, size_t *);
typedef void (*fn_evp_pkey_free)(EVP_PKEY *);
typedef EVP_PKEY_CTX *(*fn_evp_pkey_ctx_new)(EVP_PKEY *, ENGINE *);
typedef void (*fn_evp_pkey_ctx_free)(EVP_PKEY_CTX *);
typedef int (*fn_evp_pkey_derive_init)(EVP_PKEY_CTX *);
typedef int (*fn_evp_pkey_derive_set_peer)(EVP_PKEY_CTX *, EVP_PKEY *);
typedef int (*fn_evp_pkey_derive)(EVP_PKEY_CTX *, unsigned char *, size_t *);
typedef EVP_MD_CTX *(*fn_evp_md_ctx_new)(void);
typedef void (*fn_evp_md_ctx_free)(EVP_MD_CTX *);
typedef int (*fn_evp_digest_sign_init)(EVP_MD_CTX *, EVP_PKEY_CTX **, const EVP_MD *, ENGINE *, EVP_PKEY *);
typedef int (*fn_evp_digest_sign)(EVP_MD_CTX *, unsigned char *, size_t *, const unsigned char *, size_t);
typedef int (*fn_evp_digest_verify_init)(EVP_MD_CTX *, EVP_PKEY_CTX **, const EVP_MD *, ENGINE *, EVP_PKEY *);
typedef int (*fn_evp_digest_verify)(EVP_MD_CTX *, const unsigned char *, size_t, const unsigned char *, size_t);
typedef int (*fn_evp_digest)(const void *, size_t, unsigned char *, unsigned int *, const EVP_MD *, ENGINE *);
typedef const EVP_MD *(*fn_evp_sha256)(void);
typedef unsigned char *(*fn_hmac)(const EVP_MD *, const void *, int, const unsigned char *, size_t, unsigned char *, unsigned int *);
typedef EVP_CIPHER_CTX *(*fn_evp_cipher_ctx_new)(void);
typedef void (*fn_evp_cipher_ctx_free)(EVP_CIPHER_CTX *);
typedef const EVP_CIPHER *(*fn_evp_aes_256_gcm)(void);
typedef int (*fn_evp_encrypt_init_ex)(EVP_CIPHER_CTX *, const EVP_CIPHER *, ENGINE *, const unsigned char *, const unsigned char *);
typedef int (*fn_evp_encrypt_update)(EVP_CIPHER_CTX *, unsigned char *, int *, const unsigned char *, int);
typedef int (*fn_evp_encrypt_final_ex)(EVP_CIPHER_CTX *, unsigned char *, int *);
typedef int (*fn_evp_decrypt_init_ex)(EVP_CIPHER_CTX *, const EVP_CIPHER *, ENGINE *, const unsigned char *, const unsigned char *);
typedef int (*fn_evp_decrypt_update)(EVP_CIPHER_CTX *, unsigned char *, int *, const unsigned char *, int);
typedef int (*fn_evp_decrypt_final_ex)(EVP_CIPHER_CTX *, unsigned char *, int *);
typedef int (*fn_evp_cipher_ctx_ctrl)(EVP_CIPHER_CTX *, int, int, void *);
typedef void (*fn_openssl_cleanse)(void *, size_t);

typedef struct {
    void *crypto_handle;
    int ready;
    fn_evp_pkey_new_raw_private_key evp_pkey_new_raw_private_key;
    fn_evp_pkey_new_raw_public_key evp_pkey_new_raw_public_key;
    fn_evp_pkey_get_raw_public_key evp_pkey_get_raw_public_key;
    fn_evp_pkey_free evp_pkey_free;
    fn_evp_pkey_ctx_new evp_pkey_ctx_new;
    fn_evp_pkey_ctx_free evp_pkey_ctx_free;
    fn_evp_pkey_derive_init evp_pkey_derive_init;
    fn_evp_pkey_derive_set_peer evp_pkey_derive_set_peer;
    fn_evp_pkey_derive evp_pkey_derive;
    fn_evp_md_ctx_new evp_md_ctx_new;
    fn_evp_md_ctx_free evp_md_ctx_free;
    fn_evp_digest_sign_init evp_digest_sign_init;
    fn_evp_digest_sign evp_digest_sign;
    fn_evp_digest_verify_init evp_digest_verify_init;
    fn_evp_digest_verify evp_digest_verify;
    fn_evp_digest evp_digest;
    fn_evp_sha256 evp_sha256;
    fn_hmac hmac;
    fn_evp_cipher_ctx_new evp_cipher_ctx_new;
    fn_evp_cipher_ctx_free evp_cipher_ctx_free;
    fn_evp_aes_256_gcm evp_aes_256_gcm;
    fn_evp_encrypt_init_ex evp_encrypt_init_ex;
    fn_evp_encrypt_update evp_encrypt_update;
    fn_evp_encrypt_final_ex evp_encrypt_final_ex;
    fn_evp_decrypt_init_ex evp_decrypt_init_ex;
    fn_evp_decrypt_update evp_decrypt_update;
    fn_evp_decrypt_final_ex evp_decrypt_final_ex;
    fn_evp_cipher_ctx_ctrl evp_cipher_ctx_ctrl;
    fn_openssl_cleanse openssl_cleanse;
} crypto_api_t;

static pthread_once_t g_crypto_init_once = PTHREAD_ONCE_INIT;
static crypto_api_t g_crypto;

static void crypto_cleanse(void *ptr, size_t len) {
    if (ptr == NULL || len == 0) {
        return;
    }
    if (g_crypto.openssl_cleanse != NULL) {
        g_crypto.openssl_cleanse(ptr, len);
        return;
    }
    volatile uint8_t *p = (volatile uint8_t *)ptr;
    for (size_t i = 0; i < len; ++i) {
        p[i] = 0;
    }
}

static int crypto_try_load_candidate(const char *path) {
    void *h = dlopen(path, RTLD_LAZY | RTLD_LOCAL);
    if (h == NULL) {
        return 0;
    }

    crypto_api_t tmp;
    memset(&tmp, 0, sizeof(tmp));
    tmp.crypto_handle = h;
    tmp.evp_pkey_new_raw_private_key =
        (fn_evp_pkey_new_raw_private_key)tls_load_sym(h, "EVP_PKEY_new_raw_private_key");
    tmp.evp_pkey_new_raw_public_key =
        (fn_evp_pkey_new_raw_public_key)tls_load_sym(h, "EVP_PKEY_new_raw_public_key");
    tmp.evp_pkey_get_raw_public_key =
        (fn_evp_pkey_get_raw_public_key)tls_load_sym(h, "EVP_PKEY_get_raw_public_key");
    tmp.evp_pkey_free = (fn_evp_pkey_free)tls_load_sym(h, "EVP_PKEY_free");
    tmp.evp_pkey_ctx_new = (fn_evp_pkey_ctx_new)tls_load_sym(h, "EVP_PKEY_CTX_new");
    tmp.evp_pkey_ctx_free = (fn_evp_pkey_ctx_free)tls_load_sym(h, "EVP_PKEY_CTX_free");
    tmp.evp_pkey_derive_init = (fn_evp_pkey_derive_init)tls_load_sym(h, "EVP_PKEY_derive_init");
    tmp.evp_pkey_derive_set_peer =
        (fn_evp_pkey_derive_set_peer)tls_load_sym(h, "EVP_PKEY_derive_set_peer");
    tmp.evp_pkey_derive = (fn_evp_pkey_derive)tls_load_sym(h, "EVP_PKEY_derive");
    tmp.evp_md_ctx_new = (fn_evp_md_ctx_new)tls_load_sym(h, "EVP_MD_CTX_new");
    tmp.evp_md_ctx_free = (fn_evp_md_ctx_free)tls_load_sym(h, "EVP_MD_CTX_free");
    tmp.evp_digest_sign_init = (fn_evp_digest_sign_init)tls_load_sym(h, "EVP_DigestSignInit");
    tmp.evp_digest_sign = (fn_evp_digest_sign)tls_load_sym(h, "EVP_DigestSign");
    tmp.evp_digest_verify_init =
        (fn_evp_digest_verify_init)tls_load_sym(h, "EVP_DigestVerifyInit");
    tmp.evp_digest_verify = (fn_evp_digest_verify)tls_load_sym(h, "EVP_DigestVerify");
    tmp.evp_digest = (fn_evp_digest)tls_load_sym(h, "EVP_Digest");
    tmp.evp_sha256 = (fn_evp_sha256)tls_load_sym(h, "EVP_sha256");
    tmp.hmac = (fn_hmac)tls_load_sym(h, "HMAC");
    tmp.evp_cipher_ctx_new = (fn_evp_cipher_ctx_new)tls_load_sym(h, "EVP_CIPHER_CTX_new");
    tmp.evp_cipher_ctx_free = (fn_evp_cipher_ctx_free)tls_load_sym(h, "EVP_CIPHER_CTX_free");
    tmp.evp_aes_256_gcm = (fn_evp_aes_256_gcm)tls_load_sym(h, "EVP_aes_256_gcm");
    tmp.evp_encrypt_init_ex = (fn_evp_encrypt_init_ex)tls_load_sym(h, "EVP_EncryptInit_ex");
    tmp.evp_encrypt_update = (fn_evp_encrypt_update)tls_load_sym(h, "EVP_EncryptUpdate");
    tmp.evp_encrypt_final_ex = (fn_evp_encrypt_final_ex)tls_load_sym(h, "EVP_EncryptFinal_ex");
    tmp.evp_decrypt_init_ex = (fn_evp_decrypt_init_ex)tls_load_sym(h, "EVP_DecryptInit_ex");
    tmp.evp_decrypt_update = (fn_evp_decrypt_update)tls_load_sym(h, "EVP_DecryptUpdate");
    tmp.evp_decrypt_final_ex = (fn_evp_decrypt_final_ex)tls_load_sym(h, "EVP_DecryptFinal_ex");
    tmp.evp_cipher_ctx_ctrl = (fn_evp_cipher_ctx_ctrl)tls_load_sym(h, "EVP_CIPHER_CTX_ctrl");
    tmp.openssl_cleanse = (fn_openssl_cleanse)tls_load_sym(h, "OPENSSL_cleanse");

    if (tmp.evp_pkey_new_raw_private_key && tmp.evp_pkey_new_raw_public_key &&
        tmp.evp_pkey_get_raw_public_key && tmp.evp_pkey_free &&
        tmp.evp_pkey_ctx_new && tmp.evp_pkey_ctx_free &&
        tmp.evp_pkey_derive_init && tmp.evp_pkey_derive_set_peer && tmp.evp_pkey_derive &&
        tmp.evp_md_ctx_new && tmp.evp_md_ctx_free &&
        tmp.evp_digest_sign_init && tmp.evp_digest_sign &&
        tmp.evp_digest_verify_init && tmp.evp_digest_verify &&
        tmp.evp_digest && tmp.evp_sha256 && tmp.hmac &&
        tmp.evp_cipher_ctx_new && tmp.evp_cipher_ctx_free && tmp.evp_aes_256_gcm &&
        tmp.evp_encrypt_init_ex && tmp.evp_encrypt_update && tmp.evp_encrypt_final_ex &&
        tmp.evp_decrypt_init_ex && tmp.evp_decrypt_update && tmp.evp_decrypt_final_ex &&
        tmp.evp_cipher_ctx_ctrl) {
        tmp.ready = 1;
        g_crypto = tmp;
        return 1;
    }

    (void)dlclose(h);
    return 0;
}

static int tls_build_dir_lib_path(
    const char *ref_path,
    char *out,
    size_t out_cap,
    const char *lib_name
) {
    if (ref_path == NULL || ref_path[0] == '\0') {
        return 0;
    }
    size_t ref_len = strlen(ref_path);
    const char *slash = NULL;
    for (size_t i = ref_len; i > 0; --i) {
        if (ref_path[i - 1] == '/') {
            slash = &ref_path[i - 1];
            break;
        }
    }
    if (slash == NULL) {
        return 0;
    }
    size_t dir_len = (size_t)(slash - ref_path) + 1;
    size_t name_len = strlen(lib_name);
    if (dir_len + name_len + 1 > out_cap) {
        return 0;
    }
    memcpy(out, ref_path, dir_len);
    memcpy(out + dir_len, lib_name, name_len);
    out[dir_len + name_len] = '\0';
    return 1;
}

static void init_crypto_api_impl(void) {
    memset(&g_crypto, 0, sizeof(g_crypto));

    const char *env_lib = getenv("YUKI_CRYPTO_LIB");
    if (env_lib != NULL && env_lib[0] != '\0') {
        (void)crypto_try_load_candidate(env_lib);
        return;
    }

    char sibling[PATH_MAX];
    const char *tls_lib = getenv("YUKI_TLS_LIB");
#if defined(__APPLE__)
    if (tls_lib != NULL && tls_lib[0] != '\0' &&
        tls_build_dir_lib_path(tls_lib, sibling, sizeof(sibling), "libcrypto.3.dylib") &&
        crypto_try_load_candidate(sibling)) {
        return;
    }
    if (tls_build_sibling_lib_path(sibling, sizeof(sibling), "libcrypto.3.dylib") &&
        crypto_try_load_candidate(sibling)) {
        return;
    }
    static const char *const candidates[] = {
        "/opt/homebrew/opt/openssl@3/lib/libcrypto.3.dylib",
        "/usr/local/opt/openssl@3/lib/libcrypto.3.dylib",
        "libcrypto.3.dylib",
        NULL
    };
#else
    if (tls_lib != NULL && tls_lib[0] != '\0' &&
        tls_build_dir_lib_path(tls_lib, sibling, sizeof(sibling), "libcrypto.so.3") &&
        crypto_try_load_candidate(sibling)) {
        return;
    }
    if (tls_build_sibling_lib_path(sibling, sizeof(sibling), "libcrypto.so.3") &&
        crypto_try_load_candidate(sibling)) {
        return;
    }
    static const char *const candidates[] = {
        "libcrypto.so.3",
        NULL
    };
#endif
    for (size_t i = 0; candidates[i] != NULL; ++i) {
        if (crypto_try_load_candidate(candidates[i])) {
            return;
        }
    }
}

/* Unsets a process environment variable (used at host boot after capturing supervisor secrets). */
int32_t yuki_tls_unset_env(const uint8_t *name, size_t name_len) {
    if (name == NULL || name_len == 0 || name_len >= 256) {
        return YUKI_TLS_ERR_BAD_ARG;
    }
    char buf[256];
    for (size_t i = 0; i < name_len; ++i) {
        if (name[i] == 0 || name[i] == '=') {
            return YUKI_TLS_ERR_BAD_ARG;
        }
        buf[i] = (char)name[i];
    }
    buf[name_len] = '\0';
    return unsetenv(buf) == 0 ? YUKI_TLS_OK : YUKI_TLS_ERR_IO;
}

static int crypto_ensure_api(void) {
    pthread_once(&g_crypto_init_once, init_crypto_api_impl);
    return g_crypto.ready;
}

int32_t yuki_tls_crypto_init(void) {
    return crypto_ensure_api() ? YUKI_TLS_OK : YUKI_TLS_ERR_UNAVAILABLE;
}

int32_t yuki_tls_crypto_sha256(
    const uint8_t *data,
    size_t data_len,
    uint8_t *out,
    size_t out_len
) {
    if (!crypto_ensure_api()) {
        return YUKI_TLS_ERR_UNAVAILABLE;
    }
    if (out == NULL || out_len != 32 || (data_len > 0 && data == NULL)) {
        return YUKI_TLS_ERR_BAD_ARG;
    }
    static const uint8_t empty = 0;
    unsigned int md_len = 0;
    int rc = g_crypto.evp_digest(
        data_len > 0 ? data : &empty,
        data_len,
        out,
        &md_len,
        g_crypto.evp_sha256(),
        NULL
    );
    return (rc == 1 && md_len == 32) ? YUKI_TLS_OK : YUKI_TLS_ERR_CRYPTO_FAIL;
}

static int32_t crypto_raw_public_key(
    int pkey_type,
    const uint8_t *priv,
    size_t priv_len,
    uint8_t *pub_out,
    size_t pub_len
) {
    if (!crypto_ensure_api()) {
        return YUKI_TLS_ERR_UNAVAILABLE;
    }
    if (priv == NULL || priv_len != 32 || pub_out == NULL || pub_len != 32) {
        return YUKI_TLS_ERR_BAD_ARG;
    }
    EVP_PKEY *pkey = g_crypto.evp_pkey_new_raw_private_key(pkey_type, NULL, priv, 32);
    if (pkey == NULL) {
        return YUKI_TLS_ERR_CRYPTO_FAIL;
    }
    size_t out_sz = 32;
    int rc = g_crypto.evp_pkey_get_raw_public_key(pkey, pub_out, &out_sz);
    g_crypto.evp_pkey_free(pkey);
    return (rc == 1 && out_sz == 32) ? YUKI_TLS_OK : YUKI_TLS_ERR_CRYPTO_FAIL;
}

int32_t yuki_tls_crypto_x25519_public(
    const uint8_t *priv,
    size_t priv_len,
    uint8_t *pub_out,
    size_t pub_len
) {
    return crypto_raw_public_key(YUKI_EVP_PKEY_X25519, priv, priv_len, pub_out, pub_len);
}

int32_t yuki_tls_crypto_x25519_shared(
    const uint8_t *priv,
    size_t priv_len,
    const uint8_t *peer_pub,
    size_t peer_pub_len,
    uint8_t *out,
    size_t out_len
) {
    if (!crypto_ensure_api()) {
        return YUKI_TLS_ERR_UNAVAILABLE;
    }
    if (priv == NULL || priv_len != 32 || peer_pub == NULL || peer_pub_len != 32 ||
        out == NULL || out_len != 32) {
        return YUKI_TLS_ERR_BAD_ARG;
    }
    EVP_PKEY *sk = g_crypto.evp_pkey_new_raw_private_key(YUKI_EVP_PKEY_X25519, NULL, priv, 32);
    if (sk == NULL) {
        return YUKI_TLS_ERR_CRYPTO_FAIL;
    }
    EVP_PKEY *pk = g_crypto.evp_pkey_new_raw_public_key(YUKI_EVP_PKEY_X25519, NULL, peer_pub, 32);
    if (pk == NULL) {
        g_crypto.evp_pkey_free(sk);
        return YUKI_TLS_ERR_CRYPTO_FAIL;
    }
    EVP_PKEY_CTX *ctx = g_crypto.evp_pkey_ctx_new(sk, NULL);
    if (ctx == NULL) {
        g_crypto.evp_pkey_free(pk);
        g_crypto.evp_pkey_free(sk);
        return YUKI_TLS_ERR_OOM;
    }
    size_t derived_len = 32;
    int ok = g_crypto.evp_pkey_derive_init(ctx) == 1 &&
        g_crypto.evp_pkey_derive_set_peer(ctx, pk) == 1 &&
        g_crypto.evp_pkey_derive(ctx, out, &derived_len) == 1 &&
        derived_len == 32;
    g_crypto.evp_pkey_ctx_free(ctx);
    g_crypto.evp_pkey_free(pk);
    g_crypto.evp_pkey_free(sk);
    if (!ok) {
        crypto_cleanse(out, 32);
        return YUKI_TLS_ERR_CRYPTO_LOW_ORDER;
    }
    /* RFC 7748 s6.1: constant-time rejection of all-zero shared secret (low-order points). */
    uint8_t acc = 0;
    for (size_t i = 0; i < 32; ++i) {
        acc |= out[i];
    }
    if (acc == 0) {
        crypto_cleanse(out, 32);
        return YUKI_TLS_ERR_CRYPTO_LOW_ORDER;
    }
    return YUKI_TLS_OK;
}

int32_t yuki_tls_crypto_ed25519_public(
    const uint8_t *priv,
    size_t priv_len,
    uint8_t *pub_out,
    size_t pub_len
) {
    return crypto_raw_public_key(YUKI_EVP_PKEY_ED25519, priv, priv_len, pub_out, pub_len);
}

int32_t yuki_tls_crypto_ed25519_sign(
    const uint8_t *priv,
    size_t priv_len,
    const uint8_t *msg,
    size_t msg_len,
    uint8_t *sig_out,
    size_t sig_len
) {
    if (!crypto_ensure_api()) {
        return YUKI_TLS_ERR_UNAVAILABLE;
    }
    if (priv == NULL || priv_len != 32 || sig_out == NULL || sig_len != 64 ||
        (msg_len > 0 && msg == NULL)) {
        return YUKI_TLS_ERR_BAD_ARG;
    }
    EVP_PKEY *pkey = g_crypto.evp_pkey_new_raw_private_key(YUKI_EVP_PKEY_ED25519, NULL, priv, 32);
    if (pkey == NULL) {
        return YUKI_TLS_ERR_CRYPTO_FAIL;
    }
    EVP_MD_CTX *mctx = g_crypto.evp_md_ctx_new();
    if (mctx == NULL) {
        g_crypto.evp_pkey_free(pkey);
        return YUKI_TLS_ERR_OOM;
    }
    static const uint8_t empty = 0;
    size_t out_sz = 64;
    int ok = g_crypto.evp_digest_sign_init(mctx, NULL, NULL, NULL, pkey) == 1 &&
        g_crypto.evp_digest_sign(mctx, sig_out, &out_sz, msg_len > 0 ? msg : &empty, msg_len) == 1 &&
        out_sz == 64;
    g_crypto.evp_md_ctx_free(mctx);
    g_crypto.evp_pkey_free(pkey);
    if (!ok) {
        crypto_cleanse(sig_out, 64);
        return YUKI_TLS_ERR_CRYPTO_FAIL;
    }
    return YUKI_TLS_OK;
}

int32_t yuki_tls_crypto_ed25519_verify(
    const uint8_t *pub,
    size_t pub_len,
    const uint8_t *msg,
    size_t msg_len,
    const uint8_t *sig,
    size_t sig_len
) {
    if (!crypto_ensure_api()) {
        return YUKI_TLS_ERR_UNAVAILABLE;
    }
    if (pub == NULL || pub_len != 32 || sig == NULL || sig_len != 64 ||
        (msg_len > 0 && msg == NULL)) {
        return YUKI_TLS_ERR_BAD_ARG;
    }
    EVP_PKEY *pkey = g_crypto.evp_pkey_new_raw_public_key(YUKI_EVP_PKEY_ED25519, NULL, pub, 32);
    if (pkey == NULL) {
        return 0;
    }
    EVP_MD_CTX *mctx = g_crypto.evp_md_ctx_new();
    if (mctx == NULL) {
        g_crypto.evp_pkey_free(pkey);
        return YUKI_TLS_ERR_OOM;
    }
    static const uint8_t empty = 0;
    int rc = 0;
    if (g_crypto.evp_digest_verify_init(mctx, NULL, NULL, NULL, pkey) == 1) {
        rc = g_crypto.evp_digest_verify(mctx, sig, 64, msg_len > 0 ? msg : &empty, msg_len) == 1 ? 1 : 0;
    }
    g_crypto.evp_md_ctx_free(mctx);
    g_crypto.evp_pkey_free(pkey);
    return rc;
}

int32_t yuki_tls_crypto_hkdf_sha256(
    const uint8_t *salt,
    size_t salt_len,
    const uint8_t *ikm,
    size_t ikm_len,
    const uint8_t *info,
    size_t info_len,
    uint8_t *okm,
    size_t okm_len
) {
    if (!crypto_ensure_api()) {
        return YUKI_TLS_ERR_UNAVAILABLE;
    }
    if (okm == NULL || okm_len == 0 || okm_len > 255U * 32U ||
        salt_len > (size_t)INT_MAX ||
        (salt_len > 0 && salt == NULL) ||
        (ikm_len > 0 && ikm == NULL) ||
        (info_len > 0 && info == NULL)) {
        return YUKI_TLS_ERR_BAD_ARG;
    }
    const EVP_MD *sha256 = g_crypto.evp_sha256();
    static const uint8_t zero_salt[32] = {0};
    static const uint8_t empty = 0;

    uint8_t prk[32];
    unsigned int prk_len = 0;
    if (g_crypto.hmac(
            sha256,
            salt_len > 0 ? salt : zero_salt,
            salt_len > 0 ? (int)salt_len : 32,
            ikm_len > 0 ? ikm : &empty,
            ikm_len,
            prk,
            &prk_len
        ) == NULL || prk_len != 32) {
        crypto_cleanse(prk, sizeof(prk));
        return YUKI_TLS_ERR_CRYPTO_FAIL;
    }

    size_t expand_cap = 32U + info_len + 1U;
    uint8_t *expand_in = (uint8_t *)malloc(expand_cap);
    if (expand_in == NULL) {
        crypto_cleanse(prk, sizeof(prk));
        return YUKI_TLS_ERR_OOM;
    }

    uint8_t t_block[32];
    size_t t_len = 0;
    size_t written = 0;
    uint8_t counter = 1;
    int32_t status = YUKI_TLS_OK;

    while (written < okm_len) {
        size_t pos = 0;
        if (t_len > 0) {
            memcpy(expand_in, t_block, t_len);
            pos += t_len;
        }
        if (info_len > 0) {
            memcpy(expand_in + pos, info, info_len);
            pos += info_len;
        }
        expand_in[pos++] = counter;

        unsigned int out_sz = 0;
        if (g_crypto.hmac(sha256, prk, 32, expand_in, pos, t_block, &out_sz) == NULL ||
            out_sz != 32) {
            status = YUKI_TLS_ERR_CRYPTO_FAIL;
            break;
        }
        t_len = 32;
        size_t take = (okm_len - written) < 32U ? (okm_len - written) : 32U;
        memcpy(okm + written, t_block, take);
        written += take;
        counter++;
    }

    crypto_cleanse(expand_in, expand_cap);
    free(expand_in);
    crypto_cleanse(t_block, sizeof(t_block));
    crypto_cleanse(prk, sizeof(prk));
    if (status != YUKI_TLS_OK) {
        crypto_cleanse(okm, okm_len);
    }
    return status;
}

int32_t yuki_tls_crypto_aes256gcm_seal(
    const uint8_t *key,
    size_t key_len,
    const uint8_t *iv,
    size_t iv_len,
    const uint8_t *aad,
    size_t aad_len,
    const uint8_t *plain,
    size_t plain_len,
    uint8_t *out,
    size_t out_len
) {
    if (!crypto_ensure_api()) {
        return YUKI_TLS_ERR_UNAVAILABLE;
    }
    if (key == NULL || key_len != 32 || iv == NULL || iv_len != 12 ||
        out == NULL || out_len != plain_len + 16U ||
        plain_len > (size_t)INT_MAX || aad_len > (size_t)INT_MAX ||
        (aad_len > 0 && aad == NULL) || (plain_len > 0 && plain == NULL)) {
        return YUKI_TLS_ERR_BAD_ARG;
    }
    EVP_CIPHER_CTX *ctx = g_crypto.evp_cipher_ctx_new();
    if (ctx == NULL) {
        return YUKI_TLS_ERR_OOM;
    }
    int outl = 0;
    int finl = 0;
    int aadl = 0;
    int ok = g_crypto.evp_encrypt_init_ex(ctx, g_crypto.evp_aes_256_gcm(), NULL, NULL, NULL) == 1 &&
        g_crypto.evp_cipher_ctx_ctrl(ctx, YUKI_EVP_CTRL_AEAD_SET_IVLEN, 12, NULL) == 1 &&
        g_crypto.evp_encrypt_init_ex(ctx, NULL, NULL, key, iv) == 1;
    if (ok && aad_len > 0) {
        ok = g_crypto.evp_encrypt_update(ctx, NULL, &aadl, aad, (int)aad_len) == 1;
    }
    if (ok && plain_len > 0) {
        ok = g_crypto.evp_encrypt_update(ctx, out, &outl, plain, (int)plain_len) == 1;
    }
    if (ok) {
        ok = g_crypto.evp_encrypt_final_ex(ctx, out + outl, &finl) == 1 &&
            (size_t)(outl + finl) == plain_len &&
            g_crypto.evp_cipher_ctx_ctrl(ctx, YUKI_EVP_CTRL_AEAD_GET_TAG, 16, out + plain_len) == 1;
    }
    g_crypto.evp_cipher_ctx_free(ctx);
    if (!ok) {
        crypto_cleanse(out, out_len);
        return YUKI_TLS_ERR_CRYPTO_FAIL;
    }
    return YUKI_TLS_OK;
}

int32_t yuki_tls_crypto_aes256gcm_open(
    const uint8_t *key,
    size_t key_len,
    const uint8_t *iv,
    size_t iv_len,
    const uint8_t *aad,
    size_t aad_len,
    const uint8_t *sealed,
    size_t sealed_len,
    uint8_t *plain_out,
    size_t plain_out_len
) {
    if (!crypto_ensure_api()) {
        return YUKI_TLS_ERR_UNAVAILABLE;
    }
    if (key == NULL || key_len != 32 || iv == NULL || iv_len != 12 ||
        sealed == NULL || sealed_len < 16U || plain_out_len != sealed_len - 16U ||
        sealed_len > (size_t)INT_MAX || aad_len > (size_t)INT_MAX ||
        (aad_len > 0 && aad == NULL) || (plain_out_len > 0 && plain_out == NULL)) {
        return YUKI_TLS_ERR_BAD_ARG;
    }
    EVP_CIPHER_CTX *ctx = g_crypto.evp_cipher_ctx_new();
    if (ctx == NULL) {
        return YUKI_TLS_ERR_OOM;
    }
    size_t ct_len = sealed_len - 16U;
    uint8_t tag[16];
    memcpy(tag, sealed + ct_len, 16U);

    int outl = 0;
    int finl = 0;
    int aadl = 0;
    static uint8_t dummy_out = 0;
    uint8_t *dst = plain_out_len > 0 ? plain_out : &dummy_out;

    int ok = g_crypto.evp_decrypt_init_ex(ctx, g_crypto.evp_aes_256_gcm(), NULL, NULL, NULL) == 1 &&
        g_crypto.evp_cipher_ctx_ctrl(ctx, YUKI_EVP_CTRL_AEAD_SET_IVLEN, 12, NULL) == 1 &&
        g_crypto.evp_decrypt_init_ex(ctx, NULL, NULL, key, iv) == 1;
    if (ok && aad_len > 0) {
        ok = g_crypto.evp_decrypt_update(ctx, NULL, &aadl, aad, (int)aad_len) == 1;
    }
    if (ok && ct_len > 0) {
        ok = g_crypto.evp_decrypt_update(ctx, dst, &outl, sealed, (int)ct_len) == 1;
    }
    if (ok) {
        ok = g_crypto.evp_cipher_ctx_ctrl(ctx, YUKI_EVP_CTRL_AEAD_SET_TAG, 16, tag) == 1 &&
            g_crypto.evp_decrypt_final_ex(ctx, dst + outl, &finl) == 1 &&
            (size_t)(outl + finl) == ct_len;
    }
    crypto_cleanse(tag, sizeof(tag));
    g_crypto.evp_cipher_ctx_free(ctx);
    if (!ok) {
        if (plain_out_len > 0) {
            crypto_cleanse(plain_out, plain_out_len);
        }
        return YUKI_TLS_ERR_CRYPTO_AUTH;
    }
    return YUKI_TLS_OK;
}
