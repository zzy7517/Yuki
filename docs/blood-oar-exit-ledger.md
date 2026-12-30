# Blood OAR Exit Ledger (`w6-n2-oar-exit` -> Wave 8)

- **Wave 6 baseline commit**: `07e1f55b` (`origin/blood-migration-guide`, incorporating `8838aaeb` `sessions/blood/*` modular split & `c16b96fc` launch-option validation)
- **Wave 7 base commit**: `d326a21b` (`origin/blood-migration-guide`, pre-Wave-7 integration)
- **Wave 8 base commit**: `c6270b12` (`origin/blood-migration-guide`, post-Wave-7 integration)
- **Target**: Retire `@botiverse/oar 0.159.1` completely from production runtime execution and shrink `@botiverse/oar` imports across Yuki until the final package uninstall is clean and mechanical.
- **Wave 8 Track 1 (`w8-remote-oar-purge`) landed**:
  - Purged all **13** pure-type/capability `@botiverse/oar` imports across `apps/remote/src/daemon/` (`daemon-state.ts`, `mcp-bridges.ts`, `permissions.ts`, `records.ts`, `rpc.ts`, `services.ts` top-level type import, `session-capabilities.ts`, `session-delivery.ts`, `session-environment.ts`, `session-lifecycle.ts`, `session-options.ts`, `session-rpc.ts`, `session-start.ts`), replacing them with `@yuki/runtimes` structural contracts and local `installedSessionCapabilities` (zero runtime change; dynamic `--with-runtimes` `oar`/`kernel` loaders untouched).
  - Migrated `apps/host/test/blood-acp-oar-n2.test.ts` (the final 2 `@botiverse/oar` test imports in `apps/host/test/`) to `@yuki/runtimes` + host-local `session-kernel.ts` (**0** direct imports across all of `apps/host/src/` and `apps/host/test/`).
  - Dropped `"@botiverse/oar": "0.159.1"` from `apps/host/package.json` (workspace manifests carrying `@botiverse/oar` reduced from **7 -> 2**: ONLY `apps/remote/package.json` and `packages/runtimes/package.json`; `pnpm-lock.yaml` synchronized in `cf44dca8`).
- **Wave 7 OAR-exit & N7 convergence landed**:
  - **Track 1 (`w7-oar-mcp-and-pkgs`, Blocker 1 + Blocker 4)**: implemented zero-OAR `serveMcpTools` HTTP/SSE JSON-RPC MCP tool server in `@yuki/mcp-bridge`, introduced protocol types and runtime error codecs (`@yuki/remote-protocol/runtime-errors`) with structural `[Symbol.hasInstance]`, and removed direct references to `@botiverse/oar` (**0 lines / 0 files**, including `package.json`) from `apps/client`, `packages/machine-library`, `packages/mcp-bridge`, and `packages/remote-protocol`.
  - **Track 2 (`w7-oar-test-harness`, Blocker 5)**: migrated scripted sessions and refusal fixtures off `@botiverse/oar/testing`. Antigravity and Vibe mapping tests now exercise the Host mirror projection.
  - **Track 3 (`w7-oar-runtimes-tier23`, Blocker 3)**: replaced local kernel (`local-kernel.ts`), structural contracts (`contracts.ts`), and Cursor skills parser (`cursor-skills.ts`), isolating every remaining `@botiverse/oar` reference in `packages/runtimes/src/` into a single quarantine file (`packages/runtimes/src/oar-boundary.ts`, 4 grep matches in 1 file).
  - **Track 4 (`w7-host-legacy-cleanup`, Blocker 2 + N7 launcher)**: cleared all `@botiverse/oar` code imports from `apps/host/src/` (**0 code imports**; only 1 doc comment in `apps/host/src/ssh/node-runtime.ts:76`) with local `session-kernel.ts`, `oar-helpers.ts`, and `runtime-contracts.ts`, and landed the N7 standalone Blood Host launcher (`apps/host/src/blood-host-launcher.ts`).
  - **Integration alignment**: unified `UnsupportedOptionError` across `@yuki/runtimes` and `@yuki/remote-protocol/runtime-errors` (single shared class with structural `[Symbol.hasInstance]` on all 6 runtime error classes), migrated `apps/remote/src/daemon/session-options.ts` `UnsupportedOptionError` to `@yuki/runtimes`, and swapped the remaining 6 error-class tests + `local-mcp-bridge.test.ts` off `@botiverse/oar`.
