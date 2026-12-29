# N7 Standalone Blood Host (`yuki-server host`) Full-Surface Report

## 1. Architecture Summary

`yuki-server host` converges the Yuki Host into a **single native Blood executable** (`native/server/dist/yuki-server`, **4,990,408 bytes at `d326a21b` on Linux x64**, ELF `DT_NEEDED: [libc.so.6]` only) with **zero Node Host** and **zero `@botiverse/oar`**.

### Single-Writer SQLite Ownership & Schema Purity

`host.lock` (`BEGIN EXCLUSIVE` with zero busy wait) enforces OS-level single-writer mutual exclusion across both Blood and Node hosts. All domain storage stays under `--data-dir` (private `0700`):

| Database                       | Owner                                                                            | Schema / Migrations                                                                                                                 | Opened                       |
| ------------------------------ | -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| `<data-dir>/yuki.sqlite`       | `host_db.blood` + `host_api.blood`                                               | Exact 84 product + library migrations (`0001-init`..`0084-swarm-delivery`), verified read-only before RW open; zero unmigrated DDL  | At boot                      |
| `<data-dir>/memory.sqlite`     | `memory_engine.blood` via `host_subsystems.blood`                                | `mem_init_schema` (`memory_cursor`, `memory_sessions`, `memory_events`, dual FTS5, `memory_event_texts`, hot cache)                 | Lazy on first `memory.*` op  |
| `<data-dir>/library.sqlite`    | `library_engine.blood` via `host_subsystems.blood`                               | `lib_init_schema` (`lib_mcp_*` strictly separated from `lib_skill_*`, keyed by `machine_id`)                                        | Lazy on first `library.*` op |
| `<data-dir>/extensions.sqlite` | `extensions_engine.blood` + `extensions_serve.blood` via `host_subsystems.blood` | `ext_init_schema` (`ext_plugins`, `ext_subscriptions`, `ext_plugin_generations`) + `host_plugin_specs`                              | Lazy on first `plugins.*` op |
| `<data-dir>/pairing.sqlite`    | `host_subsystems.blood`                                                          | `pairing_invites`, `pairing_device_tokens` (SHA-256 hashed tokens only; paired devices registered in `yuki.sqlite` `paired_device`) | Lazy on first `pairing.*` op |

Immutable artifact version snapshots live under `<data-dir>/artifacts/<artifactId>/v<N>/` and bounded, media-validated attachments live under `<data-dir>/attachments/<owner>/` with per-component `lstat` symlink-escape protection; both index into the existing 84-migration `yuki.sqlite` tables (`artifact`, `artifact_version`, `attachment`). Channels and collaboration mentions persist directly into `yuki.sqlite` `channel`, `message`, and `mutation_dedup` tables.

Keeping auxiliary engines in dedicated single-writer SQLite databases preserves byte-for-byte `yuki.sqlite` schema/downgrade compatibility (`yuki-server db-check` and Node `apps/host/src/db.ts` cross-read with `PRAGMA integrity_check = ok`, `PRAGMA foreign_key_check = []`, `applyMigrations = []`).

On graceful `SIGTERM`/`SIGINT`/`SIGHUP`, `host_boot.blood` closes client sockets cleanly (sending RFC 6455 Close `1001`), reaps **all** live in-process ACP child process groups, **all** live PTY process groups (`PtySession.cancel_and_close`), and the optional isolated JS plugin worker (`ext_serve_stop`), checkpoints WAL (`TRUNCATE`) and closes every open SQLite database, releases `host.lock`, and exits `0`.

---

## 2. Honest `hello.ops` Inventory (ADR-0012)

The 60 entries below describe the advertised surface of standalone `yuki-server host`. Every single op listed here is implemented in-process in Blood and live-tested in `apps/host/test/blood-n7-full-host-e2e.test.ts`. An operation count measures discovery only. The [schedule contract](subsystems/schedules.md) covers local timers and transactional completion. Remote schedule operations require confirmation from the owning machine and remain unavailable on the standalone Host.

