# ADR-0014 任务 Swarm 模式

- 状态　Accepted
- 日期　2026-12-29
- 相关　[ADR-0002 任务与普通单聊共用会话执行流程](0002-task-conversations.md) · [ADR-0004 项目 Leader 与共享上下文](0004-project-leader-shared-context.md) · [ADR-0012 客户端与主机按通信协议版本握手](0012-client-protocol.md)

## 背景

多智能体并行协作（Swarm）需要清晰的生命周期边界、隔离的工作树、可审计的审核门禁与依赖解锁语义。早期在普通单聊中通过 `/swarm` 启动 Swarm 会把并行协调会话混入日常对话，既缺少看板进度、任务状态机与依赖关系，也会在聊天列表里产生孤立的协调者与工作者会话。

## 决定

**Swarm 模式归属叶子任务（`task.execution_mode = 'swarm'`），普通聊天不再支持 Swarm，任务的执行会话本身就是 Swarm Coordinator。**

### 1. 仅任务可进入 Swarm 模式，普通聊天彻底移除 `/swarm`

- 项目单聊、自由聊天、全局 Leader 聊天以及任务临时会话一律不可启动或切换到 Swarm 模式。
- 主机与客户端完全移除普通聊天中的 `/swarm` 斜杠入口、聊天级 Swarm 资格判断与普通聊天列表里的 Swarm 成员嵌套，不保留死代码或兼容分叉。
- 只有 **Swarm 任务的执行会话**（Coordinator）与**活跃 Swarm 工作者会话**挂载 `swarm_*` MCP 工具；普通聊天永不挂载 `swarm_*` 工具。

### 2. 创建与单向切换（叶子任务不变式）

- **初始创建**：仅全局 Leader 可通过 `draft_task` 的 `execution_mode: "swarm"` 创建 Swarm 任务，跨草稿确认（`tasks.confirmDraft`）与直建模式（`createTasksDirectly`）保持一致；客户端 `tasks.create` 与 `TaskDraftEdits` 不开放直接新建或改写 `executionMode`。
- **单向切换**：用户（Wire `tasks.enableSwarm`）与全局 Leader（MCP `enable_task_swarm`）均可将任意符合条件的未归档、未完成（非 `done` / `cancelled`）、无子任务的叶子任务（含 `backlog` / `later`、非 Bug Review 子任务、有活跃项目与普通执行者）从 `single` 单向切换为 `swarm`；一旦启用不可切回 `single`。
- **叶子任务约束**：已处于 `swarm` 模式的任务禁止挂载普通子任务（`tasks.create`、`tasks.setParent`、`draft_task(parent)` 均拒绝；Bug Review 子任务不受影响），Coordinator 自身的 `taskTools` 亦不暴露建子任务的 `draft_task`，并行工作统一通过 `swarm_add` 派生 Swarm 工作者完成。

### 3. 急切初始化、热切换不丢上下文与工作区对齐

- **急切创建 `SwarmState`**：Swarm 任务创建/确认后或 `enableSwarm` 成功后立即创建绑定该 `taskId` 与 `executionConversationId` 的 `SwarmState`（初始 `workers = 0`），并在主机启动恢复时幂等补齐；停滞告警（`stallTick`）仅在存在存活工作者且任务处于 `in_progress` 时生效，避免 `backlog`/`later` 或零工作者任务误报。
- **不丢历史的平滑热切换**：对已有普通任务启用 Swarm 时，通过按空闲释放（空闲立即释放，运行中延后到当前轮结束 `runOver` 释放）重建运行时进程与 MCP 工具集，同时保留 SQLite `session` 记录与 `nativeId`，不丢失历史上下文；`SWARM_COORDINATOR_SKILL` 在首个 Swarm 轮次一次性注入（`coordinatorSkillInjected` 持久化防重复）。
- **工作区与路径 Containment**：Coordinator 运行在任务执行工作区；`workspace: "inherit"` 的工作者共享该任务工作区（而非回退到项目主检出）；`share` / `branch` 工作者固定从任务工作区当前 `HEAD` 提交派生，并在本地与 SSH 路径校验中仅白名单放行该任务自身工作区与所属项目目录，拒绝越界访问其他任务工作区或主机数据目录。

### 4. 与 ADR-0002 任务状态机对齐

