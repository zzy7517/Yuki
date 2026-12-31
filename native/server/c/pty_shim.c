/*
 * Minimal POSIX PTY & kernel constant shim for Yuki's native Blood server.
 *
 * Uses pure libc interfaces (`posix_openpt`, `grantpt`, `unlockpt`, `ptsname_r`,
 * `setsid`, `ioctl(TIOCSCTTY/TIOCSWINSZ)`, `poll`, `waitpid`, `kill`, `sysconf`,
 * `execve`, `SYS_close_range`) so `DT_NEEDED` on Linux stays strictly `[libc.so.6]`
 * with no `libutil`, and the `fork()` child executes ONLY async-signal-safe syscalls.
 */

#if defined(__APPLE__)
#ifndef _DARWIN_C_SOURCE
#define _DARWIN_C_SOURCE
#endif
#elif !defined(_GNU_SOURCE)
#define _GNU_SOURCE
#endif

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#if defined(__linux__)
#include <sys/syscall.h>
#include <sys/vfs.h>
#endif
#include <sys/types.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>

#if defined(__APPLE__)
#include <crt_externs.h>
#include <libproc.h>
#include <mach/mach_host.h>
#include <mach/mach_init.h>
#include <mach/mach_port.h>
#include <mach/mach_time.h>
#include <mach/vm_map.h>
#include <sys/proc_info.h>
#include <sys/resource.h>
#include <sys/sysctl.h>
static char **get_environ(void) {
    char ***ep = _NSGetEnviron();
    return ep != NULL ? *ep : NULL;
}
#else
extern char **environ;
static char **get_environ(void) {
    return environ;
}
#endif

#define YUKI_PTY_READ_TIMEOUT (-1)
#define YUKI_PTY_READ_ERROR (-2)

#if defined(__linux__) && !defined(CLOSE_RANGE_CLOEXEC)
#define CLOSE_RANGE_CLOEXEC (1U << 2)
#endif

static int set_cloexec(int fd) {
    int flags = fcntl(fd, F_GETFD);
    if (flags < 0) {
        return -1;
    }
    return fcntl(fd, F_SETFD, flags | FD_CLOEXEC);
}

static char *dup_checked(const uint8_t *ptr, size_t len) {
    if (len > 0 && ptr == NULL) {
        return NULL;
    }
    if (len > 0 && memchr(ptr, '\0', len) != NULL) {
        return NULL;
    }
    char *out = (char *)malloc(len + 1);
    if (out == NULL) {
        return NULL;
    }
    if (len > 0) {
        memcpy(out, ptr, len);
    }
    out[len] = '\0';
    return out;
}

static void write_child_errno(int fd, int err) {
    int code = err != 0 ? err : EIO;
    ssize_t unused = write(fd, &code, sizeof(code));
    (void)unused;
}

/*
 * Resolves `file` against `PATH` (preferring `path_override` when explicit envp
 * was supplied) in the parent BEFORE `fork()` so the child can call
 * async-signal-safe `execve` without touching heap or `getenv`.
 */
static char *resolve_exec_path(const char *file, const char *path_override, int *err_out) {
    *err_out = 0;
    if (strchr(file, '/') != NULL) {
        char *copy = strdup(file);
        if (copy == NULL) {
            *err_out = ENOMEM;
        }
        return copy;
    }

    const char *path_env = (path_override != NULL && path_override[0] != '\0')
        ? path_override
        : getenv("PATH");
    if (path_env == NULL || path_env[0] == '\0') {
        path_env = "/usr/bin:/bin";
    }

    size_t flen = strlen(file);
    const char *p = path_env;
    int last_err = ENOENT;
    while (1) {
        const char *colon = strchr(p, ':');
        size_t dlen = colon != NULL ? (size_t)(colon - p) : strlen(p);
        const char *dir = dlen == 0 ? "." : p;
        size_t eff_dlen = dlen == 0 ? 1 : dlen;

        char *cand = (char *)malloc(eff_dlen + 1 + flen + 1);
        if (cand == NULL) {
            *err_out = ENOMEM;
            return NULL;
        }
        memcpy(cand, dir, eff_dlen);
        cand[eff_dlen] = '/';
        memcpy(cand + eff_dlen + 1, file, flen + 1);

        if (access(cand, X_OK) == 0) {
            return cand;
        }
        if (errno == EACCES) {
            last_err = EACCES;
        }
        free(cand);

        if (colon == NULL) {
            break;
        }
        p = colon + 1;
    }

    *err_out = last_err;
    return NULL;
}

/*
 * Prepares child `envp` BEFORE `fork()`, ensuring `TERM=xterm-256color` is set if
 * absent without calling `getenv`/`setenv` inside the forked child.
 * Sets `*owns_out = 1` if the returned array must be `free()`d by the caller.
 */
static char **prepare_child_env(int *owns_out, int *err_out) {
    *owns_out = 0;
    *err_out = 0;
    char **base = get_environ();
    size_t count = 0;
    if (base != NULL) {
        for (; base[count] != NULL; ++count) {
            if (strncmp(base[count], "TERM=", 5) == 0) {
                return base;
            }
        }
    }

    char **copy = (char **)malloc((count + 2) * sizeof(char *));
    if (copy == NULL) {
        *err_out = ENOMEM;
        return NULL;
    }
    for (size_t i = 0; i < count; ++i) {
        copy[i] = base[i];
    }
    static char default_term[] = "TERM=xterm-256color";
    copy[count] = default_term;
    copy[count + 1] = NULL;
    *owns_out = 1;
    return copy;
}

