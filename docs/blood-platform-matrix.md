# Native Blood `yuki-server` 6-Platform Distribution, Signing, Upgrade & Rollback Runbook

This runbook documents the exact build commands, dynamic linkage audits, zero-header `dlopen` runtime dependencies (SQLite & OpenSSL 3 TLS), Universal `Yuki.app` Zero-JIT Hardened Runtime signing, and `supervisor.mjs` + `db-check` upgrade/rollback procedures across all 6 target platforms (Carbon v2 design `S5` §5.1–§5.4).

> **Host runtime status**: Standalone Blood Host (`yuki-server host`, `YUKI_HOST_BACKEND=blood`) is the sole Host backend after legacy Node Host and `apps/remote` retirement. All `yuki.sqlite` upgrades continue through `db-check` snapshots and atomic backups.

---

## 1. 6-Platform Matrix & Readiness Status

|   #   | Platform                                                   | Target Triple & `BLOOD_CPU`                                                                | Dynamic Linkage Contract                                                                                                         | SQLite & TLS Strategy                                                                                                                                                                                                   | Distribution Artifact                                                                                 | Readiness & Promotion Gate                                                                                                                                                                             |
| :---: | :--------------------------------------------------------- | :----------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1** | **Linux x64 glibc** (`linux/x64`, glibc >= 2.31)           | `x86_64-unknown-linux-gnu`<br/>`BLOOD_CPU=generic`<br/>Blood `0.0.28` + Clang/LLVM 21      | `readelf -d`: **`DT_NEEDED: [libc.so.6]` ONLY**, 0 `RPATH`/`RUNPATH`                                                             | Sibling/system `libsqlite3.so.0` (`>= 3.51.3`) via `dlopen` + system `libssl.so.3` via `dlopen`                                                                                                                         | `yuki-server-v<ver>-linux-x64-gnu.tar.gz`<br/>SSH bundle `remote-bins/linux-x86_64-gnu/yuki-server`   | **Tier-1 Ready (CI Verified)**: Primary Linux build & full E2E gate green.                                                                                                                             |
| **2** | **macOS Apple Silicon** (`darwin/arm64`, macOS 14+)        | `arm64-apple-macos14.0`<br/>`BLOOD_CPU=apple-m1`<br/>Blood `0.0.28` + Apple Clang          | `otool -L`: **`/usr/lib/libSystem.B.dylib` ONLY**                                                                                | Sibling signed Universal `libsqlite3.dylib` (`>= 3.51.3`) + 3-branch WAL RO compat for system `3.51.0`; `libssl.3.dylib` (sibling / Homebrew OpenSSL 3) via `dlopen`                                                    | Embedded in Universal `Yuki.app` (`Contents/Resources/host/bin/`) + `darwin-arm64.tar.gz`             | **Tier-1 Ready (Mac Smoke Verified)**: Re-verify notarized Universal `Yuki.app` + explicit `YUKI_SQLITE_LIB=/usr/lib/libsqlite3.dylib` on macOS runner.                                                |
| **3** | **Intel Mac** (`darwin/x64`, macOS 14+)                    | `x86_64-apple-macos14.0`<br/>`BLOOD_CPU=x86-64`<br/>(`macos-15-intel` native runner)       | `otool -L`: **`/usr/lib/libSystem.B.dylib` ONLY**; combined with `arm64` via `lipo -create` (`arm64` + `x86_64`)                 | Same Universal `libsqlite3.dylib` + `dlopen` OpenSSL 3                                                                                                                                                                  | Same Universal `Yuki.app` (`host/bin/yuki-server`, `host/bin/libsqlite3.dylib`) + `darwin-x64.tar.gz` | **Wave 12 Promotion Gate**: Must pass `macos-15-intel` `server:test`, `blood-macos-smoke.mjs`, and `lipo -verify_arch arm64 x86_64`. Required before Wave 13 Node Host removal.                        |
| **4** | **Linux arm64 glibc** (`linux/arm64`, `aarch64-linux-gnu`) | `aarch64-unknown-linux-gnu`<br/>`BLOOD_CPU=generic`<br/>(`ubuntu-24.04-arm` native runner) | `readelf -d`: **`DT_NEEDED: [libc.so.6]` ONLY**, 0 `RPATH`/`RUNPATH`                                                             | Sibling/system `aarch64` `libsqlite3.so.0` (`>= 3.51.3`) + `libssl.so.3` via `dlopen`                                                                                                                                   | `yuki-server-v<ver>-linux-arm64-gnu.tar.gz`<br/>SSH bundle `yuki-remote-linux-arm64`                  | **Tier-2 Wave 12 Gate**: Wire `ubuntu-24.04-arm` CI build + SSH `uname -m == aarch64` dispatch before retiring `apps/remote` fallback.                                                                 |
| **5** | **Linux musl** (`linux/{x64,arm64}-musl`, Alpine)          | `x86_64`/`aarch64-unknown-linux-musl`<br/>`BLOOD_CPU=generic`<br/>`-DYUKI_SQLITE_STATIC=1` | Static or musl-only linkage; **zero `dlopen` SQLite references** (`nm` verifies 0 `dlopen`/`dlsym`/`dlclose` in `sqlite_shim.o`) | Direct-linked vendored `sqlite3.c` amalgamation (`>= 3.51.3`) via `#ifdef YUKI_SQLITE_STATIC` in [`c/sqlite_shim.c`](../native/server/c/sqlite_shim.c); TLS via `libssl.so.3` (`apk add openssl`) or external TLS proxy | `yuki-server-v<ver>-linux-{x64,arm64}-musl.tar.gz`<br/>SSH musl remote bundle                         | **Static Guard Landed; Alpine Container Smoke Pending**: `c/sqlite_shim.c` static compilation verified with `-DYUKI_SQLITE_STATIC=1`; Alpine container E2E required before removing `yuki-remote.cjs`. |
| **6** | **Windows** (`win32/{x64,arm64}`)                          | Planned native `yuki-server.exe` (x64 first, ARM64 verified separately)                    | Verify runtime DLLs on a clean Windows installation                                                                              | Verify SQLite, file locks and TLS on Windows                                                                                                                                                                            | Windows installer with native Host, no WSL2 prerequisite                                              | **Deferred** until after macOS and Linux. The launcher currently rejects native Blood Host on Windows. See the [Windows checklist](blood-server-migration.md#windows-native-host).                     |

---

## 2. Exact Build & Linkage Audit Commands

### 2.1 Standalone Embedded Migrations (Zero Monorepo Runtime Dependency)

All 84 SQLite migrations (`apps/host/src/migrations/*.sql` + `packages/machine-library/src/library-migrations.json`) are compiled directly into `native/server/host_migrations_embedded.gen.blood` with verified SHA-256 checksums and `EMBEDDED_MIGRATIONS_DIGEST`. Packaged binaries require **no** `--migrations-dir` flag and no Git checkout on disk.

```bash
# Regenerate after adding/editing any migration:
node scripts/native.mjs server:gen-migrations

# Verify zero drift + type-check + 0-dead-code lint:
node scripts/native.mjs server:check
```

### 2.2 Linux x64 / arm64 glibc

```bash
export BLOOD_OFFLINE=1
export BLOOD_CPU=generic
# Set YUKI_SQLITE_LIB if testing against a specific libsqlite3.so.0 (>= 3.38.0, recommended >= 3.51.3)

node scripts/native.mjs server:check
node scripts/native.mjs server:build

# Linkage audit — MUST show ONLY libc.so.6 and ZERO RPATH/RUNPATH:
readelf -d native/server/dist/yuki-server | grep -E 'NEEDED|RPATH|RUNPATH'
# Expected:
#   0x0000000000000001 (NEEDED)  Shared library: [libc.so.6]

# Smoke check on Linux:
node scripts/blood-macos-smoke.mjs --allow-linux
```

### 2.3 macOS Apple Silicon (`arm64`) & Intel (`x86_64`) Universal Build

```bash
# On Apple Silicon (arm64):
BLOOD_OFFLINE=1 BLOOD_CPU=apple-m1 node scripts/native.mjs server:build native/server/dist/yuki-server-arm64
otool -L native/server/dist/yuki-server-arm64
# Expected: ONLY /usr/lib/libSystem.B.dylib

# On Intel Mac (x86_64):
BLOOD_OFFLINE=1 BLOOD_CPU=x86-64 node scripts/native.mjs server:build native/server/dist/yuki-server-x64
otool -L native/server/dist/yuki-server-x64
# Expected: ONLY /usr/lib/libSystem.B.dylib

# Combine into Universal Mach-O & verify slices:
lipo -create \
  native/server/dist/yuki-server-arm64 \
  native/server/dist/yuki-server-x64 \
  -output native/server/dist/yuki-server-universal
lipo native/server/dist/yuki-server-universal -verify_arch arm64 x86_64

# Real-machine smoke tests (BOTH bundled/Homebrew SQLite AND Apple system SQLite 3.51.0 per Postmortem 207):
node scripts/blood-macos-smoke.mjs --bin native/server/dist/yuki-server-universal
YUKI_SQLITE_LIB=/usr/lib/libsqlite3.dylib node scripts/blood-macos-smoke.mjs --bin native/server/dist/yuki-server-universal
```

### 2.4 Linux musl Static SQLite Build

`native/server/c/sqlite_shim.c` supports `#ifdef YUKI_SQLITE_STATIC` to bypass `dlopen`/`dlsym` and bind directly to statically linked `sqlite3_*` amalgamation symbols while keeping the exact 3-branch `yuki_sqlite_open_readonly` (Postmortem 205) and C `sqlite3_set_authorizer` write-denial guards intact:

```bash
# Compile-time verification of static SQLite shim (0 warnings, 0 dlopen/dlsym/dlclose refs):
clang -O2 -Wall -Wextra -Werror -DYUKI_SQLITE_STATIC=1 -c native/server/c/sqlite_shim.c -o /tmp/sqlite_shim_static.o
nm /tmp/sqlite_shim_static.o | grep -E 'dlopen|dlsym|dlclose' && exit 1 || echo "clean"

# Full Alpine/musl static link compiles vendored sqlite3.c (>= 3.51.3) alongside
# sqlite_shim.c with -DYUKI_SQLITE_STATIC=1 -DSQLITE_THREADSAFE=1 -DSQLITE_ENABLE_FTS5.
```

---

## 3. Zero-Header `dlopen` Runtime Dependencies (SQLite & OpenSSL 3 TLS)

Neither SQLite nor OpenSSL is link-time linked into `yuki-server`. Both use narrow, zero-external-header C ABI shims (`c/sqlite_shim.c`, `c/tls_shim.c`):

| Runtime Library                    | Explicit Override (Strict Fail-Closed) | Sibling Search (Beside Resolved `yuki-server`)         | Platform Fallback Order                                                                                                                                                                                 |
| :--------------------------------- | :------------------------------------- | :----------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **SQLite 3** (`c/sqlite_shim.c`)   | `YUKI_SQLITE_LIB`                      | macOS: `libsqlite3.dylib`<br/>Linux: `libsqlite3.so.0` | macOS: `/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib` → `/usr/local/opt/sqlite/lib/libsqlite3.dylib` → `/usr/lib/libsqlite3.dylib` → `libsqlite3.dylib`<br/>Linux: `libsqlite3.so.0` → `libsqlite3.so` |
| **OpenSSL 3 TLS** (`c/tls_shim.c`) | `YUKI_TLS_LIB`                         | macOS: `libssl.3.dylib`<br/>Linux: `libssl.so.3`       | macOS: `/opt/homebrew/opt/openssl@3/lib/libssl.3.dylib` → `/usr/local/opt/openssl@3/lib/libssl.3.dylib` → `libssl.3.dylib`<br/>Linux: `libssl.so.3`                                                     |

### `wss://` TLS Security Guarantees (`native/server/tls.blood` + `host_relay.blood`)

- **Always verified**: `SSL_CTX_set_verify(ctx, SSL_VERIFY_PEER, NULL)` + post-handshake `SSL_get_verify_result(ssl) == 0`. Certificate verification can **never** be disabled.
- **Peer identity verification**:
  - DNS hostnames: TLS SNI (`SSL_CTRL_SET_TLSEXT_HOSTNAME`) + RFC 6125 hostname check (`SSL_set1_host`).
  - IPv4/IPv6 literals: no SNI per RFC 6066 §3 + IP SAN check (`X509_VERIFY_PARAM_set1_ip_asc`).
- **Minimum protocol**: TLS 1.2 (`SSL_CTRL_SET_MIN_PROTO_VERSION = TLS1_2_VERSION = 0x0303`).
- **Custom / Test CA**: Optional `YUKI_TLS_CA_FILE` loads an explicit PEM root bundle via `SSL_CTX_load_verify_locations` (fails closed if unreadable; never disables verification).
- **Fail-closed on missing OpenSSL 3**: If `libssl` cannot be loaded (or `YUKI_TLS_LIB` points to an invalid path), `yuki-server relay-bridge --relay wss://...` exits non-zero with an explicit TLS diagnostic and **never** downgrades `wss://` to cleartext `ws://`.

---

## 4. Universal `Yuki.app` Packaging, Zero-JIT Signing & Notarization

### 4.1 Bundle Layout (`Yuki.app/Contents/Resources/`)

```text
Yuki.app/Contents/Resources/
├── nsh/yuki-bootstrap                  # Desktop launcher (supports --browser-agent)
└── host/
    ├── bin/
    │   ├── yuki-server                 # Universal (arm64 + x86_64) native Blood binary
    │   └── libsqlite3.dylib            # Universal (arm64 + x86_64) SQLite >= 3.51.3
    ├── assets/                         # Relocated Blood runtime assets (artifacts-libs, artifacts-templates, bundled-prices.json.gz)
    ├── adapters/                       # Optional verified LodyAI adapters (codex, claude)
    ├── node/{arm64,x64}/bin/node       # Node 24.22.3 (isolated plugins, --browser-agent, Lody adapters)
    ├── runtime/                        # supervisor.mjs, desktop-launch.mjs, browser-agent.mjs, @yuki/host launcher
    └── remote-bins/                    # Optional cross-platform Blood yuki-server binaries + SHA-256 manifest.json
```

### 4.2 Packaging & Inside-Out Code Signing (`scripts/mac-release.mjs` & `scripts/mac-desktop-host.mjs`)

Pass prebuilt Universal Blood binaries to `scripts/mac-release.mjs` via environment variables:

```bash
export YUKI_BLOOD_UNIVERSAL_BIN="/path/to/yuki-server-universal"
export YUKI_BLOOD_UNIVERSAL_SQLITE="/path/to/libsqlite3-universal.dylib"
node scripts/mac-release.mjs
```

`embedDesktopHost` + `assertEmbedded` verify `lipo -verify_arch arm64 x86_64` on both `host/bin/yuki-server` and `host/bin/libsqlite3.dylib`, while keeping `host/node/{arm64,x64}/bin/node` and `host/runtime/` intact for rollback.

`resignBundle` signs every Mach-O binary under `Contents/Resources/` deepest-first (inside-out) before signing the outer `Yuki.app` bundle:

| Binary Inside `Yuki.app`         |  Hardened Runtime & Timestamp   | Entitlements Granted                                                                                        | Rationale                                                                                                                                                                |
| :------------------------------- | :-----------------------------: | :---------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `host/bin/yuki-server`           | `--options runtime --timestamp` | **NONE (Zero JIT)**                                                                                         | Native AOT binary; macOS Library Validation stays **enabled** and natively permits `dlopen` of same-Team-ID `host/bin/libsqlite3.dylib` and `/usr/lib/libsqlite3.dylib`. |
| `host/bin/libsqlite3.dylib`      | `--options runtime --timestamp` | **NONE (Zero JIT)**                                                                                         | Signed with the same `Developer ID Application` Team ID as `yuki-server`.                                                                                                |
| `host/node/{arm64,x64}/bin/node` | `--options runtime --timestamp` | `NODE_RUNTIME_ENTITLEMENTS` (`allow-jit`, `allow-unsigned-executable-memory`, `disable-library-validation`) | Strictly isolated to V8/Node runtime only (plugin worker, browser companion, `YUKI_HOST_BACKEND=node` rollback).                                                         |
| `Yuki.app` (outer bundle)        | `--options runtime --timestamp` | `--preserve-metadata=entitlements`                                                                          | Preserves `nsh` desktop app entitlements; signed last.                                                                                                                   |

### 4.3 Post-Signing & Notarization Verification

```bash
codesign --verify --deep --strict Yuki.app
codesign -dv --entitlements - Yuki.app/Contents/Resources/host/bin/yuki-server
# Confirm ZERO com.apple.security.cs.allow-jit / disable-library-validation keys on yuki-server!

xcrun notarytool submit Yuki.zip --keychain-profile yuki --wait
xcrun stapler staple Yuki.app
xcrun stapler validate Yuki.app
codesign --verify --deep --strict Yuki.app
```

---

## 5. Upgrade & Lossless Rollback Runbook (`supervisor.mjs` + `db-check`)

### 5.1 Single-Writer Graceful Handoff (`S1`)

1. `supervisor.mjs` receives `POST /restart` (or operator sends `SIGTERM`).
2. Old Host enters `Draining`: refuses new mutating RPCs (`host_restarting`), stops Cron triggers, detaches live Broker/SSH sessions (keeping running sessions alive across restart!), drains in-flight DB transactions, records `setting('host.clean_handoff_epoch', E)`, runs `PRAGMA wal_checkpoint(TRUNCATE)`, closes `yuki.sqlite`, and releases exclusive `host.lock`.
3. Before launching the candidate build, capture a read-only schema snapshot and hot backup:
   ```bash
   yuki-server db-check \
     --db <dataDir>/yuki.sqlite \
     --write-snapshot <dataDir>/pre-upgrade.snapshot.json
   ```
   `supervisor.mjs` creates a `VACUUM INTO` backup under `<dataDir>/backups/` (retaining the 3 most recent verified backups).

### 5.2 Candidate Verification & Automatic Rollback (Postmortem 161 & 172)

1. New Host starts, acquires exclusive `host.lock`, increments `setting('host.writer_epoch')`, and must pass `/up` + `/version` commit check within `readyMs` (`120s`) and hold continuously for `holdMs` (`5s`).
2. If the candidate fails to become ready or crashes during the hold window:
   - Stop the candidate cleanly and run the read-only downgrade compatibility check (zero WAL/header mutation per Postmortem 205):
     ```bash
     yuki-server db-check \
       --db <dataDir>/yuki.sqlite \
       --snapshot <dataDir>/pre-upgrade.snapshot.json
     ```
   - **If `downgradeSafe == true`** (schema & migrations match `0084`, `quick_check` and `foreign_key_check` pass): restore `.upgrade-prev` and start the previous Host directly against the **live `yuki.sqlite`** — preserving every user write committed during the upgrade verification window (Postmortem 161).
   - **If `downgradeSafe == false`** (irreversible schema change or integrity error): **fail closed**, mark `<dataDir>/upgrade-status.json` as `broken`, and halt for manual operator recovery — never silently overwrite the live database with an older backup.

### 5.3 Instant Emergency Backend Rollback (`YUKI_HOST_BACKEND=node`)

Because both Blood Host and legacy Node Host share the identical `0084` SQLite schema, `host.lock` exclusive lease, `relay-keypair.json` (`0600`), and unified `paired_device` rows:

```bash
# 1. Stop Blood Host cleanly (waits for graceful drain and host.lock release)
kill -TERM <blood_host_pid>

# 2. Optional read-only integrity check (zero disk mutation):
yuki-server db-check --db ~/.yuki/yuki.sqlite

# 3. Restart on legacy Node Host with zero data loss:
YUKI_HOST_BACKEND=node pnpm start
```

To return to Blood Host:

```bash
kill -TERM <node_host_pid>
YUKI_HOST_BACKEND=blood pnpm start
```
