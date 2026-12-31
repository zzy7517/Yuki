# Blood Runtime Catalog & Bundled LodyAI Adapter Manifest (W13-02)

Authoritative mapping of every Yuki runtime declared in [agent-runtime.ts](../packages/client-contracts/src/agent-runtime.ts), [builtin-runtimes.ts](../packages/runtimes/src/builtin-runtimes.ts), and [runtime-adapters.ts](../apps/host/src/runtime-adapters.ts) for standalone Blood execution (`native/server/adapter_bundle.blood`).

`@botiverse/oar` was retired in Wave 9 ([blood-oar-exit-ledger.md](blood-oar-exit-ledger.md)). Every missing, tampered, unverified, or unsupported runtime fails closed with an explicit typed error and **never** falls back to OAR or global ambient `node`/`npm`.

## 1. Complete Runtime Classification (17 Built-in + Custom `acp` / `acp.<slug>`)

| Runtime ID    | Label            | Blood Transport         | Executable / Entrypoint                  | Default Args                                                         | Isolated Account Env | Can Lead | Lody Ext | Notes / Reason                                                                                        |
| ------------- | ---------------- | ----------------------- | ---------------------------------------- | -------------------------------------------------------------------- | -------------------- | -------- | -------- | ----------------------------------------------------------------------------------------------------- |
| `claude`      | Claude Code      | **Bundled LodyAdapter** | Bundled `node` + `claude` adapter bundle | `[<entrypoint>]` (Leader: `yuki-server leader-acp claude ...`)       | `CLAUDE_CONFIG_DIR`  | Yes      | Yes      | Requires `claude` CLI (managed by W13-01) + verified `@lodyai/acp-extension-claude` bundle            |
| `codex`       | Codex            | **Bundled LodyAdapter** | Bundled `node` + `codex` adapter bundle  | `[<entrypoint>]` (Leader: `yuki-server leader-acp codex ...`)        | `CODEX_HOME`         | Yes      | Yes      | Requires `codex` CLI (managed by W13-01) + verified `@lodyai/acp-extension-codex` bundle              |
| `opencode`    | OpenCode         | **Native ACP Direct**   | `opencode`                               | `["acp"]`                                                            | —                    | No       | No       | Launched directly over stdio without double-wrapping an Adapter or requiring a bundled JS runtime     |
| `antigravity` | Antigravity      | **Native ACP Direct**   | `agy`                                    | `["acp", "--dangerously-skip-permissions", "--process-per-session"]` | —                    | Yes\*    | No       | Native ACP direct; restricted Leader requires explicit verification attestation (`leader_unverified`) |
| `grok`        | Grok Build       | **Native ACP Direct**   | `grok`                                   | `["agent", "--no-leader", "stdio"]`                                  | `GROK_HOME`          | No       | No       | Native ACP direct with per-account `GROK_HOME` isolation                                              |
| `vibe`        | Mistral Vibe     | **Native ACP Direct**   | `vibe-acp`                               | `[]`                                                                 | —                    | No       | No       | Native ACP direct; subagent `no_terminal_event` semantics preserved                                   |
| `codebuddy`   | CodeBuddy Code   | **Native ACP Direct**   | `codebuddy`                              | `["--acp"]`                                                          | —                    | No       | No       | Native ACP direct                                                                                     |
| `devin`       | Devin            | **Native ACP Direct**   | `devin`                                  | `["acp"]`                                                            | —                    | No       | No       | Native ACP direct                                                                                     |
| `kimi`        | Kimi Code        | **Native ACP Direct**   | `kimi`                                   | `["acp"]`                                                            | —                    | No       | No       | Native ACP direct; excluded from isolated multi-account profiles per vendor ToS                       |
| `acp`         | Custom ACP       | **Custom ACP**          | Explicit command / `YUKI_ACP_COMMAND`    | Caller `explicit_args` / `YUKI_ACP_ARGS`                             | —                    | No       | No       | Fail-closed (`missing_custom_command`) if no explicit command is configured                           |
| `acp.<slug>`  | Custom ACP Agent | **Custom ACP**          | Explicit command / `YUKI_ACP_COMMAND`    | Caller `explicit_args` / `YUKI_ACP_ARGS`                             | —                    | No       | No       | Matches `/^acp\.[a-z0-9][a-z0-9-]*$/`; explicit command override preserved                            |
| `pi`          | Pi               | **Unsupported**         | —                                        | —                                                                    | —                    | No       | No       | Uses in-process JS SDK / RPC rather than ACP stdio; use a custom `acp.<slug>` bridge if ACP is needed |
| `qwen`        | Qwen Code        | **Unsupported**         | —                                        | —                                                                    | —                    | No       | No       | Exposes `stream-json` rather than native ACP and has no bundled Lody adapter (OAR retired in Wave 9)  |
| `cursor`      | Cursor           | **Unsupported**         | —                                        | —                                                                    | —                    | No       | No       | `cursor-agent` uses a proprietary protocol rather than native ACP and has no bundled Lody adapter     |
| `bottega`     | Bottega          | **Unsupported**         | —                                        | —                                                                    | —                    | No       | No       | `bottega serve` uses a custom serve protocol rather than ACP stdio and has no bundled adapter         |
| `dsh`         | DeepSeek Harness | **Unsupported**         | —                                        | —                                                                    | —                    | No       | No       | Uses native harness RPC rather than ACP stdio and has no bundled adapter                              |
| `factory`     | Factory Droid    | **Unsupported**         | —                                        | —                                                                    | —                    | No       | No       | `droid` uses a proprietary CLI stream protocol rather than ACP stdio and has no bundled adapter       |
| `muse`        | Muse Code        | **Unsupported**         | —                                        | —                                                                    | —                    | No       | No       | `muse serve` uses MSP rather than ACP stdio and has no bundled adapter                                |
| `qoder`       | Qoder            | **Unsupported**         | —                                        | —                                                                    | —                    | No       | No       | `qodercli`/`qoder` exposes a non-ACP CLI transport and has no bundled Lody adapter                    |

