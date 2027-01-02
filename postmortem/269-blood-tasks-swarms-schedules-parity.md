# 269: 独立 Blood 主机在远端定时运行、离线排队、Bug Review 闭环、蜂群收尾与多仓创建上存在六处行为回退

2027-01-02 · 迁移对照审计

## 发生了什么

对照迁移前 TypeScript 主机实现审查独立 Blood 主机的任务、蜂群与定时任务链路，发现六处直接影响日常使用的回退：

1. 远端 SSH `schedules.runNow` 同步阻塞单线程 Blood 事件循环长达 600 秒（同时截断 30 分钟远端上限），期间主机卡死。
2. SSH 主机临时离线或任务处于 Bug Review 快照锁时，派发器把排队的 `task_run` 永久标为 `failed`，而非保持排队等待重连或解锁。
3. 蜂群协调者发 `[done]` 或用户点 `swarms.end` 时，只手写了局部 `UPDATE task SET status = 'in_review'`，跳过计划父任务推进、下游 `depends_on` 解锁、源对话汇报、`[done]` 停止活跃 worker 与脏事件推送。
4. Bug Review 判定 `needs_fix` 后仅写入时间线注释，未把非 nit 缺陷送达修复执行者也未重开蜂群任务；判定 `passed`/`escalated` 进入 `in_review` 后漏发源对话结果与 `reactToResults` 反应回复。
5. `message_worker` 及子任务发往父任务的 `report_to_leader`/`ask_leader` 未入队 `conversation_input`，且 `api_run_task_with_mem` 只为 `swarm` 续跑读取 `conversation_input`，导致普通续跑工人仅收到泛化提示词，也无法在 `get_task` 时间线看到内容。
6. `tasks.create` 忽略 `repoIds` 且不在 Git 项目未显式传 `machineId` 时从首个指派智能体推断机器，且未归一 `'primary'` 与主机器 UUID。

## 根因

1. `native/server/domain_schedules_remote.blood` 直接在 RPC 处理中调用阻塞式 `SshRemoteClient.rpc_call(..., 600_000u64)`，未拆成发送帧与事件循环非阻塞轮询。
2. `native/server/host_api_turns.blood` 的 `api_run_task_with_mem` 对 `.TemporarilyOffline` 直接 `fail`、且未在派发前检查 `dt_has_review_snapshot_lock`，导致 `host_api_dispatch_ready` 将可恢复状态永久失败化。
3. `native/server/domain_swarms.blood` 的 `ds_complete_task_on_swarm_done` 绕过权威收尾入口 `dt_finish_task_run_tx` 与 `dt_deliver_task_report_tx`；`domain_tasks_bug_review.blood` 的 `dt_br_settle_tx` / `domain_tasks_settle_bug_review_run` 未接通 `conversation_input` 修复输入、蜂群重开和源对话回报。
4. `native/server/domain_tasks_mcp.blood` 在 `message_worker` / `dt_mcp_exec_leader_comm` 中只插 `message` 未写 `conversation_input` 与 `task_activity`，且 `api_run_task_with_mem` 将 `conversation_input` 读取限定在 `if swarm`。
5. `native/server/domain_tasks_p0.blood` 的 `dt_handle_create` 未解析 `repoIds`、未在 `proj_mode == "git"` 缺省时回推 `specs[0].assignee` 所在机器，且 `project_repo_checkout` 查询按字面 `machine_id` 精确匹配。

## 修复

1. **非阻塞远端 `schedules.runNow`**：在 `host_ssh_client.blood` 拆分 `SshRemoteClient.rpc_send` 与非阻塞 `rpc_poll`；在 `HostRuntimeState.pending_remote_schedules` 追踪在途远端运行（31 分钟超时对齐 30 分钟远端上限），经 `dsched_remote_run_now_start` 立即返回 `schedule:run_started`（并发同调度返 `busy`），在 `host_api_poll_live_sessions` 非阻塞轮询落库并推送事件，停机时统一关闭。
2. **临时离线与审查锁保持排队**：在 `domain_tasks.blood` 增加 `dt_set_run_queue_reason_tx`；`api_run_task_with_mem` 遇 `dt_has_review_snapshot_lock` 或 `.TemporarilyOffline` 时写入 `queue_reason = 'task_busy'` / `'machine_offline'` 并返回 `.Ok` 保持 `queued`。
3. **唯一任务收尾与 Bug Review 闭环**：在 `domain_tasks_orchestration.blood` 提取 `dt_deliver_task_report_tx`，统一供 `finish_task`、`ds_complete_task_on_swarm_done`（复用 `dt_finish_task_run_tx` 与 `ds_stop_active_workers_on_done`）以及 `domain_tasks_settle_bug_review_run` / `domain_tasks_sweep_bug_review_timeouts` 调用；`dt_br_settle_tx` 在 `waiting_fix` 时过滤非 nit 缺陷写入 `conversation_input.note`、绑定 `continues_run_id`，并在结算后对蜂群任务调用 `domain_swarms_reopen_or_ensure_for_task`。
4. **单一工人唤醒输入通道**：提取 `dt_queue_task_input_tx` 与 `dt_mcp_deliver_worker_message_tx`，将 `message_worker`、子到父 `report_to_leader`/`ask_leader` 及 Bug Review 修复指令统一入队 `conversation_input` 并记 `task_activity`；`api_run_task_with_mem` 为所有非 `bug_review`、非 PR 交付运行读取并按 `seq <= max_seq` 精确消费至 `extra_words`（保留 PM 115 隔离）。
5. **Git 项目 `repoIds` 与指派机器推断**：在 `dt_handle_create` 解析校验 `repoIds`、缺省 `machineId` 时从 `specs[0].assignee` 推断，并在 `dt_handle_create` 与 `dt_resolve_project_dirs_and_mode` 统一用 `dt_same_machine` 归一 `'primary'` 与主机器 UUID。回归见 `native/server/w3b8_schedules_tests.blood`、`native/server/w3b6_tasks_tests.blood`、`native/server/w3b9_swarms_tests.blood` 与 `native/server/remote_chat_exec_tests.blood`。

## 记住什么

1. 同仓内部状态机只留唯一入口：任务完工、汇报投递、工人唤醒输入和蜂群收尾必须走同一条权威通道，绝不为某一个触发点手写局部 `UPDATE`。
2. 单线程事件循环内禁止跨网络长耗时同步等待：所有可能跨分钟运行的远端 RPC 都必须拆为非阻塞启动 + 句柄表轮询 + 停机清理。
3. 瞬态不可执行状态（SSH 离线、快照审查锁）属于排队原因而非终态失败，不得把可自动恢复的 `task_run` 写死为 `failed`。