| Subsystem                            | Published Ops (`hello.ops`)                                                                                                               | Backing Engine                                                                                                                                                                                                                       |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Auth & Devices (4)                   | `auth.status`, `devices.list`, `devices.register`, `devices.revoke`                                                                       | `host_wire.blood`, `host_db.blood` (`paired_device`)                                                                                                                                                                                 |
| Agents, Projects & Conversations (7) | `agents.create`, `agents.list`, `projects.create`, `projects.list`, `conversations.create`, `conversations.list`, `conversations.history` | `host_db.blood` (`agent`, `project`, `conversation`, `message`)                                                                                                                                                                      |
| Chat & Sessions (5)                  | `chat.send`, `chat.approve`, `chat.cancel`, `sessions.list`, `sessions.history`                                                           | In-process `SessionEngine` + `AcpClient` + atomic `host_db_commit_live_turn`                                                                                                                                                         |
| Tasks & Swarms (8)                   | `tasks.create`, `tasks.list`, `tasks.run`, `tasks.complete`, `tasks.gate`, `tasks.cleanupLock`, `swarms.post`, `swarms.stopAll`           | `tasks_engine.blood` (`task_graph_gate`, `task_graph_check_edge`, `TaskCleanupLock` PM 131), `swarms_engine.blood` (`SwarmRegistry`, `swarm_append_post`, `swarm_stop_all` PM 132 board-tail fence)                                  |
| Schedules (5)                        | `schedules.create`, `schedules.list`, `schedules.pause`, `schedules.delete`, `schedules.trigger`                                          | `schedules_engine.blood` (`sched_parse_cron`, `sched_next_run_utc`, `sched_after_run`) + in-process Blood ACP + PM 179 revocation & idempotency (`schedule`, `schedule_run`)                                                         |
| Memory (3)                           | `memory.sync`, `memory.search`, `memory.status`                                                                                           | `memory_engine.blood` (`mem_sync_from_host`, `mem_precheck`, `mem_redact_secrets`, project scope isolation)                                                                                                                          |
| Machine Library (4)                  | `library.mcp.upsert`, `library.mcp.list`, `library.skills.upsert`, `library.skills.list`                                                  | `library_engine.blood` (per-machine isolated `lib_mcp_*` / `lib_skill_*` tables)                                                                                                                                                     |
| PTY Terminal (4)                     | `terminal.open`, `terminal.write`, `terminal.resize`, `terminal.close`                                                                    | `pty_monitor.blood` (`PtySession`, 1 KiB non-blocking writes, `TIOCSWINSZ`/`SIGWINCH`, PM 169 150ms exit drain deadline, verified process-group reap, Wire `terminal:data` / `terminal:exit`)                                        |
| Isolated JS Plugin Host (4)          | `plugins.activate`, `plugins.invoke`, `plugins.disable`, `plugins.status`                                                                 | `extensions_serve.blood` + `extensions_engine.blood` (on-demand `blood-plugin-host.ts --worker`, crash/exception fault boundary, lazy respawn, monotonic generation tokens)                                                          |
| Workspaces & Settings (3)            | `settings.get`, `settings.set`, `workspaces.status`                                                                                       | `setting` table in `yuki.sqlite` + `workspace_engine.blood` + `tasks_engine.blood` live pre-delete `keepIgnoredFiles` recheck                                                                                                        |
| Artifacts & Attachments (5)          | `artifacts.publish`, `artifacts.list`, `artifacts.read`, `attachments.put`, `attachments.get`                                             | `extensions_engine.blood` (`art_validate_part_path`, `art_validate_layout` PM 153) + `host_db.blood` (`artifact`, `artifact_version`, `attachment`) + `lstat`-guarded `<data-dir>/{artifacts,attachments}` + media header validation |
| Channels & Collaboration (4)         | `channels.create`, `channels.list`, `channels.send`, `collab.mention`                                                                     | `host_db.blood` (`channel`, `message`, `mutation_dedup` T10 `clientMutationId` idempotency) + live Wire `channel:message` broadcast                                                                                                  |
| Devbox & Pairing Tokens (4)          | `pairing.createInvite`, `pairing.redeem`, `pairing.revoke`, `pairing.status`                                                              | `host_subsystems.blood` (`std.sys.Random` 256-bit invites/tokens, `<data-dir>/pairing.sqlite` hashed store, `paired_device`, constant-time SHA-256 verification, scoped auth, rate-limited public `POST /api/v1/pairing/redeem`)     |