static int open_pty_master_cloexec(void) {
#if defined(O_CLOEXEC) && !defined(__APPLE__)
    int fd = posix_openpt(O_RDWR | O_NOCTTY | O_CLOEXEC);
    if (fd >= 0) {
        return fd;
    }
    if (errno != EINVAL) {
        return -1;
    }
#endif
    int fd2 = posix_openpt(O_RDWR | O_NOCTTY);
    if (fd2 < 0) {
        return -1;
    }
    if (set_cloexec(fd2) < 0) {
        int err = errno;
        close(fd2);
        errno = err;
        return -1;
    }
    return fd2;
}

static int open_err_pipe_cloexec(int fds[2]) {
#if defined(__linux__)
    return pipe2(fds, O_CLOEXEC);
#else
    if (pipe(fds) < 0) {
        return -1;
    }
    if (set_cloexec(fds[0]) < 0 || set_cloexec(fds[1]) < 0) {
        int err = errno;
        close(fds[0]);
        close(fds[1]);
        errno = err;
        return -1;
    }
    return 0;
#endif
}

/*
 * Async-signal-safe FD hygiene in the `fork()` child: ensures NO inherited FD >= 3
 * leaks past `execve` while keeping `keep_err_fd` open until `execve` succeeds.
 */
static void close_inherited_fds_async_safe(int keep_err_fd, int max_fd_fallback) {
#if defined(__linux__) && defined(SYS_close_range)
    if (syscall(SYS_close_range, 3U, ~0U, CLOSE_RANGE_CLOEXEC) == 0) {
        /*
         * CLOSE_RANGE_CLOEXEC marks every FD >= 3 (including `keep_err_fd`)
         * close-on-exec atomically in the kernel without touching userspace heap.
         */
        return;
    }
#endif
    for (int fd = 3; fd < max_fd_fallback; ++fd) {
        if (fd != keep_err_fd) {
            (void)close(fd);
        }
    }
}

/*
 * Prepares child `envp` BEFORE `fork()`, either from an explicit NUL-delimited
 * `envp_nul` buffer (when `envp_nul != NULL && envp_len > 0`) or by inheriting
 * the parent's `environ` (backward-compatible default when NULL/empty).
 * Ensures `TERM=xterm-256color` is set if absent without calling `getenv`/`setenv`
 * inside the forked child.
 */
static char **prepare_child_env_from(
    const uint8_t *envp_nul,
    size_t envp_len,
    char **env_buf_out,
    const char **path_out,
    int *owns_out,
    int *err_out
) {
    *env_buf_out = NULL;
    *path_out = NULL;
    *owns_out = 0;
    *err_out = 0;

    if (envp_nul == NULL || envp_len == 0) {
        return prepare_child_env(owns_out, err_out);
    }
    if (envp_nul[envp_len - 1] != '\0') {
        *err_out = EINVAL;
        return NULL;
    }

    size_t count = 0;
    for (size_t i = 0; i < envp_len; ++i) {
        if (envp_nul[i] == '\0') {
            count += 1;
        }
    }

    char *buf = (char *)malloc(envp_len);
    if (buf == NULL) {
        *err_out = ENOMEM;
        return NULL;
    }
    memcpy(buf, envp_nul, envp_len);

    char **envp = (char **)malloc((count + 2) * sizeof(char *));
    if (envp == NULL) {
        free(buf);
        *err_out = ENOMEM;
        return NULL;
    }

    size_t slot = 0;
    size_t start = 0;
    int has_term = 0;
    for (size_t i = 0; i < envp_len; ++i) {
        if (buf[i] == '\0') {
            char *entry = buf + start;
            char *eq = strchr(entry, '=');
            if (entry[0] == '\0' || eq == NULL || eq == entry) {
                free(envp);
                free(buf);
                *err_out = EINVAL;
                return NULL;
            }
            if (strncmp(entry, "TERM=", 5) == 0) {
                has_term = 1;
            }
            if (strncmp(entry, "PATH=", 5) == 0) {
                *path_out = entry + 5;
            }
            envp[slot++] = entry;
            start = i + 1;
        }
    }
    if (!has_term) {
        static char default_term_explicit[] = "TERM=xterm-256color";
        envp[slot++] = default_term_explicit;
    }
    envp[slot] = NULL;
    *env_buf_out = buf;
    *owns_out = 1;
    return envp;
}

/*
 * Spawns `file` with NUL-delimited `args` and optional NUL-delimited `envp_nul`
 * inside a fresh controlling PTY.
 * `argv_nul` encodes each argument (excluding argv[0]) terminated by '\0'.
 * `envp_nul` encodes each `KEY=VALUE` entry terminated by '\0'; when NULL or
 * `envp_len == 0`, inherits parent `environ` (backward-compatible default).
 * Child runs in its own session (`setsid`) and process group (`pgid == pid`).
 * Returns 0 on success, or negative errno on failure.
 */