| 场景                                                                | 任务状态                                                                         | Swarm 状态                                                                     |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Coordinator 普通轮次结束（含纯工具调用如 `swarm_add`/`swarm_wait`） | 保持 `in_progress`（**不**自动转入 `in_review`；纯工具轮次视为正常完成）         | Coordinator 回到 `waiting`，工作者继续执行；轮次结束后触发留言板投递扫描       |
| Coordinator 在留言板发布 `[done] <summary>`                         | 转入 `in_review`（写入正式任务汇报、按配置触发 Bug Review 并解锁 `depends_on`）  | 标记 Swarm `done` 并取消等待中的 `swarm_wait`                                  |
| Coordinator 调用 `finish_task(status: "in_review")`                 | 按既有 `TaskRunner.submit` 流程转入 `in_review`                                  | 同步标记 Swarm `done`（防重入循环）                                            |
| 用户在 SwarmPanel 点击结束（`swarms.end`）                          | 若任务处于 `in_progress` 或 `todo`，写入总结并转入 `in_review`；其他状态保持不变 | 标记 Swarm `done`、取消 `swarm_wait` 并停止活跃工作者（不 kill，保留重开能力） |
| 任务置为 `done`                                                     | 任务结束                                                                         | 若 Swarm 仍活跃则标记 `done` 并停止活跃工作者（不 kill / 不 retire）           |
| 任务重开、打回修改或用户发追问                                      | 回到可执行状态                                                                   | 非 retired 的 Swarm 清除 `done` 恢复协作；若此前已 retired，则急切创建新 Swarm |
| 任务 `cancelled` / 手动或自动 `archived` / 删除                     | 任务取消、归档或删除                                                             | 自动调用 `Retire`（取消所有等待、永久 kill 并停止/归档全部工作者，禁止复活）   |

Swarm 留言板唤醒 Coordinator 时，不走普通聊天的 `Engine.deliver`，而是通过单次 SQLite 事务写入 `swarm_delivery` 系统消息、登记 `conversation_input` 队列并写入同库的 `swarm_delivery` 投递记录，再由 `TaskRunner.pump()` 以真实任务续跑轮次拉起执行。Swarm 活跃期间，`conversations.switchTaskAgent` 拒绝切换执行者（`swarm_active`）。

### 5. 全停（Full Stop）语义

通过 `tasks.stop({ taskId })`、`conversations.stop({ conversationId: executionConversationId })`（省略 `messageId`）或中断执行者运行（`tasks.interrupt`）停止 Swarm 任务时，必须执行**全停**：同时停止 Coordinator 的在途/排队轮次、清空待投递输入、取消全部成员的 `swarm_wait`，并停止所有正在运行或排队中的 Swarm 工作者——即使 Coordinator 当时已处于空闲状态；全停**不** kill 工作者，后续仍可继续唤醒。对单个工作者标签页调用 `conversations.stop({ conversationId: workerConversationId })` 仅停止该工作者自身。

全停以请求到达时的留言板序号为界。主机持久化暂停状态，重启和停滞计时都不能恢复投递。用户在停机期间新发的点名保留到停机完成后处理。任务恢复执行、用户向成员发消息或在留言板点名可以解除暂停。任务已完成时须先重开任务，已退役的蜂群不能再操作任务。

### 6. 工作者会话隐藏与原生提问路由

- SQLite 迁移 `0083-task-swarm-mode.sql` 为 `task` 新增 `execution_mode` 列，为 `conversation` 新增不可变的 `swarm_id` 列（不建外键级联置空，避免任务归档或删除后工作者会话泄漏回普通聊天列表）。
- `LISTED_CHAT` 排除 `swarm_id IS NOT NULL`，使工作者会话不会出现在普通聊天列表、已归档列表与自动清理策略中；同时主机在创建与启动时仍发布 `conversations.<workerId>` 目标，保证客户端可直接订阅、收发消息、停止、拉历史与答复原生提问。
- 工作者对话在任务详情页内以 `swarmWorker` 标签页和任务 L2 子项形式检视，无需跳离任务上下文；工作者发起原生 `Ask` 时，主机在 `InteractionView` 上附加所属任务的 `taskId`（保留工作者自己的 `conversationId`），使「需要你」入口可直达该任务与对应工作者标签页。

### 7. 协议兼容性（`PROTOCOL_VERSION = 1` 增量演进）

保持 `PROTOCOL_VERSION = 1` 不变，所有字段与操作均严格增量并通过 `hello.ops` 门禁：

- `BoardTaskView` / `BoardTaskDetail` / `TaskDraftData` / `TaskCardData` 新增可选 `executionMode?: "single" | "swarm"`（缺省视为 `"single"`）；共享判定 `isTaskSwarmSwitchable`。
- `SwarmSummaryView` / `SwarmInfoView` / `SwarmChangedEvent` 新增可选 `taskId?: string | null`；`SwarmMemberView` 新增可选 `branch?: string | null`。
- `OPERATION_ACTIONS.tasks` 新增 `enableSwarm` 与 `stop`。旧主机不声明上述操作时，客户端静默隐藏切换入口并回退至既有停止路径。

## 验证

- 契约与目录单测：[swarms.test.ts](../../packages/client-contracts/test/swarms.test.ts)、[operations.test.ts](../../packages/client-contracts/test/operations.test.ts)
- 主机迁移与集成回归：[0083-task-swarm-mode.sql](../../apps/host/src/migrations/0083-task-swarm-mode.sql)、[swarms-hooks.test.ts](../../apps/host/test/swarms-hooks.test.ts)、[swarms-integration.test.ts](../../apps/host/test/swarms-integration.test.ts)
- 客户端边界与 UI 回归：[architecture-boundaries.test.ts](../../apps/host/test/architecture-boundaries.test.ts) 及客户端 Swarm 交互测试