- **Production routing landed in Wave 6 Track 1**:
  - `apps/host/src/runtime-adapters.ts`: added `RuntimeAdapterMode` (`"auto" | "acp" | "oar"`), `RuntimeAdapterRoutingConfig`, `isBloodAcpAdapterRuntime()`, `resolveRuntimeAdapterMode()`, and `resolveHostBloodAdapterLaunch()` (including first-class bare `"acp"` support & fail-closed `YUKI_RUNTIME_ADAPTERS` validation).
  - `apps/host/src/local-daemon/index.ts`: added `LocalDaemonOptions.runtimeAdapters`, synchronous `ownsBloodSession()`, and async `LocalDaemon.resolveBloodLaunch()`, routing installed/configured Lody vendor adapters (`codex` -> `acp-extension-codex`, `claude` -> `acp-extension-claude`), Tier-1 native ACP CLIs (`opencode`, `antigravity`, `grok`, `vibe`, `codebuddy`, `devin`, `kimi`), and `acp` / `acp.<slug>` directly through Blood ACP Client (`52edc06c`) with zero `oar-adapter.ts` / `@botiverse/oar` calls (preserving `c16b96fc` `thinkingLevel` -> `effort` forwarding).
  - `apps/host/src/sessions/{session-host,turns,recovery,index}.ts`, `apps/host/src/sessions/blood/{drivers,wire}.ts`, and `apps/host/src/host.ts`: wired `isBloodSession` + async `resolveBloodLaunch` into `startHost()` / `Sessions`, forwarding verified `profileHome` -> scrubbed `envPairs`, `hasProfileEnv`, and `leaderEnforcement` into Blood `session.start` gated fail-closed on `"session.acpEnvV1"` (`BLOOD_ACP_ENV_CAPABILITY`), while failing closed (`AdapterDependencyError`, `fallbackToOar: false`) on missing adapters, symlink/isolation violations, or unverified Leader launches.
  - `packages/runtimes/src/contracts.ts`: introduced zero-bloat local Yuki structural contract types + 1-line `utcInstantFromDate` helper (exported via `@yuki/runtimes`) eliminating **57** pure type/helper `@botiverse/oar` imports across `packages/runtimes/src/` (11 files) and `apps/host/src/` (46 files).

---

## 1. Exact `git grep "@botiverse/oar"` Count: Before vs Wave 6 vs Post-Wave-7 vs Post-Wave-8 Track 1

This historical table ends at `84b8b787`. Count literal matches, including comments and type references, with `git grep -n "@botiverse/oar" 84b8b787 -- ':!docs/blood-oar-exit-ledger.md'`. It does not measure transitive imports or the size of the implementation.

After lockfile sync, `c01de9d6` had 70 matches in 29 files. At that revision the production Vibe adapter still imported `@botiverse/oar/community` in `oar-boundary.ts`. The remote error codec uses `@yuki/runtimes/contracts` so it can load without initializing that registry.