int32_t yuki_pty_spawn(
    const uint8_t *file,
    size_t file_len,
    const uint8_t *argv_nul,
    size_t argv_len,
    const uint8_t *cwd,
    size_t cwd_len,
    const uint8_t *envp_nul,
    size_t envp_len,
    uint16_t cols,
    uint16_t rows,
    int32_t *out_master_fd,
    int32_t *out_pid
) {
    if (out_master_fd == NULL || out_pid == NULL || file_len == 0 || cols == 0 || rows == 0) {
        return -EINVAL;
    }
    *out_master_fd = -1;
    *out_pid = 0;

    char *cfile = dup_checked(file, file_len);
    if (cfile == NULL) {
        return -EINVAL;
    }

    char *env_copy = NULL;
    const char *path_override = NULL;
    int owns_env = 0;
    int env_err = 0;
    char **child_envp = prepare_child_env_from(
        envp_nul,
        envp_len,
        &env_copy,
        &path_override,
        &owns_env,
        &env_err
    );
    if (child_envp == NULL && env_err != 0) {
        free(cfile);
        return -env_err;
    }

    int resolve_err = 0;
    char *exec_path = resolve_exec_path(cfile, path_override, &resolve_err);
    if (exec_path == NULL) {
        if (owns_env) free(child_envp);
        free(env_copy);
        free(cfile);
        return -(resolve_err != 0 ? resolve_err : ENOENT);
    }

    char *ccwd = NULL;
    if (cwd_len > 0) {
        ccwd = dup_checked(cwd, cwd_len);
        if (ccwd == NULL) {
            if (owns_env) free(child_envp);
            free(env_copy);
            free(exec_path);
            free(cfile);
            return -EINVAL;
        }
    }

    /* Count NUL-terminated arguments in `argv_nul`. */
    size_t argc = 1;
    if (argv_len > 0) {
        if (argv_nul == NULL || argv_nul[argv_len - 1] != '\0') {
            if (owns_env) free(child_envp);
            free(env_copy);
            free(exec_path);
            free(cfile);
            free(ccwd);
            return -EINVAL;
        }
        for (size_t i = 0; i < argv_len; ++i) {
            if (argv_nul[i] == '\0') {
                argc += 1;
            }
        }
    }

    char *arg_copy = NULL;
    if (argv_len > 0) {
        arg_copy = (char *)malloc(argv_len);
        if (arg_copy == NULL) {
            if (owns_env) free(child_envp);
            free(env_copy);
            free(exec_path);
            free(cfile);
            free(ccwd);
            return -ENOMEM;
        }
        memcpy(arg_copy, argv_nul, argv_len);
    }

    char **argv = (char **)malloc((argc + 1) * sizeof(char *));
    if (argv == NULL) {
        if (owns_env) free(child_envp);
        free(env_copy);
        free(arg_copy);
        free(exec_path);
        free(cfile);
        free(ccwd);
        return -ENOMEM;
    }
    argv[0] = cfile;
    size_t slot = 1;
    if (argv_len > 0) {
        size_t start = 0;
        for (size_t i = 0; i < argv_len; ++i) {
            if (arg_copy[i] == '\0') {
                argv[slot++] = arg_copy + start;
                start = i + 1;
            }
        }
    }
    argv[slot] = NULL;

    /* Compute bounded fallback FD upper limit BEFORE `fork()`. */
    long open_max = sysconf(_SC_OPEN_MAX);
    int max_fd_fallback = 4096;
    if (open_max > 0) {
        max_fd_fallback = (open_max > 65536) ? 65536 : (int)open_max;
    }

    int master = open_pty_master_cloexec();
    if (master < 0) {
        int err = errno;
        if (owns_env) free(child_envp);
        free(env_copy);
        free(argv);
        free(arg_copy);
        free(exec_path);
        free(cfile);
        free(ccwd);
        return -err;
    }
    if (grantpt(master) < 0 || unlockpt(master) < 0) {
        int err = errno;
        close(master);
        if (owns_env) free(child_envp);
        free(env_copy);
        free(argv);
        free(arg_copy);
        free(exec_path);
        free(cfile);
        free(ccwd);
        return -err;
    }

    char slave_name[256];
    memset(slave_name, 0, sizeof(slave_name));
#if defined(__APPLE__)
    if (ioctl(master, TIOCPTYGNAME, slave_name) < 0 || slave_name[0] == '\0') {
        int err = errno != 0 ? errno : EIO;
        close(master);
        if (owns_env) free(child_envp);
        free(env_copy);
        free(argv);
        free(arg_copy);
        free(exec_path);
        free(cfile);
        free(ccwd);
        return -err;
    }
#else
    int pt_rc = ptsname_r(master, slave_name, sizeof(slave_name));
    if (pt_rc != 0) {
        int err = pt_rc > 0 ? pt_rc : (errno != 0 ? errno : EIO);
        close(master);
        if (owns_env) free(child_envp);
        free(env_copy);
        free(argv);
        free(arg_copy);
        free(exec_path);
        free(cfile);
        free(ccwd);
        return -err;
    }
#endif

    struct winsize ws;
    memset(&ws, 0, sizeof(ws));
    ws.ws_col = cols;
    ws.ws_row = rows;
    (void)ioctl(master, TIOCSWINSZ, &ws);

    int err_pipe[2] = { -1, -1 };
    if (open_err_pipe_cloexec(err_pipe) < 0) {
        int err = errno;
        close(master);
        if (owns_env) free(child_envp);
        free(env_copy);
        free(argv);
        free(arg_copy);
        free(exec_path);
        free(cfile);
        free(ccwd);
        return -err;
    }

    pid_t pid = fork();
    if (pid < 0) {
        int err = errno;
        close(err_pipe[0]);
        close(err_pipe[1]);
        close(master);
        if (owns_env) free(child_envp);
        free(env_copy);
        free(argv);
        free(arg_copy);
        free(exec_path);
        free(cfile);
        free(ccwd);
        return -err;
    }

    if (pid == 0) {
        /* Async-signal-safe zone ONLY: no malloc, no getenv/setenv, no stdio. */
        int err_wr = err_pipe[1];
        if (err_wr <= STDERR_FILENO) {
            int moved = fcntl(err_wr, F_DUPFD_CLOEXEC, 3);
            if (moved >= 0) {
                (void)close(err_wr);
                err_wr = moved;
            }
        }
        (void)close(master);
        (void)close(err_pipe[0]);

        if (setsid() < 0) {
            write_child_errno(err_wr, errno);
            _exit(127);
        }

        int slave = open(slave_name, O_RDWR);
        if (slave < 0) {
            write_child_errno(err_wr, errno);
            _exit(127);
        }
        if (ioctl(slave, TIOCSCTTY, 0) < 0) {
            write_child_errno(err_wr, errno);
            _exit(127);
        }
        (void)ioctl(slave, TIOCSWINSZ, &ws);

        if (dup2(slave, STDIN_FILENO) < 0 ||
            dup2(slave, STDOUT_FILENO) < 0 ||
            dup2(slave, STDERR_FILENO) < 0) {
            write_child_errno(err_wr, errno);
            _exit(127);
        }
        if (slave > STDERR_FILENO) {
            (void)close(slave);
        }

        close_inherited_fds_async_safe(err_wr, max_fd_fallback);

        sigset_t empty_mask;
        sigemptyset(&empty_mask);
        (void)sigprocmask(SIG_SETMASK, &empty_mask, NULL);

        signal(SIGPIPE, SIG_DFL);
        signal(SIGINT, SIG_DFL);
        signal(SIGTERM, SIG_DFL);
        signal(SIGHUP, SIG_DFL);
        signal(SIGQUIT, SIG_DFL);

        if (ccwd != NULL && chdir(ccwd) < 0) {
            write_child_errno(err_wr, errno);
            _exit(127);
        }

        execve(exec_path, argv, child_envp);
        write_child_errno(err_wr, errno);
        _exit(127);
    }

    close(err_pipe[1]);
    if (owns_env) free(child_envp);
    free(env_copy);
    free(argv);
    free(arg_copy);
    free(exec_path);
    free(cfile);
    free(ccwd);

    int child_err = 0;
    size_t got = 0;
    while (got < sizeof(child_err)) {
        ssize_t r = read(err_pipe[0], ((uint8_t *)&child_err) + got, sizeof(child_err) - got);
        if (r == 0) {
            break;
        }
        if (r < 0) {
            if (errno == EINTR) continue;
            child_err = errno;
            break;
        }
        got += (size_t)r;
    }
    close(err_pipe[0]);

    if (got > 0 && child_err != 0) {
        int st = 0;
        while (waitpid(pid, &st, 0) < 0 && errno == EINTR) {}
        close(master);
        return -child_err;
    }

    int mflags = fcntl(master, F_GETFL);
    if (mflags >= 0) {
        (void)fcntl(master, F_SETFL, mflags | O_NONBLOCK);
    }

    *out_master_fd = (int32_t)master;
    *out_pid = (int32_t)pid;
    return 0;
}

