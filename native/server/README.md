# `native/server` — Yuki Native Blood Server

The standalone Blood Host (`yuki-server host`) is the default Host runtime. The [native executable](main.blood) exposes these subcommands alongside its probes:

- `host` runs the standalone Blood Host (HTTP/WS, SQLite, sessions, tasks, schedules, SSH, artifacts, memory, library, relay).
- `remote-daemon` (including `--stdio-bridge`) runs on SSH targets with zero Node.js dependency.
- `broker --root <private-dir>` serves the local Broker protocol.
- `acp-run` handles ACP driver requests over stdio.
- `pty-serve` runs an interactive terminal on POSIX.
- `memory-serve` refreshes visibility against a read-only Host database before serving memory queries.
- `db-check` exercises [SQLite handover](../../docs/blood-n7-sqlite-acceptance.md) in isolated directories.

Run `node scripts/native.mjs server:test` from the repository root to test a freshly built executable on POSIX. Without a binary, ordinary Vitest runs skip the cases that launch it.

This package is isolated from the zero-import Wasm packages (`native/{core,frame,transport}`) and never introduces host imports into any Wasm artifact.

## Module Layout

| File                 | Responsibility                                                                                                                                                                                                                                                                                                                                                                                                                           |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `package.blood`      | Standalone native package manifest (`name: "yuki_server"`, `entry: "yuki_server.main"`, `toolchain: "0.0.28"`, FFI symbol allowlist `["yuki_sqlite_*"]`, C shim build config).                                                                                                                                                                                                                                                           |
| `c/sqlite_shim.c`    | Minimal zero-header POSIX `dlopen`/`dlsym` SQLite 3 C ABI shim (`yuki_sqlite_*`).                                                                                                                                                                                                                                                                                                                                                        |
| `error.blood`        | Typed `ServerError` domain shared across storage, IPC, framing, timers, and subprocess supervision.                                                                                                                                                                                                                                                                                                                                      |
| `frame.blood`        | Yuki 13-byte big-endian wire frame codec (`HEADER = 13`, `MAX_FRAME = 4 MiB`, `WIRE_MAX_RETAINED_BYTES = 5,242,893`, matching `native/frame/frame.blood` and `packages/remote-protocol/src/frames.mjs`) + bounded LF/CRLF line-delimited codec.                                                                                                                                                                                          |
| `sqlite.blood`       | Safe `linear` `SqliteDb` and `SqliteStmt` wrappers over `SqliteFfi`: WAL, `busy_timeout`, `foreign_keys = ON`, `synchronous = NORMAL`, `errdefer`-backed atomic transactions (`with_transaction`), single-statement `prepare` (`pzTail` enforced), and explicit SQL `NULL` (`bind_null`, `column_is_null`, `column_*_opt`).                                                                                                              |
| `unix_socket.blood`  | Local `AF_UNIX` server (`linear` `BoundUnixServer`/`UnixShutdown`, `std.sys.Unix.listen_with_mode` with atomic `0600` permissions + `stat` verification + enforced `peer.uid() == current_euid()` rejection), non-blocking `std.sys.Poll` (epoll/kqueue) concurrent loop draining readable data before half-close hangup, binary/line framing with frame-size & retained-buffer caps, waker-driven graceful shutdown, and socket unlink. |
| `runtime.blood`      | Structured concurrency (`std.tasks.PoolTasks`, `scope`, `fork`, `with_timeout`, `CancelSource`) and OS `std.sys.Poll` + `std.sys.TimerHeap` (`wait_timers`, timer cancellation, deadline enforcement).                                                                                                                                                                                                                                   |
| `subprocess.blood`   | Bidirectional `stdin`/`stdout`/`stderr` subprocess supervisor (`std.sys.spawn_io`, `own_group: true`, scoped `SIGPIPE` guard), bounded stderr accumulator (`BoundedStderr`), and process-group abort/kill with orphan-free reaping verification (`Process.kill(pid, 0)` -> `ESRCH`).                                                                                                                                                     |
| `probe.blood`        | End-to-end N0 capability probes (`run_sqlite_probe`, `run_unix_socket_probe`), all running exclusively inside temporary directories (never touching `~/.yuki`).                                                                                                                                                                                                                                                                          |
| `main.blood`         | Native executable CLI (`version`, `probe [all\|sqlite\|unix\|async\|subprocess] [--dir <tmp>]`, `help`).                                                                                                                                                                                                                                                                                                                                 |
| `server_tests.blood` | Automated `blood test` suite covering codecs, SQLite persistence/rollback/upgrade failure, AF_UNIX `0600` concurrent framing/unlink, async tasks/timers/poll, and subprocess pipes/stderr cap/reaping.                                                                                                                                                                                                                                   |