| Surface                                  | Pre-W6 (`07e1f55b`) Lines / Files | Post-W6 Lines / Files | Post-W7 (`c6270b12`) Lines / Files | Post-W8 T1 Lines / Files | Total Delta (vs `07e1f55b`) |
| ---------------------------------------- | --------------------------------: | --------------------: | ---------------------------------: | -----------------------: | --------------------------: |
| `apps/host/src/`                         |                           82 / 76 |               36 / 30 |                            1 / 1\* |                  1 / 1\* |      **-81 lines (-98.8%)** |
| `packages/runtimes/src/`                 |                           20 / 18 |              11 / 8\* |                            4 / 1\* |                  4 / 1\* |      **-16 lines (-80.0%)** |
| `apps/remote/src/`                       |                           23 / 16 |               23 / 16 |                            23 / 16 |               **10 / 4** |      **-13 lines (-56.5%)** |
| `apps/client/src/`                       |                             1 / 1 |                 1 / 1 |                          **0 / 0** |                **0 / 0** |       **-1 line (-100.0%)** |
| `packages/machine-library/src/`          |                             3 / 3 |                 3 / 3 |                          **0 / 0** |                **0 / 0** |      **-3 lines (-100.0%)** |
| `packages/mcp-bridge/src/`               |                             1 / 1 |                 1 / 1 |                          **0 / 0** |                **0 / 0** |       **-1 line (-100.0%)** |
| `packages/remote-protocol/src/`          |                             3 / 2 |                 3 / 2 |                          **0 / 0** |                **0 / 0** |      **-3 lines (-100.0%)** |
| `package.json` (workspace manifests)     |                             7 / 7 |                 7 / 7 |                              3 / 3 |                **2 / 2** |       **-5 lines (-71.4%)** |
| `apps/host/test/`                        |                           96 / 66 |             97 / 67\* |                           15 / 7\* |             **13 / 6\*** |      **-83 lines (-86.5%)** |
| `apps/remote/test/`                      |                            14 / 8 |                14 / 8 |                              6 / 3 |                    6 / 3 |       **-8 lines (-57.1%)** |
| `packages/runtimes/test/`                |                             9 / 6 |                 9 / 6 |                            2 / 2\* |                  2 / 2\* |       **-7 lines (-77.8%)** |
| `scripts/`                               |                             4 / 2 |                 4 / 2 |                              4 / 2 |                    4 / 2 |                           0 |
| `pnpm-workspace.yaml` + `pnpm-lock.yaml` |                            12 / 2 |                12 / 2 |                             12 / 2 |                   12 / 2 |                           0 |
| `docs/` (excluding this ledger)          |                            19 / 5 |                19 / 5 |                             21 / 6 |                   21 / 6 |                    +2 lines |
| **Subtotal (excl. `docs/`)**             |                     **275 / 208** |         **221 / 153** |                        **70 / 37** |              **54 / 23** |     **-221 lines (-80.4%)** |
| **Total repo (excl. this ledger)**       |                     **294 / 213** |         **240 / 158** |                        **91 / 43** |              **75 / 29** |     **-219 lines (-74.5%)** |

> \*Exact post-Wave-8 Track 1 non-import / quarantine breakdown:
>
> - `apps/client/`, `packages/machine-library/`, `packages/mcp-bridge/`, `packages/remote-protocol/`: **0 lines / 0 files** (source, tests, and `package.json` contain no direct OAR imports).
> - `apps/host/`: **0 code imports** across both `src/` and `test/`, and `"@botiverse/oar"` removed from `apps/host/package.json` — remaining matches are 1 doc comment in `apps/host/src/ssh/node-runtime.ts:76` and 13 non-import lines in `apps/host/test/` (`broker-reattach-fixes.test.ts` 6 deployment-fingerprint literals, `ssh-node.test.ts` 2 Node-floor check lines, and 5 doc comments across `blood-n7-full-host-e2e.test.ts`, `blood-n7-standalone-e2e.test.ts`, `blood-oar-exit-n2.test.ts`, `fixtures/oar-free-testing.ts` x2).
> - `packages/runtimes/src/`: **1 isolated file** — `packages/runtimes/src/oar-boundary.ts` (4 matches: header comment L4 + `@botiverse/oar` L37/L63 + `@botiverse/oar/community` L38).
> - `apps/remote/src/`: **10 lines / 4 files** — all 13 pure-type/capability daemon imports eliminated; only `daemon-services.ts` (2 dynamic imports), `oar-adapter.ts` (1 type import + 2 dynamic imports), `services.ts` (4 `typeof import(...)` annotations for `--with-runtimes`), and `main.ts` (1 banner line) remain.
> - `apps/remote/test/`: 6 lines across 3 files (`agent-profiles.test.ts`, `services-env.test.ts`, `relay.test.ts`).
> - `packages/runtimes/test/`: 2 lines across 2 files (`admin.test.ts:13` `vi.mock("@botiverse/oar")`, `agent-profiles.test.ts:212` comment).
> - `package.json`: only **2** manifests remain (`apps/remote/package.json`, `packages/runtimes/package.json`); `pnpm-lock.yaml` synchronized in `cf44dca8`.

