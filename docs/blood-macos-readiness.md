# Blood Native Server — macOS Apple Silicon (`darwin/arm64`) Readiness Audit

This document records the proactive macOS Apple Silicon (`darwin/arm64`) portability audit across `native/server/c/*.c`, `native/server/*.blood`, and `scripts/native.mjs`, distinguishing **verified fixes** from **checks that still require real macOS Apple Silicon hardware**.

## Fixes Applied

### 1. `native/server/c/sqlite_shim.c`

- **Executable symlink resolution (`build_sibling_lib_path`):** On `__APPLE__`, `_NSGetExecutablePath()` returns the raw `execve` path (which may be relative or a symlink) and fails when the path exceeds `PATH_MAX` (`1024` on macOS). Updated to retry with a dynamically allocated buffer when `_NSGetExecutablePath()` returns non-zero and canonicalize via `realpath()` before resolving the sibling `libsqlite3.dylib`.
- **macOS `dlopen` fallback chain (`init_sqlite_api_impl`):** Preserves strict `RTLD_LAZY | RTLD_LOCAL` loading and 20-symbol validation (`dlclose` on partial symbols) in priority order:
  1. `YUKI_SQLITE_LIB` (strictly fail-closed; never falls back)
  2. Bundled sibling `libsqlite3.dylib` beside the resolved `yuki-server` binary
  3. `/usr/lib/libsqlite3.dylib` (macOS dyld shared cache)
  4. `/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib` (Apple Silicon Homebrew)
  5. `/usr/local/opt/sqlite/lib/libsqlite3.dylib` (Intel Homebrew)
  6. `libsqlite3.dylib` (dyld search path)

### 2. `native/server/c/pty_shim.c`

- **Feature macros & headers:** Defines `_DARWIN_C_SOURCE` on `__APPLE__` (instead of `_GNU_SOURCE`), and gates `#include <sys/syscall.h>` and `CLOSE_RANGE_CLOEXEC` strictly to `#if defined(__linux__)` so macOS never pulls in deprecated `<sys/syscall.h>`.
- **Dynamic-library-safe environment access (`get_environ`):** Uses `<crt_externs.h>` (`*_NSGetEnviron()`) on `__APPLE__` instead of `extern char **environ`, preventing `Undefined symbol: _environ` linker errors if linked into a dylib or test bundle.
- **FD hygiene cap (`max_fd_fallback`):** Fixed clamping so high `sysconf(_SC_OPEN_MAX)` values (`> 65536`, common under macOS/container `ulimit -n`) clamp to `65536` instead of dropping to `4096`. On macOS (no `SYS_close_range`), the forked child uses an async-signal-safe `close(fd)` loop for `fd >= 3` while keeping `err_pipe[1]` (`FD_CLOEXEC`) open until `execve`.
- **Parent signal mask hygiene in forked child:** Resets the inherited signal mask via async-signal-safe `sigemptyset` + `sigprocmask(SIG_SETMASK, &empty_mask, NULL)` before resetting dispositions to `SIG_DFL`. Without this, PTY shells spawned by processes holding `std.sys.Signals.open([.Hup, .Term, .Int])` inherit blocked `SIGINT`/`SIGTERM`/`SIGHUP`.
- **POSIX `ptsname_r` & `waitid` hardening:** Handles POSIX.1-2024 direct error returns from `ptsname_r` on non-Apple targets (macOS keeps `ioctl(master, TIOCPTYGNAME, slave_name)` into a zeroed 256-byte buffer, avoiding availability-guard warnings); guards `pid <= 0` and uses `memset` + `(pid_t)` cast in `yuki_pty_exit_ready`.

### 3. `native/server/` Blood Portability Guards

- **Real host CPU architecture (`broker_rpc.blood`, `remote_daemon.blood`):** Replaced hardcoded `"arch": "x64"` in both local broker and remote daemon `hello` payloads with `broker_arch_str()` backed by `std.os.host_cpu()` (`"x64"` / `"arm64"`).
- **macOS PTY teardown (`pty_monitor.blood`):** Previously, `PtySession.cancel_and_close()` relied exclusively on `/proc/<pid>/stat` (`starttime_ticks > 0`), so on macOS (where `/proc` is absent and `child_starttime == 0`) it skipped all signals and leaked live PTY children. Linux retains 100% unchanged `/proc`-verified signaling (Postmortem 141 + 146); non-Linux POSIX now signals ONLY the kernel-pinned process group `-child_pid` via `yuki_pty_kill_group` (no single-PID fallback) while `!wait_done` (before `waitpid` can release the PID for reuse).
- **`SIGPIPE` protection (`broker_server.blood`, `pty_serve.blood`):** Added `std.sys.Process.ignore_sigpipe()` on startup (matching `remote_daemon.blood`) because macOS lacks `MSG_NOSIGNAL`; a peer disconnecting mid-write or a closed Host stdout pipe now surfaces cleanly as `EPIPE` instead of terminating the broker or leaking PTY children.
- **UDS `sun_path` limit guard (`unix_socket.blood`, `broker_server.blood`, `remote_daemon.blood`):** Explicitly rejects socket paths exceeding `std.os.UNIX_PATH_MAX` (`103` bytes on macOS vs `107` on Linux) before writing PID files or calling `bind`.
- **Explicit platform guards (`broker_resources.blood`, `remote_daemon.blood`):**
  - `broker_resources` fails closed with an explicit `sysmon.platform` error on non-Linux hosts; `broker_rpc.blood` and `remote_daemon.blood` already omit `machine.resources` from `hello.capabilities` on macOS so Host uses its macOS sampler.
  - `remote_daemon.blood` now gates `pty.*` dispatch with `std.os.target() is .Linux` to match its advertised `hello.capabilities`.
