/*
 * Minimal POSIX PTY & kernel constant shim for Yuki's native Blood server.
 *
 * Uses pure libc interfaces (`posix_openpt`, `grantpt`, `unlockpt`, `ptsname_r`,
 * `setsid`, `ioctl(TIOCSCTTY/TIOCSWINSZ)`, `poll`, `waitpid`, `kill`, `sysconf`)
 * so `DT_NEEDED` on Linux stays strictly `[libc.so.6]` with no `libutil`.
 */

#define _GNU_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>

#define YUKI_PTY_READ_TIMEOUT (-1)
#define YUKI_PTY_READ_ERROR (-2)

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
 * Spawns `file` with NUL-delimited `args` inside a fresh controlling PTY.
 * `argv_nul` encodes each argument (excluding argv[0]) terminated by '\0'.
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
    char *ccwd = NULL;
    if (cwd_len > 0) {
        ccwd = dup_checked(cwd, cwd_len);
        if (ccwd == NULL) {
            free(cfile);
            return -EINVAL;
        }
    }

    /* Count NUL-terminated arguments in `argv_nul`. */
    size_t argc = 1;
    if (argv_len > 0) {
        if (argv_nul == NULL || argv_nul[argv_len - 1] != '\0') {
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
            free(cfile);
            free(ccwd);
            return -ENOMEM;
        }
        memcpy(arg_copy, argv_nul, argv_len);
    }

    char **argv = (char **)malloc((argc + 1) * sizeof(char *));
    if (argv == NULL) {
        free(arg_copy);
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

    int master = posix_openpt(O_RDWR | O_NOCTTY);
    if (master < 0) {
        int err = errno;
        free(argv);
        free(arg_copy);
        free(cfile);
        free(ccwd);
        return -err;
    }
    if (set_cloexec(master) < 0 || grantpt(master) < 0 || unlockpt(master) < 0) {
        int err = errno;
        close(master);
        free(argv);
        free(arg_copy);
        free(cfile);
        free(ccwd);
        return -err;
    }

    char slave_name[256];
#if defined(__APPLE__)
    const char *pts = ptsname(master);
    if (pts == NULL || strlen(pts) >= sizeof(slave_name)) {
        close(master);
        free(argv);
        free(arg_copy);
        free(cfile);
        free(ccwd);
        return -EIO;
    }
    memcpy(slave_name, pts, strlen(pts) + 1);
#else
    if (ptsname_r(master, slave_name, sizeof(slave_name)) != 0) {
        int err = errno;
        close(master);
        free(argv);
        free(arg_copy);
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
    if (pipe(err_pipe) < 0 || set_cloexec(err_pipe[0]) < 0 || set_cloexec(err_pipe[1]) < 0) {
        int err = errno;
        if (err_pipe[0] >= 0) close(err_pipe[0]);
        if (err_pipe[1] >= 0) close(err_pipe[1]);
        close(master);
        free(argv);
        free(arg_copy);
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
        free(argv);
        free(arg_copy);
        free(cfile);
        free(ccwd);
        return -err;
    }

    if (pid == 0) {
        close(master);
        close(err_pipe[0]);

        if (setsid() < 0) {
            write_child_errno(err_pipe[1], errno);
            _exit(127);
        }

        int slave = open(slave_name, O_RDWR);
        if (slave < 0) {
            write_child_errno(err_pipe[1], errno);
            _exit(127);
        }
        if (ioctl(slave, TIOCSCTTY, 0) < 0) {
            write_child_errno(err_pipe[1], errno);
            _exit(127);
        }
        (void)ioctl(slave, TIOCSWINSZ, &ws);

        if (dup2(slave, STDIN_FILENO) < 0 ||
            dup2(slave, STDOUT_FILENO) < 0 ||
            dup2(slave, STDERR_FILENO) < 0) {
            write_child_errno(err_pipe[1], errno);
            _exit(127);
        }
        if (slave > STDERR_FILENO) {
            close(slave);
        }

        signal(SIGPIPE, SIG_DFL);
        signal(SIGINT, SIG_DFL);
        signal(SIGTERM, SIG_DFL);
        signal(SIGHUP, SIG_DFL);
        signal(SIGQUIT, SIG_DFL);

        if (getenv("TERM") == NULL) {
            (void)setenv("TERM", "xterm-256color", 0);
        }
        if (ccwd != NULL && chdir(ccwd) < 0) {
            write_child_errno(err_pipe[1], errno);
            _exit(127);
        }

        execvp(cfile, argv);
        write_child_errno(err_pipe[1], errno);
        _exit(127);
    }

    close(err_pipe[1]);
    free(argv);
    free(arg_copy);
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

int32_t yuki_pty_write(int32_t master_fd, const uint8_t *data, size_t len) {
    if (master_fd < 0 || (len > 0 && data == NULL)) {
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

int32_t yuki_pty_kill_group(int32_t pid, int32_t sig) {
    if (pid <= 1) {
        return -EINVAL;
    }
    if (kill(-(pid_t)pid, sig) == 0) {
        return 0;
    }
    if (errno == ESRCH) {
        if (kill((pid_t)pid, sig) == 0 || errno == ESRCH) {
            return 0;
        }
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