---

## 2. Eliminated Imports & Decoupled Symbols (57 Files Cleared)

### 2.1 `packages/runtimes/src/` (11 files cleared, excluding the legacy adapter boundary)

| File                                      | Removed `@botiverse/oar` Symbols                                               | Replacement (`packages/runtimes/src/contracts.ts`)                                       |
| ----------------------------------------- | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| `packages/runtimes/src/account-usage.ts`  | `type AccountUsageSnapshot`, `AccountUsageWindow`, `Runtime`, `SessionOptions` | `AccountUsageRuntime`, `AccountUsageSnapshot`, `AccountUsageWindow`, `SessionEnvOverlay` |
| `packages/runtimes/src/agent-profiles.ts` | `type Runtime`, `SessionOptions`                                               | `ProfileLogoutRuntime`, `SessionEnvOverlay`                                              |
| `packages/runtimes/src/bug-review.ts`     | `type SessionOptions`                                                          | `RuntimeSessionOptionsPatch`                                                             |
| `packages/runtimes/src/cursor-home.ts`    | `type McpServer`, `SessionOptions`                                             | `McpServer`, `SessionEnvOverlay`                                                         |
| `packages/runtimes/src/cursor-models.ts`  | `type ModelEntry`                                                              | `ModelEntry`                                                                             |
| `packages/runtimes/src/cursor-probe.ts`   | `type AvailableInstallation`, `InstallationSnapshot`, `ListModelsResult`       | `AvailableInstallation`, `InstallationSnapshot`, `ListModelsResult`                      |
| `packages/runtimes/src/dictation.ts`      | `type Runtime`                                                                 | `DictationRuntime`                                                                       |
| `packages/runtimes/src/leader.ts`         | `type RefusedSessionOptions`, `SessionOptions`                                 | `RefusedSessionOptions`, `RuntimeSessionOptionsPatch`                                    |
| `packages/runtimes/src/magpie-usage.ts`   | **`utcInstantFromDate` (runtime value)**, `type AccountUsageWindow`            | Local `utcInstantFromDate`, `AccountUsageWindow`                                         |
| `packages/runtimes/src/native-usage.ts`   | `type Session`, `TokenTotals`                                                  | `NativeUsageSession`, `TokenTotals`                                                      |
| `packages/runtimes/src/sign-in.ts`        | `type ProviderLoginInteraction`, `ProviderLoginPrompt`                         | `ProviderLoginInteraction`, `ProviderLoginPrompt`                                        |

### 2.2 `apps/host/src/` (46 Files Cleared — Zero `@botiverse/oar` Imports Remaining)

