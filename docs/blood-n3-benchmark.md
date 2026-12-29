# Yuki N1–N3 Blood Broker Cutover: Paired Node vs Blood Benchmark & Deletion Ledger

## Wave 6 acceptance rerun · 2026-12-30

Linux x64, Node 24.22.3, Blood 0.0.25, working tree based on `d326a21b` with the acceptance fixes. Server SHA-256 `e340510f4f071b98081302d794373a885374c105d94ed8b8fe2fbb1b8924abe3`. Reproduce with `node scripts/blood-n0-baseline.mjs --backend both --sessions 1,20,100 --json-out /tmp/yuki-paired.json` after building the server.

The [harness](../scripts/blood-n0-baseline.mjs) issues all N requests together and times the last first-turn completion. This includes launching the offline agents and handling replies. Each burst sends 20 markers per session. Persistent Host services count toward PSS and are checked for orphans after shutdown. All runs delivered every marker in order on the wire and in storage. No session processes remained after release or tracked workers after shutdown.

| Sessions | Node open (ms) | Blood open (ms) | Node events/s | Blood events/s | Node idle MiB | Blood idle MiB |
| -------: | -------------: | --------------: | ------------: | -------------: | ------------: | -------------: |
|        1 |         152.81 |          137.73 |          39.8 |           39.5 |        341.87 |         230.27 |
|       20 |         615.17 |          615.41 |         555.3 |          539.3 |        728.93 |         581.84 |
|      100 |        3012.32 |         2527.59 |        1155.3 |         1118.1 |       2120.02 |        1981.74 |

| Latency, ms                              | Samples per backend |    Node p50 / p95 |   Blood p50 / p95 |
| ---------------------------------------- | ------------------: | ----------------: | ----------------: |
| First visible reply, warm                |                  20 |     19.15 / 22.77 |     19.17 / 23.00 |
| ACP turn including one loopback MCP echo |                  20 |     18.23 / 20.96 |     20.15 / 25.98 |
| Host restart and live reattach           |                   5 | 1847.30 / 1903.02 | 1721.27 / 1845.78 |

Both backends first exposed the marker on completion in this sample. The mock ACP worker calls the same loopback tool directly. The task-specific Host bridge has [separate functional coverage](../apps/host/test/blood-cp1-formal-host.test.ts). All ten restarts kept the broker PID, observed the reply still working with an active session, and delivered the final 25 markers exactly once.

Blood reduced idle PSS and finished the 100-session launch sooner. Open times at 20 were nearly equal. Burst throughput was lower and tool turns took longer. The machine was shared with other tests. A shorter 10-marker smoke run showed an outlier of 88.1 Blood events/s at 100 sessions, so a single run cannot establish sustained throughput or a latency guarantee.

## Historical measurements

Sections 1–6 below refer to the earlier Wave 5 and Wave 6 snapshots. Their launch benchmark used batches of ten. Use the results above for simultaneous launch.

## 1. Environment & Cutover Identity

| Field                  | Value                                                                                                                                                |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Root Git SHA           | `64ece6fa7ade9539efc236d5d722042e2ef6fbe6` (`swarm-w6-n3-broker-parallel-05b4ce25`; Wave 5 baseline `9ce893929b03adff9658e0925289ee9707899c98`)      |
| Timestamp (UTC)        | `2026-12-29T16:45:47Z` (Wave 6 paired `N = 1, 20, 100` run) / `2026-12-29T15:43:21Z` (Wave 5 before-fix baseline)                                    |
| Operating System       | Rocky Linux 9.7 (Blue Onyx)                                                                                                                          |
| Kernel                 | `Linux 5.14.0-687.45.1.el9_8.x86_64 x86_64 GNU/Linux`                                                                                                |
| glibc                  | `ldd (GNU libc) 2.34`                                                                                                                                |
| CPU                    | `AMD EPYC Processor` (16 vCPU, x86_64)                                                                                                               |
| Host RAM               | 15 GiB RAM (6.6 GiB available at test time), 8.0 GiB swap                                                                                            |
| Node.js (`pnpm exec`)  | `v24.22.3`                                                                                                                                           |
| Blood Compiler         | `blood 0.0.25 (store vintage #e480e909)`                                                                                                             |
| LLVM / Clang           | `clang version 21.1.8 (RESF 21.1.8-2.el9)`                                                                                                           |
| Compiled Native Binary | `native/server/dist/yuki-server` (4.4 MiB, `DT_NEEDED=[libc.so.6]` only, `sha256: c93657e0ba160621220c95a9518b3d81dada28e33defa9d96fa80034795703d2`) |
| Benchmark Harness      | [scripts/blood-n0-baseline.mjs](../scripts/blood-n0-baseline.mjs) (`sha256: 68af023237133cbc4c5559ccb92956d057bf110e6399061a0c8eb7acfed73ebe`)       |
| Process Memory Source  | Linux `/proc/<pid>/smaps_rollup` (`Pss` + `Rss`, whole process tree, zero unreadable PIDs)                                                           |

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