## 2. Pinned Upstream LodyAI Adapter Manifest & Licensing

Matches verified protocol references in [acp-extensions.md](acp-extensions.md) and [acp-core-LICENSE](acp-core-LICENSE). Blood's native ACP client implements the Lody extension protocol directly without loading upstream TypeScript Core at runtime; Codex and Claude launch unmodified standalone upstream Adapter artifacts.

| Component                      | Package / Repo                 | Pinned Version | Upstream Commit SHA                                                          | License    | Attribution                                                                          |
| ------------------------------ | ------------------------------ | -------------- | ---------------------------------------------------------------------------- | ---------- | ------------------------------------------------------------------------------------ |
| Lody Extension Core (protocol) | `LodyAI/acp-extension-core`    | `0.4.0`        | `9fc8d81d3bcda55a731d8ceea297b195f09b3109`                                   | MIT        | `Copyright (c) 2026 Lody` ([acp-core-LICENSE](acp-core-LICENSE))                     |
| Codex Adapter (standalone)     | `@lodyai/acp-extension-codex`  | `1.12.0`       | `7ff0aa3f9a15c08204bab4625c16ae0c591300a8`                                   | Apache-2.0 | `LodyAI/acp-extension-codex` (Apache-2.0) + `LodyAI/acp-extension-core 0.4.0` (MIT)  |
| Claude Adapter (standalone)    | `@lodyai/acp-extension-claude` | `0.79.0`       | `97bf87944c39be0c3755a7545a0fb19e861ef212`                                   | Apache-2.0 | `LodyAI/acp-extension-claude` (Apache-2.0) + `LodyAI/acp-extension-core 0.4.0` (MIT) |
| Bundled JS Runtime (on-demand) | Official Node.js binary        | `24.22.3`      | SHASUMS256 pinned in [mac-desktop-host.mjs](../scripts/mac-desktop-host.mjs) | MIT        | Node.js Foundation (`minNodeMajor >= 20`)                                            |

### Standalone Adapter `manifest.json` Schema (`schemaVersion: 1`)

Validated identically by [adapter_bundle.blood](../native/server/adapter_bundle.blood) (`adapter_parse_manifest_json`) and [blood-adapter-bundle.mjs](../scripts/blood-adapter-bundle.mjs) (`verifyAdapterBundle`):

```json
{
  "schemaVersion": 1,
  "runtime": "codex",
  "packageName": "@lodyai/acp-extension-codex",
  "version": "1.12.0",
  "upstreamCommit": "7ff0aa3f9a15c08204bab4625c16ae0c591300a8",
  "lockfileSha256": "<64-char lowercase hex SHA-256 of pinned lockfile>",
  "entrypoint": "dist/index.js",
  "artifactSha256": "<64-char lowercase hex SHA-256 of standalone entrypoint>",
  "license": "Apache-2.0",
  "attribution": "LodyAI/acp-extension-codex (Apache-2.0) + LodyAI/acp-extension-core 0.4.0 (MIT)",
  "minNodeMajor": 20
}
```

Verification rules (all fail closed):