| File                                            | Removed Import Source & Symbols                                                                                | Replacement (`@yuki/runtimes`)                        |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `apps/host/src/agents.ts`                       | `@botiverse/oar`: `RefusedSessionOptions`                                                                      | `RefusedSessionOptions`                               |
| `apps/host/src/artifacts/tool-content.ts`       | `@botiverse/oar/mcp`: `HostTool`, `HostToolContent`, `HostToolResult`                                          | `HostTool`, `HostToolContent`, `HostToolResult`       |
| `apps/host/src/artifacts/tools.ts`              | `@botiverse/oar/mcp`: `HostTool`, `HostToolResult`                                                             | `HostTool`, `HostToolResult`                          |
| `apps/host/src/attachments.ts`                  | `@botiverse/oar`: `InputImage`                                                                                 | `InputImage`                                          |
| `apps/host/src/collab/tools.ts`                 | `@botiverse/oar/mcp`: `HostTool`, `HostToolResult`                                                             | `HostTool`, `HostToolResult`                          |
| `apps/host/src/conversations/compose-reply.ts`  | `@botiverse/oar`: `InputImage`                                                                                 | `InputImage`                                          |
| `apps/host/src/conversations/execution.ts`      | `@botiverse/oar`: `InputImage`                                                                                 | `InputImage`                                          |
| `apps/host/src/conversations/questions.ts`      | `@botiverse/oar`: `UserQuestionAnswer`                                                                         | `UserQuestionAnswer`                                  |
| `apps/host/src/conversations/reply-briefing.ts` | `@botiverse/oar`: `InputImage`                                                                                 | `InputImage`                                          |
| `apps/host/src/conversations/reply-runs.ts`     | `@botiverse/oar`: `InputImage`                                                                                 | `InputImage`                                          |
| `apps/host/src/conversations/reply-turn.ts`     | `@botiverse/oar`: `InputOrigin`                                                                                | `InputOrigin`                                         |
| `apps/host/src/plugins/generative-ui/tools.ts`  | `@botiverse/oar/mcp`: `HostTool`, `HostToolResult`                                                             | `HostTool`, `HostToolResult`                          |
| `apps/host/src/plugins/manager.ts`              | `@botiverse/oar/mcp`: `HostTool`                                                                               | `HostTool`                                            |
| `apps/host/src/plugins/memory-log/tools.ts`     | `@botiverse/oar/mcp`: `HostTool`, `HostToolResult`                                                             | `HostTool`, `HostToolResult`                          |
| `apps/host/src/plugins/types.ts`                | `@botiverse/oar/mcp`: `HostTool`                                                                               | `HostTool`                                            |
| `apps/host/src/product.ts`                      | `@botiverse/oar/mcp`: `HostTool`                                                                               | `HostTool`                                            |
| `apps/host/src/schedules/tools.ts`              | `@botiverse/oar/mcp`: `HostTool`, `HostToolResult`                                                             | `HostTool`, `HostToolResult`                          |
| `apps/host/src/sessions/blood/approvals.ts`     | `@botiverse/oar`: `AnswerQuestionOutcome`, `UserQuestionAnswer`                                                | Same types from `@yuki/runtimes`                      |
| `apps/host/src/sessions/blood/commit.ts`        | `@botiverse/oar`: `TokenTotals`                                                                                | `TokenTotals`                                         |
| `apps/host/src/sessions/blood/controls.ts`      | `@botiverse/oar`: `GoalSetOptions`, `InputImage`                                                               | Same types from `@yuki/runtimes`                      |
| `apps/host/src/sessions/blood/drivers.ts`       | `@botiverse/oar`: `CommandEntry`                                                                               | `CommandEntry`                                        |
| `apps/host/src/sessions/blood/holds.ts`         | `@botiverse/oar`: `InputImage`                                                                                 | `InputImage`                                          |
| `apps/host/src/sessions/connections.ts`         | `@botiverse/oar`: `CommandEntry`                                                                               | `CommandEntry`                                        |
| `apps/host/src/sessions/context-sources.ts`     | `@botiverse/oar`: `ContextBreakdown`                                                                           | `ContextBreakdown`                                    |
| `apps/host/src/sessions/controls.ts`            | `@botiverse/oar`: `UserQuestionAnswer`, `AnswerQuestionOutcome`, `InputOrigin`, `InputImage`, `GoalSetOptions` | Same types from `@yuki/runtimes`                      |
| `apps/host/src/sessions/failure.ts`             | `@botiverse/oar`: `CredentialProblem`, `FailureClass`                                                          | `CredentialProblem`, `FailureClass`                   |
| `apps/host/src/sessions/store.ts`               | `@botiverse/oar`: `ContextBreakdown`                                                                           | `ContextBreakdown`                                    |
| `apps/host/src/sessions/tool-content.ts`        | `@botiverse/oar`: `ToolOutputPart`                                                                             | `ToolOutputPart`                                      |
| `apps/host/src/sessions/tool-servers.ts`        | `@botiverse/oar`: `McpServer`                                                                                  | `McpServer`                                           |
| `apps/host/src/sessions/turns.ts`               | `@botiverse/oar`: `InputImage`, `InputOrigin`                                                                  | `InputImage`, `InputOrigin`                           |
| `apps/host/src/ssh/mcp-bridge.ts`               | `@botiverse/oar`: `McpServer`                                                                                  | `McpServer`                                           |
| `apps/host/src/subscription/reading.ts`         | `@botiverse/oar`: `AccountUsageUnsupportedReason`, `AccountUsageWindow`                                        | `AccountUsageUnsupportedReason`, `AccountUsageWindow` |
| `apps/host/src/swarms/tools.ts`                 | `@botiverse/oar/mcp`: `HostTool`, `HostToolResult`                                                             | `HostTool`, `HostToolResult`                          |
| `apps/host/src/tasks/briefing.ts`               | `@botiverse/oar`: `InputImage`                                                                                 | `InputImage`                                          |
| `apps/host/src/tasks/bug-review.ts`             | `@botiverse/oar/mcp`: `HostTool`                                                                               | `HostTool`                                            |
| `apps/host/src/tasks/conversation-host.ts`      | `@botiverse/oar/mcp`: `HostTool`                                                                               | `HostTool`                                            |
| `apps/host/src/tasks/conversation-tools.ts`     | `@botiverse/oar/mcp`: `HostTool`                                                                               | `HostTool`                                            |
| `apps/host/src/tasks/conversation.ts`           | `@botiverse/oar`: `InputImage`                                                                                 | `InputImage`                                          |
| `apps/host/src/tasks/discovery.ts`              | `@botiverse/oar/mcp`: `HostTool`                                                                               | `HostTool`                                            |
| `apps/host/src/tasks/leader-round-budget.ts`    | `@botiverse/oar/mcp`: `HostTool`, `HostToolResult`                                                             | `HostTool`, `HostToolResult`                          |
| `apps/host/src/tasks/locate-session.ts`         | `@botiverse/oar/mcp`: `HostTool`, `HostToolResult`                                                             | `HostTool`, `HostToolResult`                          |
| `apps/host/src/tasks/runner.ts`                 | `@botiverse/oar`: `RefusedSessionOptions`                                                                      | `RefusedSessionOptions`                               |
| `apps/host/src/tasks/tool-input.ts`             | `@botiverse/oar/mcp`: `HostToolResult`                                                                         | `HostToolResult`                                      |
| `apps/host/src/tasks/tools.ts`                  | `@botiverse/oar/mcp`: `HostTool`                                                                               | `HostTool`                                            |
| `apps/host/src/tasks/worker-runtime.ts`         | `@botiverse/oar/mcp`: `HostTool`                                                                               | `HostTool`                                            |
| `apps/host/src/usage/counters.ts`               | `@botiverse/oar`: `TokenTotals`                                                                                | `TokenTotals`                                         |

