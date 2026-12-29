# 蜂群模式（Swarms）

## 职责与边界

蜂群模式让用户在当前编码聊天或普通自由聊天里临时组队：每名成员拥有独立会话上下文，所有协作通过同一块按序号递增的共享消息板完成。首次调用 `swarm_add` 时，发起聊天成为 `coordinator`，被添加的成员作为 `worker`（可继续向下添加助手），用户可在面板旁观、发帖、打开任意成员聊天或结束蜂群。

- **独立非任务会话**：每名成员绑定一条 `task_id IS NULL`、`workspace_task_id IS NULL`、`own_context = 1` 的独立聊天（[adapter.ts](../../apps/host/src/swarms/adapter.ts) `SetsunaSwarmAdapter.createMemberChat`）。成员名仅在所属蜂群名册内有效，不为临时成员名注册永久自定义智能体；同一运行方式或智能体可并行运行多条独立成员会话。
- **会话准入范围**：由 [scope.ts](../../apps/host/src/conversations/scope.ts) 的 `describeConversation`（`ConversationPolicy.canSwarm`）、`isChannelBoundConversation` 与统一入口 `canSwarmConversation` 判定：仅允许活跃的单智能体项目聊天（`ownContext` 为真须有非空 `stewardId`，否则须有非空 `directAgentId`，且所属项目未归档 `project?.archived !== true`）与非全局 Leader 的普通 `agent_home` 自由聊天；显式排除全局 Leader 门户、历史多智能体项目话题、任务执行会话（`task_execution`）、任务工作区自由聊天（`task_workspace`、`mcpTools: "none"`）、已归档会话、已归档项目、系统角色智能体以及绑定外部私聊渠道（`channel` / `channel_chat`）的会话。同时，[`product.ts`](../../apps/host/src/product.ts) 的 `canBindChannel` 禁止将外部渠道绑定到活跃蜂群会话（`!swarms.isSwarmConversation(chat.id)`），[`conversations.switchProjectAgent`](../../apps/host/src/conversations/wire.ts) 拒绝在活跃蜂群会话上切换项目智能体（`swarm_active`），防止 `member.agentId` 与会话脱节。
- **不替代全局 Leader**：[全局 Leader](../project-leader.md)（[ADR-0004](../adr/0004-project-leader-shared-context.md)）继续按原规则编排任务看板且不可归档，因此不作为蜂群入口，也不适用协调者归档 `Retire`。
- **不劫持 ADR-0002 任务审核流程**：蜂群不创建任务卡或 `task_run`。按 [ADR-0002](../adr/0002-task-conversations.md) 运作的普通任务执行者结束正常回复会进入 `in_review` 并由 `finish_task` 正式汇报；蜂群成员的一轮结束仅表示空闲等待，可跨多轮协作，直到显式发布 `[done]` 才标为完成，也不牵涉[提交与汇报时序复盘](../../postmortem/077-task-report-before-commit.md)。
- **不复用 `message_worker` 防循环拦截**：蜂群成员间的点名与唤醒全部经共享看板（`SwarmService.post` + `Engine.deliver`），不调用 [`worker-messages.ts`](../../apps/host/src/tasks/worker-messages.ts) 的 `assertNoReverseMessageWorker`、`WorkerMessageGuard` 或 `resolveTaskTurnOrchestration`。被唤醒成员可在同一轮直接反向点名回复发起方；普通任务 Worker 的防循环与链深守卫保持原样。
- **不写入用户技能目录**：遵循[会话引擎](sessions.md)约定，主机不下载技能也不修改用户宿主技能目录；`/swarm` 由宿主拦截并按回合注入协调者指引。

## 事实来源

### 共享协议与系统通知