### Explicitly NOT Advertised (Honest Capability Boundary)

Ops that remain outside the standalone single-node Blood Host scope (such as `upgrade.apply`, `ssh.connect`, `browser.*`) are **omitted** from `hello.ops` and fail cleanly with `problem.code = "unknown_op"` if invoked.

---

## 3. Zero-Node-Host / Zero-OAR E2E Verification

Verified across `apps/host/test/blood-n7-full-host-e2e.test.ts`, `apps/host/test/blood-n7-standalone-e2e.test.ts`, `apps/host/test/blood-n7-host-db.test.ts`, and `native/server/host_tests.blood`:

1. **Auth Gate & RFC 6455 Wire**: `/up` open (`200`), HTTP `/api/v1/*` and WS `/ws` `/wire` fail-closed `401` on missing/wrong Bearer token; protocol version mismatch emits `protocol_mismatch` + Close `1002`; strict RFC 3629 UTF-8 (`1007`), malformed Close (`1002`), oversized frames (`1009`), fragmented frames with interleaved Ping/Pong, and Ping-flood outbox backpressure drop.
2. **Honest `hello.ops`**: All 60 ops verified present in `hello.ops` AND live-exercised with `ok: true` in `apps/host/test/blood-n7-full-host-e2e.test.ts`; `upgrade.apply` and `ssh.connect` verified absent.
3. **In-Process Blood Chat + Approvals + Cancel**: Interactive `chat.approve` (`allow_once`, `reject_once`, wrong-turn `stale_approval`, invalid decision non-destructive retry), atomic SQLite turn + usage commit, and mid-turn `chat.cancel` reaping ACP child + grandchild process groups (0 orphans).
4. **Tasks & Swarms**: `tasks.gate` enforces waiting/resolved state and rejects dependency cycles (`invalid_dependency`); `tasks.cleanupLock` enforces Postmortem 131 non-reentrant locking (`cleanup_locked` / `invalid_lock_token`); `swarms.stopAll` enforces Postmortem 132 board-tail fence so pre-stop mentions remain suppressed while post-stop human `"you"` posts unpause and deliver only new posts.
5. **Schedules (Zero OAR)**: `schedules.create` validates cron and persists to `schedule`; `schedules.trigger` launches in-process Blood ACP, completes `schedule_run`, deduplicates replays by `idempotencyKey` (`deduplicated: true`), and refuses paused (`schedule_paused`) or deleted (`not_found`) schedules.
6. **Memory**: `memory.sync` indexes committed `session_entry` rows from `yuki.sqlite` read-only with secret redaction (`redactedEvents >= 1`, raw `sk-proj-...` token never stored or returned); `memory.search` enforces strict `authorizedScopes` project isolation (Project A never sees Project B clues).
7. **Machine Library**: `library.mcp.*` and `library.skills.*` isolate `machine-a` vs `machine-b` cleanly with `tablesSeparated: true`.
8. **Live Interactive PTY**: `terminal.open` -> `stty raw -echo` -> `terminal.resize` (`112x34`) -> `stty size` verified (`34 112`) over streaming Wire `terminal:data` -> `terminal.close` emits `terminal:exit` with `reaped: true` and 0 surviving processes/zombies.
9. **Isolated JS Plugin Host Fault Boundary**: `plugins.status` confirms lazy non-spawn before activation (`running: false, workerPid: null`); `plugins.activate` spawns `blood-plugin-host.ts --worker`; **`SIGKILL`ing the plugin worker while a live Blood ACP chat turn is in flight** faults ONLY `plugins.invoke` (`plugin_fault`) and reaps the killed worker, while the in-flight Blood ACP chat turn completes cleanly (`status: "completed", committed: true`), and the next `plugins.invoke` lazily respawns a new worker PID and succeeds; `plugins.disable` removes all subscriptions (`removedSubscriptions: 1`) and rejects stale generation tokens (`stale_generation`).
10. **Settings & Workspaces**: Live pre-delete `keepIgnoredFiles` recheck via `workspaces.status` reflects `settings.set` toggles immediately (`ignored_files` / `canRemove: false` -> `remove` / `canRemove: true`).
11. **Artifacts & Attachments (PM 153 + Media/Symlink Safety)**: `artifacts.publish` validates entry and companion paths via native Blood PM 153 rules (rejecting `con.html`, `../`, and Unicode case collisions `Café.js`/`CAFÉ.js` without burning a version), preserves immutable `v1` verbatim after `v2`/`v3` with clean companion carry-forward, and serves exact checksum-verified snapshots via `artifacts.read` / `artifacts.list`; `attachments.put` / `attachments.get` enforce bounded size (`attachment_too_large`), binary media header & strict UTF-8 validation (`invalid_media`), path safety (`bad_path`), and `lstat` symlink-escape refusal (`symlink_blocked`).
12. **Channels & Collaboration (T10 Dedup + PM 187)**: `channels.create` / `channels.list` persist into `channel` without ever returning secret tokens and reject malformed string arrays (PM 187); `channels.send` and `collab.mention` enforce transactional `clientMutationId` idempotency via `mutation_dedup` (single `channel:message` Wire broadcast on retry, `mutation_conflict` on payload tampering).
13. **Devbox & Pairing Tokens**: `pairing.createInvite` issues 256-bit CSPRNG invites with strict expiry & scope validation; public `POST /api/v1/pairing/redeem` (rate-limited `429` on brute-force, single-use) fails closed on expired/revoked/replayed invites (`403`), registers devices in `paired_device`, and issues scoped `ydt_*` tokens verified in constant time over `/ws` & `/api/v1/*` with immediate mid-session revocation via `pairing.revoke` / `devices.revoke`.
14. **Graceful `SIGTERM` + Restart Recovery + Node Cross-Read**: `SIGTERM` reaps remaining live PTY + JS plugin worker (0 orphans!) and exits `0`; restarting `yuki-server host` on the same `--data-dir` restores persisted settings, schedules, memory, library, artifacts (v1 & v3), attachments, channels (`clientMutationId` dedup preserved), and paired device tokens; Node `apps/host/src/db.ts` reads `yuki.sqlite` with `PRAGMA integrity_check = ok`, `PRAGMA foreign_key_check = []`, and `applyMigrations = []`.

