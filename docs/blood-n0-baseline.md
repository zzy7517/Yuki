# Yuki N0 Node.js Baseline Benchmark & Verification Report

This document records the fixed, repeatable N0 baseline for the existing Node.js Yuki server (`apps/host` + `apps/remote` local `SessionBroker`) prior to native Blood server cutover, following the acceptance criteria in [docs/blood-server-migration.md](blood-server-migration.md#native-acceptance).

The original two runs and targeted tests used the `origin/blood-migration-guide` baseline SHA **`cdd21c5315b018264ba52d2526715f40462159b8`** (including PRs `#455`–`#459`, sync commit `d626e135`, and SQLite migration `0084-swarm-delivery.sql`).

## 1. Environment & Baseline Identity

| Field                                 | Value                                                                                                           |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Baseline Git SHA                      | `cdd21c5315b018264ba52d2526715f40462159b8` (`origin/blood-migration-guide`, sync `d626e135`, `#459` `ce8eb4f5`) |
| Prior Sync Ancestry                   | `290ebbd4` (`#455`–`#458`), `e46ddc37` (`#458`), `ad244c85`                                                     |
| SQLite Schema Head                    | `apps/host/src/migrations/0084-swarm-delivery.sql` (80 host + 4 shared migrations)                              |
| Operating System                      | Rocky Linux 9.7 (Blue Onyx)                                                                                     |
| Kernel                                | `Linux 5.14.0-687.45.1.el9_8.x86_64 x86_64 GNU/Linux`                                                           |
| glibc                                 | `ldd (GNU libc) 2.34`                                                                                           |
| CPU                                   | `AMD EPYC Processor` (16 vCPU, x86_64)                                                                          |
| Host RAM                              | 15 GiB RAM (7.9 GiB available at test time), 8.0 GiB swap                                                       |
| Node.js (repo-locked via `pnpm exec`) | `v24.22.3` (`package.json` `devEngines.runtime`; system `/usr/bin/node` is `v22.22.3`)                          |
| pnpm                                  | `12.21.0`                                                                                                       |
| Blood Compiler                        | `blood 0.0.25 (store vintage #e480e909)`                                                                        |
| LLVM / Clang                          | `clang version 21.1.8 (RESF 21.1.8-2.el9)`                                                                      |
| Process Memory Source                 | Linux `/proc/<pid>/smaps_rollup` (`Pss` + `Rss`, whole process tree)                                            |
| Benchmark Runner                      | [scripts/blood-n0-baseline.mjs](../scripts/blood-n0-baseline.mjs)                                               |

Use the installed toolchain on `PATH`. Set `BLOOD_CC` to select a specific compiler.

```bash
blood --version
"${BLOOD_CC:-clang}" --version
```

## 2. Targeted N0–N3 Vitest Baseline Suite

Exact command from [docs/blood-server-migration.md](blood-server-migration.md) executed on `cdd21c5315b018264ba52d2526715f40462159b8`:

```bash
pnpm exec vitest run \
  apps/host/test/{session-open,session-lifecycle,session-store,session-fold-replay,session-resilience}.test.ts \
  apps/host/test/{local-daemon,broker-reattach-fixes,p6-module-boundaries,p6-ssh-disconnect-replay}.test.ts \
  apps/remote/test/daemon.test.ts
```

**Result:** **10/10 test files passed**, **101/101 tests passed**, **0 failed**, wall-clock duration **65.59s** (`transform 17.51s, setup 0ms, import 28.94s, tests 109.99s, environment 1ms`, Vitest `v4.1.9`).

| Test File                                                                                             |  Passed | Failed |    Duration |
| ----------------------------------------------------------------------------------------------------- | ------: | -----: | ----------: |
| [apps/host/test/session-open.test.ts](../apps/host/test/session-open.test.ts)                         |       9 |      0 |    1,295 ms |
| [apps/host/test/session-lifecycle.test.ts](../apps/host/test/session-lifecycle.test.ts)               |       3 |      0 |        9 ms |
| [apps/host/test/session-store.test.ts](../apps/host/test/session-store.test.ts)                       |       2 |      0 |      375 ms |
| [apps/host/test/session-fold-replay.test.ts](../apps/host/test/session-fold-replay.test.ts)           |      15 |      0 |      821 ms |
| [apps/host/test/session-resilience.test.ts](../apps/host/test/session-resilience.test.ts)             |       7 |      0 |    1,167 ms |
| [apps/host/test/local-daemon.test.ts](../apps/host/test/local-daemon.test.ts)                         |       7 |      0 |    2,514 ms |
| [apps/host/test/broker-reattach-fixes.test.ts](../apps/host/test/broker-reattach-fixes.test.ts)       |      10 |      0 |   31,376 ms |
| [apps/host/test/p6-module-boundaries.test.ts](../apps/host/test/p6-module-boundaries.test.ts)         |       4 |      0 |    5,870 ms |
| [apps/host/test/p6-ssh-disconnect-replay.test.ts](../apps/host/test/p6-ssh-disconnect-replay.test.ts) |       4 |      0 |    1,707 ms |
| [apps/remote/test/daemon.test.ts](../apps/remote/test/daemon.test.ts)                                 |      40 |      0 |   64,857 ms |
| **Total**                                                                                             | **101** |  **0** | **65.59 s** |

## 3. Benchmark Harness & Fixture Specification

[scripts/blood-n0-baseline.mjs](../scripts/blood-n0-baseline.mjs) runs strictly headless, offline, and isolated inside a fresh `mkdtempSync(join(tmpdir(), "yuki-n0-baseline-"))` directory removed on exit or signal.

### 3.1 Isolation & Real Production Paths

- **Fixture isolation.** The fixture Git process and each Host worker discard inherited `GIT_*` settings, disable system Git configuration and use a temporary home. Each Host worker receives a sanitized environment stripping all `YUKI_*` (including `YUKI_DATA_DIR`, `YUKI_PI_IN_PROCESS`, `YUKI_SSH_ASKPASS`, `YUKI_PACKAGED`), `SSH_*`, and agent config vars (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `OPENCODE_CONFIG*`, `VIBE_HOME`, `PI_CODING_AGENT_DIR`), redirecting `HOME` and `XDG_*` inside the per-scenario temp directory, and passing explicit isolated `dataDir`, `localDaemon.root`, and `ssh.configDir`.
- **Zero internet access:** Only loopback `127.0.0.1:0` (Host HTTP/WebSocket + local HTTP MCP server) and per-scenario Unix domain sockets (`<brokerRoot>/run/agent-1.sock`) are opened.
- **Real Yuki server stack (no `--version` or synthetic no-ops):**
  - Spawns a real cold Node.js Host subprocess (`node --import tsx scripts/blood-n0-baseline.mjs --host-worker`) invoking `startHost()` from [apps/host/src/host.ts](../apps/host/src/host.ts) against a fresh SQLite database (running all 84 migrations through `0084-swarm-delivery.sql`).
  - Spawns the real detached `SessionBroker` (`apps/host/src/local-daemon/broker-main.ts` -> `@yuki/remote/daemon`) via `LocalDaemon.ensureConnected()` over Unix domain socket framed JSON-RPC (`@yuki/remote-protocol`).
  - Connects the real `@yuki/client-transport` `Wire` WebSocket client (`ws://127.0.0.1:<port>/ws`) with an event-driven listener (zero polling jitter).
  - Routes MCP tool calls through the full production chain: mock agent -> `local-mcp-shim.mjs` (stdio) -> Unix socket `mcp.open`/`mcp.write` -> Broker `McpBridges` -> Host `RemoteRuntimes` -> Host `McpService` -> loopback HTTP MCP server (`127.0.0.1:<ephemeral>/mcp`).

### 3.2 Deterministic Offline Mock Agent Fixture

- `--agent-worker <cwd>` mode inside [scripts/blood-n0-baseline.mjs](../scripts/blood-n0-baseline.mjs): linted, formatted standalone deterministic ESM child process spawned in its own process group (`detached: true`), speaking JSONL over stdin/stdout and standard MCP over stdio:
  - `BENCH_STREAM tag=<T> count=<N> delay_ms=<D> payload_bytes=<B>`: Emits piece 1 immediately (`0 ms` delay) and pieces `2..N` every `D ms` with deterministic markers `[<T>:p<i>/<N>]` + `B` payload bytes, followed by `usage` and `turn_ended`.
  - `BENCH_TOOL tag=<T>`: Discovers and calls `bench_echo` on the `"yuki-mcp"` catalog bridge, records pure MCP bridge RTT (`mcp_rtt_ms`), and emits `tool_call_started`, `tool_call_ended`, `text_delta`, `usage`, and `turn_ended`.
- `<tmpRoot>/fixtures/bench-runtime.cjs`: Minimal CommonJS OAR runtime adapter (`id: "bench"`) built on OAR's public kernel SPI (`defineRuntime`, `createSessionKernel`, `sealSession`) loaded by the real broker via `--with-runtimes`, spawning `node scripts/blood-n0-baseline.mjs --agent-worker <cwd>`.

### 3.3 Measurement & Accounting Methodology

- **Whole process-tree memory (Linux):** Walks `/proc/*/stat` and `/proc/*/cmdline` starting from `{hostPid, brokerPid}` plus any detached process referencing the unique `scenarioDir` marker, summing `Pss` and `Rss` from `/proc/<pid>/smaps_rollup` across every live non-zombie process. Reports both total tree PSS/RSS and per-role breakdown (`Host`, `Broker`, `Children`).
- **Process composition per session:** On the current Node.js Yuki architecture, each active local session spawns **3** child Node processes (`1` agent CLI + `2` `local-mcp-shim.mjs` stdio bridges for `yuki` and `yuki-browser`), producing `3N + 2` live processes for `N` concurrent sessions (`5`, `62`, and `302` processes for `N = 1, 20, 100`).
- **Wire `FramePacer` behavior:** `packages/host-core/src/pipe/pacer.ts` paces `wire.push("sessions.<id>")` at `BACKGROUND_INTERVAL_MS = 600 ms` after the turn-start user-row push until either the quiet window expires or `turn_ended` flushes via `pushNow`. Therefore Scenario 2 measures **both** (a) unpaced Broker-layer first valid streamed event (`session.control` -> `session.record` `text_delta`, with `delay_ms=5` between pieces 1..4 so piece 1 arrives mid-turn, explicitly disposing the broker session afterward) and (b) end-to-end Host WebSocket first valid streamed event (`count=4, delay_ms=0`, zero artificial sleep).
- **Zero-loss & zero-orphan assertions:** Every scenario verifies `droppedEvents === 0` by checking all expected `[<tag>:p<i>/<N>]` markers in persisted SQLite `session_entry` rows (or broker stream records), and verifies `orphanCount === 0` via `/proc` scan after `stopBroker(true)` + `host.stop()`.

The current harness registers the WebSocket observer before sending, requires the first marker, and timestamps Broker records at receipt. Reattach must replay a marker within the acknowledged sequence range. Concurrent streams must match their own session exactly once in order, and release must leave no live Broker sessions or child processes.

### 3.4 Verification after [the harness correction](../postmortem/134-n0-benchmark-isolation.md)

One full run used the revised harness with the Node server at `2c6b88db` on Linux x64, Node 24.22.3. It took 89.46 s. The 1, 20 and 100 session tiers delivered 20, 400 and 2,000 markers respectively in the expected session and order, with no orphan processes detected. All 20 MCP calls, 10 socket replays and 5 live Host restarts passed.

| Metric                                |      p50 |      p95 |
| ------------------------------------- | -------: | -------: |
| Broker first event                    |  0.74 ms |  1.00 ms |
| WebSocket first visible marker        | 18.88 ms | 34.45 ms |
| First replayed marker after reconnect |  1.48 ms |  2.69 ms |

## 4. Recorded Baseline Measurements (Run 1 vs Run 2)

These historical runs predate the stricter checks. The original harness could substitute turn completion for a missing first event and measured reattach after the RPC reply. Rerun both candidates with the same updated harness before comparing latency or delivery guarantees.

Two back-to-back full runs were executed on the `cdd21c5315b018264ba52d2526715f40462159b8` server codebase with the cleaned harness to verify repeatability:

- **Run 1:** `2026-12-29T10:34:18.295Z` — total harness duration `84.91 s`
- **Run 2:** `2026-12-29T10:35:43.604Z` — total harness duration `86.31 s`

### 4.1 Cold Start to Ready (`n = 5` cold launches per run)

| Metric                                                                 |   Run 1 p50 |   Run 1 p95 |        Run 1 min / max |   Run 2 p50 |   Run 2 p95 |        Run 2 min / max | Orphans |
| ---------------------------------------------------------------------- | ----------: | ----------: | ---------------------: | ----------: | ----------: | ---------------------: | ------: |
| Cold Host ready (`startHost` + 84 SQL migrations + HTTP/WS listen)     | 1,731.86 ms | 1,855.63 ms | 1,677.80 / 1,855.63 ms | 1,763.71 ms | 2,255.61 ms | 1,717.96 / 2,255.61 ms |       0 |
| Cold Host + LocalDaemon Broker ready (`ensureConnected` + UDS `hello`) | 2,751.88 ms | 3,078.65 ms | 2,695.88 / 3,078.65 ms | 2,866.67 ms | 3,271.53 ms | 2,834.84 / 3,271.53 ms |       0 |
| Full stack ready + WS client `hello` (before `GET /up`)                | 2,775.13 ms | 3,104.78 ms | 2,721.13 / 3,104.78 ms | 2,889.57 ms | 3,301.43 ms | 2,858.50 / 3,301.43 ms |       0 |

### 4.2 Streaming & Tool Call Round-Trip Latency (`n = 20` iterations per run)

| Metric                                                                                   | Run 1 p50 | Run 1 p95 |  Run 1 min / max | Run 2 p50 | Run 2 p95 |  Run 2 min / max | Dropped / Verified |
| ---------------------------------------------------------------------------------------- | --------: | --------: | ---------------: | --------: | --------: | ---------------: | ------------------ |
| Broker-layer first valid streamed event (`session.control` -> `session.record`)          |   0.65 ms |   0.97 ms |   0.48 / 0.99 ms |   0.62 ms |   0.81 ms |   0.51 / 0.88 ms | 0 dropped (80/80)  |
| Host WebSocket first valid streamed event (`conversations.send` -> WS)                   |  16.42 ms |  34.21 ms | 15.27 / 36.24 ms |  19.10 ms |  37.12 ms | 16.19 / 47.21 ms | 0 dropped (80/80)  |
| Host WebSocket 4-piece stream turn complete (SQLite committed + WS)                      |  16.46 ms |  34.23 ms | 15.29 / 36.29 ms |  19.13 ms |  37.19 ms | 16.21 / 47.27 ms | 0 dropped (80/80)  |
| Tool call end-to-end turn RTT (WS -> Host -> Broker -> Shim -> HTTP MCP -> SQLite -> WS) |  25.63 ms |  32.43 ms | 22.93 / 59.41 ms |  23.53 ms |  29.41 ms | 21.64 / 29.47 ms | 20/20 verified     |
| Tool call pure MCP bridge RTT (`tools/list` + `tools/call` over shim/bridge/HTTP)        |  10.51 ms |  14.34 ms |  9.00 / 42.84 ms |   9.40 ms |  12.73 ms |  8.77 / 13.69 ms | 20/20 verified     |

### 4.3 Reconnect / Reattach Recovery Latency

- **Broker socket reattach (`n = 10`):** Abruptly destroys the client Unix socket mid-stream after piece `1/8`, waits `55 ms` so missed events buffer in the broker ring while disconnected, then measures fresh socket connect + `hello` + `session.attach({ afterSeq })` -> first replayed post-`afterSeq` event.
- **Full Host restart mid-stream reattach (`n = 5`):** Stops Host #1 mid-stream after piece `1/25` arrives on WS (`count=25, delay_ms=150`, `3.6 s` total stream duration; detaches `LocalDaemon` while Broker + Agent keep running), spawns fresh Host #2 on the same `dataDir` and `brokerRoot`, confirms identical broker PID reattached, asserts Host #2 observes live mid-stream streaming (`status === "working"` and intermediate piece `2..24` BEFORE `status === "done"` — **5/5 confirmed** on both runs), and verifies all `25/25` pieces persisted with `0` dropped events.

| Metric                                               | Iterations |   Run 1 p50 |   Run 1 p95 |   Run 2 p50 |   Run 2 p95 | Live Mid-Stream | Dropped | Orphans |
| ---------------------------------------------------- | ---------: | ----------: | ----------: | ----------: | ----------: | --------------: | ------: | ------: |
| Broker socket disconnect -> `session.attach` replay  |         10 |     1.64 ms |     1.89 ms |     1.88 ms |     2.40 ms |             N/A |       0 |       0 |
| Full Host restart -> live mid-stream broker reattach |          5 | 1,586.39 ms | 1,608.87 ms | 1,713.94 ms | 1,739.13 ms | 5/5 (both runs) |       0 |       0 |

### 4.4 Concurrent Sessions: 1, 20, and 100 Sessions (Idle, Active Streaming, Post-Release)

Workload per tier: open `N` distinct agents & conversations (`1` session per agent), sample idle whole process-tree memory, then launch `N` simultaneous `BENCH_STREAM count=20 delay_ms=25 payload_bytes=128` turns (`20 * N` total streamed events), sample peak active memory every `80 ms`, verify every piece in SQLite (`0` dropped), release all sessions via `sessions.releaseProject(projectId)`, sample post-release retained Host+Broker memory (`0` child processes), and finally stop Broker + Host (`0` orphan processes).

#### Run 1 Summary

| Sessions (`N`) | Procs (`3N+2`) | 0-Sess PSS (MB) | Idle Tree PSS / RSS (MB) | Active Peak PSS / RSS (MB) | Active Burst (ms) | Throughput (ev/s \| turns/s) | Post-Release Retained PSS (MB) | Retained Delta (MB) | Dropped | Orphans |
| -------------: | -------------: | --------------: | -----------------------: | -------------------------: | ----------------: | ---------------------------: | -----------------------------: | ------------------: | ------: | ------: |
|              1 |              5 |          322.61 |          386.87 / 584.39 |            388.02 / 585.55 |            500.83 |                 39.9 \| 2.00 |                         340.26 |              +17.65 |       0 |       0 |
|             20 |             62 |          322.31 |      1,216.27 / 3,823.01 |        1,249.16 / 3,855.89 |            683.81 |               585.0 \| 29.25 |                         412.72 |              +90.41 |       0 |       0 |
|            100 |            302 |          324.96 |     4,652.97 / 17,445.77 |       4,689.52 / 17,482.33 |          1,531.30 |             1,306.1 \| 65.30 |                         519.81 |             +194.85 |       0 |       0 |

#### Run 2 Summary

| Sessions (`N`) | Procs (`3N+2`) | 0-Sess PSS (MB) | Idle Tree PSS / RSS (MB) | Active Peak PSS / RSS (MB) | Active Burst (ms) | Throughput (ev/s \| turns/s) | Post-Release Retained PSS (MB) | Retained Delta (MB) | Dropped | Orphans |
| -------------: | -------------: | --------------: | -----------------------: | -------------------------: | ----------------: | ---------------------------: | -----------------------------: | ------------------: | ------: | ------: |
|              1 |              5 |          322.61 |          387.17 / 584.14 |            388.22 / 585.28 |            497.96 |                 40.2 \| 2.01 |                         340.66 |              +18.05 |       0 |       0 |
|             20 |             62 |          320.71 |      1,213.85 / 3,819.05 |        1,256.78 / 3,861.98 |            764.02 |               523.5 \| 26.18 |                         410.69 |              +89.98 |       0 |       0 |
|            100 |            302 |          317.52 |     4,645.10 / 17,432.23 |       4,724.91 / 17,512.05 |          2,018.25 |               991.0 \| 49.55 |                         545.69 |             +228.17 |       0 |       0 |

#### Per-Role PSS Breakdown (Host vs Broker vs Agent/Shim Children)

| Tier & Phase                  |     Run 1 Host PSS |   Run 1 Broker PSS |     Run 1 Children PSS |     Run 2 Host PSS |   Run 2 Broker PSS |     Run 2 Children PSS |
| ----------------------------- | -----------------: | -----------------: | ---------------------: | -----------------: | -----------------: | ---------------------: |
| `N=1` 0-session baseline      |          193.07 MB |          129.54 MB |                0.00 MB |          192.26 MB |          130.35 MB |                0.00 MB |
| `N=1` idle / active peak      | 202.07 / 203.15 MB | 122.95 / 122.95 MB |       61.85 / 61.92 MB | 201.72 / 202.76 MB | 123.78 / 123.74 MB |       61.67 / 61.72 MB |
| `N=1` post-release retained   |          210.69 MB |          129.58 MB |                0.00 MB |          210.28 MB |          130.38 MB |                0.00 MB |
| `N=20` 0-session baseline     |          191.84 MB |          130.46 MB |                0.00 MB |          191.29 MB |          129.42 MB |                0.00 MB |
| `N=20` idle / active peak     | 224.54 / 256.13 MB | 117.19 / 117.30 MB |     874.54 / 875.73 MB | 223.21 / 264.60 MB | 116.11 / 116.45 MB |     874.53 / 875.73 MB |
| `N=20` post-release retained  |          281.47 MB |          131.25 MB |                0.00 MB |          280.48 MB |          130.21 MB |                0.00 MB |
| `N=100` 0-session baseline    |          193.95 MB |          131.01 MB |                0.00 MB |          184.96 MB |          132.56 MB |                0.00 MB |
| `N=100` idle / active peak    | 317.11 / 347.19 MB | 127.82 / 128.32 MB | 4,208.04 / 4,214.01 MB | 309.71 / 382.26 MB | 127.78 / 129.06 MB | 4,207.61 / 4,213.59 MB |
| `N=100` post-release retained |          376.68 MB |          143.14 MB |                0.00 MB |          401.82 MB |          143.87 MB |                0.00 MB |

### 4.5 Key Baseline Takeaways for N1–N7 Blood Comparison

1. **Cold start floor:** Node Host + `tsx` takes ~`1.73–1.76 s` p50 alone and ~`2.75–2.87 s` p50 with detached `SessionBroker` startup; full Host mid-stream restart recovery is dominated by that same `~1.59–1.71 s` cold boot (`1.64–1.88 ms` for the broker socket reattach itself).
2. **Baseline idle footprint:** An empty Node Host + SessionBroker consumes ~`318–325 MB` PSS (`~190 MB` Host + `~130 MB` Broker) before opening a single session.
3. **Per-session scaling & post-release retention:** At `N = 100`, whole process-tree PSS reaches ~`4.69–4.72 GB` (`~17.5 GB` RSS) across `302` Node processes (`~42 MB` PSS per session across 1 agent + 2 `local-mcp-shim.mjs` processes, plus `~1.6–1.9 MB` per session inside Host). After releasing all 100 sessions (0 children remaining), Host + Broker still retain `+195–228 MB` PSS over the 0-session baseline (`~183–217 MB` retained in Host V8 heap/views, `~12 MB` in Broker).
4. **Repeatability:** Across Run 1 and Run 2, cold Host ready p50 varied by `1.8%`, `N = 100` idle PSS varied by `0.17%`, `N = 100` active peak PSS varied by `0.75%`, live mid-stream Host restart reattach succeeded `5/5` on both runs, and every run completed with `0` dropped events and `0` orphan processes.

## 5. Exact Rerun Commands

Run the full N0 baseline benchmark (default profile: 5 cold starts, 20 stream + 20 tool iterations, 10 socket + 5 live mid-stream full-host reattach iterations, and `N = 1, 20, 100` concurrent sessions):

```bash
pnpm exec node scripts/blood-n0-baseline.mjs
```

Export machine-readable JSON alongside human output:

```bash
pnpm exec node scripts/blood-n0-baseline.mjs --json-out /tmp/yuki-n0-baseline.json
```

Quick smoke check (`N = 1, 10` sessions, reduced iteration counts):

```bash
pnpm exec node --test scripts/blood-n0-baseline.test.mjs
pnpm exec node scripts/blood-n0-baseline.mjs --quick
```

Re-run the N0–N3 targeted Vitest baseline suite:

```bash
pnpm exec vitest run \
  apps/host/test/{session-open,session-lifecycle,session-store,session-fold-replay,session-resilience}.test.ts \
  apps/host/test/{local-daemon,broker-reattach-fixes,p6-module-boundaries,p6-ssh-disconnect-replay}.test.ts \
  apps/remote/test/daemon.test.ts
```
