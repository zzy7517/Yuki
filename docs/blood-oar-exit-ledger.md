# Blood OAR Exit Ledger (`w6-n2-oar-exit`)

- **Baseline commit**: `07e1f55b` (`origin/blood-migration-guide`, incorporating `8838aaeb` `sessions/blood/*` modular split & `c16b96fc` launch-option validation)
- **Target**: Retire `@botiverse/oar 0.159.1` completely from production runtime execution and shrink `@botiverse/oar` imports across Yuki until the final package uninstall is clean and mechanical.
- **Production routing landed in Wave 6 Track 1**:
  - `apps/host/src/runtime-adapters.ts`: added `RuntimeAdapterMode` (`"auto" | "acp" | "oar"`), `RuntimeAdapterRoutingConfig`, `isBloodAcpAdapterRuntime()`, `resolveRuntimeAdapterMode()`, and `resolveHostBloodAdapterLaunch()` (including first-class bare `"acp"` support & fail-closed `YUKI_RUNTIME_ADAPTERS` validation).
  - `apps/host/src/local-daemon/index.ts`: added `LocalDaemonOptions.runtimeAdapters`, synchronous `ownsBloodSession()`, and async `LocalDaemon.resolveBloodLaunch()`, routing installed/configured Lody vendor adapters (`codex` -> `acp-extension-codex`, `claude` -> `acp-extension-claude`), Tier-1 native ACP CLIs (`opencode`, `antigravity`, `grok`, `vibe`, `codebuddy`, `devin`, `kimi`), and `acp` / `acp.<slug>` directly through Blood ACP Client (`52edc06c`) with zero `oar-adapter.ts` / `@botiverse/oar` calls (preserving `c16b96fc` `thinkingLevel` -> `effort` forwarding).
  - `apps/host/src/sessions/{session-host,turns,recovery,index}.ts`, `apps/host/src/sessions/blood/{drivers,wire}.ts`, and `apps/host/src/host.ts`: wired `isBloodSession` + async `resolveBloodLaunch` into `startHost()` / `Sessions`, forwarding verified `profileHome` -> scrubbed `envPairs`, `hasProfileEnv`, and `leaderEnforcement` into Blood `session.start` gated fail-closed on `"session.acpEnvV1"` (`BLOOD_ACP_ENV_CAPABILITY`), while failing closed (`AdapterDependencyError`, `fallbackToOar: false`) on missing adapters, symlink/isolation violations, or unverified Leader launches.
  - `packages/runtimes/src/contracts.ts`: introduced zero-bloat local Yuki structural contract types + 1-line `utcInstantFromDate` helper (exported via `@yuki/runtimes`) eliminating **57** pure type/helper `@botiverse/oar` imports across `packages/runtimes/src/` (11 files) and `apps/host/src/` (46 files).

---

## 1. Exact `git grep "@botiverse/oar"` Count: Before vs After

Measured directly with `git grep -n "@botiverse/oar"` across every tracked surface (excluding only this ledger document `docs/blood-oar-exit-ledger.md`):

| Surface                                  | Before (`07e1f55b`) Lines / Files | After Lines / Files |                  Delta | Import Files Cleared |
| ---------------------------------------- | --------------------------------: | ------------------: | ---------------------: | -------------------: |
| `apps/host/src/`                         |                           82 / 76 |             36 / 30 | **-46 lines (-56.1%)** |         **46 files** |
| `packages/runtimes/src/`                 |                           20 / 18 |            11 / 8\* |  **-9 lines (-45.0%)** |         **11 files** |
| `apps/remote/src/`                       |                           23 / 16 |             23 / 16 |                      0 |                    0 |
| `apps/client/src/`                       |                             1 / 1 |               1 / 1 |                      0 |                    0 |
| `packages/machine-library/src/`          |                             3 / 3 |               3 / 3 |                      0 |                    0 |
| `packages/mcp-bridge/src/`               |                             1 / 1 |               1 / 1 |                      0 |                    0 |
| `packages/remote-protocol/src/`          |                             3 / 2 |               3 / 2 |                      0 |                    0 |
| `package.json` (7 workspace manifests)   |                             7 / 7 |               7 / 7 |                      0 |                    0 |
| `apps/host/test/`                        |                           96 / 66 |           97 / 67\* |        +1 comment line |                    0 |
| `apps/remote/test/`                      |                            14 / 8 |              14 / 8 |                      0 |                    0 |
| `packages/runtimes/test/`                |                             9 / 6 |               9 / 6 |                      0 |                    0 |
| `scripts/`                               |                             4 / 2 |               4 / 2 |                      0 |                    0 |
| `pnpm-workspace.yaml` + `pnpm-lock.yaml` |                            12 / 2 |              12 / 2 |                      0 |                    0 |
| `docs/` (excluding this ledger)          |                            19 / 5 |              19 / 5 |                      0 |                    0 |
| **Subtotal (excl. `docs/`)**             |                     **275 / 208** |       **221 / 153** | **-54 lines (-19.6%)** |         **57 files** |
| **Total repo (excl. this ledger)**       |                     **294 / 213** |       **240 / 158** | **-54 lines (-18.4%)** |         **57 files** |