int32_t yuki_pty_resize(int32_t master_fd, uint16_t cols, uint16_t rows) {
    if (master_fd < 0 || cols == 0 || rows == 0) {
        return -EINVAL;
    }
    struct winsize ws;
    memset(&ws, 0, sizeof(ws));
    ws.ws_col = cols;
    ws.ws_row = rows;
    if (ioctl(master_fd, TIOCSWINSZ, &ws) < 0) {
        return -errno;
    }
    return 0;
}

int32_t yuki_pty_read(int32_t master_fd, uint8_t *buf, size_t cap, int32_t timeout_ms) {
    if (master_fd < 0 || (cap > 0 && buf == NULL)) {
        return YUKI_PTY_READ_ERROR;
    }
    if (cap == 0) {
        return 0;
    }
    if (timeout_ms >= 0) {
        struct pollfd pfd;
        pfd.fd = master_fd;
        pfd.events = POLLIN;
        pfd.revents = 0;
        int rc;
        do {
            rc = poll(&pfd, 1, timeout_ms);
        } while (rc < 0 && errno == EINTR);
        if (rc == 0) {
            return YUKI_PTY_READ_TIMEOUT;
        }
        if (rc < 0) {
            return YUKI_PTY_READ_ERROR;
        }
        if ((pfd.revents & POLLIN) == 0 && (pfd.revents & (POLLHUP | POLLERR | POLLNVAL)) != 0) {
            return 0;
        }
    }

    ssize_t n;
    do {
        n = read(master_fd, buf, cap);
    } while (n < 0 && errno == EINTR);

    if (n > 0) {
        return (int32_t)n;
    }
    if (n == 0) {
        return 0;
    }
    if (errno == EAGAIN || errno == EWOULDBLOCK) {
        return YUKI_PTY_READ_TIMEOUT;
    }
    if (errno == EIO) {
        /* Linux PTY master returns EIO once all slave descriptors are closed. */
        return 0;
    }
    return YUKI_PTY_READ_ERROR;
}

int32_t yuki_pty_try_write(int32_t master_fd, const uint8_t *data, size_t len) {
    if (master_fd < 0 || (len > 0 && data == NULL) || len > (size_t)INT32_MAX) {
        return -EINVAL;
    }
    if (len == 0) {
        return 0;
    }
    ssize_t n;
    do {
        n = write(master_fd, data, len);
    } while (n < 0 && errno == EINTR);
    if (n > 0) {
        return (int32_t)n;
    }
    if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
        return 0;
    }
    return n < 0 ? -errno : -EIO;
}

int32_t yuki_pty_write(int32_t master_fd, const uint8_t *data, size_t len) {
    if (master_fd < 0 || (len > 0 && data == NULL) || len > (size_t)INT32_MAX) {
        return -EINVAL;
    }
    size_t sent = 0;
    while (sent < len) {
        ssize_t n = write(master_fd, data + sent, len - sent);
        if (n > 0) {
            sent += (size_t)n;
            continue;
        }
        if (n < 0 && errno == EINTR) {
            continue;
        }
        if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
            struct pollfd pfd;
            pfd.fd = master_fd;
            pfd.events = POLLOUT;
            pfd.revents = 0;
            int rc;
            do {
                rc = poll(&pfd, 1, 5000);
            } while (rc < 0 && errno == EINTR);
            if (rc <= 0) {
                return rc == 0 ? -ETIMEDOUT : -errno;
            }
            continue;
        }
        return n < 0 ? -errno : -EIO;
    }
    return (int32_t)sent;
}