- **Wire 契约**：[`packages/client-contracts/src/swarms.ts`](../../packages/client-contracts/src/swarms.ts) 定义 `SwarmMemberRole`、`SwarmMemberState`、`SwarmWorkspaceStrategy`、`SwarmPostKind`（`brief` / `done` / `stall` / `nudge` / `system`）、`SwarmDeliveryKind`（`intro` / `wake` / `revive` / `nudge`）、`SwarmSummaryView`、`SwarmSnapshotView`、`SwarmGetResult`、`SwarmChangedEvent`、`SwarmArgs`、`SwarmResults`。
- **操作与状态目标登记**：[`operation-catalog.ts`](../../packages/client-contracts/src/operation-catalog.ts) 与 [`operations.ts`](../../packages/client-contracts/src/operations.ts) 登记 `swarms` 的 5 项客户端操作（`list`、`get`、`post`、`kill`、`end`）；[`state-targets.ts`](../../packages/client-contracts/src/state-targets.ts) 登记静态常驻状态目标 `swarms: ["list"]`。`PROTOCOL_VERSION` 保持 `1`（[ADR-0012](../adr/0012-client-protocol.md)）。
- **看板投递系统提示**：[`system-notice.ts`](../../packages/client-contracts/src/system-notice.ts) 的 `systemNoticeOf` 将 `data.event === "swarm_delivery"` 校验并解析为 `{ kind: "swarmDelivery", swarmId, swarmTitle, deliveryKind, postSeqs, from, body }`，畸形载荷回退为纯文本。

### 磁盘存储与主机实现

蜂群状态持久化在 `<dataDir>/swarms/sw_<10hex>/` 下（测试一律使用隔离临时目录，绝不读写活的 `~/.yuki`），由 [`store.ts`](../../apps/host/src/swarms/store.ts)（`newSwarmId` 及 `SwarmStore` 的 `saveState`、`appendPost`、`savePlan`、`loadAll`）管理：

| 路径           | 用途与落盘语义                                                                                                                                                                                                                                |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `swarm.json`   | 临时文件加 `renameSync` 原子写盘，保存群元数据、成员与 `conversationId` / `agentId` 映射、父子关系、频道、简报序号、`lastReadSeq` / `wokeAt` / `nudgedAt` / `answered`、`intro`、`cwd` / `workdir` / `branch`、完成摘要、停滞监测与 `nextSeq` |
| `board.jsonl`  | 逐行追加紧凑 JSON 原帖；正文先按 UTF-16 截断至 `16,000` 码元再解析点名与 `[done]`。运行中内存仅保留最近 `20,000` 条，磁盘文件不截断                                                                                                           |
| `plan.json`    | 原子写盘的展示计划（`goal`、`tasks`、最多 `12` 条 `threads`），由 `swarm_plan` 或带 `tasks[]` 的 `swarm_add` 写入                                                                                                                             |
| `work/<name>/` | 仅选择 `share` 或 `branch` 工作副本时创建；本机位于 `<dataDir>/swarms/<id>/work/<name>/`，SSH 远端位于 `~/.yuki-remote/swarms/<id>/work/<name>/`                                                                                              |

- **主机核心模块（`apps/host/src/swarms/`）**：
  - [`types.ts`](../../apps/host/src/swarms/types.ts)：内部领域模型、`SwarmActor`、`SwarmRuntimeAdapter`、`SwarmMemberProbe`、`SwarmError`、`SwarmServiceOptions`。
  - [`core.ts`](../../apps/host/src/swarms/core.ts) 与 [`utf16.ts`](../../apps/host/src/swarms/utf16.ts)：纯领域规则与常量（`SWARM_WORKSPACE_STRATEGIES`、`SWARM_LIMITS`、`SWARM_TIMINGS`、`RESERVED_MEMBER_NAMES`、`validateMemberName`、`validateChannelName`、`validateModelName`、`parseMentions`、`parseRefs`、`resolveRecipients`、`pendingFor`、`isVisibleTo`、`matchesWait`、`mayManage`、`stateOf`、`remapSnapshotState`、`openAsks`、`stallTick`、`computeCounts`、`computeEdges`、`computeEtag`、`sanitizePlan`）。
  - [`service.ts`](../../apps/host/src/swarms/service.ts)：`SwarmService` 是同仓唯一内部入口，统筹建群、发帖、读板、等待、状态快照、改名、计划、频道、移除、切模型、结束、周期扫描、投递、停机清理与协调者归档 `retireByCoordinatorConversation`。
  - [`adapter.ts`](../../apps/host/src/swarms/adapter.ts)：`SetsunaSwarmAdapter` 桥接 Setsuna 的 `Engine`、`Conversations`、`Timeline`、`Agents`、`Projects`、`Sessions`、`RuntimeBindings` 与 `MachineOf`。
  - [`working-copy.ts`](../../apps/host/src/swarms/working-copy.ts)：`prepareSwarmWorkingCopy`、`swarmBranchNames`、`swarmPromptBranch`、`SwarmWorkingCopyError`。
  - [`prompts.ts`](../../apps/host/src/swarms/prompts.ts)：`SWARM_COORDINATOR_SKILL`、`SWARM_TOOLS_INSTRUCTIONS`、`workerIdentityHeader`、`activeSwarmNote`、`formatMemberBrief`、`workerPrompt`、`revivePrompt`、`wakeText`、`nudgeText`、`stallText`。
  - [`tools.ts`](../../apps/host/src/swarms/tools.ts)：`swarmTools` 构建 10 个闭包鉴权的 `yuki` MCP 工具。
  - [`wire.ts`](../../apps/host/src/swarms/wire.ts)：`registerSwarmWire` 注册常驻 `swarms` 状态目标、5 项 `swarms.*` 操作与 `swarm_changed` 事件。
  - [`index.ts`](../../apps/host/src/swarms/index.ts)：对外导出桶。

