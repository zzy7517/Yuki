# Yuki N1–N3 Blood Broker Cutover: Paired Node vs Blood Benchmark & Deletion Ledger

This report documents the Wave 5 Track 3 (`w5-n1-n3-cutover`) Linux x64 default broker cutover from Node.js `SessionBroker` to compiled native Blood `yuki-server broker`, the paired head-to-head Node vs Blood benchmark executed on the same machine against the identical offline mock ACP agent fixture, and the honest symbol-deletion and remaining-boundary ledger for `apps/host/src/local-daemon/` and `apps/host/src/sessions/`.

## 1. Environment & Cutover Identity

| Field                  | Value                                                                                                                                          |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Root Git SHA           | `9ce893929b03adff9658e0925289ee9707899c98` (`swarm-w5-n1-n3-cutover-ac8b1b64`)                                                                 |
| Timestamp (UTC)        | `2026-12-29T15:43:21Z` (paired ACP run) / `2026-12-29T15:44:52Z` (secondary OAR compare)                                                       |
| Operating System       | Rocky Linux 9.7 (Blue Onyx)                                                                                                                    |
| Kernel                 | `Linux 5.14.0-687.45.1.el9_8.x86_64 x86_64 GNU/Linux`                                                                                          |
| glibc                  | `ldd (GNU libc) 2.34`                                                                                                                          |
| CPU                    | `AMD EPYC Processor` (16 vCPU, x86_64)                                                                                                         |
| Host RAM               | 15 GiB RAM (6.6 GiB available at test time), 8.0 GiB swap                                                                                      |
| Node.js (`pnpm exec`)  | `v24.22.3`                                                                                                                                     |
| Blood Compiler         | `blood 0.0.25 (store vintage #e480e909)`                                                                                                       |
| LLVM / Clang           | `clang version 21.1.8 (RESF 21.1.8-2.el9)`                                                                                                     |
| Compiled Native Binary | `native/server/dist/yuki-server` (3.5 MiB, `sha256: 84aa1feab321c681b17d09e9293118ab8dd87f0f73810a1dd14fb2f16e95a4f0`)                         |
| Benchmark Harness      | [scripts/blood-n0-baseline.mjs](../scripts/blood-n0-baseline.mjs) (`sha256: 88241b31320f733cb95335bdcf25703ba75198a8a570294dce3762eec12f882d`) |
| Process Memory Source  | Linux `/proc/<pid>/smaps_rollup` (`Pss` + `Rss`, whole process tree, zero unreadable PIDs)                                                     |

## 2. Default Linux x64 Cutover Policy (`LocalDaemon`)

Implemented in [apps/host/src/local-daemon/index.ts](../apps/host/src/local-daemon/index.ts) (`resolveBrokerBackend`, `bloodBrokerAutoSupported`, `resolveBloodBrokerBinary`) and verified in [apps/host/test/blood-cutover-default-n3.test.ts](../apps/host/test/blood-cutover-default-n3.test.ts):