> \*Exact breakdown of the 3 non-import prose comment lines included in the raw `git grep` totals above:
>
> - `packages/runtimes/src/contracts.ts` lines 2 & 6 mention `@botiverse/oar` in its header doc comment (0 imports; actual import-bearing files in `packages/runtimes/src/` dropped from **18 -> 7**, with **11** files completely cleared).
> - `apps/host/test/blood-oar-exit-n2.test.ts` line 8 mentions `@botiverse/oar` in its header comment (0 imports).

---

## 2. Eliminated Imports & Decoupled Symbols (57 Files Cleared)

### 2.1 `packages/runtimes/src/` (11 Files Cleared — Zero `@botiverse/oar` Imports Remaining)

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

## 3. Exact Minimal Remaining Blockers to Remove `@botiverse/oar` From `package.json` & `pnpm-lock.yaml`

Every remaining `@botiverse/oar` dependency falls into **6 concrete, minimal blockers** (ordered for final purge):

### Blocker 1 — Host MCP HTTP Tool Server (`@botiverse/oar/mcp`: `serveMcpTools`)

- **Files (3)**:
  - `apps/host/src/mcp/browser.ts`
  - `apps/host/src/tasks/session-tools.ts`
  - `apps/host/src/tasks/tool-roles.ts`
  - (+ 2 test files: `apps/host/test/blood-task-tools.test.ts`, `apps/host/test/local-mcp-bridge.test.ts`, `apps/remote/test/library.test.ts`)
- **Action**: Move HTTP JSON-RPC MCP tool server into `@yuki/mcp-bridge` (or Blood MCP host server) using Yuki's local `HostTool` / `HostToolResult` contracts already in `@yuki/runtimes`.

### Blocker 2 — Legacy Node/OAR Session Runtime & On-Demand `oar-adapter.ts`

- **Host runtime value callers (6 files)**:
  - `apps/host/src/sessions/children.ts` (`@botiverse/oar/agents`: `createSubagents`, `formatReport`)
  - `apps/host/src/sessions/live.ts` (`@botiverse/oar/observe`: `userQuestionOf`)
  - `apps/host/src/sessions/launch.ts` (`installedSessionCapabilities`, `UnsupportedOptionError`)
  - `apps/host/src/sessions/opening.ts` (`SessionNotFoundError`, `SessionUnavailableError`)
  - `apps/host/src/sessions/voyage.ts` (`openVoyage`, `@botiverse/oar/observe`: `redactRecord`)
  - `apps/host/src/ssh/runtimes.ts`, `apps/host/src/ssh/session-mirror.ts` (`@botiverse/oar/kernel`: `createSessionKernel`, `sealSession`)
- **Host type-only files coupled to legacy `Live`/`Fold`/`ThinRuntime` (16 files)**:
  - `apps/host/src/conversations/{inventory,runtimes,wire}.ts`
  - `apps/host/src/host.ts` (`HostOptions.runtimes`)
  - `apps/host/src/schedules/execution.ts`
  - `apps/host/src/sessions/{accounting,commands,context,contexts,fold,native-child-steps,native-children,prompt-events,rejoin,session-profile,session-runtimes,title}.ts`
  - `apps/host/src/ssh/{session-record,thin-runtime}.ts`
- **Remote daemon (16 files in `apps/remote/src/`)**:
  - Runtime dynamic imports: `apps/remote/src/daemon/daemon-services.ts`, `apps/remote/src/daemon/oar-adapter.ts`
  - Type-only daemon files: `daemon-state.ts`, `mcp-bridges.ts`, `permissions.ts`, `records.ts`, `rpc.ts`, `services.ts`, `session-{capabilities,delivery,environment,lifecycle,options,rpc,start}.ts`
  - Banner string: `apps/remote/src/main.ts`
- **Action**: Once Tier-2/3 runtimes migrate off OAR and Blood Remote Daemon (`yuki-server remote-daemon`) replaces `apps/remote/src/daemon/oar-adapter.ts`, delete legacy TS `Live`/`Fold`/`ThinRuntime`/`oar-adapter.ts` and drop `LocalDaemon.bloodLaunchFor` OAR fallback branch.

### Blocker 3 — Tier-2/3 OAR Runtime Registry & Provider-Auth Facades (`packages/runtimes/src/`)