- **Cross-platform Blood tests (`ssh_pty_tests.blood`):** Replaced Linux-only `/proc/$$/fd/$raw` check in the FD-hygiene test with a POSIX-portable redirection check (`( : <&$raw ) 2>/dev/null`), gated Linux-`/proc`-only sysmon tests cleanly on `std.os.target() is .Linux`, and added a regression test covering parent signal-mask unblocking, `broker_arch_str()`, and `UNIX_PATH_MAX`.

### 4. `scripts/native.mjs` & `native/server/package.blood`

- **`BLOOD_CPU` default for `darwin/arm64` (`scripts/native.mjs`):** Native `server:*` commands now default `BLOOD_CPU` to `"apple-m1"` on `darwin/arm64` (respecting any explicit `process.env.BLOOD_CPU` override) and `"generic"` on Linux/other platforms, while keeping Wasm (`build`/`test`) strictly `"generic"` so an exported host `BLOOD_CPU` cannot break `wasm32`.
- **Clean-checkout `server:test` binary env (`scripts/native.mjs`):** Passes `YUKI_BLOOD_SERVER_BIN: bin` alongside `YUKI_TEST_SERVER_BIN: bin` so `blood-host-launcher-n7.test.ts` finds the freshly built temporary `yuki-server` binary even when `native/server/dist/yuki-server` has not been built yet.
- **Link flags (`native/server/package.blood`):** Verified Linux-only flags (`libs: ["dl"]`, `ld_flags: ["-pthread"]`) are already isolated under `linux: Link { ... }` and never passed on macOS (`dlopen` and `pthread` live in `libSystem`).

## Verified on This Linux x64 Host

- Strict Clang pedantic syntax checks (`-O2 -Wall -Wextra -Wpedantic -Werror -fsyntax-only`) on both Linux and simulated `__APPLE__` branches of `sqlite_shim.c` and `pty_shim.c`.
- `node scripts/native.mjs server:check` (`0 lint`, `0 dead`).
- `node scripts/native.mjs server:build` + ELF `DT_NEEDED` check (`[libc.so.6]` only).
- `node scripts/native.mjs server:test` with `YUKI_SQLITE_LIB=/tmp/yuki-sqlite-3.50.2/libsqlite3.so.0`.
- `dprint check` and `node scripts/lint-changed.mjs --base c6270b12`.

## Still Requires Real macOS Apple Silicon (`darwin/arm64`) Verification

None of the following could be executed on this Linux x64 host and MUST be run on a real Apple Silicon Mac (macOS 15+, Blood `0.0.28`, Apple Clang / Xcode CLT) before claiming full macOS parity:

1. **Native compile & link (`node scripts/native.mjs server:build`):**
   - Confirm `package.blood` C flags (`-O2 -Wall -Wextra -Werror`) compile `sqlite_shim.c` and `pty_shim.c` cleanly under Apple Clang with real macOS SDK headers (`<mach-o/dyld.h>`, `<crt_externs.h>`, `TIOCPTYGNAME`, `waitid`).
   - Run `otool -L native/server/dist/yuki-server` to verify Mach-O dynamic dependencies stay minimal (`/usr/lib/libSystem.B.dylib` only, no hardcoded Homebrew `libsqlite3.dylib` link-time dependency).
2. **SQLite dynamic loading & version floor (`yuki-server probe sqlite`, `yuki-server db-check`):**
   - Verify `dlopen("/usr/lib/libsqlite3.dylib", RTLD_LAZY | RTLD_LOCAL)` loads from the dyld shared cache and check `sqlite3_libversion()` satisfies the `>= 3.38.0` floor (or test bundled sibling `libsqlite3.dylib` via a symlinked binary path).
3. **AF_UNIX socket staging & `sun_path` length (`yuki-server probe unix`):**
   - Confirm `std.sys.Unix.listen_with_mode` sets `0600` (`st.mode & 0777 == 384`) and `std.sys.Unix.peer` UID enforcement passes on XNU.
   - Confirm temp paths under `/var/folders/...` (already ~49 chars on macOS) stay below the 103-byte `sun_path` limit (including `listen_with_mode`'s staging directory) across all `broker` and `remote-daemon` tests.
4. **Native PTY & signal delivery (`blood test`, `yuki-server pty-serve`):**
   - Confirm `posix_openpt` + `TIOCPTYGNAME` + `TIOCSCTTY` + `TIOCSWINSZ` + Ctrl-C (`SIGINT`) + `cancel_and_close()` reap cleanly under real XNU PTY and `kqueue` `EVFILT_SIGNAL` semantics.
   - Note: macOS lacks `/proc`, so post-leader-exit orphan grandchild tracking (`trap '' HUP`) and native `machine.resources` remain Linux-only; Host retains its macOS resource sampler and `@lydell/node-pty` default until native macOS PTY verification is complete.
5. **Full `node scripts/native.mjs server:test` on macOS:**
   - Run the complete Blood unit test suite plus Host Vitest integration tests (`apps/host/test/blood-*`) on Apple Silicon to verify `kqueue` half-close/EOF handling and end-to-end broker/daemon/host flows.