| Platform / Arch                                         | `YUKI_BROKER_BACKEND` (or `options.backend`) | `yuki-server` Binary        | Resolved Backend                 | Behavior                                                                                       |
| ------------------------------------------------------- | -------------------------------------------- | --------------------------- | -------------------------------- | ---------------------------------------------------------------------------------------------- |
| `linux` / `x64`                                         | unset or `auto` (default)                    | Present                     | **Blood** (`yuki-server broker`) | Default cutover; isolated `gen-blood-<sha12>` root                                             |
| `linux` / `x64`                                         | unset or `auto`                              | Missing (clean CI checkout) | **Node** (`broker-main.ts`)      | Clean fallback; never breaks clean-checkout `pnpm test`                                        |
| `linux` / `x64`                                         | `node`                                       | Present or missing          | **Node** (`broker-main.ts`)      | Explicit emergency rollback switch                                                             |
| `linux` / `x64`                                         | `blood`                                      | Present                     | **Blood** (`yuki-server broker`) | Explicit opt-in                                                                                |
| `linux` / `x64`                                         | `blood`                                      | Missing                     | **Throws** (fail-closed)         | Refuses silent fallback when Blood is explicitly requested                                     |
| `win32` / any                                           | unset or `auto`                              | Present or missing          | **Node**                         | Clean fallback (Blood broker unsupported on Windows)                                           |
| `win32` / any                                           | `blood`                                      | Present or missing          | **Throws** (fail-closed)         | Explicit rejection on Windows                                                                  |
| `darwin` / `arm64`, `darwin` / `x64`, `linux` / `arm64` | unset or `auto`                              | Present or missing          | **Node**                         | Unverified platforms fall back cleanly under `auto`                                            |
| Non-Windows POSIX                                       | `blood`                                      | Present / Missing           | **Blood** / **Throws**           | Explicit POSIX opt-in; fail-closed if binary missing                                           |
| Any                                                     | Invalid non-empty string                     | Any                         | **Throws** (fail-closed)         | Prevents silent typo fallback (e.g. `YUKI_BROKER_BACKEND=nod`)                                 |
| `linux` / `x64`                                         | `auto` + `options.withRuntimes`              | Present                     | **Node**                         | Keeps CJS `--with-runtimes` integration fixtures on Node unless `backend: "blood"` is explicit |

**Dual-generation rollback safety:** When `options.fingerprint` and `YUKI_BROKER_FINGERPRINT` are unset, Blood brokers compute a `blood-<sha12>` generation fingerprint (hashing the `yuki-server` binary) distinct from Node's `<sha12>` fingerprint (`defaultBrokerFingerprint()`). Switching between Blood and `YUKI_BROKER_BACKEND=node` on the same `dataDir` therefore isolates their `gen-*` sockets and drains the prior generation cleanly instead of colliding on the same socket.

## 3. Primary Paired Benchmark: Node vs Blood (`--backend both`, Same Mock ACP Fixture)

Both backends ran back-to-back on the exact same machine, under the same isolated temp root, driving the exact same offline mock ACP agent process (`node scripts/blood-n0-baseline.mjs --acp-worker`, speaking JSON-RPC 2.0 ACP v1 over stdio), through the same formal Node `startHost()` (84 SQLite migrations) and `@yuki/client-transport` Wire WebSocket client:

- **Node path:** `startHost()` -> `LocalDaemon (backend: "node")` -> `broker-main.ts` (`@yuki/remote/daemon`) -> minimal CJS OAR ACP adapter (`bench-acp-runtime.cjs`) -> `--acp-worker`.
- **Blood path:** `startHost()` -> `LocalDaemon (backend: "blood")` -> compiled `yuki-server broker` (`session.engineV1` + `session.commitBatchV1` + `acp_client.blood`) -> `--acp-worker` (zero `oar-adapter.ts`, zero TS `Fold`/`Live`).
- Total paired suite wall time: **`57.09 s`**.

### 3.1 Cold Startup to Ready (`n = 5` interleaved launches per backend)

| Metric                                                       |        Node p50 |        Node p95 |         Node min / max |       Blood p50 |       Blood p95 |        Blood min / max |                     Blood vs Node (p50) | Orphans |
| ------------------------------------------------------------ | --------------: | --------------: | ---------------------: | --------------: | --------------: | ---------------------: | --------------------------------------: | ------: |
| Host ready (`startHost` + 84 SQL migrations)                 |     1,833.85 ms |     1,898.26 ms | 1,730.88 / 1,898.26 ms |     1,780.15 ms |     1,997.30 ms | 1,756.86 / 1,997.30 ms |                       -53.70 ms (-2.9%) |   0 / 0 |
| **Broker cold boot delta (`ensureConnected` + UDS `hello`)** | **1,121.29 ms** | **1,222.81 ms** | 1,017.52 / 1,222.81 ms |   **111.40 ms** |   **112.08 ms** |     109.21 / 112.08 ms | **-1,009.89 ms (-90.1%, 10.1× faster)** |   0 / 0 |
| **Cold Host + Broker ready**                                 | **2,860.97 ms** | **3,121.07 ms** | 2,843.49 / 3,121.07 ms | **1,892.18 ms** | **2,107.78 ms** | 1,866.07 / 2,107.78 ms |                 **-968.79 ms (-33.9%)** |   0 / 0 |
| Full stack ready + WS `hello` (`GET /up` verified)           |     2,882.55 ms |     3,143.18 ms | 2,871.73 / 3,143.18 ms |     1,915.85 ms |     2,129.44 ms | 1,887.54 / 2,129.44 ms |                 **-966.70 ms (-33.5%)** |   0 / 0 |