/* Keep the child's PID pinned until its session members have been recorded. */
int32_t yuki_pty_exit_ready(int32_t pid) {
    if (pid <= 0) {
        return 0;
    }
    siginfo_t info;
    memset(&info, 0, sizeof(info));
    int rc;
    do {
        rc = waitid(P_PID, (id_t)pid, &info, WEXITED | WNOHANG | WNOWAIT);
    } while (rc < 0 && errno == EINTR);
    return rc == 0 && info.si_pid == (pid_t)pid;
}

/*
 * Non-blocking wait on `pid`.
 * Returns: 0 = still running, 1 = exited (out_code / out_sig populated), -1 = ECHILD/error.
 */
int32_t yuki_pty_try_wait(int32_t pid, int32_t *out_code, int32_t *out_sig) {
    if (pid <= 0 || out_code == NULL || out_sig == NULL) {
        return -1;
    }
    *out_code = 0;
    *out_sig = 0;
    int status = 0;
    pid_t rc;
    do {
        rc = waitpid((pid_t)pid, &status, WNOHANG);
    } while (rc < 0 && errno == EINTR);
    if (rc == 0) {
        return 0;
    }
    if (rc < 0) {
        return -1;
    }
    if (WIFEXITED(status)) {
        *out_code = (int32_t)WEXITSTATUS(status);
        *out_sig = 0;
    } else if (WIFSIGNALED(status)) {
        *out_code = 0;
        *out_sig = (int32_t)WTERMSIG(status);
    }
    return 1;
}

/*
 * Signals ONLY the POSIX process group `-pid`.
 * Never falls back to single-PID `kill(pid, sig)` on ESRCH, so a dissolved or
 * non-existent process group can never hit an unrelated recycled process.
 */
int32_t yuki_pty_kill_group(int32_t pid, int32_t sig) {
    if (pid <= 1) {
        return -EINVAL;
    }
    if (kill(-(pid_t)pid, sig) == 0) {
        return 0;
    }
    return -errno;
}

int32_t yuki_pty_close_fd(int32_t fd) {
    if (fd < 0) {
        return 0;
    }
    return close(fd) == 0 ? 0 : -errno;
}

int32_t yuki_pty_sys_info(uint64_t *out_clk_tck, uint64_t *out_page_size) {
    if (out_clk_tck == NULL || out_page_size == NULL) {
        return -EINVAL;
    }
    long tck = sysconf(_SC_CLK_TCK);
    long ps = sysconf(_SC_PAGESIZE);
    *out_clk_tck = tck > 0 ? (uint64_t)tck : 100ULL;
    *out_page_size = ps > 0 ? (uint64_t)ps : 4096ULL;
    return 0;
}

/*
 * Native macOS sysmon helpers backed strictly by `libSystem.B.dylib`
 * (`proc_listallpids`, `proc_pidinfo(PROC_PIDTBSDINFO / PROC_PIDTASKINFO)`,
 * `host_processor_info`, `host_statistics64`, `sysctl(HW_MEMSIZE)`).
 * On Linux, `/proc` is read directly in Blood and these return `-ENOSYS`
 * so `DT_NEEDED` stays strictly `[libc.so.6]`.
 */
int32_t yuki_pty_sysmon_proc_stat(uint32_t pid, uint64_t *out_fields) {
    if (pid == 0 || out_fields == NULL) {
        return -EINVAL;
    }
#if defined(__APPLE__)
    struct proc_bsdinfo bsd;
    memset(&bsd, 0, sizeof(bsd));
    int bsd_rc = proc_pidinfo((int)pid, PROC_PIDTBSDINFO, 0, &bsd, (int)sizeof(bsd));
    if (bsd_rc < (int)sizeof(bsd)) {
        return errno != 0 ? -errno : -ENOENT;
    }

    uint64_t start_us =
        (uint64_t)bsd.pbi_start_tvsec * 1000000ULL + (uint64_t)bsd.pbi_start_tvusec;
    if (start_us == 0) {
        start_us = 1ULL;
    }

    pid_t sid = getsid((pid_t)pid);
    uint64_t sid_u64 = sid > 0 ? (uint64_t)sid : 0ULL;

    uint64_t cpu_micros = 0;
    uint64_t cpu_ticks = 0;
    uint64_t mem_bytes = 0;
    uint64_t mem_is_footprint = 0;

    struct proc_taskinfo ti;
    memset(&ti, 0, sizeof(ti));
    int ti_rc = proc_pidinfo((int)pid, PROC_PIDTASKINFO, 0, &ti, (int)sizeof(ti));
    if (ti_rc >= (int)sizeof(ti)) {
        mem_bytes = (uint64_t)ti.pti_resident_size;
        mach_timebase_info_data_t tb;
        memset(&tb, 0, sizeof(tb));
        if (mach_timebase_info(&tb) == KERN_SUCCESS && tb.denom > 0) {
            __uint128_t raw_ticks =
                (__uint128_t)ti.pti_total_user + (__uint128_t)ti.pti_total_system;
            __uint128_t ns = (raw_ticks * (__uint128_t)tb.numer) / (__uint128_t)tb.denom;
            cpu_micros = (uint64_t)(ns / 1000U);
            cpu_ticks = cpu_micros / 10000ULL;
        }
    }

    struct rusage_info_v2 ri;
    memset(&ri, 0, sizeof(ri));
    if (proc_pid_rusage((int)pid, RUSAGE_INFO_V2, (rusage_info_t *)&ri) == 0 && ri.ri_phys_footprint > 0) {
        mem_bytes = (uint64_t)ri.ri_phys_footprint;
        mem_is_footprint = 1ULL;
    }

    out_fields[0] = start_us;
    out_fields[1] = (uint64_t)bsd.pbi_ppid;
    out_fields[2] = (uint64_t)bsd.pbi_pgid;
    out_fields[3] = sid_u64;
    out_fields[4] = cpu_ticks;
    out_fields[5] = cpu_micros;
    out_fields[6] = mem_bytes;
    out_fields[7] = mem_is_footprint;
    return 0;
#else
    (void)pid;
    (void)out_fields;
    return -ENOSYS;
#endif
}

