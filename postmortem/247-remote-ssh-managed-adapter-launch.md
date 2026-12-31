# 247 远端 SSH 启动 Codex/Claude 会话找不到 acp-extension

2026-12-31 · 本地排查

## 发生了什么

Mac 本机 Blood Host 连接远端 Linux SSH 主机并启动 Codex 会话时，`session.start` 直接报错 `ACP spawn failed: io(acp.spawn): No such file or directory (acp-extension-codex)`。远端已安装 `codex` 与 `~/.yuki-remote/runtimes/node-...`，但远端既无 `acp-extension-codex`，也未部署 LodyAI adapter 包。

## 根因

1. [远端桥接](../native/server/host_api_remote.blood)对 `codex` / `claude` 硬编码传入 `executable: "acp-extension-codex"` / `"acp-extension-claude"`，且从未把本机已校验的跨平台 JS adapter 包同步到远端。
2. [远端会话启动](../native/server/remote_daemon_runtime.blood)没有在执行机解析随包 LodyAI adapter（`adapter_locate_bundle`）或宿主 CLI 路径，把裸命令直接交给 `acp.spawn` 触发 `ENOENT`。
3. [adapter 目录定位](../native/server/adapter_bundle_catalog.blood)将 `machine_id == "remote"` 错拼到 `<root>/remote-cache/remote`，且 `.SshRemoteCache` 未探测远端 `<root>/runtimes/node-*-<platform>-<arch>/bin/node`。

## 修复

- [adapter_bundle_catalog.blood](../native/server/adapter_bundle_catalog.blood) 修正 `adapter_locate_deployment_from_env("remote", root)` 直接指向 `root`，`.SshRemoteCache` 增补 `<root>/runtimes/node-*-<platform>-<arch>/bin/node`（仍严格防软链、验主版本、不回退全局 PATH `node`），并新增离线校验本机 adapter 载荷的 `adapter_locate_local_bundle_payload`。
- [host_api_remote.blood](../native/server/host_api_remote.blood) 取消对 `codex`/`claude` 及全部 7 个原生 ACP 运行时（`opencode`/`antigravity`/`grok`/`vibe`/`codebuddy`/`devin`/`kimi`）与 `acp` 的裸命令硬编码，复用 [host_ssh_client.blood](../native/server/host_ssh_client.blood) 传输原语仅在新建会话时按 SHA-256 原子同步本机已校验的 adapter 包到远端 `<remoteRoot>/adapters/<runtime>/<version>/`（仅在旧版守护进程未声明 `runtime.managedAdapter` 时兼容传旧名），同时修复 `antigravity` 受限 Leader 丢失 `restricted: true` 与不支持运行时的明确报错。
- [remote_daemon_runtime.blood](../native/server/remote_daemon_runtime.blood) 声明 `runtime.managedAdapter`，在执行机统一解析 `customAcpCommand`（含裸 `acp`）、受限 `leader-acp` 的 CLI 绝对路径、原生直连 ACP 的远端增强 PATH 绝对路径与默认参数，以及 `codex`/`claude` 的宿主 CLI（`CODEX_PATH`/`CLAUDE_CODE_EXECUTABLE`）与随包 adapter + 托管 Node；仅当缺失 adapter 包时检查远端 PATH 上的 `acp-extension-*`，篡改或缺少托管 Node 立即失败关闭。

## 记住什么

托管 adapter 的定位与同步属于执行机职责：主机只离线校验并分发跨平台 JS 载荷，远端用自己的托管 Node 与宿主 CLI 启动，绝不静默下载或回退 OAR/全局 `node`。[adapter 单测](../native/server/adapter_bundle_tests.blood)、[远端配置单测](../native/server/runtime_config_tests.blood)与[远端聊天端到端回归](../apps/host/test/blood-remote-chat-exec.test.ts)在无 `--acp-cmd` 覆盖下覆盖同步、启动与失败关闭路径。