### 3.2 First Meaningful Event Latency (Same Mock ACP Fixture, `n = 20` warm turns)

| Metric                                                 |                      Node |                     Blood |                       Blood vs Node |
| ------------------------------------------------------ | ------------------------: | ------------------------: | ----------------------------------: |
| Cold first turn visible marker (`count=4, delay_ms=0`) |        156.79 ms (`done`) |    **130.96 ms** (`done`) |              **-25.83 ms (-16.5%)** |
| Cold first turn complete (SQLite + WS)                 |                 156.96 ms |             **131.02 ms** |              **-25.94 ms (-16.5%)** |
| Warm first visible marker p50 (`n = 20`)               |                  20.33 ms |              **20.27 ms** |            -0.06 ms (-0.3%, parity) |
| Warm first visible marker p95 (`n = 20`)               |              **25.81 ms** |                  26.58 ms |                    +0.77 ms (+3.0%) |
| Warm first visible marker mean / min / max             |  21.45 / 18.99 / 26.21 ms |  22.14 / 18.11 / 43.64 ms | +0.69 ms mean (+17.43 ms max spike) |
| Warm 4-piece turn complete p50 / p95                   |          20.39 / 25.86 ms |          20.29 / 26.65 ms |         -0.10 ms p50 / +0.79 ms p95 |
| Dropped events / Errors / Orphans                      | 0 / 0 / 0 (84/84 markers) | 0 / 0 / 0 (84/84 markers) |                           0 / 0 / 0 |

### 3.3 Concurrent Sessions: `N = 1` and `N = 20` (Idle, Active Streaming, Post-Release)

Workload per tier: open `N` distinct `acp` agents & conversations, sample idle whole process-tree PSS/RSS, launch `N` simultaneous `BENCH_STREAM count=20 delay_ms=25 payload_bytes=128` turns (`20` markers at `N = 1`, `400` markers at `N = 20`), sample peak active PSS every `80 ms`, verify every marker in exact per-session order in BOTH SQLite `session_entry` and WebSocket replies, call `sessions.releaseProject(projectId)`, verify `0` live broker sessions and `0` child processes remain, sample post-release retained PSS, and stop Broker + Host verifying `0` orphan processes.

#### Summary Table (Whole Process-Tree Linux PSS & Throughput)

| Tier & Backend     | Procs | Open All (ms) | Active Burst (ms) | Throughput (ev/s \| turns/s) | 0-Sess PSS (KiB / MiB) | Idle Tree PSS (KiB / MiB) | Active Peak PSS (KiB / MiB) | Post-Release Retained PSS (KiB / MiB) | Retained Delta (MiB) | Dropped / Err / Orphans |
| ------------------ | ----: | ------------: | ----------------: | ---------------------------: | ---------------------: | ------------------------: | --------------------------: | ------------------------------------: | -------------------: | ----------------------: |
| **`N = 1` Node**   |     3 |        181.76 |            507.22 |                 39.4 \| 1.97 |       328,833 / 321.13 |          351,767 / 343.52 |            352,914 / 344.64 |                      332,289 / 324.50 |                +3.37 |               0 / 0 / 0 |
| **`N = 1` Blood**  |     3 |    **135.77** |            527.92 |                 37.9 \| 1.89 |   **205,789 / 200.97** |      **230,534 / 225.13** |        **231,479 / 226.05** |                  **204,776 / 199.98** |            **-0.99** |               0 / 0 / 0 |
| **`N = 20` Node**  |    22 |    **697.04** |        **717.33** |           **557.6 \| 27.88** |       344,591 / 336.51 |          758,200 / 740.43 |            794,748 / 776.12 |                      433,692 / 423.53 |               +87.02 |               0 / 0 / 0 |
| **`N = 20` Blood** |    22 |      1,816.49 |            735.58 |               543.8 \| 27.19 |   **222,685 / 217.47** |      **643,764 / 628.68** |        **680,948 / 664.99** |                  **304,691 / 297.55** |           **+80.08** |               0 / 0 / 0 |