- **Files (9 hits across 7 files)**:
  - `packages/runtimes/src/offer.ts`: `defaultRuntimes`, `createPiRuntime`, `createRuntimeRegistry`, `createVibeRuntime` (`@botiverse/oar/community`)
  - `packages/runtimes/src/admin.ts`: `createOpencodeProviderAuth`, `createPiProviderAuth`, `createPiCliProviderAuth`, `createQwenProviderAuth`
  - `packages/runtimes/src/cursor-cli.ts`: `defineRuntime`, `@botiverse/oar/kernel` (`createSessionKernel`, `sealSession`, `withdrawHeld`)
  - `packages/runtimes/src/cursor-account-usage.ts` & `packages/runtimes/src/vibe-account-usage.ts`: OAR branded `UtcInstant` (`utcInstantFromDate`) required solely because their `AccountUsageReader` attaches to OAR `Runtime` objects (`cursorRuntime` / `createVibeRuntime()`)
  - `packages/runtimes/src/scheduled-prompt.ts` & `packages/runtimes/src/session-work.ts`: type-only `Event` / `RawEvent` / `Session` / `Runtime`
- **Action**: Replace `defaultRuntimes` / `createVibeRuntime` with Blood ACP adapter registry for Tier-1 + Codex/Claude and standalone bridges for Tier-2/3 (`qwen`, `qoder`, `dsh`, `pi`, `cursor`, `bottega`, `factory`, `muse`); move provider-auth CLI facades directly into `@yuki/runtimes`; drop branded `UtcInstant` once `cursorRuntime` / `vibe` no longer attach to OAR `Runtime`.

### Blocker 4 — Remaining Pure-Type Workspace Packages (4 Packages, 10 Lines Total)

- `apps/client/src/pages/chat/context-sources-view.tsx` (1 line: type-only `ContextBreakdown` / `ContextCategory`) -> switch to `@yuki/client-contracts` or `@yuki/runtimes`
- `packages/machine-library/src/mcp/{hub,index,session}.ts` (3 lines: type-only `McpServer`) -> switch to `@yuki/runtimes` (or move `McpServer` to `@yuki/client-contracts`)
- `packages/mcp-bridge/src/local-bridge.ts` (1 line: type-only `McpServer`) -> switch to shared contract
- `packages/remote-protocol/src/{index,runtime-errors}.ts` (3 lines: type-only `Event`, `RawEvent`, etc.) -> replace with Blood protocol types
- Plus 4 `package.json` entries in those packages (`apps/client`, `packages/machine-library`, `packages/mcp-bridge`, `packages/remote-protocol`) that can be dropped as soon as those 8 type imports move!

### Blocker 5 — Test Harness (`@botiverse/oar/testing`: `scriptedRuntime` / `ScriptedTurn` & Subagent View Helpers)

- **Files**:
  - `apps/host/test/` (96 lines across ~52 test files, primarily `world.ts`, `child-host.ts`, and `scriptedRuntime` / `ScriptedTurn` + `antigravityTaskViews` / `vibeTaskViews`)
  - `apps/remote/test/` (14 lines across 8 test files)
  - `packages/runtimes/test/` (9 lines across 6 test files)
- **Action**: Replace `scriptedRuntime` in `apps/host/test/world.ts` with a lightweight Yuki local scripted runtime / Blood ACP mock peer (`mock-acp-agent.mjs` / `acp-extensions/agent.mjs`), and port `antigravityTaskViews` / `vibeTaskViews` tests to Blood ACP subagent fixtures.

### Blocker 6 — Packaging, Fingerprints, Patches & Lockfile Cleanup

- `apps/host/src/local-daemon/broker-main.ts` (2 lines: OAR fingerprint input)
- `apps/host/src/ssh/node-runtime.ts` & `apps/host/test/ssh-node.test.ts` (OAR `engines.node` floor comment/check)
- `scripts/remote.mjs` (3 lines: remote bundle OAR version & license header) & `scripts/mac-desktop-host.test.mjs` (1 line)
- `patches/@botiverse__oar@0.159.1.patch` & `pnpm-workspace.yaml` (2 lines: `patchedDependencies` / `onlyBuiltDependencies`)
- 7 workspace `package.json` manifests:
  1. `apps/client/package.json`
  2. `apps/host/package.json`
  3. `apps/remote/package.json`
  4. `packages/machine-library/package.json`
  5. `packages/mcp-bridge/package.json`
  6. `packages/remote-protocol/package.json`
  7. `packages/runtimes/package.json`
- Regenerate `pnpm-lock.yaml` (`10` lines removed) and assert `git grep "@botiverse/oar" apps/ packages/ scripts/ pnpm-workspace.yaml pnpm-lock.yaml` returns **0**.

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
