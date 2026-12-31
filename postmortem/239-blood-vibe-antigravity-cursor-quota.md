# 239 独立 Blood 主机与远端守护无法拉取 Mistral Vibe、Antigravity 与远端 Cursor 订阅额度

2026-12-31 · 本地排查

## 发生了什么

底栏「全部主机订阅额度」中，本机与在线 SSH 远端主机只显示 Magpie 的 Codex 和智谱 GLM 卡片；即使机器上已安装并登录 `agy`、`cursor-agent` 与 Mistral Vibe（`~/.vibe/.env`），Antigravity、Cursor（远端）和 Mistral Vibe 均未显示额度。

## 根因

1. [订阅探针](../native/server/subscription_probe.blood)与[远端额度处理器](../native/server/remote_daemon_quota.blood)仍对 `antigravity`（`agy acp`）和 `vibe`（`vibe-acp`）发送 ACP `_lody/rate_limits/get`，但两个 CLI 均未声明 `queryLimits`，导致本机和远端一律返回 `usage_unsupported`；同时 Magpie 卡片解析按设计跳过 `mistral`/`vibe`，使 Mistral 也没有回退读数。
2. [远端额度处理器](../native/server/remote_daemon_quota.blood)未接入 Cursor 探测逻辑（`adapter == ""` 直接返回 `no_reader`），且仅在守护进程自身 `PATH` 中查找可执行文件，忽略 `remote.login_env` 捕获的登录 shell `PATH`。
3. 统一版 `cursor-agent usage --json` 实测耗时约 7.7 秒，原 10 秒超时上限偏紧，容易在波动时误超时。

## 修复

- 新增共享探测模块 [subscription_providers.blood](../native/server/subscription_providers.blood)，由本机与远端守护共用唯一入口：
  - **Antigravity**：异步执行 `agy usage --json`，将 `command.data.groups[].buckets[].remaining_fraction` 转换为已用比例 `usedRatio`，按时长排序窗口，并从受限 stderr 分类未登录/不支持等原因码。
  - **Mistral Vibe**：按 `packages/runtimes/src/vibe-account-usage.ts` 语义读取 `VIBE_HOME`/`.env`（校验 `auth_mechanism.json` 与 `VIBE_CUSTOM_CONSOLE_URL`），经 `curl -K -` stdin 传递凭据请求 `https://api.mistral.ai/v1/billing/budget`，响应后复核密钥未变更。
  - **Cursor**：将统一版 CLI（超时放宽至 30 秒）与旧版 `auth.json` + dashboard HTTP 探测抽为共享实现，同步接入远端 `runtime.accountUsage`，并用合并 `remote.login_env` 后的 `PATH` 查找远端可执行文件。
- 新增 [subscription_providers_tests.blood](../native/server/subscription_providers_tests.blood) 与 [blood-remote-quota.test.ts](../apps/host/test/blood-remote-quota.test.ts) 回归覆盖本机与远端三家额度及 `AccountRead` 往返编解码。

## 记住什么

1. 迁移供应商额度探针时，逐个核对真实 CLI/API 的实际协议（ACP `_lody/rate_limits/get` 仅适用于 Codex/Claude 随包 Adapter，不适用于 `agy`、`cursor-agent` 或 `vibe`）。
2. 本机 `subscription_probe.blood` 与远端 `remote_daemon_quota.blood` 共用同一套非 ACP 探测与解析函数，并用合并登录 shell `PATH` 的查找助手，避免本机补齐而远端漏掉。