#### Exact Per-Role Linux PSS Breakdown (Host vs Broker vs Agent Children, KiB / MiB)

| Tier & Phase                |            Node Host PSS |          Node Broker PSS | Node Children (`acpAgent`) PSS |           Blood Host PSS |         Blood Broker PSS | Blood Children (`acpAgent`) PSS |  Broker PSS Ratio |
| --------------------------- | -----------------------: | -----------------------: | -----------------------------: | -----------------------: | -----------------------: | ------------------------------: | ----------------: |
| `N = 1` 0-session baseline  | 201,194 KiB (196.48 MiB) | 127,639 KiB (124.65 MiB) |               0 KiB (0.00 MiB) | 201,730 KiB (197.00 MiB) | **4,059 KiB (3.96 MiB)** |                0 KiB (0.00 MiB) | **31.4× smaller** |
| `N = 1` idle                | 201,689 KiB (196.96 MiB) | 126,369 KiB (123.41 MiB) |         23,709 KiB (23.15 MiB) | 200,262 KiB (195.57 MiB) | **5,090 KiB (4.97 MiB)** |          25,182 KiB (24.59 MiB) | **24.8× smaller** |
| `N = 1` active peak         | 202,420 KiB (197.68 MiB) | 126,369 KiB (123.41 MiB) |         24,125 KiB (23.56 MiB) | 200,813 KiB (196.11 MiB) | **5,095 KiB (4.98 MiB)** |          25,571 KiB (24.97 MiB) | **24.8× smaller** |
| `N = 1` post-release        | 204,507 KiB (199.71 MiB) | 127,782 KiB (124.79 MiB) |               0 KiB (0.00 MiB) | 199,628 KiB (194.95 MiB) | **5,148 KiB (5.03 MiB)** |                0 KiB (0.00 MiB) | **24.8× smaller** |
| `N = 20` 0-session baseline | 211,987 KiB (207.02 MiB) | 132,604 KiB (129.50 MiB) |               0 KiB (0.00 MiB) | 218,620 KiB (213.50 MiB) | **4,065 KiB (3.97 MiB)** |                0 KiB (0.00 MiB) | **32.6× smaller** |
| `N = 20` idle               | 256,061 KiB (250.06 MiB) | 120,536 KiB (117.71 MiB) |       381,603 KiB (372.66 MiB) | 248,265 KiB (242.45 MiB) | **5,734 KiB (5.60 MiB)** |        389,765 KiB (380.63 MiB) | **21.0× smaller** |
| `N = 20` active peak        | 286,358 KiB (279.65 MiB) | 120,649 KiB (117.82 MiB) |       387,741 KiB (378.65 MiB) | 279,109 KiB (272.57 MiB) | **6,174 KiB (6.03 MiB)** |        395,665 KiB (386.39 MiB) | **19.5× smaller** |
| `N = 20` post-release       | 298,690 KiB (291.69 MiB) | 135,002 KiB (131.84 MiB) |               0 KiB (0.00 MiB) | 298,482 KiB (291.49 MiB) | **6,209 KiB (6.06 MiB)** |                0 KiB (0.00 MiB) | **21.7× smaller** |

## 4. Secondary Comparison: Non-ACP OAR Runtime Tax (`--compare --rounds 2 --sessions 1 --acp`)

To keep this benchmark completely honest for non-ACP OAR runtimes (which still launch the on-demand `apps/remote/src/daemon/oar-adapter.ts` subprocess on Blood), we also ran 2 interleaved rounds of `node` (OAR + 2× `local-mcp-shim.mjs`) vs `blood` (Blood Broker + lazy `oar-adapter.ts`) vs `blood-acp` (Blood Broker + native `acp_client.blood`) at `N = 1`:

| Arm (`N = 1`, 2 rounds)            |  WS `hello` p50 | First Turn Output p50 | Start-to-Output p50 | Warm Output p50 | Idle Tree PSS (Round 0 / Round 1) |          Broker PSS |               Adapter / Shim PSS |   Post-Release 1 s Procs / Live | Orphans |
| ---------------------------------- | --------------: | --------------------: | ------------------: | --------------: | --------------------------------: | ------------------: | -------------------------------: | ------------------------------: | ------: |
| `node` (OAR)                       |     3,021.50 ms |             138.28 ms |         3,233.38 ms |        29.36 ms |          376.81 / — MiB (5 procs) |          117.43 MiB |              32.42 MiB (2× shim) |                2 procs / 0 live |       0 |
| `blood` (Blood + `oar-adapter.ts`) | **1,825.39 ms** |           1,125.13 ms |         3,002.62 ms |    **18.97 ms** |     334.95 / 333.95 MiB (4 procs) |        **4.96 MiB** | 111.56 / 109.43 MiB (1× adapter) | 3 procs (adapter warm) / 0 live |       0 |
| `blood-acp` (Blood Native ACP)     | **1,859.84 ms** |         **117.61 ms** |     **2,036.04 ms** |    **19.12 ms** | **227.27 / 232.32 MiB** (3 procs) | **5.06 / 5.04 MiB** |                     **0.00 MiB** |                2 procs / 0 live |       0 |

## 5. Honest Analysis: Wins, Parity, and Regressions / Remaining Bottlenecks

### Measured Wins

1. **Broker cold boot is 10.1× faster (`111.40 ms` vs `1,121.29 ms` p50):** Eliminating Node + `tsx` + `@yuki/remote/daemon` startup saves ~`969 ms` on every cold Host+Broker launch (`1,892.18 ms` vs `2,860.97 ms` p50).
2. **Broker memory footprint drops by 95–97% (`21×–32×` smaller):** Native Blood `yuki-server broker` holds `4,059 KiB` (`3.96 MiB`) PSS at 0 sessions and only **`5,734–6,174 KiB` (`5.60–6.03 MiB`)** PSS even with **20 active concurrent sessions** — saving **`~115–129 MiB` PSS** per machine relative to the `118–135 MiB` Node `SessionBroker`.
3. **Whole-tree memory drops `-118 MiB` (-34.5%) at `N = 1` and `-112 MiB` (-15.1%) at `N = 20`**, and post-release retained tree PSS drops **`-126 MiB` (-29.7%)** at `N = 20` (`297.55 MiB` vs `423.53 MiB`) with `0` leaked broker sessions and `0` orphan processes.
4. **Cold single-session ACP first turn is 16.5% faster (`130.96 ms` vs `156.79 ms`)**, and warm single-session latency is at full statistical parity (`20.27 ms` vs `20.33 ms` p50).
5. **Reliability:** `0` dropped events across every scenario (including `400/400` in-order markers per session at `N = 20` in both SQLite and WebSocket replies), `0` errors, `0` leaked sessions after `releaseProject`, and `0` post-shutdown orphan processes.

### Honest Regressions & Remaining Bottlenecks