### 会话引擎与客户端接入点

- **主机接入点**：[`scope.ts`](../../apps/host/src/conversations/scope.ts)（`canSwarm`、`isChannelBoundConversation`、`canSwarmConversation`）、[`slash.ts`](../../apps/host/src/conversations/slash.ts)（`runtimeSlash`、`swarmSlash`、`SWARM_SLASH_ENTRY`、`slashCatalog`）、[`sender.ts`](../../apps/host/src/conversations/sender.ts)（`ConversationSender`）、[`compose-reply.ts`](../../apps/host/src/conversations/compose-reply.ts)（`composeReply`、`commandFor`）、[`briefing.ts`](../../apps/host/src/conversations/briefing.ts)（`wakeupLabel`）、[`turn-resources.ts`](../../apps/host/src/conversations/turn-resources.ts) 与 [`dependencies.ts`](../../apps/host/src/conversations/dependencies.ts)（`SwarmTurnLocation`、`SwarmMemberContext`、`onAskAnswered`）、[`reply-turn.ts`](../../apps/host/src/conversations/reply-turn.ts)（`ReplyTurn`）、[`runtimes.ts`](../../apps/host/src/conversations/runtimes.ts)（`conversationRuntimes`）、[`turn-context.ts`](../../apps/host/src/conversations/turn-context.ts)（`TurnContext`）、[`mentions.ts`](../../apps/host/src/conversations/mentions.ts)（`Mentions`）、[`questions.ts`](../../apps/host/src/conversations/questions.ts) 与 [`conversation-state.ts`](../../apps/host/src/conversations/conversation-state.ts)（`ConversationQuestions`、`ConversationState`）、[`engine.ts`](../../apps/host/src/conversations/engine.ts)（`Engine`）、[`wire.ts`](../../apps/host/src/conversations/wire.ts)（`registerConversationWire`）、[`conversation-server.ts`](../../apps/host/src/tasks/conversation-server.ts)（`ConversationTools`）、[`session-tools.ts`](../../apps/host/src/tasks/session-tools.ts)（`SessionToolServers`）、[`product.ts`](../../apps/host/src/product.ts)（`registerProduct`）。
- **客户端接入点**：[`features.ts`](../../apps/client/src/services/features.ts)（`useFeatures().swarms`）、[`swarms.ts`](../../apps/client/src/services/swarms.ts)（`createConversationSwarm`、`buildSwarmNesting`、`buildMemberTree`、`buildOverviewSections`、`matchesSwarmQuery`、`tokenizePostText`）、[`swarm-dot.tsx`](../../apps/client/src/components/swarm-dot.tsx)（`SwarmMemberDot`、`SwarmAvatar`）、[`swarm-members.tsx`](../../apps/client/src/navigation/swarm-members.tsx)（`SwarmNestedMembers`）、[`conversation-controller.ts`](../../apps/client/src/pages/chat/conversation-controller.ts)（`createConversationController`）、[`conversation-compose.tsx`](../../apps/client/src/pages/chat/conversation-compose.tsx)、[`conversation-dialogs.tsx`](../../apps/client/src/pages/chat/conversation-dialogs.tsx)、[`composer-slash.tsx`](../../apps/client/src/pages/chat/composer-slash.tsx)、[`system-notice.tsx`](../../apps/client/src/pages/chat/system-notice.tsx)（`SystemNotice`）、[`swarm-shared.tsx`](../../apps/client/src/pages/chat/swarm/swarm-shared.tsx)、[`swarm-strip.tsx`](../../apps/client/src/pages/chat/swarm/swarm-strip.tsx)、[`swarm-panel.tsx`](../../apps/client/src/pages/chat/swarm/swarm-panel.tsx)、[`swarm-overview-tab.tsx`](../../apps/client/src/pages/chat/swarm/swarm-overview-tab.tsx)、[`swarm-board-tab.tsx`](../../apps/client/src/pages/chat/swarm/swarm-board-tab.tsx)、[`swarm-members-tab.tsx`](../../apps/client/src/pages/chat/swarm/swarm-members-tab.tsx)、[`swarm-graph-tab.tsx`](../../apps/client/src/pages/chat/swarm/swarm-graph-tab.tsx)、[`swarm-graph-layout.ts`](../../apps/client/src/pages/chat/swarm/swarm-graph-layout.ts)、[`apps/client/src/i18n/messages/swarms.ts`](../../apps/client/src/i18n/messages/swarms.ts)。