int32_t yuki_pty_sysmon_list_pids(uint32_t *out_pids, size_t cap) {
#if defined(__APPLE__)
    int est = proc_listallpids(NULL, 0);
    if (est <= 0) {
        return est == 0 ? 0 : (errno != 0 ? -errno : -EIO);
    }
    if (cap == 0) {
        return (int32_t)est;
    }
    if (out_pids == NULL) {
        return -EINVAL;
    }
    size_t use_cap = cap > 131072U ? 131072U : cap;
    pid_t *tmp = (pid_t *)malloc(use_cap * sizeof(pid_t));
    if (tmp == NULL) {
        return -ENOMEM;
    }
    int got = proc_listallpids(tmp, (int)(use_cap * sizeof(pid_t)));
    if (got < 0) {
        int err = errno != 0 ? errno : EIO;
        free(tmp);
        return -err;
    }
    size_t limit = (size_t)got < use_cap ? (size_t)got : use_cap;
    size_t written = 0;
    for (size_t i = 0; i < limit; ++i) {
        if (tmp[i] > 0) {
            out_pids[written++] = (uint32_t)tmp[i];
        }
    }
    free(tmp);
    return (int32_t)written;
#else
    (void)out_pids;
    (void)cap;
    return -ENOSYS;
#endif
}

int32_t yuki_pty_sysmon_machine(uint64_t *out_fields) {
    if (out_fields == NULL) {
        return -EINVAL;
    }
#if defined(__APPLE__)
    mach_port_t host = mach_host_self();
    natural_t num_cpus = 0;
    processor_info_array_t cpu_info = NULL;
    mach_msg_type_number_t num_cpu_info = 0;
    kern_return_t kr = host_processor_info(
        host,
        PROCESSOR_CPU_LOAD_INFO,
        &num_cpus,
        &cpu_info,
        &num_cpu_info
    );
    if (kr != KERN_SUCCESS || cpu_info == NULL || num_cpus == 0) {
        (void)mach_port_deallocate(mach_task_self(), host);
        return -EIO;
    }

    uint64_t busy = 0;
    uint64_t total = 0;
    processor_cpu_load_info_t load = (processor_cpu_load_info_t)cpu_info;
    for (natural_t i = 0; i < num_cpus; ++i) {
        uint64_t u = (uint64_t)load[i].cpu_ticks[CPU_STATE_USER];
        uint64_t s = (uint64_t)load[i].cpu_ticks[CPU_STATE_SYSTEM];
        uint64_t n = (uint64_t)load[i].cpu_ticks[CPU_STATE_NICE];
        uint64_t id = (uint64_t)load[i].cpu_ticks[CPU_STATE_IDLE];
        busy += u + s + n;
        total += u + s + n + id;
    }
    (void)vm_deallocate(
        mach_task_self(),
        (vm_address_t)cpu_info,
        (vm_size_t)num_cpu_info * sizeof(integer_t)
    );

    uint64_t mem_total = 0;
    size_t mem_sz = sizeof(mem_total);
    int mib[2] = { CTL_HW, HW_MEMSIZE };
    if (sysctl(mib, 2, &mem_total, &mem_sz, NULL, 0) != 0 || mem_total == 0) {
        (void)mach_port_deallocate(mach_task_self(), host);
        return errno != 0 ? -errno : -EIO;
    }

    vm_statistics64_data_t vm_stat;
    memset(&vm_stat, 0, sizeof(vm_stat));
    mach_msg_type_number_t vm_count = HOST_VM_INFO64_COUNT;
    kr = host_statistics64(host, HOST_VM_INFO64, (host_info64_t)&vm_stat, &vm_count);
    vm_size_t page_size = 0;
    if (host_page_size(host, &page_size) != KERN_SUCCESS || page_size == 0) {
        long ps = sysconf(_SC_PAGESIZE);
        page_size = ps > 0 ? (vm_size_t)ps : 4096U;
    }
    (void)mach_port_deallocate(mach_task_self(), host);
    if (kr != KERN_SUCCESS) {
        return -EIO;
    }

    uint64_t ext = (uint64_t)vm_stat.external_page_count;
    uint64_t inact = (uint64_t)vm_stat.inactive_count;
    uint64_t reclaim_cached = ext < inact ? ext : inact;
    uint64_t avail_pages =
        (uint64_t)vm_stat.free_count +
        (uint64_t)vm_stat.speculative_count +
        (uint64_t)vm_stat.purgeable_count +
        reclaim_cached;
    uint64_t mem_avail = avail_pages * (uint64_t)page_size;
    if (mem_avail > mem_total) {
        mem_avail = mem_total;
    }

    uint64_t pressure = UINT64_MAX;
    int raw_pressure = 0;
    size_t p_sz = sizeof(raw_pressure);
    if (sysctlbyname("kern.memorystatus_vm_pressure_level", &raw_pressure, &p_sz, NULL, 0) == 0) {
        if (raw_pressure >= 4) {
            pressure = 2ULL;
        } else if (raw_pressure >= 2) {
            pressure = 1ULL;
        } else if (raw_pressure == 1) {
            pressure = 0ULL;
        }
    }

    out_fields[0] = busy;
    out_fields[1] = total;
    out_fields[2] = (uint64_t)num_cpus;
    out_fields[3] = mem_total;
    out_fields[4] = mem_avail;
    out_fields[5] = pressure;
    return 0;
#else
    (void)out_fields;
    return -ENOSYS;
#endif
}