## 3. Primary Paired Benchmark: Node vs Blood (`--backend both --sessions 1,20,100`, Same Mock ACP Fixture)

Both backends ran back-to-back on the exact same machine, under the same isolated temp root, driving the exact same offline mock ACP agent process (`node scripts/blood-n0-baseline.mjs --acp-worker`, speaking JSON-RPC 2.0 ACP v1 over stdio), through the same formal Node `startHost()` (84 SQLite migrations) and `@yuki/client-transport` Wire WebSocket client:

- **Node path:** `startHost()` -> `LocalDaemon (backend: "node")` -> `broker-main.ts` (`@yuki/remote/daemon`) -> minimal CJS OAR ACP adapter (`bench-acp-runtime.cjs`) -> `--acp-worker`.
- **Blood path:** `startHost()` -> `LocalDaemon (backend: "blood")` -> compiled `yuki-server broker` (`session.engineV1` + `session.commitBatchV1` + non-blocking `AcpOpening` in `acp_client.blood` / `broker_driver.blood` / `broker_rpc.blood`) -> `--acp-worker` (zero `oar-adapter.ts`, zero TS `Fold`/`Live`).
- Total paired suite wall time (`5` cold starts + `20` warm turns + `N = 1, 20, 100` concurrent tiers): **`93.57 s`**.

### 3.0 Before vs After: Non-Blocking Concurrent ACP `session.start` Regression Fix

In Wave 5, `broker_handle_session_start` called synchronous `AcpClient.spawn`, serializing every ACP `initialize` + `session/new` handshake on the broker event loop. Wave 6 Track 2 (`w6-n3-broker-parallel`) replaced this with non-blocking step-based `AcpOpening` (`AcpOpening.start` + non-blocking `AcpOpening.poll(..., 0)` inside `broker_poll_live_drivers`), preserving Postmortem 095 (`DriverRegistry.reserve` before spawn, `starting_host_ids` + process-group reap on timeout/error/client disconnect) and Postmortem 168 (shared open deadline):

| Tier (`openAllSessionsMs`) | Wave 5 Blood (Before, Sequential) | Wave 6 Blood (After, Parallel) | Wave 6 Node (Paired Same Run) |    Wave 6 Blood vs Wave 5 Blood |    Wave 6 Blood vs Node |
| -------------------------- | --------------------------------: | -----------------------------: | ----------------------------: | ------------------------------: | ----------------------: |
| `N = 1`                    |                         135.77 ms |                  **127.05 ms** |                     148.44 ms |                -8.72 ms (-6.4%) |  **-21.39 ms (-14.4%)** |
| **`N = 20`**               |         1,816.49 ms _(2.6× slow)_ |                  **461.73 ms** |                     604.88 ms | **-1,354.76 ms (3.93× faster)** | **-143.15 ms (-23.7%)** |
| **`N = 100`**              |                  _(not measured)_ |                **1,997.37 ms** |                   2,634.82 ms |                               — | **-637.45 ms (-24.2%)** |

### 3.1 Cold Startup to Ready (`n = 5` interleaved launches per backend)