## 主要运行路径

### `/swarm` 宿主斜杠命令与技能注入

1. 仅当会话满足 [`canSwarmConversation`](../../apps/host/src/conversations/scope.ts) 时，`conversations.commands` 将 `SWARM_SLASH_ENTRY`（`/swarm <goal>`）前置在运行时命令之前。`"swarm"` 被宿主保留，[`runtimeSlash`](../../apps/host/src/conversations/slash.ts) 永不把 `/swarm` 透传给底层 CLI，[`slashCatalog`](../../apps/host/src/conversations/slash.ts) 亦直接过滤同名冲突项，避免与 Antigravity 等运行时自带 `/swarm` 冲突。
2. 用户发送 `/swarm <goal>`（支持单行与多行目标）时，[`ConversationSender`](../../apps/host/src/conversations/sender.ts) 经 `swarmSlash` 识别并核对 `canSwarmConversation`：不符者在落盘前直接拒绝（`swarm_not_allowed`）；符合者将消息正常写入时间线、打标 `data.swarmInvocation = true`，且即使当时有在途回合也不走普通插话（确保开启独立协调者回合，不绕过技能注入）。
3. [`commandFor`](../../apps/host/src/conversations/compose-reply.ts) 与 [`composeReply`](../../apps/host/src/conversations/compose-reply.ts) 严格信任 `trigger.author === "user" && trigger.data.swarmInvocation === true`（由 `sender.ts` 核对准入后打标，不对未打标的历史或重试行注入技能）：仅对已打标的用户蜂群消息跳过逐字斜杠转发并在用户目标前注入 `SWARM_COORDINATOR_SKILL`（若该聊天已在活跃蜂群中则通过 `activeSwarmNote` 附带当前蜂群提示）。
4. 对 `worker` 成员的回合，[`TurnContext`](../../apps/host/src/conversations/turn-context.ts) 省略任务派发角色并调用 `workerIdentityHeader` 注入身份说明，`composeReply` 抑制无关项目的 `sharedReports`；[`Mentions`](../../apps/host/src/conversations/mentions.ts) 通过 `swarmMemberContext` 识别蜂群会话并提前返回，防止正文里的 `@name` 误触发旧式多智能体点名唤醒。

### `yuki` MCP 10 工具闭包身份绑定

- 对符合 `canSwarmConversation` 的会话，[`ConversationTools`](../../apps/host/src/tasks/conversation-server.ts) 与 [`SessionToolServers`](../../apps/host/src/tasks/session-tools.ts) 在 `yuki` MCP 服务器上挂载 [`swarmTools`](../../apps/host/src/swarms/tools.ts) 的 10 个工具与 `SWARM_TOOLS_INSTRUCTIONS`：
  - 成员与协作：`swarm_add`、`swarm_post`、`swarm_read`、`swarm_wait`、`swarm_status`
  - 协调与管理：`swarm_title`、`swarm_plan`、`swarm_channel`、`swarm_kill`、`swarm_model`
