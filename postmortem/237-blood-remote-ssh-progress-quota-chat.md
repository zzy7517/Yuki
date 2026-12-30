# 237 独立主机远端 SSH 建连阻塞、缺远端额度链路且拒绝远端执行

2026-12-30 · #460

## 发生了什么

独立 Blood 主机在 SSH/Devbox 远端场景存在三处 P0 阻断：点击连接 SSH 主机后主机主循环阻塞直至超时或结束，前端收不到实时阶段推进；底栏与设置页无法读取远端主机的订阅额度与 Magpie 卡片，且孤立远端配置缺少严格隔离探测；在远端项目或远端智能体上发起聊天、任务和定时计划时直接失败并报 `chat owner unavailable on this host`。

## 根因

1. [SSH 域实现](../native/server/domain_ssh.blood)在请求处理内同步阻塞执行握手、上传与启动，未接入 [主循环轮询](../native/server/host_boot.blood) 和 `sshHosts`/`machines` 实时事件推送。
2. [远端守护](../native/server/remote_daemon.blood)、[额度探测](../native/server/subscription_probe.blood)与 [Magpie 读取器](../native/server/magpie.blood)仅覆盖本机探测，缺少跨 SSH `--stdio-bridge` 的 `runtime.magpieCards`/`runtime.accountUsage`/`runtime.profilePrepare` RPC 链路与在途开关收敛保护。
3. [主机执行入口](../native/server/host_api.blood)、[对话域](../native/server/domain_conversations.blood)与 [计划域](../native/server/domain_schedules.blood)仅按本机归属校验执行者，没有按 `ExecutionTarget` 经远端守护派发、转发事件和重启重挂。

## 修复

- **非阻塞 SSH 建连推进**：`sshHosts.connect` 递增 `ssh_conn_gen` 并立即返回 `connecting`，由 `domain_ssh_poll` 逐阶段推进握手、部署、启动与健康检查，实时推送 `sshHosts`/`machines` 状态，断开/改路由/停机中止在途任务并隔离旧代次回调；由 [ssh_progress_tests.blood](../native/server/ssh_progress_tests.blood) 与 [blood-ssh-progress.test.ts](../apps/host/test/blood-ssh-progress.test.ts) 守卫。
- **远端额度与 Magpie 链路**：补齐远端守护异步 RPC 与直连 SSH 回退，校验孤立配置目录权限与凭据隔离并 fail-closed，修复在途合并与开关切换中止；由 [remote_quota_tests.blood](../native/server/remote_quota_tests.blood) 与 [blood-remote-quota.test.ts](../apps/host/test/blood-remote-quota.test.ts) 守卫。
- **远端聊天/任务/计划执行**：统一 `execution_resolve_target` 经远端守护启动与桥接，隔离远端命令/配置解析、保留插话期间交错事件并支持重启重挂；由 [remote_chat_exec_tests.blood](../native/server/remote_chat_exec_tests.blood) 与 [blood-remote-chat-exec.test.ts](../apps/host/test/blood-remote-chat-exec.test.ts) 守卫。

## 记住什么

1. 所有跨进程/跨主机长耗时操作必须走主循环状态机并携带连接代次（`conn_gen` / `connection_at`）防陈旧回写，禁止在请求 handler 内同步等待。
2. 远端额度与远端执行必须 fail-closed 且严格限定远端路径与凭据边界，绝不回落到本机默认额度或本机数据目录。
3. 端到端回归必须走真实编译后的 `yuki-server` + mock SSH + 远端守护 Wire 链路，确保撤回任一修复即失败。