| Metric                                                       |        Node p50 |        Node p95 |         Node min / max |       Blood p50 |       Blood p95 |        Blood min / max |                     Blood vs Node (p50) | Orphans |
| ------------------------------------------------------------ | --------------: | --------------: | ---------------------: | --------------: | --------------: | ---------------------: | --------------------------------------: | ------: |
| Host ready (`startHost` + 84 SQL migrations)                 |     1,909.46 ms |     3,806.25 ms | 1,860.59 / 3,806.25 ms |     1,870.81 ms |     1,949.93 ms | 1,864.39 / 1,949.93 ms |                       -38.65 ms (-2.0%) |   0 / 0 |
| **Broker cold boot delta (`ensureConnected` + UDS `hello`)** | **1,123.20 ms** | **1,127.01 ms** | 1,020.40 / 1,127.01 ms |   **110.33 ms** |   **111.71 ms** |     109.06 / 111.71 ms | **-1,012.87 ms (-90.2%, 10.2× faster)** |   0 / 0 |
| **Cold Host + Broker ready**                                 | **3,033.32 ms** | **4,933.26 ms** | 2,896.11 / 4,933.26 ms | **1,981.43 ms** | **2,061.07 ms** | 1,973.91 / 2,061.07 ms |               **-1,051.89 ms (-34.7%)** |   0 / 0 |
| Full stack ready + WS `hello` (`GET /up` verified)           |     3,056.83 ms |     4,964.29 ms | 2,916.99 / 4,964.29 ms |     2,006.21 ms |     2,084.11 ms | 1,995.37 / 2,084.11 ms |               **-1,050.62 ms (-34.4%)** |   0 / 0 |

### 3.2 First Meaningful Event Latency (Same Mock ACP Fixture, `n = 20` warm turns)

| Metric                                                 |                      Node |                     Blood |                     Blood vs Node |
| ------------------------------------------------------ | ------------------------: | ------------------------: | --------------------------------: |
| Cold first turn visible marker (`count=4, delay_ms=0`) |        143.67 ms (`done`) |    **139.39 ms** (`done`) |              **-4.28 ms (-3.0%)** |
| Cold first turn complete (SQLite + WS)                 |                 143.91 ms |             **139.45 ms** |              **-4.46 ms (-3.1%)** |
| Warm first visible marker p50 (`n = 20`)               |              **17.35 ms** |                  20.22 ms |                 +2.87 ms (+16.5%) |
| Warm first visible marker p95 (`n = 20`)               |              **19.47 ms** |                  25.98 ms |                 +6.51 ms (+33.4%) |
| Warm first visible marker mean / min / max             |  17.80 / 16.49 / 23.01 ms |  21.07 / 18.42 / 27.85 ms | +3.27 ms mean (+4.84 ms max diff) |
| Warm 4-piece turn complete p50 / p95                   |          17.37 / 19.53 ms |          20.29 / 26.01 ms |       +2.92 ms p50 / +6.48 ms p95 |
| Dropped events / Errors / Orphans                      | 0 / 0 / 0 (84/84 markers) | 0 / 0 / 0 (84/84 markers) |                         0 / 0 / 0 |

### 3.3 Concurrent Sessions: `N = 1`, `N = 20`, and `N = 100` (Idle, Active Streaming, Post-Release)

Workload per tier: open `N` distinct `acp` agents & conversations (in concurrent batches of 10), sample idle whole process-tree PSS/RSS, launch `N` simultaneous `BENCH_STREAM count=20 delay_ms=25 payload_bytes=128` turns (`20` markers at `N = 1`, `400` markers at `N = 20`, `2,000` markers at `N = 100`), sample peak active PSS every `80 ms`, verify every marker in exact per-session order in BOTH SQLite `session_entry` and WebSocket replies, call `sessions.releaseProject(projectId)`, verify `0` live broker sessions and `0` child processes remain, sample post-release retained PSS, and stop Broker + Host verifying `0` orphan processes.

#### Summary Table (Whole Process-Tree Linux PSS & Throughput)