---

## 4. Real Measured Benchmark: Standalone Blood Host vs Node Host

Measured on Linux x86_64 in isolated temporary directories (`--port 0`, loopback `127.0.0.1`, full 84-migration `yuki.sqlite`, 5 iterations per mode). Memory sampled directly from Linux `/proc/<pid>/smaps_rollup` (`Pss`, `Rss`, `Pss_Anon`, `Pss_File`) immediately after `/up` returns HTTP `200`.

- **Blood Host command**: `native/server/dist/yuki-server host --data-dir <tmp> --migrations-dir apps/host/src/migrations --port 0 --ready-file <tmp>/ready.json` (`YUKI_SQLITE_LIB=/tmp/yuki-sqlite-3.50.2/libsqlite3.so.0`)
- **Node Host command**: `node --import tsx apps/host/src/main.ts --data-dir <tmp> --port 0 --host 127.0.0.1` (`Node v24.22.3`, same invocation as `apps/host/package.json` `serve`)

### Summary Comparison (Median of 5 Runs)

| Metric                                                   |          Standalone Blood Host (`yuki-server host`) |            Node Host (`startHost()`) |              Improvement |
| -------------------------------------------------------- | --------------------------------------------------: | -----------------------------------: | -----------------------: |
| **Cold startup** (fresh DB + 84 migrations -> `/up` 200) |                                        **138.7 ms** | 1,935.9 ms _(first run: 4,972.5 ms)_ |         **14.0x faster** |
| **Warm restart** (existing 84-migration DB -> `/up` 200) |                                         **15.5 ms** |                           1,741.2 ms |        **112.6x faster** |
| **Cold idle PSS** (`/proc/<pid>/smaps_rollup`)           |                           **7.65 MiB** (`7,836 kB`) |             202.3 MiB (`207,199 kB`) | **26.4x lower (-96.2%)** |
| **Warm idle PSS** (`/proc/<pid>/smaps_rollup`)           |                           **6.83 MiB** (`6,998 kB`) |             203.3 MiB (`208,222 kB`) | **29.8x lower (-96.6%)** |
| **Cold idle RSS** (`/proc/<pid>/smaps_rollup`)           |                           **9.28 MiB** (`9,504 kB`) |             228.5 MiB (`234,024 kB`) | **24.6x lower (-95.9%)** |
| **Executable binary size & dynamic deps**                | **4.76 MiB at `d326a21b`**, `DT_NEEDED=[libc.so.6]` |  Node runtime + `node_modules` + OAR |     Single native binary |

