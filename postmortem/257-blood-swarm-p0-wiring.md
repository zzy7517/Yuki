# 257: 独立 Blood 主机蜂群 P0 链路存在 MCP 占位、状态失配与生命周期断联

2027-01-01 · 本地排查

## 发生了什么

在独立 Blood 主机与远端守护进程（`native/server/`）下运行任务蜂群时，协调者与工作者无法真正协作：ACP 会话启动未挂载 `yuki` MCP 桥且路由层退化为回显占位，`swarm_wait` 直接同步返回而不会挂起等消息；热切 `tasks.enableSwarm` 仅改内存并在重启后丢失，且因协调者会话 `conversation_id` 与任务执行会话不一致触发 `session owner mismatch`；全局 Leader 无法通过 `draft_task(execution_mode: "swarm")` 建蜂群任务，协调者与工作者角色工具/记忆权限越界；远端 SSH 工作区创建与清理因 `git.run` 协议字段不匹配和本地目录探测而失败；任务与对话状态变更不会联动蜂群，蜂群工作者用量也未计入任务与蜂群面板。

## 根因

1. **ACP 会话 MCP 桥接与非阻塞 `swarm_wait` 缺失**：[host_broker_client.blood](../native/server/host_broker_client.blood)、[host_api.blood](../native/server/host_api.blood) 与 [host_api_remote.blood](../native/server/host_api_remote.blood) 启动/接回会话时未声明 `mcpBridges` 与 `claimBridges`，也未收发 `mcp.write` 帧；[host_api_mcp_wire.blood](../native/server/host_api_mcp_wire.blood) 仅用占位处理器回显参数而未派发 `swarm_*`、`domain_tasks_mcp_call_tool` 等真实域逻辑，且 [domain_swarms_mcp.blood](../native/server/domain_swarms_mcp.blood) 的 `swarm_wait` 同步返回导致工作者无法阻塞等待并可能因自发帖吞掉未读 `@mention`。
2. **蜂群入口、角色边界与协调者会话归属失配**：[domain_tasks_p1.blood](../native/server/domain_tasks_p1.blood) 的 `tasks.enableSwarm` 未走统一准入校验、落库与空闲会话释放，[host_api_prompt.blood](../native/server/host_api_prompt.blood) 仅在 `!carries_on` 时注入协调者技能导致热切会话漏注；[domain_tasks_mcp.blood](../native/server/domain_tasks_mcp.blood) 未给全局 Leader 开放 `execution_mode: "swarm"`，也未剥离协调者的 `draft_task`/`create_subtask`（ADR-0014）与工作者的 `memory_*` 工具（PM 142）；[domain_swarms.blood](../native/server/domain_swarms.blood) 的 `domain_swarms_bind_task_coordinator` 传 `conversation_id: .None` 给 `host_db_ensure_session`，与 [host_api_turns.blood](../native/server/host_api_turns.blood) 写入的 `exec_cid` 冲突导致热切与预绑任务报 `owner mismatch`。
3. **远端工作区协议漂移、生命周期脱钩与用量漏算**：[domain_swarms_workdir.blood](../native/server/domain_swarms_workdir.blood) 向远端 `git.run` 误发 `timeoutMs` 而非 `limitMs` 且未按 `{ code, stdout, stderr, timedOut, tooMuch, missing }` 解析，[remote_daemon_workspace.blood](../native/server/remote_daemon_workspace.blood) 缺 `statDir`/`removeSwarmWorkdir` 导致远端 `(dev, ino)` 校验与清理不可用；[domain_tasks.blood](../native/server/domain_tasks.blood)、[domain_tasks_p0.blood](../native/server/domain_tasks_p0.blood)、[domain_conversations_send.blood](../native/server/domain_conversations_send.blood) 与 [domain_conversations_p0.blood](../native/server/domain_conversations_p0.blood) 漏接完成、重开、重跑、归档/删改阻塞、用户回复/答问清 `@you` 及模型同步钩子；[domain_tasks_projection.blood](../native/server/domain_tasks_projection.blood) 与 [domain_swarms_ops.blood](../native/server/domain_swarms_ops.blood) 漏算 `conversation.swarm_id` 关联的工作者用量。