| Tier & Backend      | Procs | Open All (ms) | Active Burst (ms) | Throughput (ev/s \| turns/s) | 0-Sess PSS (KiB / MiB) | Idle Tree PSS (KiB / MiB) | Active Peak PSS (KiB / MiB) | Post-Release Retained PSS (KiB / MiB) | Retained Delta (MiB) | Dropped / Err / Orphans |
| ------------------- | ----: | ------------: | ----------------: | ---------------------------: | ---------------------: | ------------------------: | --------------------------: | ------------------------------------: | -------------------: | ----------------------: |
| **`N = 1` Node**    |     3 |        148.44 |            499.16 |                 40.1 \| 2.00 |       324,067 / 316.47 |          348,108 / 339.95 |            349,675 / 341.48 |                      332,330 / 324.54 |                +8.07 |               0 / 0 / 0 |
| **`N = 1` Blood**   |     3 |    **127.05** |            501.52 |                 39.9 \| 1.99 |   **221,748 / 216.55** |      **250,217 / 244.35** |        **250,917 / 245.04** |                  **225,553 / 220.27** |            **+3.72** |               0 / 0 / 0 |
| **`N = 20` Node**   |    22 |        604.88 |        **676.41** |           **591.4 \| 29.57** |       347,003 / 338.87 |          759,835 / 742.03 |            793,696 / 775.09 |                      416,501 / 406.74 |               +67.87 |               0 / 0 / 0 |
| **`N = 20` Blood**  |    22 |    **461.73** |            757.17 |               528.3 \| 26.41 |   **203,568 / 198.80** |      **613,714 / 599.33** |        **649,267 / 634.05** |                  **286,321 / 279.61** |               +80.81 |               0 / 0 / 0 |
| **`N = 100` Node**  |   102 |      2,634.82 |          1,635.85 |             1,222.6 \| 61.13 |       341,576 / 333.57 |      2,211,981 / 2,160.14 |        2,308,380 / 2,254.28 |                      567,286 / 553.99 |              +220.42 |               0 / 0 / 0 |
| **`N = 100` Blood** |   102 |  **1,997.37** |      **1,561.59** |         **1,280.7 \| 64.04** |   **224,566 / 219.30** |  **2,095,804 / 2,046.68** |    **2,194,890 / 2,143.45** |                  **335,389 / 327.53** |          **+108.23** |               0 / 0 / 0 |

#### Exact Per-Role Linux PSS Breakdown (Host vs Broker vs Agent Children, KiB / MiB)

| Tier & Phase                 |            Node Host PSS |          Node Broker PSS | Node Children (`acpAgent`) PSS |           Blood Host PSS |           Blood Broker PSS | Blood Children (`acpAgent`) PSS |  Broker PSS Ratio |
| ---------------------------- | -----------------------: | -----------------------: | -----------------------------: | -----------------------: | -------------------------: | ------------------------------: | ----------------: |
| `N = 1` 0-session baseline   | 199,897 KiB (195.21 MiB) | 124,170 KiB (121.26 MiB) |               0 KiB (0.00 MiB) | 217,164 KiB (212.07 MiB) |   **4,584 KiB (4.48 MiB)** |                0 KiB (0.00 MiB) | **27.1× smaller** |
| `N = 1` idle                 | 201,266 KiB (196.55 MiB) | 124,184 KiB (121.27 MiB) |         22,658 KiB (22.13 MiB) | 211,713 KiB (206.75 MiB) |   **6,008 KiB (5.87 MiB)** |          32,496 KiB (31.73 MiB) | **20.7× smaller** |
| `N = 1` active peak          | 202,485 KiB (197.74 MiB) | 124,184 KiB (121.27 MiB) |         23,006 KiB (22.47 MiB) | 212,321 KiB (207.34 MiB) |   **6,008 KiB (5.87 MiB)** |          32,588 KiB (31.82 MiB) | **20.7× smaller** |
| `N = 1` post-release         | 205,463 KiB (200.65 MiB) | 126,867 KiB (123.89 MiB) |               0 KiB (0.00 MiB) | 219,477 KiB (214.33 MiB) |   **6,076 KiB (5.93 MiB)** |                0 KiB (0.00 MiB) | **20.9× smaller** |
| `N = 20` 0-session baseline  | 212,514 KiB (207.53 MiB) | 134,489 KiB (131.34 MiB) |               0 KiB (0.00 MiB) | 198,983 KiB (194.32 MiB) |   **4,585 KiB (4.48 MiB)** |                0 KiB (0.00 MiB) | **29.3× smaller** |
| `N = 20` idle                | 256,812 KiB (250.79 MiB) | 122,527 KiB (119.66 MiB) |       380,496 KiB (371.58 MiB) | 240,603 KiB (234.96 MiB) |   **6,761 KiB (6.60 MiB)** |        366,350 KiB (357.76 MiB) | **18.1× smaller** |
| `N = 20` active peak         | 286,930 KiB (280.21 MiB) | 122,649 KiB (119.77 MiB) |       384,117 KiB (375.11 MiB) | 272,051 KiB (265.67 MiB) |   **6,711 KiB (6.55 MiB)** |        370,505 KiB (361.82 MiB) | **18.3× smaller** |
| `N = 20` post-release        | 290,145 KiB (283.34 MiB) | 126,356 KiB (123.39 MiB) |               0 KiB (0.00 MiB) | 279,536 KiB (272.98 MiB) |   **6,785 KiB (6.63 MiB)** |                0 KiB (0.00 MiB) | **18.6× smaller** |
| `N = 100` 0-session baseline | 208,248 KiB (203.37 MiB) | 133,328 KiB (130.20 MiB) |               0 KiB (0.00 MiB) | 219,981 KiB (214.83 MiB) |   **4,585 KiB (4.48 MiB)** |                0 KiB (0.00 MiB) | **29.1× smaller** |
| `N = 100` idle               | 348,084 KiB (339.93 MiB) | 120,171 KiB (117.35 MiB) |   1,743,726 KiB (1,702.86 MiB) | 356,265 KiB (347.92 MiB) |   **9,495 KiB (9.27 MiB)** |    1,730,044 KiB (1,689.50 MiB) | **12.7× smaller** |
| `N = 100` active peak        | 402,843 KiB (393.40 MiB) | 134,135 KiB (130.99 MiB) |   1,771,402 KiB (1,729.88 MiB) | 422,153 KiB (412.26 MiB) | **11,895 KiB (11.62 MiB)** |    1,760,842 KiB (1,719.57 MiB) | **11.3× smaller** |
| `N = 100` post-release       | 417,609 KiB (407.82 MiB) | 149,677 KiB (146.17 MiB) |               0 KiB (0.00 MiB) | 323,386 KiB (315.81 MiB) | **12,003 KiB (11.72 MiB)** |                0 KiB (0.00 MiB) | **12.5× smaller** |