/*
 * POSIX `statvfs` disk space probe (pure libc on Linux & macOS).
 * Populates total volume bytes and unprivileged-available (`f_bavail`) free bytes.
 */
int32_t yuki_pty_statvfs(
    const uint8_t *path,
    size_t path_len,
    uint64_t *out_total_bytes,
    uint64_t *out_free_bytes
) {
    if (path == NULL || path_len == 0 || out_total_bytes == NULL || out_free_bytes == NULL) {
        return -EINVAL;
    }
    char *cpath = dup_checked(path, path_len);
    if (cpath == NULL) {
        return -EINVAL;
    }
    struct statvfs st;
    memset(&st, 0, sizeof(st));
    int rc = statvfs(cpath, &st);
    int err = errno;
    free(cpath);
    if (rc != 0) {
        return err != 0 ? -err : -EIO;
    }
    uint64_t unit = st.f_frsize > 0 ? (uint64_t)st.f_frsize : (uint64_t)st.f_bsize;
    if (unit == 0 || st.f_blocks == 0) {
        return -EIO;
    }
    uint64_t total = (uint64_t)st.f_blocks * unit;
    uint64_t avail = (uint64_t)st.f_bavail * unit;
    if (avail > total) {
        avail = total;
    }
    *out_total_bytes = total;
    *out_free_bytes = avail;
    return 0;
}

/* 1-minute system load average via POSIX/BSD `getloadavg` (libc.so.6 / libSystem). */
int32_t yuki_pty_loadavg_1m(double *out_load1m) {
    if (out_load1m == NULL) {
        return -EINVAL;
    }
    double avg[1] = { 0.0 };
    if (getloadavg(avg, 1) < 1) {
        return -EIO;
    }
    *out_load1m = avg[0];
    return 0;
}

/* Returns parent PID (`getppid`) for orphan-bridge watchdog checks. */
int32_t yuki_pty_getppid(void) {
    return (int32_t)getppid();
}

/* Sets or clears `O_NONBLOCK` on an arbitrary FD (e.g. stdout pipe in `--stdio-bridge`). */
int32_t yuki_pty_set_nonblocking(int32_t fd, int32_t nonblocking) {
    if (fd < 0) {
        return -EBADF;
    }
    int flags = fcntl(fd, F_GETFL);
    if (flags < 0) {
        return -errno;
    }
    int next = nonblocking ? (flags | O_NONBLOCK) : (flags & ~O_NONBLOCK);
    if (fcntl(fd, F_SETFL, next) < 0) {
        return -errno;
    }
    return 0;
}

/*
 * Non-blocking AF_UNIX connect with bounded `timeout_ms`.
 * Returns 0 and sets `*out_fd` (non-blocking + CLOEXEC) on success, or negative
 * errno (`-ENOENT`, `-ECONNREFUSED`, `-ETIMEDOUT`, etc.) on failure.
 */
int32_t yuki_pty_unix_connect_nb(
    const uint8_t *path,
    size_t path_len,
    int32_t timeout_ms,
    int32_t *out_fd
) {
    if (path == NULL || path_len == 0 || out_fd == NULL) {
        return -EINVAL;
    }
    *out_fd = -1;
    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    if (path_len >= sizeof(addr.sun_path)) {
        return -ENAMETOOLONG;
    }
    if (memchr(path, '\0', path_len) != NULL) {
        return -EINVAL;
    }
    addr.sun_family = AF_UNIX;
    memcpy(addr.sun_path, path, path_len);
    addr.sun_path[path_len] = '\0';

#if defined(SOCK_NONBLOCK) && defined(SOCK_CLOEXEC)
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
    if (fd < 0) {
        return -errno;
    }
#else
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) {
        return -errno;
    }
    if (set_cloexec(fd) < 0) {
        int err = errno;
        close(fd);
        return -err;
    }
    int fl = fcntl(fd, F_GETFL);
    if (fl < 0 || fcntl(fd, F_SETFL, fl | O_NONBLOCK) < 0) {
        int err = errno;
        close(fd);
        return -err;
    }
#endif

    int rc = connect(fd, (const struct sockaddr *)&addr, (socklen_t)sizeof(addr));
    if (rc == 0) {
        *out_fd = (int32_t)fd;
        return 0;
    }
    int err = errno;
    if (err != EINPROGRESS && err != EAGAIN) {
        close(fd);
        return -err;
    }

    int wait_ms = timeout_ms < 0 ? 0 : timeout_ms;
    struct pollfd pfd;
    pfd.fd = fd;
    pfd.events = POLLOUT;
    pfd.revents = 0;
    int prc;
    do {
        prc = poll(&pfd, 1, wait_ms);
    } while (prc < 0 && errno == EINTR);
    if (prc == 0) {
        close(fd);
        return -ETIMEDOUT;
    }
    if (prc < 0) {
        int perr = errno;
        close(fd);
        return -perr;
    }
    int so_err = 0;
    socklen_t so_len = (socklen_t)sizeof(so_err);
    if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &so_err, &so_len) < 0) {
        int gerr = errno;
        close(fd);
        return -gerr;
    }
    if (so_err != 0) {
        close(fd);
        return -so_err;
    }
    *out_fd = (int32_t)fd;
    return 0;
}

