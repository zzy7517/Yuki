# 248 远端任务工作区读取持续失败

2026-12-31 · 本地排查

## 发生了什么

打开任务的工作区抽屉时，界面持续显示「工作区读取失败」。远端 SSH 任务无论 `local` 还是 `worktree` 模式都会失败，文件树、文件读取、搜索与保存同样报错。

## 根因

1. **状态响应信封不一致**：协议 `WorkspaceStatusReply` 约定 `{ status: WorkspaceStatusView } | { error }`，但[远端工作区 Git RPC](../native/server/remote_daemon_workspace_git.blood)的 `rws_handle_status` 直接返回裸 `WorkspaceStatusView`（缺少 `status` 包装）；[主机工作区操作](../native/server/domain_workspace_ops.blood)的 `dws_handle_status_for_where` 严格提取 `status` 字段，每次必报 `Missing 'status' in remote workspace reply`。
2. **文件/树/搜索/保存 RPC 路由与协议错配**：[domain_workspace_ops.blood](../native/server/domain_workspace_ops.blood) 对 `file` / `search` / `save` 错调 `project.workspace`（应走 `places.serve` + `{ callId, op }`），`tree` 传裸对象且未拆 `value`；远端搜索把客户端传入的 `mode: "references"` 拒为 `bad_path`；`git.run` 传错 `timeoutMs`（远端读 `limitMs`）；插件与 Swarm 远端工作区调用同理缺 `scope` 或 `{ callId, op }`。
3. **远端 worktree 任务从未落盘**：[host_api_turns.blood](../native/server/host_api_turns.blood) 在远端任务启动时跳过了 worktree 创建，导致 `task_workspace.path` 永远为 `NULL`，`domain_workspace_where` 始终返回 `no_workspace`。
4. **本机主机器别名校验漏归一化**：[domain_workspace.blood](../native/server/domain_workspace.blood) 的 `dws_validate_project_agents` 未对 `"primary"` 与主机器 UUID 归一化，混用时会误判 `no_workspace`。

## 修复

- [remote_daemon_workspace_git.blood](../native/server/remote_daemon_workspace_git.blood)：`rws_handle_status`（含 Git 与非 Git 分支）统一包 `{"status": ...}`；`remote_ws_serve_workspace_op` 接受 `"references"`。
- [domain_workspace_ops.blood](../native/server/domain_workspace_ops.blood)：新增 `dws_extract_remote_status_or_err` 同时兼容标准 `{"status": ...}` 与旧守护进程裸 `{"isGit": ...}`（出错与缺字段仍失败关闭）；`file` / `tree` / `search` / `save` 改走 `dpl_remote_places_serve`；`dws_remote_git_run` 改用 `limitMs`。
- [task_checkout.blood](../native/server/task_checkout.blood) 与 [host_api_turns.blood](../native/server/host_api_turns.blood)：新增 `task_checkout_remote`，远端 `worktree` 任务启动时调用远端 `worktree.create` 并事务回写 `task_workspace` 与 `task`。
- [domain_workspace.blood](../native/server/domain_workspace.blood)、[domain_plugins_services.blood](../native/server/domain_plugins_services.blood) 与 [domain_swarms_workdir.blood](../native/server/domain_swarms_workdir.blood)：统一 `api_same_machine` 归一化，补齐远端 `scope` 与 `places.serve` `{ callId, op }` 封装。

## 记住什么

主机与远端守护进程间的 RPC 必须用真实编译产物做端到端契约测试，不能只测单侧 JSON 字段。[W3B-1A 单测](../native/server/w3b1a_remote_ws_tests.blood)与[远端端到端回归](../apps/host/test/blood-remote-chat-exec.test.ts)现已覆盖 `local` 与 `worktree` 两种远端任务的 `status`、`tree`、`file`、`diff`、`diffBatch`、`search`、`save` 全链路。