1. **`N = 20` concurrent session open wall time regressed (`1,816.49 ms` Blood vs `697.04 ms` Node, +2.6×):** In `native/server/broker.blood`, `session.start` for ACP spawns the child process and blocks the broker event loop while waiting for ACP `initialize` + `session/new` (~85–90 ms per Node `--acp-worker` spawn × 20 sequential handshakes ≈ 1.8 s), whereas Node `SessionBroker` runs all 10 handshakes in each batch concurrently. Making ACP `initialize`/`session/new` non-blocking in `yuki-server broker` is a clear follow-up optimization for high-fanout cold starts.
2. **Slight active-burst & tail-latency overhead (`735.58 ms` vs `717.33 ms` at `N = 20`, -2.5% throughput; warm max `43.64 ms` vs `26.21 ms`):** Blood's `session.commitBatch` -> Node Host SQLite `COMMIT` -> `session.commitAck` handshake crosses the Unix domain socket per batch, whereas Node folds in-process inside Host. This IPC hop disappears once N7 standalone Blood Host runs the SQLite engine in-process with `SessionEngine`.
3. **Node Host process still accounts for `196–292 MiB` PSS (and `~80 MiB` post-release V8 heap retention after `N = 20`):** N1–N3 replaces only the Broker and SessionEngine; eliminating the ~200–290 MiB Host PSS floor requires N7 standalone Blood Host cutover.
4. **Non-ACP OAR runtimes pay a lazy `oar-adapter.ts` tax (`+1,125 ms` on the first OAR turn, `+110 MiB` PSS for the shared adapter process):** Blood Native ACP avoids this completely (`0 MiB` adapter), while OAR-only CLIs pay it once until migrated to native ACP or native Blood drivers.
5. **Mock ACP agent children dominate `N = 20` tree memory (`~380–390 MiB` across 20 Node processes):** Identical on both backends because the benchmark's mock ACP worker is itself a Node.js process.

## 6. Honest Symbol Deletion & Remaining-Boundary Ledger

### Deleted / Cleaned Symbols & Bug Fixes in Wave 5 Track 3

| File                                                                                                                                                                                                                                                         | Symbol / Change                                                                                                                                                                    | Action                  | Reason / Evidence                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [apps/host/src/local-daemon/index.ts](../apps/host/src/local-daemon/index.ts)                                                                                                                                                                                | `YUKI_LOCAL_BROKER_BACKEND`                                                                                                                                                        | **Deleted**             | Obsolete undocumented env flag (0 external callers repo-wide); superseded by canonical `YUKI_BROKER_BACKEND=node\|blood\|auto`.                                                                                                                                    |
| [apps/host/src/local-daemon/index.ts](../apps/host/src/local-daemon/index.ts)                                                                                                                                                                                | Silent `try/catch` fallback + repeated `resolveBrokerBackend()` / `existsSync` in `LocalDaemon.backendKind`                                                                        | **Deleted / replaced**  | Previously caught explicit `backend: "blood"` errors and silently reported `"node"`, and re-ran `existsSync` on every `bloodLaunchFor`/`supportsBloodRuntime` call. Resolved once fail-closed in `LocalDaemon` constructor.                                        |
| [apps/host/src/local-daemon/index.ts](../apps/host/src/local-daemon/index.ts)                                                                                                                                                                                | Empty-string env shadow bug (`explicit?.trim() ?? process.env.YUKI_BLOOD_SERVER_BIN?.trim()`)                                                                                      | **Fixed**               | `""` is non-nullish and previously blocked fallback to `defaultBloodServerBin`; replaced with `nonEmpty()`.                                                                                                                                                        |
| [apps/host/src/sessions/fold.ts](../apps/host/src/sessions/fold.ts)                                                                                                                                                                                          | `Fold.prototype.reportedCache`, `ReportedMeta.cache`                                                                                                                               | **Deleted**             | Verified 0 callers across `apps/`, `packages/`, and `scripts/` (neither production nor tests); `#takeUsage().cache` kept for `Fold.end()` trailing `extraUsage.cacheReported`.                                                                                     |
| [apps/host/src/sessions/context-sources.ts](../apps/host/src/sessions/context-sources.ts)                                                                                                                                                                    | `export` modifier on `sanitizeDetailItems`                                                                                                                                         | **Removed dead export** | Internal-only helper called only on line 294 of `context-sources.ts` (0 external importers repo-wide).                                                                                                                                                             |
| [apps/host/src/sessions/retirement.ts](../apps/host/src/sessions/retirement.ts), [apps/host/src/sessions/session-state.ts](../apps/host/src/sessions/session-state.ts) & [apps/host/src/sessions/blood-engine.ts](../apps/host/src/sessions/blood-engine.ts) | `SessionRetirement` (all release/clear/remodel/retire/task methods), `SessionState.letGo`/`openOf`, `BloodSessionClient.managedSessions()`/`disposeById()`/`#canReuse` model check | **Cutover bug fix**     | Wired Blood session disposal, working-task deferral, model-change reopen, dead-session reattach recovery, and cascade-safe task disposal across all retirement paths (preventing leaked Blood broker sessions and stale model reuse on Linux x64 default cutover). |