---

## 3. Review Status of the 6 Blockers to Final `@botiverse/oar` Uninstall

- **Blocker 1 (Host MCP HTTP Tool Server)**: **CLEARED in Wave 7** (`@yuki/mcp-bridge` `serveMcpTools`).
- **Blocker 4 (4 Pure-Type Workspace Packages + `apps/host`)**: **CLEARED in Wave 7 & Wave 8 Track 1** (`apps/client`, `packages/machine-library`, `packages/mcp-bridge`, `packages/remote-protocol`, and `apps/host` all dropped `"@botiverse/oar"` from `package.json` with **0** direct imports).
- **Blocker 5 (Test Harness)**: Scripted sessions and refusal tests no longer import `@botiverse/oar/testing`. [Antigravity and Vibe](../apps/host/src/sessions/acp-children.ts) child events are projected from raw ACP frames in the Host mirror when no task event was supplied. The [mirror regression](../apps/host/test/session-kernel-delivery.test.ts) checks session isolation and duplicate suppression. This covers replay, not live vendor CLIs.
- **Blocker 2 (Host Legacy Imports vs Remote Daemon)**:
  - `apps/host/`: **CLEARED** (**0** direct imports in `apps/host/src/` and `apps/host/test/`; `"@botiverse/oar"` dropped from `apps/host/package.json`).
  - `apps/remote/src/`: reduced to **10 lines / 4 files** (`daemon-services.ts`, `oar-adapter.ts`, `services.ts` dynamic loader types, `main.ts` banner) + 2 remote test files (`apps/remote/test/agent-profiles.test.ts`, `apps/remote/test/services-env.test.ts`). Retires once Blood Remote Daemon (`yuki-server remote-daemon`) replaces `apps/remote/src/daemon/oar-adapter.ts`.
