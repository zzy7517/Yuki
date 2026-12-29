# Yuki N0 Node.js Baseline Benchmark & Verification Report

This document records the fixed, repeatable N0 baseline for the existing Node.js Yuki server (`apps/host` + `apps/remote` local `SessionBroker`) prior to native Blood server cutover, following the acceptance criteria in [docs/blood-server-migration.md](blood-server-migration.md#native-acceptance).

All measurements, test results, and fixture definitions below are anchored on the updated `origin/blood-migration-guide` baseline SHA **`cdd21c5315b018264ba52d2526715f40462159b8`** (including PRs `#455`–`#459`, sync commit `d626e135`, and SQLite migration `0084-swarm-delivery.sql`).

## 1. Environment & Baseline Identity

| Field                                 | Value                                                                                                           |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Baseline Git SHA                      | `cdd21c5315b018264ba52d2526715f40462159b8` (`origin/blood-migration-guide`, sync `d626e135`, `#459` `ce8eb4f5`) |
| Prior Sync Ancestry                   | `290ebbd4` (`#455`–`#458`), `e46ddc37` (`#458`), `ad244c85`                                                     |
| SQLite Schema Head                    | `apps/host/src/migrations/0084-swarm-delivery.sql` (80 host migrations)                                         |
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

Blood toolchain environment used for version verification:

```bash
export PATH="/tmp/yuki-blood-0.0.25:/tmp/yuki-llvm-21.1.8/usr/bin:/opt/alma-server/runtime:$PATH"
export LD_LIBRARY_PATH="/tmp/yuki-llvm-21.1.8/usr/lib64${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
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

- **Zero `~/.yuki` or live-config access:** Every spawned Host worker receives a sanitized environment (`HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME` redirected inside the per-scenario temp directory; `SSH_*`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `OPENCODE_CONFIG*`, `VIBE_HOME`, `PI_CODING_AGENT_DIR`, and `YUKI_PACKAGED` stripped) plus explicit `dataDir`, `localDaemon.root`, and `ssh.configDir` inside the temp directory.
- **Zero internet access:** Only loopback `127.0.0.1:0` (Host HTTP/WebSocket + local HTTP MCP server) and per-scenario Unix domain sockets (`<brokerRoot>/run/agent-1.sock`) are opened.
- **Real Yuki server stack (no `--version` or synthetic no-ops):**
  - Spawns a real cold Node.js Host subprocess (`node --import tsx ... --host-worker`) invoking `startHost()` from [apps/host/src/host.ts](../apps/host/src/host.ts) against a fresh SQLite database (running all 80 migrations through `0084-swarm-delivery.sql`).
  - Spawns the real detached `SessionBroker` (`apps/host/src/local-daemon/broker-main.ts` -> `@yuki/remote/daemon`) via `LocalDaemon.ensureConnected()` over Unix domain socket framed JSON-RPC (`@yuki/remote-protocol`).
  - Connects the real `@yuki/client-transport` `Wire` WebSocket client (`ws://127.0.0.1:<port>/ws`) with an event-driven listener (zero polling jitter).
  - Routes MCP tool calls through the full production chain: `bench-agent` -> `local-mcp-shim.mjs` (stdio) -> Unix socket `mcp.open`/`mcp.write` -> Broker `McpBridges` -> Host `RemoteRuntimes` -> Host `McpService` -> loopback HTTP MCP server (`127.0.0.1:<ephemeral>/mcp`).

### 3.2 Deterministic Offline Mock Agent Fixture

Generated inside `<tmpRoot>/fixtures/` at runtime:

- `bench-runtime.cjs`: OAR runtime (`id: "bench"`) built on OAR's public kernel SPI (`defineRuntime`, `createSessionKernel`, `sealSession`) — identical integration boundary to `apps/remote/test/fixtures/scripted-runtime.cjs`, loaded by the real broker via `--with-runtimes`.
- `bench-agent.mjs`: Standalone deterministic ESM child process spawned in its own process group (`detached: true`), speaking JSONL over stdin/stdout and standard MCP over stdio:
  - `BENCH_STREAM tag=<T> count=<N> delay_ms=<D> payload_bytes=<B>`: Emits piece 1 immediately (`0 ms` delay) and pieces `2..N` every `D ms` with deterministic markers `[<T>:p<i>/<N>]` + `B` payload bytes, followed by `usage` and `turn_ended`.
  - `BENCH_TOOL tag=<T>`: Discovers and calls `bench_echo` on the `"yuki-mcp"` catalog bridge, records pure MCP bridge RTT (`mcp_rtt_ms`), and emits `tool_call_started`, `tool_call_ended`, `text_delta`, `usage`, and `turn_ended`.

### 3.3 Measurement & Accounting Methodology

- **Whole process-tree memory (Linux):** Walks `/proc/*/stat` and `/proc/*/cmdline` starting from `{hostPid, brokerPid}` plus any detached process referencing the unique `scenarioDir` marker, summing `Pss` and `Rss` from `/proc/<pid>/smaps_rollup` across every live non-zombie process. Reports both total tree PSS/RSS and per-role breakdown (`Host`, `Broker`, `Children`).
- **Process composition per session:** On the current Node.js Yuki architecture, each active local session spawns **3** child Node processes (`1` agent CLI + `2` `local-mcp-shim.mjs` stdio bridges for `yuki` and `yuki-browser`), producing `3N + 2` live processes for `N` concurrent sessions (`5`, `62`, and `302` processes for `N = 1, 20, 100`).
- **Wire `FramePacer` behavior:** `packages/host-core/src/pipe/pacer.ts` paces `wire.push("sessions.<id>")` at `BACKGROUND_INTERVAL_MS = 600 ms` after the turn-start user-row push until either the quiet window expires or `turn_ended` flushes via `pushNow`. Therefore Scenario 2 measures **both** (a) unpaced Broker-layer first valid streamed event (`session.control` -> `session.record` `text_delta`, with `delay_ms=5` between pieces 1..4 so piece 1 arrives mid-turn) and (b) end-to-end Host WebSocket first valid streamed event (`count=4, delay_ms=0`, zero artificial sleep).
- **Zero-loss & zero-orphan assertions:** Every scenario verifies `droppedEvents === 0` by checking all expected `[<tag>:p<i>/<N>]` markers in persisted SQLite `session_entry` rows (or broker stream records), and verifies `orphanCount === 0` via `/proc` scan after `stopBroker(true)` + `host.stop()`.

## 4. Recorded Baseline Measurements (Run 1 vs Run 2)

Two back-to-back full runs were executed on `cdd21c5315b018264ba52d2526715f40462159b8` to verify repeatability:

- **Run 1:** `2026-12-29T10:20:28.724Z` — total harness duration `80.64 s`
- **Run 2:** `2026-12-29T10:21:49.677Z` — total harness duration `80.75 s`

### 4.1 Cold Start to Ready (`n = 5` cold launches per run)

| Metric                                                                 |   Run 1 p50 |   Run 1 p95 |        Run 1 min / max |   Run 2 p50 |   Run 2 p95 |        Run 2 min / max | Orphans |
| ---------------------------------------------------------------------- | ----------: | ----------: | ---------------------: | ----------: | ----------: | ---------------------: | ------: |
| Cold Host ready (`startHost` + 80 SQL migrations + HTTP/WS listen)     | 1,857.54 ms | 2,105.40 ms | 1,829.72 / 2,105.40 ms | 1,858.05 ms | 1,890.98 ms | 1,761.70 / 1,890.98 ms |       0 |
| Cold Host + LocalDaemon Broker ready (`ensureConnected` + UDS `hello`) | 2,978.07 ms | 3,325.66 ms | 2,950.23 / 3,325.66 ms | 2,977.80 ms | 3,013.53 ms | 2,877.78 / 3,013.53 ms |       0 |
| Full stack ready + WS client `hello` + `GET /up`                       | 2,999.40 ms | 3,356.05 ms | 2,973.26 / 3,356.05 ms | 3,003.21 ms | 3,036.67 ms | 2,899.70 / 3,036.67 ms |       0 |

### 4.2 Streaming & Tool Call Round-Trip Latency (`n = 20` iterations per run)

| Metric                                                                                   | Run 1 p50 | Run 1 p95 |  Run 1 min / max | Run 2 p50 | Run 2 p95 |  Run 2 min / max | Dropped / Verified |
| ---------------------------------------------------------------------------------------- | --------: | --------: | ---------------: | --------: | --------: | ---------------: | ------------------ |
| Broker-layer first valid streamed event (`session.control` -> `session.record`)          |   0.73 ms |   1.15 ms |   0.53 / 1.31 ms |   0.63 ms |   0.86 ms |   0.53 / 1.09 ms | 0 dropped (80/80)  |
| Host WebSocket first valid streamed event (`conversations.send` -> WS)                   |  20.30 ms |  29.59 ms | 18.99 / 31.36 ms |  17.64 ms |  29.99 ms | 16.36 / 39.86 ms | 0 dropped (80/80)  |
| Host WebSocket 4-piece stream turn complete (SQLite committed + WS)                      |  20.33 ms |  29.62 ms | 19.02 / 31.40 ms |  17.67 ms |  30.02 ms | 16.38 / 39.89 ms | 0 dropped (80/80)  |
| Tool call end-to-end turn RTT (WS -> Host -> Broker -> Shim -> HTTP MCP -> SQLite -> WS) |  23.63 ms |  29.40 ms | 21.99 / 67.30 ms |  24.75 ms |  27.45 ms | 23.75 / 79.94 ms | 20/20 verified     |
| Tool call pure MCP bridge RTT (`tools/list` + `tools/call` over shim/bridge/HTTP)        |   9.43 ms |  13.50 ms |  8.17 / 52.95 ms |   9.80 ms |  11.28 ms |  9.10 / 11.47 ms | 20/20 verified     |

### 4.3 Reconnect / Reattach Recovery Latency

- **Broker socket reattach (`n = 10`):** Abruptly destroys the client Unix socket mid-stream after piece `1/8`, waits `55 ms` so missed events buffer in the broker ring while disconnected, then measures fresh socket connect + `hello` + `session.attach({ afterSeq })` -> first replayed post-`afterSeq` event.
- **Full Host restart reattach (`n = 5`):** Stops Host #1 mid-stream after piece `1/12` arrives on WS (detaching `LocalDaemon` while Broker + Agent keep running), spawns fresh Host #2 on the same `dataDir` and `brokerRoot`, confirms identical broker PID reattached, and measures from Host #2 spawn until resumed stream progress lands on WS (and verifies all `12/12` pieces persisted).

| Metric                                                  | Iterations |   Run 1 p50 |   Run 1 p95 |   Run 2 p50 |   Run 2 p95 | Dropped | Orphans |
| ------------------------------------------------------- | ---------: | ----------: | ----------: | ----------: | ----------: | ------: | ------: |
| Broker socket disconnect -> `session.attach` replay     |         10 |     1.54 ms |     2.75 ms |     1.91 ms |     2.19 ms |       0 |       0 |
| Full Host restart -> broker reattach + live stream sync |          5 | 1,769.52 ms | 1,789.91 ms | 1,736.84 ms | 1,769.18 ms |       0 |       0 |

### 4.4 Concurrent Sessions: 1, 20, and 100 Sessions (Idle, Active Streaming, Post-Release)

Workload per tier: open `N` distinct agents & conversations (`1` session per agent), sample idle whole process-tree memory, then launch `N` simultaneous `BENCH_STREAM count=20 delay_ms=25 payload_bytes=128` turns (`20 * N` total streamed events), sample peak active memory every `80 ms`, verify every piece in SQLite (`0` dropped), release all sessions via `sessions.releaseProject(projectId)`, sample post-release retained Host+Broker memory (`0` child processes), and finally stop Broker + Host (`0` orphan processes).

#### Run 1 Summary

| Sessions (`N`) | Procs (`3N+2`) | 0-Sess PSS (MB) | Idle Tree PSS / RSS (MB) | Active Peak PSS / RSS (MB) | Active Burst (ms) | Throughput (ev/s \| turns/s) | Post-Release Retained PSS (MB) | Retained Delta (MB) | Dropped | Orphans |
| -------------: | -------------: | --------------: | -----------------------: | -------------------------: | ----------------: | ---------------------------: | -----------------------------: | ------------------: | ------: | ------: |
|              1 |              5 |          323.91 |          385.99 / 578.38 |            387.09 / 579.54 |            502.24 |                 39.8 \| 1.99 |                         340.78 |              +16.87 |       0 |       0 |
|             20 |             62 |          325.53 |      1,125.91 / 3,628.96 |        1,162.11 / 3,666.41 |            740.75 |               540.0 \| 27.00 |                         418.29 |              +92.76 |       0 |       0 |
|            100 |            302 |          340.74 |     4,070.91 / 16,341.51 |       4,126.39 / 16,403.25 |          1,937.59 |             1,032.2 \| 51.61 |                         541.13 |             +200.39 |       0 |       0 |

#### Run 2 Summary

| Sessions (`N`) | Procs (`3N+2`) | 0-Sess PSS (MB) | Idle Tree PSS / RSS (MB) | Active Peak PSS / RSS (MB) | Active Burst (ms) | Throughput (ev/s \| turns/s) | Post-Release Retained PSS (MB) | Retained Delta (MB) | Dropped | Orphans |
| -------------: | -------------: | --------------: | -----------------------: | -------------------------: | ----------------: | ---------------------------: | -----------------------------: | ------------------: | ------: | ------: |
|              1 |              5 |          328.78 |          390.03 / 582.45 |            391.11 / 583.60 |            500.41 |                 40.0 \| 2.00 |                         344.75 |              +15.97 |       0 |       0 |
|             20 |             62 |          324.42 |      1,108.51 / 3,608.14 |        1,117.27 / 3,618.12 |            702.72 |               569.2 \| 28.46 |                         395.89 |              +71.47 |       0 |       0 |
|            100 |            302 |          326.19 |     4,025.25 / 16,291.18 |       4,093.93 / 16,366.07 |          1,956.36 |             1,022.3 \| 51.12 |                         530.47 |             +204.28 |       0 |       0 |

#### Per-Role PSS Breakdown (Host vs Broker vs Agent/Shim Children)

| Tier & Phase                  |     Run 1 Host PSS |   Run 1 Broker PSS |     Run 1 Children PSS |     Run 2 Host PSS |   Run 2 Broker PSS |     Run 2 Children PSS |
| ----------------------------- | -----------------: | -----------------: | ---------------------: | -----------------: | -----------------: | ---------------------: |
| `N=1` 0-session baseline      |          191.46 MB |          132.45 MB |                0.00 MB |          195.53 MB |          133.25 MB |                0.00 MB |
| `N=1` idle / active peak      | 200.16 / 201.17 MB | 126.25 / 126.25 MB |       59.58 / 59.67 MB | 203.36 / 204.35 MB | 127.04 / 127.04 MB |       59.62 / 59.72 MB |
| `N=1` post-release retained   |          208.29 MB |          132.49 MB |                0.00 MB |          211.46 MB |          133.28 MB |                0.00 MB |
| `N=20` 0-session baseline     |          194.68 MB |          130.85 MB |                0.00 MB |          192.06 MB |          132.36 MB |                0.00 MB |
| `N=20` idle / active peak     | 228.33 / 260.48 MB | 118.71 / 120.74 MB |     778.87 / 780.89 MB | 240.48 / 246.63 MB | 120.29 / 120.50 MB |     747.73 / 750.15 MB |
| `N=20` post-release retained  |          284.92 MB |          133.37 MB |                0.00 MB |          262.50 MB |          133.39 MB |                0.00 MB |
| `N=100` 0-session baseline    |          208.53 MB |          132.21 MB |                0.00 MB |          194.96 MB |          131.24 MB |                0.00 MB |
| `N=100` idle / active peak    | 336.23 / 377.96 MB | 130.09 / 132.15 MB | 3,604.59 / 3,616.28 MB | 311.44 / 367.59 MB | 130.18 / 131.08 MB | 3,583.63 / 3,595.26 MB |
| `N=100` post-release retained |          395.08 MB |          146.05 MB |                0.00 MB |          384.77 MB |          145.70 MB |                0.00 MB |

### 4.5 Key Baseline Takeaways for N1–N7 Blood Comparison

1. **Cold start floor:** Node Host + `tsx` takes ~`1.86 s` p50 alone and ~`2.98 s` p50 with detached `SessionBroker` startup; full Host restart recovery is dominated by that same `~1.75 s` cold boot (`1.54–1.91 ms` for the broker socket reattach itself).
2. **Baseline idle footprint:** An empty Node Host + SessionBroker consumes ~`324–341 MB` PSS (`~195 MB` Host + `~132 MB` Broker) before opening a single session.
3. **Per-session scaling & post-release retention:** At `N = 100`, whole process-tree PSS reaches ~`4.09–4.13 GB` (`~16.4 GB` RSS) across `302` Node processes (`~36 MB` PSS per session across 1 agent + 2 `local-mcp-shim.mjs` processes, plus `~1.7 MB` per session inside Host). After releasing all 100 sessions (0 children remaining), Host + Broker still retain `+200–204 MB` PSS over the 0-session baseline (`~186–190 MB` retained in Host V8 heap/views, `~14 MB` in Broker).
4. **Repeatability:** Across Run 1 and Run 2, cold start p50 varied by `< 0.1%`, `N = 100` active peak PSS varied by `0.8%`, `N = 100` throughput varied by `1.0%`, and every run completed with `0` dropped events and `0` orphan processes.

## 5. Exact Rerun Commands

Run the full N0 baseline benchmark (default profile: 5 cold starts, 20 stream + 20 tool iterations, 10 socket + 5 full-host reattach iterations, and `N = 1, 20, 100` concurrent sessions):

```bash
export PATH="/tmp/yuki-blood-0.0.25:/tmp/yuki-llvm-21.1.8/usr/bin:/opt/alma-server/runtime:$PATH"
export LD_LIBRARY_PATH="/tmp/yuki-llvm-21.1.8/usr/lib64${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"

pnpm exec node scripts/blood-n0-baseline.mjs
```

Export machine-readable JSON alongside human output:

```bash
pnpm exec node scripts/blood-n0-baseline.mjs --json-out /tmp/yuki-n0-baseline.json
```

Quick smoke check (`N = 1, 10` sessions, reduced iteration counts):

```bash
pnpm exec node scripts/blood-n0-baseline.mjs --quick
```

Re-run the N0–N3 targeted Vitest baseline suite:

```bash
pnpm exec vitest run \
  apps/host/test/{session-open,session-lifecycle,session-store,session-fold-replay,session-resilience}.test.ts \
  apps/host/test/{local-daemon,broker-reattach-fixes,p6-module-boundaries,p6-ssh-disconnect-replay}.test.ts \
  apps/remote/test/daemon.test.ts
```
