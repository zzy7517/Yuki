#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <pty.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

// forkpty sets the controlling terminal and size before the program can run.
// Keep the post-fork exec path entirely outside the Blood runtime.
int yuki_spawn(const char *words, size_t size, int cols, int rows, int *master) {
    if (!size || words[size - 1] || fcntl(3, F_SETFD, FD_CLOEXEC) < 0)
        return -1;
    char **argv = calloc(size + 1, sizeof(*argv));
    if (!argv) return -1;
    size_t argc = 0;
    for (size_t i = 0; i < size; i += strlen(words + i) + 1)
        argv[argc++] = (char *)words + i;

    struct winsize ws = {.ws_col = cols, .ws_row = rows};
    prctl(PR_SET_CHILD_SUBREAPER, 1);
    pid_t pid = forkpty(master, NULL, NULL, &ws);
    if (pid == 0) {
        signal(SIGPIPE, SIG_DFL);
        const char *cwd = getenv("PTY_CWD");
        if (!cwd || !*cwd || chdir(cwd) == 0) {
            char **dst = environ;
            for (char **src = environ; *src; ++src)
                if (strncmp(*src, "PTY_", 4)) *dst++ = *src;
            *dst = NULL;
            execvp(argv[0], argv);
        }
        dprintf(2, "could not start %s: %s\n", argv[0], strerror(errno));
        _exit(127);
    }
    free(argv);
    if (pid > 0) {
        signal(SIGPIPE, SIG_IGN);
        fcntl(*master, F_SETFL, O_NONBLOCK);
        fcntl(1, F_SETFL, O_NONBLOCK);
    }
    return pid;
}

void yuki_resize(int fd, int cols, int rows) {
    struct winsize ws = {.ws_col = cols, .ws_row = rows};
    ioctl(fd, TIOCSWINSZ, &ws);
}

static int result(ssize_t n) {
    return n < 0 && (errno == EAGAIN || errno == EINTR) ? -2 : (int)n;
}

int yuki_read(int fd, void *buf, size_t size) {
    return result(read(fd, buf, size));
}

int yuki_write(int fd, const void *buf, size_t size) {
    return result(write(fd, buf, size));
}

// Reserve the session leader's PID until the last session sweep.
int yuki_exited(int pid) {
    siginfo_t info = {0};
    return waitid(P_PID, pid, &info, WEXITED | WNOHANG | WNOWAIT) == 0 && info.si_pid == pid;
}

int yuki_signal_member(int pid, int sid, int sig) {
    if (getsid(pid) != sid) return 0;
#if defined(SYS_pidfd_open) && defined(SYS_pidfd_send_signal)
    int fd = syscall(SYS_pidfd_open, pid, 0);
    if (fd >= 0) {
        int sent = getsid(pid) == sid && syscall(SYS_pidfd_send_signal, fd, sig, NULL, 0) == 0;
        close(fd);
        return sent;
    }
#endif
    return getsid(pid) == sid && kill(pid, sig) == 0;
}

int yuki_reap(int pid, int flags) {
    int status;
    int done;
    do { done = waitpid(pid, &status, flags); } while (done < 0 && errno == EINTR);
    if (done <= 0) return done == 0 ? -2 : -1;
    return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
}