- **闭包身份绑定与运行中准入复核**：调用者 `(conversationId, agentId)` 固定在主机侧会话闭包中；所有工具入参均执行封闭字段白名单校验，绝不接受模型传入 `conversationId`、`pane`、`as` 或 `sender`。每次调用任意 `swarm_*` 工具（含已有蜂群上的 `swarm_add`、发帖、读板、等待、状态与管理操作）时，[`SwarmService`](../../apps/host/src/swarms/service.ts) 都会重新核验 `adapter.canSwarm(conversationId)`：若会话在挂载工具后被归档、所属项目归档、提升为全局 Leader 或绑定外部渠道，立即以 `swarm_not_allowed` 拒绝。本机直连、本机 `SessionBroker` 与 SSH 远端守护进程共用既有 MCP 桥接，无需在远端机器额外安装 CLI。
- **权限与目录边界**：首次 `swarm_add` 自动创建蜂群并将发起聊天登记为 `coordinator`；任意活跃成员调用 `swarm_add` 会将新成员挂到自己名下（`parent = caller`），支持通过 `n`（上限 `12`）或 `tasks[]` 建编号分组 `<name>-1..k`（展开后的成员名亦须 `<= 24` 字符）。显式传入的 `cwd` 会经规范化与目录归属校验，拒绝 NUL 字节、非目录、落入 `<dataDir>` 子树或越出当前蜂群项目根目录 / `live.state.cwd` 子树的路径（`bad_cwd`）。`swarm_title` 与 `swarm_plan` 限 `coordinator`；`swarm_channel` 校验 `target === caller || mayManage(...)` 及创建者/协调者归档权；`swarm_kill` 与 `swarm_model` 遵循 `mayManage`（协调者、用户或沿 `parent` 链的严格祖先；`swarm_model` 也允许成员切自己的模型）。人类经 [`registerSwarmWire`](../../apps/host/src/swarms/wire.ts) 调用 `swarms.post` / `swarms.kill` / `swarms.end` 时，服务端恒定注入 `actor = { kind: "you" }`；停滞监测器使用内部 `actor = { kind: "monitor" }`。

### `Engine.deliver` 投递与 `swarm_delivery` 系统提示卡

1. 每次发帖先按 16,000 码元截断并解析点名（`@name`、`@group`、`@all`/`@everyone`、`@#channel`、`@you`，`#N` 仅作引用不唤醒），追加写入 `board.jsonl` 后原子保存 `swarm.json`，触发 300 ms 领先防抖扫描（另有 5 s 周期扫描），并推送 `swarms` 状态与非持久事件 `swarm_changed`。
2. 成员聊天的普通用户消息仍按 [ADR-0001](../adr/0001-default-steer-while-running.md) 支持运行中插话；看板投递绝不插话，仅在目标成员连续 `waiting` 满 4 秒（`SWARM_TIMINGS.settleMs`）后执行。待补发 `intro` 优先于普通待送帖；否则按 `pendingFor` 选取最近最多 8 条待送帖子（单条按 3,000 码元截断，超量附 `swarm_read` 补读起点），经 `Engine.deliver` 落库并排队回复。
3. `Engine.deliver` 事务内通过 `commitDelivery` 推进 `lastReadSeq` 与 `wokeAt` 并写盘 `swarm.json`；若投递失败且 `wokeAt` 未被更新则回滚游标等待下轮重试，成功后设置 3 秒 `deliveringGuardMs` 防重入窗口。
4. 投递系统消息携带 `data.event = "swarm_delivery"` 与 `deliveryKind` / `swarmId` / `swarmTitle` / `postSeqs` / `from`：[`briefing.ts`](../../apps/host/src/conversations/briefing.ts) 的 `wakeupLabel` 将其标为 `"Swarm board"`（避免向运行时伪装为特权 `system says:`），客户端经 [`systemNoticeOf`](../../packages/client-contracts/src/system-notice.ts) 在 [`SystemNotice`](../../apps/client/src/pages/chat/system-notice.tsx) 中渲染为可折叠的蜂群投递卡片（避免原始文本铺屏，见[复盘 061](../../postmortem/061-worker-leader-system-notice-raw-dump.md)）。

### 本地与 SSH 工作副本（`inherit` / `share` / `branch`）

