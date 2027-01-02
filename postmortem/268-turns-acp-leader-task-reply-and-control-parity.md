# 268 独立 Blood 主机在 Claude Leader、任务回复、远端停止与对话控制上出现 10 处行为退化

2027-01-02 · Blood 迁移全链路核查（PM 268）

## 发生了什么

1. **Claude 全局 Leader 首轮启动与重开均失败**：本机与远端 `leader-acp claude` 传入非 UUID 会话号（`sess-chat-...`）被 Claude CLI 直接拒收；会话空闲退休或重启后重开又因无条件携带 `resumeNativeId` 触发 `agent did not advertise loadSession or resume` 永久失败。取消后立刻追问时，旧轮迟到的 `result` 可能误结新轮。
2. **任务执行聊天无流式正文且静默丢失原生审批/提问**：任务运行未在执行聊天中预留 `message` 行，`host_db_persist_live_reply` / `host_db_finish_reply_full` 更新 0 行，`conv_observe_native_ask` 因找不到回复行返回 `false`，导致运行时工具审批与表单静默消失。
3. **远端停止与会话控制卡在 `stopping`、重启自动续跑未落库、群聊 `@Name` 漏唤项目成员、编辑回溯与共用上下文竞态**：`conversations.stop` 与 `sessions.*` 远端控制未带 `connGen` 也未检查 `rejected`/`stale_owner`；启动恢复仅推送无人消费的 `*:continuation_planned` 事件；项目群聊仅限当前参与者匹配 `@Name`；`conversations.rewind` 允许在运行中删行且不重算编辑后提及/元数据；共用项目上下文（`own_context = 0`）在并发聊天忙碌时直接报 `session_busy` 失败；`/goal` 未持久化 `session_goal` 也未广播事件；`conversations.answerAsk` 未发送 `inbox:updated`。

## 根因

1. [adapter_bundle.blood](../native/server/adapter_bundle.blood) 与 [host_api_remote.blood](../native/server/host_api_remote.blood) 直接将 `session_id` 作为 `leader-acp` 参数 3，[leader_acp.blood](../native/server/leader_acp.blood) 原样传给 `--session-id`；[host_api.blood](../native/server/host_api.blood) 与 [host_api_remote.blood](../native/server/host_api_remote.blood) 未持久化或核对 `context_sources_json.launch.supportsResume`，且 [session_context.blood](../native/server/session_context.blood) 未识别 `did not advertise loadSession or resume`；`leader_acp.blood` 在 `session/cancel` 时立即清空 `peer.pending` 却未消费旧轮 `result`。
2. [host_api_turns.blood](../native/server/host_api_turns.blood) 的 `api_run_task_with_mem` 只调用了 `host_ensure_task_execution_chat`，未预留带 `data.taskRunId` 的助手回复行，并把 `task_run.id` 当作 `turn_id`。
3. [domain_conversations_lane.blood](../native/server/domain_conversations_lane.blood) 与 [domain_sessions_ops.blood](../native/server/domain_sessions_ops.blood) 各自手写重复的 Broker/Remote `session.control` 分支，漏掉 `connGen`、`stale_owner` 重试与 `kind != "rejected"` 校验；[session_children_store.blood](../native/server/session_children_store.blood) 与 `host_api.blood` 只计算续跑计划而未落库入队；[domain_conversations_naming.blood](../native/server/domain_conversations_naming.blood) 只查 `participant`；[domain_conversations_p0.blood](../native/server/domain_conversations_p0.blood) 的 `rewind` 未检查运行中消息且沿用旧 `mentions_json`，`answerAsk` 漏推 `inbox:updated`；`api_run_reply_with_mem` 在 `host_context_select_for_turn` 切换共享 `sid` 后未重检 `rt_session_is_busy`，`/goal` 未落 `session_goal` 也未推事件。

## 修复

1. **会话身份、恢复门禁与 Leader 取消围栏**：在 [leader_acp.blood](../native/server/leader_acp.blood) 新增 `leader_is_valid_uuid` / `leader_resolve_claude_session_id` 并在本机与远端启动路径为 Claude Leader 生成 UUIDv4；在 [host_api_mcp_wire.blood](../native/server/host_api_mcp_wire.blood) 持久化 `supportsResume` / `profileId` 并抽出唯一恢复守门 `host_session_resume_native_id`（同时在 `session_is_unlisted_resume_error` 补齐非恢复报错匹配及远端重试）；在 `LeaderPeer` 加入 `cancelling_claude` 与 `deferred_prompt` 围栏，排空旧轮取消结果后再派发新提示。
2. **任务回复预留**：在 `api_run_task_with_mem` 事务内为执行聊天预留 `reply-<run>`（`status = 'working'`、`data.taskRunId = run`）作为 `turn_id`，并在 [domain_tasks.blood](../native/server/domain_tasks.blood)（`dt_finish_task_run_tx`）与 [host_db_dispatch.blood](../native/server/host_db_dispatch.blood)（`host_db_sweep_orphaned_runs`）统一收尾，复用与普通聊天一致的流式落库与原生审批/表单链路。
3. **唯一控制入口与对话语义收敛**：在 [host_api.blood](../native/server/host_api.blood) 抽出唯一 `host_api_session_control_live` + `host_api_control_reply_accepted`（携带 `connGen`、`stale_owner` 自动刷新重试一次并拒绝 `rejected`/`error`），删除 `domain_sess_send_broker_or_remote_control` 重复实现并统一接入 `conversations.stop` 与全部 `sessions.*` 控制；在 [session_children_store.blood](../native/server/session_children_store.blood) 实现幂等事务落库与入队 `host_materialize_interrupted_continuations`；抽出共享 `domain_conv_eligible_mention_members` 同时服务项目群聊 `@Name` 唤醒与 `rewind` 提及重算；补齐 `rewind` 忙碌/空文本守卫与元数据更新、`api_run_reply_with_mem` 共享上下文二次忙碌排队、`/goal` 共享落库/ACP 转发/事件广播以及 `answerAsk` 的 `inbox:updated` 推送。

## 记住什么

1. 同仓内的 Broker/Remote 控制调用、恢复门禁、目标持久化与项目成员解析必须只保留唯一权威入口，绝不在不同模块各写一份漏校验的副本。
2. 任何需要展示流式输出或承载原生 `AppRequest` 的轮次（包括任务执行）都必须先在事务内预留真实 `message` 行，并在失败/中断/重启清扫路径同步收尾。
3. 改动后通过 [leader_acp.blood](../native/server/leader_acp.blood)、[w3d2_turn_assembly_tests.blood](../native/server/w3d2_turn_assembly_tests.blood)、[w3b5_conversations_tests.blood](../native/server/w3b5_conversations_tests.blood) 与 [w3a3_session_engine_tests.blood](../native/server/w3a3_session_engine_tests.blood) 的原生回归测试（含撤回必败验证）守住全部 10 条不变量。