The poll loop reads one chunk per client before flushing replies. Cleanup compares the current path identity with the one recorded after binding. Use a private directory and serialize listener handoff because the filesystem check and removal are separate calls. See [Postmortem 133](../../postmortem/133-native-socket-owner.md).

## Commands

Requires Blood `0.0.28` and Clang (`BLOOD_CC`) on `PATH` (all commands set `BLOOD_OFFLINE=1` and `BLOOD_CPU=generic`):

```bash
# Check + strict lint + dead-code check
node scripts/native.mjs server:check

# Check + lint + Blood tests. On POSIX also build a temporary server and run the Host integration tests.
node scripts/native.mjs server:test

# Build release native executable (default: native/server/dist/yuki-server)
node scripts/native.mjs server:build [output-path]

# Build release binary into a temp dir and execute live N0 capability probes
node scripts/native.mjs server:probe [all|sqlite|unix|async|subprocess]
```

Existing Wasm commands (`node scripts/native.mjs build` and `node scripts/native.mjs test`) are unchanged.

## SQLite FFI & Linking Design Decision

**Choice:** Zero-header C ABI shim (`c/sqlite_shim.c`) loading the platform SQLite shared library dynamically via POSIX `dlopen`/`dlsym`, exposed to Blood through a narrow `shareable extern service SqliteFfi` (`yuki_sqlite_*`).

- **Linux x64:** loads `libsqlite3.so.0` (fallback `libsqlite3.so`) via `dlopen(..., RTLD_LAZY | RTLD_LOCAL)`.
- **macOS Apple Silicon:** loads `/usr/lib/libsqlite3.dylib` (fallback `libsqlite3.dylib`) from the system dyld shared cache.
- **Why this approach over direct `-lsqlite3`:**
  1. **No `-dev`/`-devel` build requirement:** Linux hosts (including EL9 / RHEL 9 and minimal Debian/Ubuntu images) ship `/usr/lib64/libsqlite3.so.0` without `/usr/lib64/libsqlite3.so` or `/usr/include/sqlite3.h`. Direct `-lsqlite3` fails to link on such hosts.
  2. **Zero `std.Unsafe` in Blood:** C handles `SQLITE_TRANSIENT` (`(void(*)(void*))-1`) when binding text slices, NUL-terminates checked `[u8]` slices (rejecting embedded NULs), and copies error/column text into bounded Blood buffers.
  3. **Clean N7 upgrade path:** If N7 distribution chooses a vendored `sqlite3.c` amalgamation for identical SQLite/FTS5 versions across Linux distros, only `c/sqlite_shim.c` changes; Blood callers (`sqlite.blood` and all domain stores) stay untouched.
  4. **Minimal `DT_NEEDED`:** `yuki-server` does not hard-depend on `libsqlite3.so.0` at ELF load time, so non-DB subcommands (`version`, `help`, lightweight remote relay/probes) start even if SQLite is absent.

## N0 Verification & Distribution Audit (Linux x64)

Measured on:

- **Baseline commit:** `cdd21c5315b018264ba52d2526715f40462159b8` (`origin/blood-migration-guide`, including sync `d626e135` / PR #459 `ce8eb4f5`)
- **Host:** Linux x86_64 (`5.14.0-687.45.1.el9_8.x86_64`, GNU libc 2.34)
- **Toolchain (historical N0 baseline; active toolchain is now `0.0.28`):** `blood 0.0.25 (store vintage #e480e909)`, `clang 21.1.8`, `node v24.22.3`, `BLOOD_OFFLINE=1`, `BLOOD_CPU=generic`

### 1. N0 `native/transport` Native Build Probe

Executed in an isolated temp copy (`mktemp -d`):

```text
ok: check
ok: 0 lint findings
ok listed=0 picked=7 executed=7 passed=7 failed=0 skipped=0 refused=0
ok: built yuki.main -> <tmp>/probe-bin
probe exit: 0
binary size: 67K (ldd: linux-vdso.so.1, libc.so.6, /lib64/ld-linux-x86-64.so.2)
```

### 2. `native/server` Checks, Tests & Live Release Binary Probes

- `blood check`: `ok: check`
- `blood lint --dead --entry yuki_server.main`: `ok: 0 lint findings`, `dead: none (0 definitions, 0 lines)`
- `blood test` passed all 8 cases, including a replaced socket path and a half-closed connection carrying a frame larger than one read.
- Release binary (`yuki-server probe all`):

```text
yuki-server 0.1.0-n0
ok sqlite version=3.34.1 mode=wal fk=true committed=2/2 reopened=2/2 upgrade_rollback_v1=3
ok unix mode=0600(384) accepted=3 peer_verified=3 max_concurrent=3 bin_handled=8 bin_rejected=1 line_handled=2 line_rejected=1 unlinked=true
ok async parallel_sum=42 timeout=true(40ms) cancel=true(25ms) poll_io=true fast_timer=true cancelled_skipped=true deadline_timer=true
ok subprocess frames=5 stderr_retained=256/590 truncated=true exit=0 child_reaped=true(pid=2962209) grandchild_reaped=true(pid=2962210)
```

### 3. Binary Size, Linking & GLIBC Floor Audit

- **Release binary size (`blood build --release --emit exe`):** `805K` (`823,752 bytes`)
- **FFI symbols (`package.blood`):** `["yuki_sqlite_*"]` (19 exported C shim entrypoints in `c/sqlite_shim.c`)
- **Compile & link flags:**
  - `common`: `c_sources: ["c/sqlite_shim.c"]`, `c_flags: ["-O2", "-Wall", "-Wextra", "-Werror"]`
  - `linux`: `libs: ["dl"]`, `ld_flags: ["-pthread"]`
  - `macos`: no extra `libs`/`ld_flags` required (`dlopen` and `pthread` live in `libSystem`)
- **`ldd` output (Linux x64):**
  ```text
  linux-vdso.so.1
  libc.so.6 => /lib64/libc.so.6
  /lib64/ld-linux-x86-64.so.2
  ```
- **`readelf -d` (`DT_NEEDED`):** only `[libc.so.6]` (no `RPATH`/`RUNPATH`, no `libsqlite3.so.0` `DT_NEEDED`, no extra `libdl.so.2` on glibc 2.34+ because `dlopen`/`pthread_*` live in `libc.so.6`).
- **Minimum GLIBC version (`readelf --version-info`):** **`GLIBC_2.34`** when compiled on this EL9 (glibc 2.34) host:
  - `GLIBC_2.34` symbols: `__libc_start_main`, `dlopen`, `dlsym`, `dlclose`, `dlerror`, `pthread_once`, `pthread_create`, `pthread_join`, `pthread_detach`, `pthread_key_create`, `pthread_getspecific`, `pthread_setspecific`, `pthread_attr_setstacksize`, `pthread_attr_setguardsize`, `pthread_getcpuclockid` (all moved into `libc.so.6` in glibc 2.34).
  - `GLIBC_2.33` symbols: `fstat`, `fstatat`, `lstat`.
  - `GLIBC_2.25` symbols: `getentropy`.
  - **Distribution note:** No glibc-2.34-exclusive APIs are used. For wider Linux compatibility (e.g. Ubuntu 20.04 / Debian 11 / glibc 2.27–2.31), release builds should run on a glibc 2.27/2.31 build image (where `-ldl`/`-pthread` resolve against the older `libdl.so.2`/`libpthread.so.0` symbols).
- **Runtime shared library requirement:** `libsqlite3.so.0` on Linux (or `/usr/lib/libsqlite3.dylib` on macOS) when opening SQLite databases.
- **Platform verification status:**
  - Linux x64 (glibc 2.34): **verified on real host** (build, tests, live release probes, `ldd`/`readelf`).
  - macOS Apple Silicon: **not run on this Linux host** (C shim `#if defined(__APPLE__)` targets `/usr/lib/libsqlite3.dylib`; must be verified on real Apple Silicon macOS runner before claiming macOS parity).
  - **macOS `AF_UNIX` directory permission note (N1):** XNU ignores `fchmod` prior to `bind` on Unix domain sockets; N1 broker startup MUST keep the socket inside a `0700` user-owned parent directory in addition to `listen_with_mode(..., 0o600)` and `Unix.peer` UID enforcement.

### Plugin activation across upgrades

The [native plugin registry](extensions_engine.blood) seeds its generation ledger from installed plugins when opening a pre-ledger database. Uninstall removes subscriptions and the installation, preserving the last generation. Reinstalling the same ID invalidates every earlier activation token. The [upgrade test](surface_tests.blood) covers uninstall immediately after migration.