## 4. Secondary Comparison: Non-ACP OAR Runtime Tax (`--compare --rounds 2 --sessions 1 --acp`)

To keep this benchmark completely honest for non-ACP OAR runtimes (which still launch the on-demand `apps/remote/src/daemon/oar-adapter.ts` subprocess on Blood), we also ran 2 interleaved rounds of `node` (OAR + 2× `local-mcp-shim.mjs`) vs `blood` (Blood Broker + lazy `oar-adapter.ts`) vs `blood-acp` (Blood Broker + native `acp_client.blood`) at `N = 1`:

| Arm (`N = 1`, 2 rounds)            |  WS `hello` p50 | First Turn Output p50 | Start-to-Output p50 | Warm Output p50 | Idle Tree PSS (Round 0 / Round 1) |          Broker PSS |               Adapter / Shim PSS |   Post-Release 1 s Procs / Live | Orphans |
| ---------------------------------- | --------------: | --------------------: | ------------------: | --------------: | --------------------------------: | ------------------: | -------------------------------: | ------------------------------: | ------: |
| `node` (OAR)                       |     3,021.50 ms |             138.28 ms |         3,233.38 ms |        29.36 ms |          376.81 / — MiB (5 procs) |          117.43 MiB |              32.42 MiB (2× shim) |                2 procs / 0 live |       0 |
| `blood` (Blood + `oar-adapter.ts`) | **1,825.39 ms** |           1,125.13 ms |         3,002.62 ms |    **18.97 ms** |     334.95 / 333.95 MiB (4 procs) |        **4.96 MiB** | 111.56 / 109.43 MiB (1× adapter) | 3 procs (adapter warm) / 0 live |       0 |
| `blood-acp` (Blood Native ACP)     | **1,859.84 ms** |         **117.61 ms** |     **2,036.04 ms** |    **19.12 ms** | **227.27 / 232.32 MiB** (3 procs) | **5.06 / 5.04 MiB** |                     **0.00 MiB** |                2 procs / 0 live |       0 |

## 5. Historical performance analysis

### Measured Wins