- **Blocker 3 (Tier-2/3 OAR Runtime Registry & Provider-Auth Facades)**:
  - Quarantined to a **single file** in Wave 7: `packages/runtimes/src/oar-boundary.ts` (4 grep matches in a 521-line file at `c01de9d6` covering `defaultRuntimes`, `createPiRuntime`, `createVibeRuntime`, provider-auth facades for `qwen`/`opencode`/`pi`, branded `UtcInstant` bridge) + `packages/runtimes/test/admin.test.ts` mock. Retires once Tier-2/3 runtimes and provider-auth facades land natively.
- **Blocker 6 (Packaging, Fingerprints, Patches & Lockfile Cleanup)**:
  - Remaining: `apps/host/src/ssh/node-runtime.ts:76` comment & `apps/host/test/ssh-node.test.ts`, `apps/host/test/broker-reattach-fixes.test.ts` fingerprint literals, `apps/remote/test/relay.test.ts`, `scripts/remote.mjs`, `scripts/mac-desktop-host.test.mjs`, `patches/@botiverse__oar@0.159.1.patch`, `pnpm-workspace.yaml`, **2** remaining `package.json` manifests (`apps/remote`, `packages/runtimes`), and final `pnpm-lock.yaml` regeneration.

---

## 4. Verification Evidence (`w6-n2-oar-exit`)

- `apps/host/test/blood-oar-exit-n2.test.ts`:
  - Proves formal `startHost()` runs `codex` (`acp-extension-codex` backed by offline `52edc06c` `acp-extensions/agent.mjs`), `claude` (`acp-extension-claude`), and Tier-1 `opencode` (`opencode acp`) directly through Blood Broker + Blood ACP Client with `Sessions.open`, `Live.prompt`, and `LocalDaemon.bloodLaunchFor` (`oar-adapter.ts`) all poisoned (`0` calls; `driverKind === "acp"`; `oarAdapterPid === null`).
  - Proves account switching (`profileId` A -> B) isolates `CODEX_HOME` and `CLAUDE_CONFIG_DIR` inside the actual spawned Blood ACP child process with zero credential bleed (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `LD_PRELOAD` all scrubbed), and Leader `restricted: true` fails closed (`code: "leader_unsupported"`, `fallbackToOar: false`) when unverified while enforcing `"yuki"`-only MCP and `YUKI_LEADER=1` / `YUKI_CODEX_SANDBOX=read-only` when verified.
  - Proves missing adapter binaries report exact missing executables (`acp-extension-codex`, `codex`, `acp-extension-claude`, `claude`, `opencode`) with `fallbackToOar: false` and zero OAR fallback.
- `apps/host/test/blood-runtime-adapters-n2.test.ts` (all green)
- `apps/host/test/runtime-bindings.test.ts` (all green)
- `apps/host/test/blood-cp1-formal-host.test.ts` (all green — zero regression on existing OAR/Blood CP1 formal host paths)
- `packages/runtimes/test/*` (all 18 test files green)
