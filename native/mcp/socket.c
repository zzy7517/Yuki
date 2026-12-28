// POSIX ABI for the Blood event loop. All buffers belong to the caller.
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stddef.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

int shim_connect(const char *path, size_t len) {
    struct sockaddr_un addr = {.sun_family = AF_UNIX};
    if (!len || len >= sizeof(addr.sun_path)) return -1;
    memcpy(addr.sun_path, path, len);
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) return -1;
    if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) ||
        fcntl(fd, F_SETFL, O_NONBLOCK) ||
        fcntl(STDOUT_FILENO, F_SETFL, fcntl(STDOUT_FILENO, F_GETFL) | O_NONBLOCK)) {
        close(fd);
        return -1;
    }
    signal(SIGPIPE, SIG_IGN);
    return fd;
}

// Read stdin and socket independently. A full pipe must not block reverse traffic.
int shim_poll(int fd, int want) {
    struct pollfd fds[] = {
        {want & 1 ? 0 : -1, POLLIN, 0},
        {want & 6 ? fd : -1, (want & 2 ? POLLIN : 0) | (want & 4 ? POLLOUT : 0), 0},
        {want & 8 ? 1 : -1, POLLOUT, 0}
    };
    int n;
    do n = poll(fds, 3, -1); while (n < 0 && errno == EINTR);
    if (n < 0) return -1;
    short end = POLLERR | POLLHUP | POLLNVAL;
    return want & ((fds[0].revents ? 1 : 0) |
                   (fds[1].revents & (POLLIN | end) ? 2 : 0) |
                   (fds[1].revents & (POLLOUT | end) ? 4 : 0) |
                   (fds[2].revents ? 8 : 0));
}

long shim_read(int fd, void *data, size_t size) {
    ssize_t n;
    do n = read(fd, data, size); while (n < 0 && errno == EINTR);
    return n < 0 && errno == EAGAIN ? -2 : n;
}

long shim_write(int fd, const void *data, size_t size) {
    ssize_t n;
    do n = write(fd, data, size); while (n < 0 && errno == EINTR);
    return n < 0 && errno == EAGAIN ? 0 : n;
}

void shim_end(int fd) { shutdown(fd, SHUT_WR); }