1. **Broker cold boot is 10.2× faster (`110.33 ms` vs `1,123.20 ms` p50):** Eliminating Node + `tsx` + `@yuki/remote/daemon` startup saves **`~1,052 ms`** on every cold Host+Broker launch (`1,981.43 ms` vs `3,033.32 ms` p50).
2. **Batched ACP launch was faster on Blood at `N = 1`, `N = 20`, AND `N = 100`:** Non-blocking `AcpOpening` cut `N = 20` open-all time by **3.93× (`461.73 ms` vs `1,816.49 ms` before)**, beating Node (`604.88 ms`) by **23.7%**; at `N = 100`, Blood opens all 100 ACP sessions in **`1,997.37 ms` vs `2,634.82 ms` Node (-24.2%)** while keeping active sessions streaming uninterrupted.
3. **`N = 100` burst throughput exceeded Node in this sample (+4.8%):** Across 100 simultaneously streaming sessions (`2,000` markers), Blood completes the burst in **`1,561.59 ms` (`1,280.7 ev/s`, `64.04 turns/s`)** vs Node **`1,635.85 ms` (`1,222.6 ev/s`, `61.13 turns/s`)**.
4. **Broker memory footprint stays 11×–29× smaller even at 100 live sessions:** Native Blood `yuki-server broker` holds `4,584 KiB` (`4.48 MiB`) PSS at 0 sessions, `6,761 KiB` (`6.60 MiB`) at 20 sessions, and only **`9,495 KiB` (`9.27 MiB`) idle / `11,895 KiB` (`11.62 MiB`) peak at 100 concurrent sessions** — saving **`~111–134 MiB` Broker PSS** relative to Node's `117–146 MiB`.
5. **Post-release retained tree PSS drops `-226 MiB` (-40.9%) at `N = 100` (`327.53 MiB` vs `553.99 MiB`)** and `-127 MiB` (-31.3%) at `N = 20` (`279.61 MiB` vs `406.74 MiB`) with `0` leaked broker sessions and `0` orphan processes.
6. **Reliability:** `0` dropped events across every scenario (including `20/20` at `N = 1`, `400/400` at `N = 20`, and `2,000/2,000` at `N = 100` in exact per-session order in BOTH SQLite and WebSocket replies), `0` errors, `0` leaked sessions after `releaseProject`, and `0` post-shutdown orphan processes.

### Regressions and remaining bottlenecks

1. **Small warm single-session latency & `N = 20` burst overhead (`20.22 ms` vs `17.35 ms` warm p50; `757.17 ms` vs `676.41 ms` at `N = 20`):** Blood's `session.commitBatch` -> Node Host SQLite `COMMIT` -> `session.commitAck` handshake crosses the Unix domain socket per batch, and `broker_server.blood`'s 10 ms driver poll interval adds a few milliseconds of wake jitter on single-session turns. At `N = 100` high fan-out, Blood's native event loop overtakes Node (`1,280.7` vs `1,222.6 ev/s`), and the IPC hop disappears completely once N7 standalone Blood Host runs SQLite in-process with `SessionEngine`.
2. **Node Host process still accounts for `194–422 MiB` PSS (and `~81–108 MiB` post-release V8 heap retention after `N = 20 / 100`):** N1–N3 replaces only the Broker and SessionEngine; eliminating the ~200–400 MiB Host PSS floor requires N7 standalone Blood Host cutover.
3. **Non-ACP OAR runtimes pay a lazy `oar-adapter.ts` tax (`+1,125 ms` on the first OAR turn, `+110 MiB` PSS for the shared adapter process):** Blood Native ACP avoids this completely (`0 MiB` adapter), while OAR-only CLIs pay it once until migrated to native ACP or native Blood drivers.
4. **Mock ACP agent children dominate `N = 20` (`~370 MiB`) and `N = 100` (`~1.73 GiB`) tree memory:** Identical on both backends because the benchmark's mock ACP worker is itself a Node.js process.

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

# Run full paired Node vs Blood benchmark (5 cold starts, 20 warm event turns, N=1, 20 & 100 concurrent ACP sessions)
pnpm exec node scripts/blood-n0-baseline.mjs --backend both --sessions 1,20,100

# Run single backend only or quick smoke profile
pnpm exec node scripts/blood-n0-baseline.mjs --backend blood --quick
pnpm exec node scripts/blood-n0-baseline.mjs --backend node --quick

# Run secondary Node vs Blood-OAR vs Blood-ACP comparison
pnpm exec node scripts/blood-n0-baseline.mjs --compare --rounds 2 --sessions 1 --acp

# Run harness unit tests
pnpm exec node --test scripts/blood-n0-baseline.test.mjs

# Run all targeted cutover + N1–N3 + parallel ACP open Vitest suites
YUKI_REQUIRE_BLOOD_BIN=1 pnpm exec vitest run \
  apps/host/test/blood-broker-parallel-n3.test.ts \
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