## 修复

- 在 [host_mcp_server.blood](../native/server/host_mcp_server.blood)、[host_api_mcp_wire.blood](../native/server/host_api_mcp_wire.blood)、[host_broker_client.blood](../native/server/host_broker_client.blood)、[host_api.blood](../native/server/host_api.blood) 与 [host_api_remote.blood](../native/server/host_api_remote.blood) 打通 `mcpBridges`/`claimBridges`/`mcp.write` 双向链路与真实工具派发，并在 [swarms_engine.blood](../native/server/swarms_engine.blood)、[domain_swarms_mcp.blood](../native/server/domain_swarms_mcp.blood) 与 [host_boot_timers.blood](../native/server/host_boot_timers.blood) 实现异步挂起、发帖唤醒、取消与定时超时的非阻塞 `swarm_wait` 及未读提及保底。
- 收紧 `.TaskSwarmCoordinator`（13 个任务工具）与 `.SwarmWorker`（禁 `memory_*`）权限；在 [domain_tasks_mcp.blood](../native/server/domain_tasks_mcp.blood) 与 [domain_tasks_p0.blood](../native/server/domain_tasks_p0.blood) 支持全局 Leader `draft_task(execution_mode: "swarm")` 及 `confirmDraft` 预绑与子任务拦截；修复 [domain_swarms.blood](../native/server/domain_swarms.blood) 保留并传递协调者 `conversation_id`，并按 `coordinator_skill_injected` 在 [host_api_prompt.blood](../native/server/host_api_prompt.blood) 与 [host_api_turns.blood](../native/server/host_api_turns.blood) 精准注入与落盘技能标志。
- 在 [remote_daemon_workspace.blood](../native/server/remote_daemon_workspace.blood) 与 [domain_swarms_workdir.blood](../native/server/domain_swarms_workdir.blood) 对齐 `git.run` `limitMs`/返回结构、软链安全 `PATH` 解析及远端 `statDir`/`removeSwarmWorkdir` 校验清理；补齐任务与对话全生命周期蜂群钩子；按 PM 200 补全 [domain_tasks_projection.blood](../native/server/domain_tasks_projection.blood)、[domain_swarms_ops.blood](../native/server/domain_swarms_ops.blood)、[swarms.ts](../packages/client-contracts/src/swarms.ts) 与客户端蜂群用量展示。
- 回归覆盖 [w3d2_turn_assembly_tests.blood](../native/server/w3d2_turn_assembly_tests.blood)、[w3b9_swarms_tests.blood](../native/server/w3b9_swarms_tests.blood)、[swarms_w13_tests.blood](../native/server/swarms_w13_tests.blood)、[domain_tasks_swarms_tests.blood](../native/server/domain_tasks_swarms_tests.blood)、[w3b6_tasks_tests.blood](../native/server/w3b6_tasks_tests.blood)、[w3b5_conversations_tests.blood](../native/server/w3b5_conversations_tests.blood) 与 [w3b1a_remote_ws_tests.blood](../native/server/w3b1a_remote_ws_tests.blood)。

## 记住什么

- 会话归属字段（尤其是 `session.conversation_id`、`task_id`、`project_id`）在所有 `host_db_ensure_session` 调用方必须同口径，且任何任务启动前预绑或热切流程都必须写「预绑/旧会话 + 随后派发首轮」的交叉回归测试。
- MCP 工具注册测试只测 `tools/list` 不足以防占位退化；关键工具必须走 `host_api_route_session_mcp_line` 验证真实 SQLite 落库、权限拒绝与异步挂起回写，远端 RPC 也必须用真实双端编解码测试锁死字段名（如 `limitMs`）与失败码。
- 面向高频轮询的 `usage` 聚合查询必须以索引列做 `WHERE` 过滤并单趟 `GROUP BY`，配合 `EXPLAIN QUERY PLAN` 回归测试守卫 `SEARCH usage USING INDEX`、禁止 `SCAN usage` 全表扫描。