### Standalone Blood Host Memory Across Active Subsystems (`/proc/<pid>/smaps_rollup`)

| State                                                                 |            Blood Host PSS |         Blood Host RSS | Isolated JS Plugin Worker PSS |                                         Total PSS |
| --------------------------------------------------------------------- | ------------------------: | ---------------------: | ----------------------------: | ------------------------------------------------: |
| Idle (booted + 84 migrations)                                         | **7.34 MiB** (`7,517 kB`) |  8.96 MiB (`9,176 kB`) |     **0 MiB** _(not spawned)_ |                                      **7.34 MiB** |
| Active (Wire WS + Memory DB + Library DB + live PTY, no JS plugins)   | **8.19 MiB** (`8,385 kB`) | 9.81 MiB (`10,044 kB`) |     **0 MiB** _(not spawned)_ |                                      **8.19 MiB** |
| Active + `plugins.activate` (`blood-plugin-host.ts --worker` running) | **8.26 MiB** (`8,460 kB`) | 9.88 MiB (`10,120 kB`) |       59.02 MiB (`60,435 kB`) | **67.28 MiB** _(still 3.0x below idle Node Host)_ |

### Raw 5-Run Measurements

|        Run | Blood Cold (ms / PSS kB) | Blood Warm (ms / PSS kB) |     Node Cold (ms / PSS kB) |     Node Warm (ms / PSS kB) |
| ---------: | -----------------------: | -----------------------: | --------------------------: | --------------------------: |
|          1 |      182.8 ms / 7,836 kB |       14.9 ms / 7,001 kB |     4,972.5 ms / 341,483 kB |     1,728.6 ms / 207,951 kB |
|          2 |      127.6 ms / 7,782 kB |       18.9 ms / 6,898 kB |     1,935.9 ms / 207,199 kB |     1,804.6 ms / 209,164 kB |
|          3 |      142.7 ms / 7,837 kB |       15.5 ms / 6,899 kB |     1,824.1 ms / 206,471 kB |     1,741.2 ms / 208,222 kB |
|          4 |      132.4 ms / 7,799 kB |       21.7 ms / 7,001 kB |     1,915.6 ms / 213,024 kB |     1,711.3 ms / 205,865 kB |
|          5 |      138.7 ms / 7,838 kB |       14.6 ms / 6,998 kB |     2,015.7 ms / 206,744 kB |     1,764.6 ms / 208,467 kB |
| **Median** |  **138.7 ms / 7,836 kB** |   **15.5 ms / 6,998 kB** | **1,935.9 ms / 207,199 kB** | **1,741.2 ms / 208,222 kB** |