- [`prepareSwarmWorkingCopy`](../../apps/host/src/swarms/working-copy.ts) 通过统一抽象 [`MachineOf`](../../apps/host/src/machine-work.ts) 同时覆盖本机与 SSH 远端机器：
  - `inherit`（默认）：直接使用目标目录（显式 `cwd` → 添加者 `workdir` → 添加者 `cwd` → 群起始 `cwd` → 项目主目录），不操作 Git；若有效目录异于群起始目录（含 `share`/`branch` 成员派出的 `inherit` 助手），持久化至可选字段 `member.cwd`，而 `member.workdir` 严格留给 `share`/`branch`（快照中 `inherit` 成员的 `workdir` 仍为 `null`）。
  - `share`：校验处于 Git 仓库（`rev-parse --show-toplevel` / `--show-prefix`，15 s 超时）后执行 `git worktree add -b <branch> -- <dest> HEAD`（120 s 超时），保留仓库内相对子目录。
  - `branch`：执行 `git clone --local --no-hardlinks -- <repoRoot> <dest>` 并 `git checkout -b <branch>`，形成独立本地克隆并保留相对子目录。
- 分支名默认 `swarm/<name>-<id6>`（支持 `branchPrefix` 钩子）；拒绝任何以 `-` 开头或含空白/NUL 字符的计算分支名（`400 git_failed`），且所有 `worktree add` / `worktree remove` / `branch -D` / `clone` 命令均使用 `--` 终止选项解析。复用已有检出时，必须同时满足 `git rev-parse --show-toplevel` 等于规范化后的 `dest`（防止嵌套在父仓库内的普通非 Git 目录被误判复用）且 `git rev-parse --verify HEAD` 成功，再尽力读取 `git symbolic-ref --short HEAD`（支持分离头指针 detached HEAD 检出无损复用，此时不写 `branch` 且 `promptBranch` 回退短名 `swarm/<name>`），且不返回清理回调；仅当本次新建副本且后续建聊失败时，经 `cleanup` 回滚本次目录（`share` 还会尽力删除新创建的临时分支 `git branch -D -- <branch>`，避免同成员名重试撞分支）。
- 成员工作目录通过 `SwarmService.locationOfConversation`（优先取 `member.workdir ?? member.cwd`）经 `TurnResources.swarmLocation` 注入 [`ReplyTurn`](../../apps/host/src/conversations/reply-turn.ts) 与 [`conversationRuntimes`](../../apps/host/src/conversations/runtimes.ts)，不创建假项目记录，也无需改动远端守护进程协议。

### 手动归档协调者 `Retire`

- 仅当用户在 [`registerConversationWire`](../../apps/host/src/conversations/wire.ts) 通过 `conversations.update({ archived: true })` 手动归档协调者会话时，主机调用 `SwarmService.retireByCoordinatorConversation`：将所有未移除 worker 标为 `killed = true`、置 `retired = true`、补写完成摘要并落盘 `swarm.json`，并发停止各 worker 在途回合，再尽力归档各 worker 会话。
- [`archive.ts`](../../apps/host/src/conversations/archive.ts) 的自动归档策略不触发 `Retire`。面板 `End`（标记群完成并保留聊天）、`kill`（移除单个成员或组，不递归移除其助手）与手动归档协调者是三种独立操作。

### 客户端能力门控与四页签视图

