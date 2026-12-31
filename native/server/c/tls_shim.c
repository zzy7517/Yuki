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
    char last_err[256];
} yuki_tls_conn_t;

static pthread_once_t g_tls_init_once = PTHREAD_ONCE_INIT;
static tls_api_t g_tls;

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
    const SSL_METHOD *method = g_tls.tls_client_method();
    if (method == NULL) {
        free(cca);
        free(chost);
        return YUKI_TLS_ERR_CONFIG;
    }
    SSL_CTX *ctx = g_tls.ssl_ctx_new(method);
    if (ctx == NULL) {
        free(cca);
        free(chost);
        return YUKI_TLS_ERR_OOM;
    }

    /* Enforce TLS >= 1.2 unconditionally. */
    if (g_tls.ssl_ctx_ctrl(ctx, YUKI_SSL_CTRL_SET_MIN_PROTO_VERSION, YUKI_TLS1_2_VERSION, NULL) != 1L) {
        g_tls.ssl_ctx_free(ctx);
        free(cca);
        free(chost);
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
    free(cca);
    if (ca_ok != 1) {
        g_tls.ssl_ctx_free(ctx);
        free(chost);
        return YUKI_TLS_ERR_CA_LOAD;
    }

    SSL *ssl = g_tls.ssl_new(ctx);
    if (ssl == NULL) {
        g_tls.ssl_ctx_free(ctx);
        free(chost);
        return YUKI_TLS_ERR_OOM;
    }

    if (g_tls.ssl_set_fd(ssl, (int)fd) != 1) {
        g_tls.ssl_free(ssl);
        g_tls.ssl_ctx_free(ctx);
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
        g_tls.ssl_ctx_free(ctx);
        return YUKI_TLS_ERR_CONFIG;
    }

    yuki_tls_conn_t *conn = (yuki_tls_conn_t *)calloc(1, sizeof(yuki_tls_conn_t));
    if (conn == NULL) {
        g_tls.ssl_free(ssl);
        g_tls.ssl_ctx_free(ctx);
        return YUKI_TLS_ERR_OOM;
    }
    conn->ctx = ctx;
    conn->ssl = ssl;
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
    if (tls_ensure_api() && conn->ctx != NULL) {
        g_tls.ssl_ctx_free(conn->ctx);
        conn->ctx = NULL;
    }
    free(conn);
    return YUKI_TLS_OK;
}