### Remaining TS Boundaries (Intentionally Kept — Not Dead)

| Boundary                                                                                                                     | Files                                                                                                                         | Why Still Required                                                                                                                                                                                                                                                                                                                                                      | Planned Removal Milestone                          |
| ---------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| Node local broker fallback                                                                                                   | `apps/host/src/local-daemon/{broker-main.ts,local-mcp-shim.mjs}` and Node spawn branch in `index.ts`                          | Required for Windows (Blood broker unsupported), macOS / Linux arm64 (unverified under `auto`), clean CI checkouts without compiled `yuki-server`, `YUKI_BROKER_BACKEND=node` emergency rollback, and CJS `--with-runtimes` tests (`broker-reattach-fixes`, `agent-resilience`, `interrupted-turn-continuation`).                                                       | N7 / cross-platform Blood release                  |
| Legacy TS session engine (`Live`, `Fold`, `SessionOpening`, `SessionRejoin`, `SessionLifecycle`, `SessionConnections`, etc.) | `apps/host/src/sessions/{live,fold,opening,rejoin,lifecycle,connections,turns,recovery,controls,retirement,session-state}.ts` | Still actively executed by: (1) SSH remote machines (`apps/host/src/ssh/runtimes.ts`), (2) in-process test `runtimes` injection (`localDaemon: false`), (3) Node fallback platforms/checkouts, and (4) existing Node regression suites (`session-open`, `session-lifecycle`, `session-store`, `session-fold-replay`, `session-resilience`, `p6-ssh-disconnect-replay`). | N5 (SSH Blood remote) + N7 (Standalone Blood Host) |
| Host SQLite single-writer & Wire views                                                                                       | `apps/host/src/sessions/{store,views,wire,owner,context-report,context-sources}.ts`, `blood-engine.ts`                        | Bridges Blood `session.commitBatchV1` envelopes into Node Host SQLite (`SessionStore.applyCommitBatch`) and ADR-0012 Wire views while Host remains Node.js.                                                                                                                                                                                                             | N7 (Standalone Blood Host)                         |

## 7. Exact Rerun Commands

```bash
# Build compiled native Blood binary (Linux x64)
pnpm exec node scripts/native.mjs server:build

# Run full paired Node vs Blood benchmark (5 cold starts, 20 warm event turns, N=1 & N=20 concurrent ACP sessions)
pnpm exec node scripts/blood-n0-baseline.mjs --backend both

# Run single backend only or quick smoke profile
pnpm exec node scripts/blood-n0-baseline.mjs --backend blood --quick
pnpm exec node scripts/blood-n0-baseline.mjs --backend node --quick

# Run secondary Node vs Blood-OAR vs Blood-ACP comparison
pnpm exec node scripts/blood-n0-baseline.mjs --compare --rounds 2 --sessions 1 --acp

# Run harness unit tests
pnpm exec node --test scripts/blood-n0-baseline.test.mjs

# Run all targeted cutover + N1–N3 Vitest suites
pnpm exec vitest run \
  apps/host/test/blood-cutover-default-n3.test.ts \
  apps/host/test/local-daemon.test.ts \
  apps/host/test/session-open.test.ts \
  apps/host/test/session-lifecycle.test.ts \
  apps/host/test/session-store.test.ts \
  apps/host/test/session-fold-replay.test.ts \
  apps/host/test/session-resilience.test.ts \
  apps/host/test/broker-reattach-fixes.test.ts \
  apps/host/test/blood-cp1-formal-host.test.ts \
  apps/host/test/blood-n3-parity.test.ts \
  apps/host/test/blood-broker-n1.test.ts
```