- 详见[客户端能力 · 蜂群模式](client-capabilities.md#蜂群模式)。
- 全部蜂群界面严格受 `hello.ops` 中的 `swarms.get`（及写入操作 `swarms.post`、`swarms.kill`、`swarms.end`）门控；旧主机下零订阅、零 RPC、零占位。
- [`SwarmNestedMembers`](../../apps/client/src/navigation/swarm-members.tsx) 在桌面/平板项目树、自由聊天选择器与手机列表中将成员会话嵌套于协调者之下；[`SwarmStrip`](../../apps/client/src/pages/chat/swarm/swarm-strip.tsx) 与四页签 [`SwarmPanel`](../../apps/client/src/pages/chat/swarm/swarm-panel.tsx)（概览 / 看板 / 成员 / 关系图）共用 [`createConversationController`](../../apps/client/src/pages/chat/conversation-controller.ts) 上的单份 [`createConversationSwarm`](../../apps/client/src/services/swarms.ts) 快照。

## 状态转移与核心不变量

### 会话状态与工作完成分离

| 维度                             | 取值与转移规则                                                                                                                                                                                                                                                                                                                                        |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 运行时状态（`SwarmMemberState`） | `starting`（新建后 90 s 宽限期内尚未观察到会话或回合）、`working`（在途回合）、`waiting`（空闲可收帖；Setsuna 空闲回收会话可经 `nativeId` 无缝恢复故保持 `waiting`）、`blocked`（等待原生提问 `ask` 或批准 `approve`）、`stopped`（会话或智能体缺失，或快照中由 `blocked(usage_limit \| disconnected)` 映射而来）、`killed`（永久移除且名字持续保留） |
| 成员工作完成（`member.done`）    | worker 发布以可选 `@mention` + `[done]` 开头的帖子时置 `true`；其他非 `monitor` 帖子再次点名它时重置为 `false`。一轮回复自然结束不代表工作完成                                                                                                                                                                                                        |
| 整群完成（`swarm.done`）         | 仅 `coordinator` 发无前置 `@mention` 的 `[done] <summary>`，或用户确认 `End`（写系统帖）才标记完成；所有 worker 完成不会自动结束整群。未 `retired` 的已完成蜂群在 `you` 发带收件人的帖子，或 `coordinator` 发带收件人的非 `[done]` 帖子时重开；已 `retired` 的蜂群不会重开                                                                            |
| `stopped` 自动复活               | 非 `killed`、非 `coordinator`、群未完成且未 `retired`、目标机器在线且智能体存在、且有待送点名时，按至少 2 分钟冷却（`reviveCooldownMs`）新建独立会话并投递 `revivePrompt`                                                                                                                                                                             |
| 切模型（`swarm_model`）          | 仅针对单个非 `working`、非 `blocked` 且车道空闲（`!laneBusy`）的活跃成员（拒绝组名与 `codex`），校验并写入 `conversation.model_override` 后调用 `sessions.releaseIdleConversation`，下一轮在原会话与原生会话上使用新模型                                                                                                                              |

### `OpenAsks` 规则

- [`openAsks`](../../apps/host/src/swarms/core.ts) 在把 `usage_limit` / `disconnected` 映射为 `stopped` **之前**基于原始状态计算，返回未解决 `@you` 普通帖（`kind === undefined`）的升序序号列表。
- 整群已完成，或提问者处于 `working`、`starting`、`done`、`killed` 时不计入待答。
- 以下任一动作均消除对应旧提醒：用户在看板发帖（`agent === "you"`，截断此前全部提问）、用户在提问者或协调者聊天直接发言（`SwarmService.onUserChatMessage`）、用户在聊天卡或收件箱回答原生提问（`ConversationQuestions` 触发 `EngineDeps.onAskAnswered` → `SwarmService.onNativeAskAnswered` 推进 `answered`），或对 worker 提问后另有帖子点名该 worker。

### 静默结束提醒与停滞监测（3m / 10m / 3x）

- **静默结束直投提醒**：未完成的 worker 被唤醒后结束回合且未发帖（`posts` 中无 `seq > wokeAt` 的本人帖），针对该次唤醒序号最多直投一次 `nudgeText`（以 `member.nudgedAt` 去重）。
- **整群停滞监测**：[`stallTick`](../../apps/host/src/swarms/core.ts) 在整群未完成、存在非 `killed`/`stopped` 活跃成员、无人 `working`/`starting`、且无 `waiting` 成员存在待送帖子时开始计静默时间；满 **3 分钟**（`180_000 ms`）后由 `monitor` 发 `@coordinator [stall]` 列出等待与未完成成员。两次提醒间隔至少 **10 分钟**（`600_000 ms`），连续最多 **3 次**（`stallMax = 3`）。成员恢复工作或任意非 `monitor` 发帖均清零连续次数与 `quietSince`（保留 `lastAlertAt`）。

### §4.3 上游发帖游标推进边界

- [`SwarmService.post`](../../apps/host/src/swarms/service.ts) 的发帖追加路径保留 Alma §4.3 的既定行为：成员自己发帖时，将其 `lastReadSeq` 推进到该新帖序号（`Math.max(author.lastReadSeq, post.seq)`）。
- 因此当成员处于 `working` 时被他人点名，若在自动投递前自己先发了一条帖子，其未读计数归零且不会再自动投递该条旧点名；调用 `swarm_read({ since: 0, mentions: true })` 仍可完整找回原帖。单测显式记录并断言该边界，不另起分叉投递规则。

### 重启与损坏行恢复

- 持久化 `board.jsonl` 与 `swarm.json` 内的 `lastReadSeq` / `intro` 即耐用发件箱（参考[复盘 023](../../postmortem/023-leader-outbox-restart.md)）：`Engine.deliver` 提交前崩溃由 `SwarmService.recover()` 重扫补投，提交后崩溃由 `Engine.recover()` 续跑 SQLite 中已排队的回复。
- `SwarmStore.loadAll()` 保持只读，逐行读取 `board.jsonl` 时跳过损坏或半截行并记录告警，按 `nextSeq = Math.max(savedNextSeq > 0 ? savedNextSeq : 1, lastValidSeq + 1)` 保证序号单调递增；若截断尾行缺少换行符，在下次 `appendPost` 前补写 `\n` 避免后续帖子与残行粘连。若 `swarm.json` 不可读或结构损坏，记录告警并跳过，绝不以空状态覆写原文件。
- [`registerProduct`](../../apps/host/src/product.ts) 在装配阶段同步 `load()`，恢复阶段在 `engine` / `collaboration` / `schedules` / `nativeChildren` 之后调用 `recover()`，停机时由 `dispose()` 清理全部计时器并释放所有在途 `swarm_wait`。

### 重要约束与增量兼容

- 成员名须为小写 `^[a-z][a-z0-9_-]{0,23}$`，禁止 `RESERVED_MEMBER_NAMES`（`coordinator`、`you`、`monitor`、`all`、`everyone`、`swarm`、`user`、`me`）与 `-<数字>` 结尾，不得与现有成员名或组名冲突，已移除名不可复用；全群最多 40 名成员（含协调者与已移除记录），`n` 上限 12。
- `main` 频道始终存在且受保护（不可订阅、退订或归档）；发帖指定 `channel` 仅决定落位，需在正文写 `@#channel` 才唤醒订阅者；其他频道中明确点名某成员的帖子仍对其可见。
- 快照仅携带最近 `600` 条帖子，但 `edges` 基于内存中全部帖子（最多 `20,000` 条）汇总；`swarms.list` 排除已 `retired` 的蜂群，默认最多返回 `50` 个最近更新的蜂群（`SwarmService` 以 `list()` / `snapshot()` 提供对外视图，无多余的 `workers()` 辅助方法）。
- `PROTOCOL_VERSION` 维持 `1`：旧主机不声明 `swarms.*` 时客户端完全退回普通聊天体验；`packages/client-contracts/test/operations.test.ts` 与 `state-targets.test.ts` 以 AST 守卫校验主机字面量注册与契约目录一一对应。

## 现有验证命令

- **共享契约与注册表守卫**：
  `pnpm exec vitest run packages/client-contracts/test/swarms.test.ts packages/client-contracts/test/operations.test.ts packages/client-contracts/test/state-targets.test.ts`
- **主机蜂群套件与边界守卫**（覆盖核心状态机 [`swarms-core.test.ts`](../../apps/host/test/swarms-core.test.ts)、待答规则 [`swarms-asks.test.ts`](../../apps/host/test/swarms-asks.test.ts)、本地/SSH 工作副本 [`swarms-working-copy.test.ts`](../../apps/host/test/swarms-working-copy.test.ts)、MCP 与 Wire 适配 [`swarms-tools.test.ts`](../../apps/host/test/swarms-tools.test.ts)、会话挂钩 [`swarms-hooks.test.ts`](../../apps/host/test/swarms-hooks.test.ts) 及端到端集成测试 [`swarms-integration.test.ts`](../../apps/host/test/swarms-integration.test.ts)）：
  `pnpm exec vitest run apps/host/test/swarms-*.test.ts apps/host/test/architecture-boundaries.test.ts`
- **客户端蜂群套件与设计/文案门禁**：
  `pnpm lint:client && pnpm typecheck:client && pnpm --filter @yuki/client client:test test/swarm-unit.test.ts test/swarm-chat-list.test.tsx test/swarm-graph-layout.test.ts test/swarm-panel.test.tsx test/system-notices.test.tsx test/i18n-messages.test.ts --offline`
- **全量提交门**：`pnpm run check`（PR 上由 GitHub Actions `Commit gate` 执行）。