/*
 * Cross-platform filesystem & process metadata probes for LayerFS v2 (`layerfs_cli.blood`).
 * Uses pure libc syscalls (`lstat`, `stat`, `opendir`/`readdir`, `statfs`, `access`, `getuid`)
 * and normalizes broken FUSE mount errnos (`EIO` / `ENOTCONN`) to `-1001` across Linux & macOS.
 */
static int32_t yuki_pty_norm_fs_errno(int err) {
    if (err == EIO || err == ENOTCONN) {
        return -1001;
    }
    if (err == ENOENT) {
        return -2;
    }
    if (err == ENOTDIR) {
        return -20;
    }
    if (err == EACCES) {
        return -13;
    }
    return err > 0 ? -(int32_t)err : -1;
}

static int32_t yuki_pty_stat_common(
    const uint8_t *path,
    size_t path_len,
    int follow_links,
    int64_t *out_fields
) {
    if (path == NULL || path_len == 0 || out_fields == NULL) {
        return -EINVAL;
    }
    char *cpath = dup_checked(path, path_len);
    if (cpath == NULL) {
        return -EINVAL;
    }
    struct stat st;
    memset(&st, 0, sizeof(st));
    int rc = follow_links ? stat(cpath, &st) : lstat(cpath, &st);
    int err = errno;
    free(cpath);
    if (rc != 0) {
        return yuki_pty_norm_fs_errno(err);
    }
    int64_t kind = 4;
    if (S_ISREG(st.st_mode)) {
        kind = 1;
    } else if (S_ISDIR(st.st_mode)) {
        kind = 2;
    } else if (S_ISLNK(st.st_mode)) {
        kind = 3;
    }
    out_fields[0] = kind;
    out_fields[1] = (int64_t)(st.st_mode & 07777);
    out_fields[2] = (int64_t)st.st_uid;
    out_fields[3] = (int64_t)st.st_nlink;
    out_fields[4] = (int64_t)st.st_size;
    out_fields[5] = (int64_t)st.st_blocks;
    out_fields[6] = (int64_t)st.st_dev;
    out_fields[7] = (int64_t)st.st_ino;
    return 0;
}

int32_t yuki_pty_lstat_meta(
    const uint8_t *path,
    size_t path_len,
    int64_t *out_fields
) {
    return yuki_pty_stat_common(path, path_len, 0, out_fields);
}

int32_t yuki_pty_stat_meta(
    const uint8_t *path,
    size_t path_len,
    int64_t *out_fields
) {
    return yuki_pty_stat_common(path, path_len, 1, out_fields);
}

int32_t yuki_pty_probe_dir_entries(
    const uint8_t *path,
    size_t path_len
) {
    if (path == NULL || path_len == 0) {
        return -EINVAL;
    }
    char *cpath = dup_checked(path, path_len);
    if (cpath == NULL) {
        return -EINVAL;
    }
    DIR *dp = opendir(cpath);
    int open_err = errno;
    free(cpath);
    if (dp == NULL) {
        return yuki_pty_norm_fs_errno(open_err);
    }
    int32_t result = 0;
    for (;;) {
        errno = 0;
        struct dirent *de = readdir(dp);
        if (de == NULL) {
            if (errno != 0) {
                result = yuki_pty_norm_fs_errno(errno);
            }
            break;
        }
        if (strcmp(de->d_name, ".") == 0 || strcmp(de->d_name, "..") == 0) {
            continue;
        }
        result = 1;
        break;
    }
    closedir(dp);
    return result;
}

int32_t yuki_pty_statfs_type(
    const uint8_t *path,
    size_t path_len,
    uint64_t *out_ftype
) {
    if (path == NULL || path_len == 0 || out_ftype == NULL) {
        return -EINVAL;
    }
    *out_ftype = 0ULL;
#if defined(__linux__)
    char *cpath = dup_checked(path, path_len);
    if (cpath == NULL) {
        return -EINVAL;
    }
    struct statfs st;
    memset(&st, 0, sizeof(st));
    int rc = statfs(cpath, &st);
    int err = errno;
    free(cpath);
    if (rc != 0) {
        return yuki_pty_norm_fs_errno(err);
    }
    *out_ftype = (uint64_t)st.f_type & 0xFFFFFFFFULL;
    return 0;
#else
    (void)path;
    (void)path_len;
    return -38;
#endif
}

int32_t yuki_pty_access(
    const uint8_t *path,
    size_t path_len,
    int32_t mask
) {
    if (path == NULL || path_len == 0) {
        return -EINVAL;
    }
    char *cpath = dup_checked(path, path_len);
    if (cpath == NULL) {
        return -EINVAL;
    }
    int mode = 0;
    if ((mask & 1) != 0) {
        mode |= R_OK;
    }
    if ((mask & 2) != 0) {
        mode |= W_OK;
    }
    if ((mask & 4) != 0) {
        mode |= X_OK;
    }
    if (mode == 0) {
        mode = F_OK;
    }
    int rc = access(cpath, mode);
    int err = errno;
    free(cpath);
    if (rc != 0) {
        return yuki_pty_norm_fs_errno(err);
    }
    return 0;
}

int32_t yuki_pty_getuid(void) {
    return (int32_t)getuid();
}

int32_t yuki_pty_host_arch(void) {
#if defined(__x86_64__) || defined(_M_X64)
    return 1;
#elif defined(__aarch64__) || defined(__arm64__)
    return 2;
#else
    return 0;
#endif
}