1. `schemaVersion` must equal `1`; `upstreamCommit` must be 40-char lowercase hex; `lockfileSha256` and `artifactSha256` must be 64-char lowercase hex.
2. `entrypoint` must be a relative POSIX path with no `..`, `\`, or NUL bytes; every path component from bundle root to `manifest.json`, `entrypoint`, and bundled `node` is checked with `lstat` to block symlinks.
3. Entrypoint bytes are hashed with SHA-256 (`host_sha256_hex`) and must match `artifactSha256` before spawn; bounded to 64 MiB.
4. `license` and `attribution` must be non-empty.
5. Any credential key (`apiKey`, `oauthToken`, `accessToken`, `secret`, `password`, `bearer`, `credentials`) or token literal (`sk-ant-`, `sk-proj-`, `OPENAI_API_KEY=`, `ANTHROPIC_API_KEY=`, `Bearer `) anywhere in the manifest fails closed with `credential_leak_blocked`.

## 3. Deployment Layouts & Bundled JS Runtime Location

The bundled JS runtime is located **on-demand only** for `BundledLodyAdapter` runtimes (`codex`, `claude`). Native ACP agents (`opencode`, `antigravity`, `grok`, `vibe`, `codebuddy`, `devin`, `kimi`) and restricted Leaders (`yuki-server leader-acp`) never require a bundled JS runtime. Ambient global `PATH` `node`/`npm` is **never** used as a fallback.

| Deployment Target          | Adapter Bundle Root                                                                     | Bundled JS Runtime (`node`)                                                                                                          | Blood Server Binary                |
| -------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------- |
| Desktop Bundle (macOS)     | `<resources>/host/adapters/<runtime>/manifest.json`                                     | `<resources>/host/node/<arm64\|x64>/bin/node`                                                                                        | `<resources>/host/bin/yuki-server` |
| Standalone Linux Service   | `<serviceRoot>/adapters/<runtime>/manifest.json`                                        | `<serviceRoot>/node/<x64\|arm64>/bin/node` (or `node/bin/node`, `bin/node`)                                                          | `<serviceRoot>/bin/yuki-server`    |
| SSH Remote Cache           | `<cacheRoot>/adapters/<runtime>/<version>/manifest.json` (synced from Host via SHA-256) | `<cacheRoot>/node/<platform>-<arch>/bin/node`, `runtime/<platform>-<arch>/bin/node`, or `runtimes/node-*-<platform>-<arch>/bin/node` | `<cacheRoot>/bin/yuki-server`      |
| SSH Legacy 2-File Fallback | `<legacyRemoteDir>/yuki-remote.meta.json` + `yuki-remote.cjs` + `yuki-remote-relay.cjs` | Remote target's existing 2-file channel (SHA-256 verified against `yuki-remote.meta.json`)                                           | N/A (legacy remote)                |
| Explicit Bundle Dir        | `$YUKI_ADAPTER_BUNDLE_DIR/<runtime>/manifest.json`                                      | `$YUKI_BUNDLED_NODE_BIN` or `<bundleDir>/node/bin/node`                                                                              | `$YUKI_BLOOD_SERVER_BIN`           |

## 4. Unified Blood Launch Config Builder & Security Invariants

The standalone [Host](../native/server/host_api.blood) uses [adapter_build_launch_config](../native/server/adapter_bundle.blood) for automatic chat, task, schedule and reconnect launches. A Host-level `--acp-cmd` overrides ordinary launches. The global Leader always uses restricted routing.

For Codex and Claude, select a valid explicit CLI path, a verified installed version, or opt in to local reuse. The Host pins the selected managed version until it reaps the session. Opening a session does not download a CLI. Official first-install downloads still require pinned digests. The local CLI management actions are outside the three advertised `runtimeProfiles` operations.

- **Inputs**: `(machine_id, platform, arch, runtime_id, launch_kind, role, session_id, profile_id/profile_home, cwd, additional_dirs, model, effort, system_prompt, tools, vendor_cli_path, deployment, explicit_command/args, resume_native_id)`.
- **Outputs**: `AdapterLaunchConfig` -> converts directly to `DriverOpenRequest` ([driver.blood](../native/server/driver.blood)) via `to_driver_open_request` without duplicating W13-00 shared contract types.
- **Restricted Leader (PM 196)**:
  - Eligible runtimes strictly limited to `claude`, `codex`, and `antigravity` ([postmortem/196-leader-driver-retired.md](../postmortem/196-leader-driver-retired.md), [leader.ts](../packages/runtimes/src/leader.ts)).
  - `codex` and `claude` Leaders launch `yuki-server leader-acp` ([leader_acp.blood](../native/server/leader_acp.blood)) with exact `leaderCliArgs` (all 16 `--disable` flags + read-only sandbox + `approval_policy="never"` for Codex; `--restricted` + `--disallowedTools` + `--allowedTools mcp__yuki` for Claude), filtering MCP tools strictly to `"yuki"` alone (stripping `"yuki-browser"` and all catalog servers).
  - Never falls back to an unrestricted Adapter or OAR.
- **Isolated Accounts & Zero Credential Leakage**:
  - Scrubs process-injection keys (`LD_*`, `DYLD_*`, `NODE_OPTIONS`, `NODE_PATH`, `BASH_ENV`, `PYTHONPATH`, etc.) and cross-vendor/ambient credentials (`OPENAI_*`, `CODEX_*`, `ANTHROPIC_*`, `CLAUDE_*`, `GROK_*`, `XAI_*`, `*_API_KEY`, `*_ACCESS_TOKEN`, `*_AUTH_TOKEN`, `*_SECRET`, `*_PASSWORD`).
  - Rejects symlinks (leaf and ancestor) and non-`0700` managed profile directories.
  - Blocks any credential flags or token literals in `argv`, MCP tool args, manifests, and sanitized diagnostic output (`to_diagnostic_json` emits only safe `envKeys`, never values).
