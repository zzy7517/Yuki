# 任务

启用[长期记忆](memory.md)后，任务的新一轮可以读取所在项目的约定。恢复正在运行的轮次不会再次注入。

独立 Blood Host 的 [`tasks.update` 取消与 `tasks.cancel`](../../native/server/domain_tasks.blood)共享一次事务。客户端提供 `expectedCancelledIds` 时，先对照仍未完成的后代集合。名单变化或结算待提交时拒绝整次取消，写入成功后再回收对应执行进程。见[取消回归](../../apps/host/test/blood-n7-client-parity.test.ts)。

## 临时 Worker

新建任务和确认草稿时都能[选择 Worker](../../apps/client/src/pages/settings/agents/runtime.tsx)。Leader 的 [`draft_task`](../../native/server/domain_tasks_mcp.blood) 和 Worker 的 [`draft_task`、`create_subtask`](../../native/server/domain_tasks_mcp.blood) 共用[解析器](../../native/server/domain_tasks_p0.blood)。

- 指定 `assignee`（名称或 ID）保留具名智能体身份和专属提示词。可附带同一运行时的 `model`，只覆盖本任务。不能再指定 `runtime` 或 `thinkingLevel`。
- 直接指定 `runtime` 可附带 `model` 和 `thinkingLevel`。更换运行时时，未指定的模型和思考等级回到运行时默认值。更换模型时也会重置未指定的思考等级。
- 指定 `tier` 时不能同时提供 `assignee`、`runtime`、`model` 或 `thinkingLevel`。跨机器 Git 项目可以用 `machine` 指定目标机器，同项目子任务沿用父任务的机器。
- 省略 `tier`、`assignee` 和 `runtime` 时，同机派活沿用原有默认配置。跨机器派活需要选择目标机器上的具名智能体、显式运行方式或已配置档位。等待机器响应后，工具重新确认项目和调用者状态。各条路径的 `skills` 都只是任务要求中列出的技能名，沿用已有的安装和授权范围。

[写入草稿或直接创建任务](../../native/server/domain_tasks_p0.blood)时，三种派单方式都按执行者所在机器选择 Git 工作目录。同一项目、同一父任务下有标题相同的未完成任务时拒绝重复派单，除非明确传入 `allow_duplicate`。直接创建时，等待工作目录检查结束后会再查重。见[跨机 Git 测试](../../native/server/domain_projects_tests.blood)和[具名智能体测试](../../apps/host/test/blood-w13-05-tasks-schedules.test.ts)。

[任务板和草稿](../../native/server/domain_tasks_p0.blood)共用标题、起点和确认时的字段转换规则。[初始状态](../../native/server/tasks_engine.blood)缺省为 `todo`，也接受 `backlog`。任务图校验保留内部错误，主机操作保留拒绝码，工具将错误作为 `isError` 文本返回。见[创建规则测试](../../native/server/domain_tasks_tests.blood)与[工具测试](../../apps/host/test/blood-task-tools.test.ts)。

### 按难度派单

[任务设置](../../apps/client/src/pages/settings/tasks.tsx)在页头下方通过[主机页签](../../apps/client/src/pages/settings/host-picker.tsx)切换机器。[按难度派单](../../apps/client/src/pages/settings/dispatch-tiers.tsx)的[执行者选择器](../../apps/client/src/pages/settings/agents/runtime.tsx)和「Bug 评审」的默认评审者都使用所选机器。所选机器被移除时收起派单和默认评审者配置，等用户重新选机。任务跟进和草稿设置仍然全局生效。写入 `tasks.setSettings` 时按 `machineId` 合并持久化 [`tasks.dispatchTiersByHost`](../../native/server/domain_tasks_p1.blood) 与 `tasks.defaultBugReviewerByHost`，并透明兼容升级前的旧全局 `tasks.dispatchTiers` / `tasks.defaultBugReviewer`（对尚未单独配置过该 Host 的机器自动回退读取旧配置，显式保存该 Host 后互不串味）；旧主机未提供新字段时客户端自动回退兼容路径。按[契约](../../packages/client-contracts/src/dispatch-tiers.ts) 从易到难依次是 `simple`、`normal`、`complex`、`ultra`，每档候选同时支持**该机具名智能体**（`{ agentId }`）与**该机已安装裸运行时**（`{ runtime, model?, thinkingLevel? }`），模型和思考档留空时使用运行方式默认值。另支持全局可选的统一**派单提示词**（`tasks.dispatchPrompt`，上限 2000 字），留空沿用内置 4 档说明，填写后直接写入 `draft_task` / `create_subtask` 的 `tier` 参数描述与 MCP `instructions`。

[工具服务](../../native/server/domain_tasks.blood)汇总所有已知机器的有效档位并集暴露 `tier`（全为空时省去 `tier` 与提示）。可见档位或自定义派单提示词变化时，对已打开的派单工具调用 OAR 的 `setTools`，通过 `notifications/tools/list_changed` 通知客户端重读列表。只修改同档候选时工具列表不变。派单时先确定目标机器再校验该机器的有效档位，目标机器返回运行方式后再按该机最新候选抽取；期间被清空的档位会被拒绝，错误只列出当前可选项。

[解析器](../../native/server/domain_tasks_p0.blood)先查目标机器，只保留本机有效且运行方式为 `available` 的候选（自动安全跳过已删除、跨机或系统角色智能体），再逐项等概率抽取：命中具名智能体时直接保留其身份与专属指令，命中裸运行时则交给 [RuntimeBindings.resolve](../../native/server/domain_agents.blood)。全不可用时拒绝派单并列出配置与可用运行方式。选择不考虑用量和失败历史。工具回执、草稿和任务记录派单时的档位、可选具名智能体快照（`agentId` / `agentName`）、运行方式、模型和思考档。确认、续聊及设置变化都不会重新抽取。用户仍能手动更换执行者，历史记录保留原选择。验证见[派单测试](../../native/server/domain_tasks_tests.blood)和[设置页测试](../../apps/client/test/task-draft-timeout.test.tsx)。

## 跨项目与跨 Host Worker 协同

Worker 的宿主工具（[`tools.ts`](../../native/server/domain_tasks_mcp.blood)）与聊天工具共用只读发现逻辑（[`discovery.ts`](../../native/server/domain_tasks_mcp.blood)），支持跨项目、跨 SSH 主机只读发现、消息互通与派单，不在单 Worker 会话内直连另一台机器执行命令或暴露 SSH 凭据：

- **只读发现**：`list_projects` 精简列出所有未归档代码项目（仅含名称、路径、所在主机与在线状态，不带项目/目录 UUID、项目默认运行配置或重复运行时清单）；`list_host_runtimes`（可选 `host`）按主机名或 ID 查询该机器实际已安装且可用的运行时与模型（自动过滤未安装的 `missing` 运行时；不传 `host` 且存在多台主机时先返回主机列表）；`list_agents`（可选 `project`）列出具名智能体及其与目标项目机器的兼容性；`list_tasks`（可选 `project`）列出所有未归档项目的在办 Worker（附项目名与机器标识），不返回已归档项目、已关闭、待安排或仅汇总的计划任务。`get_task` 允许读取未归档代码项目中的未归档任务，已归档项目仍拒绝。项目参数支持唯一名称、`name@host`、主目录路径或 ID。
- **跨项目 / 跨 Host 通信与编排护栏**：`message_worker` 允许向所有未归档项目中在办且有执行者的 Worker 发消息（归档、已完成、已取消、待安排、无执行者、计划任务和自发仍拒绝）。默认走非打断的 `queue` 投递（避免默认 `steer` 打断对方运行中的轮次），消息头标明来源任务号、来源项目、来源机器以及非用户指令标识。主机侧通过 [`worker-messages.ts`](../../native/server/domain_tasks_mcp.blood) 统一执行三类护栏：① `WorkerMessageGuard` 的重复消息、单目标/总发消息频控与 5 分钟双边 4 次交换上限；② 同轮发信人反向乒乓保护（`assertNoReverseMessageWorker`）：若当前活跃轮次由某 Worker 的 `message_worker` 驱动，禁止在同一轮反向再调 `message_worker` 发回该发信人，同时明确区分并放行子任务 `report_to_leader` / `ask_leader` 及父任务通过 `message_worker` 回复子任务提问，新人类消息到达后解除限制；③ 委派链深预算保护（`checkChainDepthBudget`）：跨 `message_worker`、`create_subtask`、`draft_task` 与自动唤醒的 Leader 轮次追踪自最近人类发言起的自动传递跳数，第 8 跳（`CHAIN_DEPTH_SOFT_THRESHOLD`）起在工具返回中附带客观剩余预算提示，超过 16 跳（`CHAIN_DEPTH_HARD_LIMIT`）拒绝继续链式派发并提示人类介入（仍允许 `finish_task` / `report_to_leader` 汇报收尾），人类发送新消息后归零。验证见 [`cross-host-workers.test.ts`](../../apps/host/test/blood-w13-06-swarms.test.ts) 与 [`worker-orchestration-guardrails.test.ts`](../../native/server/domain_tasks_swarms_tests.blood)。
- **任务会话创建的任务归当前任务。** [Worker 的两个派单工具](../../native/server/domain_tasks_mcp.blood) 都写入当前任务的 `parentId` 和 `delegated: true`。直接创建和确认新草稿遵守同一规则。父任务保留独立执行能力（`runsWithChildren`），完成父任务允许子任务继续。同一个 Git 项目的子任务沿用父任务的机器和目录，运行方式按该机器解析，执行者与目标机器不符时在写草稿前拒绝。普通聊天的 [Leader 草稿](../../native/server/domain_tasks_mcp.blood) 沿用原规则。
- **取消和归档沿真实父子关系处理。** [任务详情](../../apps/client/src/pages/tasks/task-detail-state.ts) 按完整任务列表计算后代，包含被筛选隐藏的跨项目任务。取消前提示将联动取消的未完成后代数和项目，归档提示尚未归档的后代。客户端取消时在 `tasks.update` 传 `expectedCancelledIds`，没有后代时传空数组。[主机](../../native/server/domain_tasks.blood) 写入前复核，名单变化时返回 `task_subtasks_changed`，保持原状。旧调用方省略该字段时仍按原规则联动取消。
- **旧任务只补导航线索。** 对没有显式父任务且由智能体创建的任务，[读取时](../../native/server/domain_tasks.blood) 从原始 `origin_conversation_id` 对应的未删除执行会话取 `originTaskId`。改绑聊天不改变来源，有过手动调整父任务的记录则跳过。[侧栏](../../apps/client/src/navigation/task-tree.ts) 优先使用显式父任务，找不到可见父任务时独立展示，遇到环时优先断开来源关系。同一个来源会话可能被多次派单复用，只能说明会话来源。此字段不回写历史数据，也不参与调度、取消或归档。
- **跨项目 / 跨 Host 派单**：`create_subtask` 与 `draft_task` 支持可选 `project` 参数（可指向另一台 SSH 主机上的未归档项目）。显式指定目标项目时，[`TaskBoard.whereTheyWork`](../../native/server/domain_tasks.blood) 优先采用目标项目及其目录（未指定时仍继承父任务项目与目录），保留父子任务关系与 `tasks.createTasksDirectly` 规则（草稿透传 `projectId`、确认时按同一机器规则复检）。跨仓库（不同 `directoryId`）时 [`TaskGraph.derivedBase`](../../native/server/tasks_engine.blood) 不继承父任务或上游分支；目标 SSH 主机离线时任务按 `machine_offline` 排队，重连后自动启动。验证见 [`cross-host-workers.test.ts`](../../apps/host/test/blood-w13-06-swarms.test.ts)。

按 [ADR-0009](../adr/0009-agent-and-runtime-selection.md)，普通任务的输入框可以直接切换运行方式。具名 Worker 只显示头像和名称，预设在设置里修改。工具和旧客户端仍可传入临时模型。草稿保存执行者和临时模型，确认时更换执行者不会继承上一人的临时模型。修改 Leader 不会重定向已有任务。任务聊天沿用 `switchTaskAgent` 的空闲检查和交接流程，保留任务、聊天、工作目录和已有汇报。只改当前 Worker 的 `modelOverride` 时下一轮使用新模型，传 `null` 恢复预设。验证见[任务界面](../../apps/client/test/task-workspace.test.tsx)和[实际启动参数](../../apps/host/test/blood-w13-05-tasks-schedules.test.ts)。

## 职责与边界

[任务运行时](../../native/server/domain_tasks.blood)把[记录与看板](../../native/server/domain_tasks.blood)、[工作区](../../native/server/domain_workspace.blood)和[执行](../../native/server/domain_tasks_orchestration.blood)连在一起。工作区和执行器通过延迟调用取得对方提供的操作，构造期间不开始执行。

[Host 装配](../../native/server/host_boot.blood)按[后端配置](../../native/server/tasks_serve.blood)启动并回收两个策略进程。可用的 Blood 二进制默认启用它们，`YUKI_TASKS_BACKEND` 与 `YUKI_WORKSPACE_BACKEND` 可分别设为 `ts`、`auto` 或 `blood`。任务启动前有依赖时，`tasks-serve` 判断直接与继承依赖。等回包时依赖输入若变化，主机按最新任务图同步重判。清理时该进程负责锁和忽略文件策略，`workspace-serve` 逐次选择 LayerFS 回收候选。最终删除、卸载前由主机同步复核归属，执行机仍按原规则操作。见[正式启动测试](../../apps/host/test/blood-w13-05-tasks-schedules.test.ts)和[复盘 182](../../postmortem/182-workspace-cleanup-stale-ownership.md)。

任务状态、汇报和审核记录在最外层事务提交后才产生对外通知。异步核实工作区后，委派仍须核实当前 Worker 及其运行实例。工作树创建失败的可展示说明沿活动与会话记录传递，原始 Git 输出留在主机日志和 SSH 详情。见[任务回归](../../apps/host/test/blood-w13-05-tasks-schedules.test.ts)和[展示规则](../../apps/client/src/pages/chat/reply-failure.ts)。

[Tasks](../../native/server/domain_tasks.blood) 负责装配。启动时先校正父任务、恢复执行记录和任务页，再由 [TaskInbox](../../native/server/domain_inbox_producers.blood) 同步任务与待确认草稿。

[任务提问](../../native/server/domain_tasks_orchestration.blood)只把提问后新提交给执行者的用户消息当作回复。[看板](../../native/server/domain_tasks.blood)在写入成功后标记这次通知，相关任务的刷新、仅记录的备注和旧消息不消除问题。见[复盘 047](../../postmortem/047-previous-message-canceled-question.md)。

[收件箱规则](../../native/server/domain_inbox.blood)从已有活动判断要展示的事件、评审状态和暂缓期间的提醒。[TaskInbox](../../native/server/domain_inbox_producers.blood)负责读取事实、写回结果并通知订阅者。见[规则测试](../../native/server/w3b7_inbox_tests.blood)与[实时同步测试](../../native/server/w3b7_inbox_tests.blood)。

全部操作可用后才启动执行队列。[任务操作](../../native/server/domain_tasks.blood)、[收件箱](../../native/server/domain_inbox.blood)、[工作区](../../native/server/domain_workspace_ops.blood)、[终端](../../native/server/domain_terminal.blood)与[浏览器](../../native/server/domain_browser_ops.blood)各自登记操作。工作区与终端共用[目录定位](../../native/server/domain_workspace.blood)，SSH 离线时保留远端归属。操作注册中断或正常关闭都由 `Tasks.dispose()` 释放已创建的订阅、定时器与服务，见[生命周期测试](../../native/server/w3b6_tasks_tests.blood)。

向全局 Leader 请示或汇报时，[LeaderDelivery](../../native/server/domain_swarms.blood) 在工具返回前保存事件序号及来源轮次。重启后恢复待投递事件与滑动限流窗口。[合批器](../../native/server/domain_swarms.blood) 在唤醒前重新核对目标、忙碌状态和过期条件，已读去重只消费符合条件的汇报。门聊天系统行、排队回复、汇报收件箱、限流记录和事件消费同一事务提交。事务失败延迟重试，关机取消计时。见[恢复测试](../../apps/host/test/blood-w13-06-swarms.test.ts)和[复盘 023](../../postmortem/023-leader-outbox-restart.md)。

任务由智能体在它的工作目录里执行。是 Git 仓库时，每个隔离任务在独立目录里改，目录可由 LayerFS 或 Git worktree 提供；不是 git 仓库时，直接改项目目录。只有目录不存在或进不去才算不是仓库；判断不了时（机器答不上来、目录因别的原因看不进去），任务也在隔离目录里改，由一次运行说明哪里不对。新建任务与草稿确认统一由主机按目标项目目录探测决定工作区模式（[`Tasks.workspaceFor`](../../native/server/domain_tasks.blood) / `workspaceIn`）且不可由调用方修改：目标目录全为 Git 仓库时固定走隔离工作区（`worktree` / LayerFS），包含任意非 Git 目录（含非 Git 主目录加嵌套 Git 次目录的混合多目录项目）时整体固定走本地目录（`local`）。Leader 的 `draft_task`、Worker 的 `draft_task` / `create_subtask` 不再暴露 `workspace` 参数且会拒绝传入该参数；客户端草稿编辑弹窗不再提供工作区切换；`tasks.create` 与 `tasks.confirmDraft` 拒绝任何与目标目录不匹配或未知的 `workspace` 覆盖（Git 仓库拒绝 `"local"`，非 Git/混合目录拒绝 `"worktree"`），并忽略历史草稿中遗留的 `workspace` 字段，按目标目录实时探测。写入时重新核对项目、执行机和目录顺序，目标变化后拒绝沿用先前的探测结果。SQLite 中的历史 `workspace_mode = 'local'` 任务仍可正常读取、续聊与归档。执行者用主机的工具汇报、提问和派活：运行时不接收宿主工具的任务不开工，问不到它接不接收时也不开工，任务上写明原因。客户端只显示主机已经登记的任务操作。

不在这一页里的：全局 Leader 怎么读汇报（[任务汇报](../task-reports.md)）、目录契约（[项目目录](../project-directories.md)）、状态机的 TLA 模型（[状态机](../state-machines.md)）、会话怎么跑一轮（[会话引擎](sessions.md)）。

## 事实来源

- 任务的登记、状态和工具：`Tasks`（`apps/host/src/tasks/index.ts`）。
- 一次运行：`apps/host/src/tasks/runner.ts`（排队准入、启动前守卫、重启恢复、远端在线态反应与运行结算 `taskSettlementDecision` 均位于 [Blood](../../native/core/tasks.blood)，旧 TS `resolveRunSettlement` 已删除；`runner.ts` 保留宿主编排并在每次 `await` 后重读实时运行/依赖状态）。
- 本机 worktree：`apps/host/src/tasks/workspace.ts`，git 环境用 `@yuki/reposcan` 的 `gitEnv`。
- 分支名和清理事实：`packages/reposcan` 的 `worktree.ts`、`cleanup.ts`、`branches.ts`、`ignored-files.ts`（远端引用解析、比较状态/范围、工作树基线与祖先关系、忽略文件过滤与风险排序位于 [Blood](../../native/core/comparison.blood)，`git status --porcelain` 批量计数位于 [Blood](../../native/core/git.blood)）。主机侧什么时候删：`apps/host/src/tasks/cleanup.ts`（自动与手动清理判定分别调用 [Blood](../../native/core/tasks.blood) 的 `workspaceCleanupVerdict` 与 `workspaceManualVerdict`，跨 `await` 实时身份/重占用复查与两阶段磁盘复核留在 `cleanup.ts` 与 `layerfs-reclaim.ts`）。
- 看板与任务图：`apps/host/src/tasks/board.ts` 与 `apps/host/src/tasks/graph.ts`（边状态、子任务派生、依赖门禁、整树传播与迭代 DFS 成环/跨层校验均位于 [Blood](../../native/core/tasks.blood)）。

根 [README](../../README.md) 里「任务由智能体执行」那几节是给人读的长说明。这一页只标边界和符号。

## 主要运行路径

[新建任务](../../apps/client/src/pages/tasks/new-task.tsx)在同一张表单内为未确认的相同请求复用 `clientMutationId`，提交内容改变后换号。[重跑](../../apps/client/src/pages/chat/leader-tasks.tsx)按任务和失败轮次编号。[主机](../../native/server/domain_relay_devbox.blood)按设备隔离请求编号，同一设备在去重有效期内可跨 SSH 和中继取回结果。关闭表单重新创建是一次新提交。见[表单重试测试](../../apps/client/test/new-task-scope.test.tsx)。

1. 任务有了执行者，又处在能做的状态，`Tasks` 排一次运行。
2. 本机：`workspace.ts` 在数据目录的 `worktrees/` 下准备任务目录，分支从 `gitEnv` 洗净的环境里问 git。SSH 主机上的活由远端程序按同一套 `@yuki/reposcan` 规则建在 `~/.yuki-remote/worktrees/`（见 [SSH 主机](ssh-hosts.md)）。
3. 执行者的会话只属于这个任务。它调用 `get_task`、`list_projects`、`list_host_runtimes`、`list_agents`、`list_tasks`、`message_worker`、`report_to_leader`、`ask_leader`、`update_task`、`comment_task`、`ask_user`、`finish_task`（以及草稿和子任务那两个）。正式汇报 `finish_task(in_review)` 默认把任务送进「审核中」，启用[附属 Bug Review](#附属-bug-review) 时先等待评审。`report_to_leader` 与 `ask_leader` 仅对 Worker 挂载（Leader 与评审不可见），当任务是在办父任务的子任务时以 `queue` 投递给父任务 Worker（透传 `chainDepth` 与消息子类型），否则经纯内存的 [`LeaderReportBatcher`](../../native/server/domain_swarms.blood) 按目标全局 Leader 会话执行 2 秒合批（透传批次最大 `chainDepth`）、3 次/60 秒滑动窗口限流、忙 Leader 保护（待目标会话本轮结算后再投递）、全局 Leader 调用 `get_task(detail="full")` 完整阅读后自动已读去重（`consumeReports`，仅消费已完成轮次的 `worker_report` 并保留历史汇报与 `worker_question`）与刷新前陈旧旧轮/已归档/已取消丢弃，再单次调用 `Engine.deliver` 投递并唤醒全局 Leader（合批中每条 `report_to_leader` 仍在收件箱保持独立行，主机关闭时清理全部定时器）。
4. 完成、取消或归档时停运行。worktree 删不删由 `cleanup.ts` 的规则决定，不在删除过程中往同一个 worktree 里开新运行。

[任务会话](../../native/server/domain_tasks_orchestration.blood)在普通答复正常结束且有正文时返回回复 ID。[执行器](../../native/server/domain_tasks_orchestration.blood)确认运行成功后，[看板](../../native/server/domain_tasks.blood)在记录运行结束的同时将仍在进行中的独立执行任务转入「审核中」。状态记录引用原回复，供收件箱展示。正式汇报、等待答复的提问、评审者回复、失败和中断各走原流程。后续追问启动时回到「进行中」。见 [ADR-0002](../adr/0002-task-conversations.md)。

[任务列表](../../apps/client/src/pages/tasks/facts.ts)的「放行」数量只统计主机已标为 `resolved` 的直接依赖。要求验收通过的下游任务仍需等待。见[依赖计数测试](../../apps/client/test/task-facts.test.ts)。

[执行器](../../native/server/domain_tasks_orchestration.blood)逐个准备目录。中途停止时，保留正在准备的目录完成后的记录，下次运行可以复用，不再开始后续目录。

本机 Blood Broker 的 OAR 任务在[启动前](../../native/server/host_api_turns.blood)解析模型覆盖，切换或清除覆盖后按新配置打开，启动成功再保存。任务和蜂群通过[会话工具](../../native/server/host_mcp_server.blood)取得专属的 Yuki 工具桥，凭据留在 Host。接回时更新本机套接字，未确认的工具调用不会自动重放。见[正式主机测试](../../apps/host/test/blood-w13-04-sessions.test.ts)。

### 任务分支

独立 Blood 主机在[创建任务](../../native/server/domain_tasks.blood)时登记项目目录和执行会话。对于工作树模式的本机任务，[重跑](../../native/server/host_api.blood)和[打开终端](../../native/server/domain_terminal.blood)共用[工作树分配逻辑](../../native/server/task_checkout.blood)。首次使用核对仓库根目录和起点，重开核对已登记的目录、仓库和分支。本机多仓库逐个分配，部分失败时保留已核实的工作树供重试。远端目录只在其所属机器上使用。清理读取不到实时占用时停止。独立 Blood Host 已接入原生 LayerFS v2 引擎（[layerfs_workspace.blood](../../native/server/layerfs_workspace.blood)、[layerfs_slots.blood](../../native/server/layerfs_slots.blood) 与 [domain_layerfs_reclaim.blood](../../native/server/domain_layerfs_reclaim.blood)），支持本机与远端守护进程的创建、重开、检查点保存、遇满自动腾槽与安全卸载，正常清理保留挂载快照供重开，仅在合入核验通过后删除分支。见[复盘 211](../../postmortem/211-blood-task-create-workspace.md)、[复盘 212](../../postmortem/212-host-turn-dispatch.md) 和[复盘 250](../../postmortem/250-blood-layerfs-v2-parity-gaps.md)。

任务编号用于看板、依赖和工作树目录。Git 分支描述工作内容，例如 `yuki/fix-pr-status`。`local` 模式直接使用项目目录。

- [派单工具](../../native/server/domain_tasks_p0.blood)在 `draft_task` 和 `create_subtask` 中通过可选的 `branch_slug` 建议 2 到 5 个小写英文单词，用短横线连接。用户可以在新建任务或确认草稿时填写或修改 `branchSlug`，清空会移除建议。没有有效建议时使用任务随机 UUID 的前 8 位。主机不复制标题或提示词，也不为命名单独调用模型。
- [设置](../../apps/client/src/pages/settings/tasks.tsx)中的「Git 分支」可修改前缀，默认 `yuki`，末尾不加斜杠。旧主机未提供 `branchPrefix` 时隐藏这些输入框。改标题或前缀不会重命名已有分支。
- 首次创建时，[分配器](../../packages/reposcan/src/branches.ts)避开本地分支、同名标签、已知远端跟踪分支和同一仓库其他任务保留的名字。重名依次试 `-2`、`-3`，若已有分支占用了前缀本身，则试 `yuki-2/…`。同一主机通过 Git 仓库的规范标识（`canonical_key`）识别跨项目、跨协议的同一个仓库，对可能重名的分配串行处理，直到写入[任务记录](../../native/server/domain_tasks.blood)。下发到执行机的保留列表只包含可能与候选名冲突的分支。
- [任务起点](../../native/server/domain_tasks_p0.blood)中的 `#N` 必须是能精确表示的正整数，保存为 `base_task_number`。40 位或 64 位的纯数字 Git 对象 ID 按原文保存。主机只在当前项目内查找同目录或同一 Git 仓库在另一台执行机上的实际分支。上游还没有分支记录时，首次运行会提示检查起点。历史 `yuki/task-N` 引用仍可解析。
- 重跑和清理时核对工作树的实际分支，手动改名后沿用新名。每个目录分别保存当前分支和主机分配的 `allocated_branch`。[清理](../../native/server/domain_workspace_cleanup.blood)只对主机分配、未观察到切换且现场核对一致的分支继续做删除检查。执行机确认删除后清空当前分支，保留原名供重建时优先申请。重建会重新解析起点并避开已被复用的名字。历史记录沿用旧命名校验。验证见[执行测试](../../apps/host/test/blood-w13-05-tasks-schedules.test.ts)、[清理测试](../../apps/host/test/blood-w13-09-workspace.test.ts)与[工作树测试](../../packages/reposcan/test/worktree.test.ts)。

### 工作树起点和清理

[新任务](../../native/server/domain_tasks_orchestration.blood)和[工作区](../../native/server/domain_workspace.blood)共用 [projectDefaultBranch](../../native/server/domain_projects_git.blood) 读取[项目设置](../project-directories.md)。任务指定的基线和依赖推导的起点仍优先。修改默认值不会移动现有任务的工作树。Git 项目的分支名随仓库共享，远端名按执行机的检出绑定解析。解绑后旧目录关联不能再用来访问该任务工作区。没有远端时，首次创建工作树可从指定本地分支切出。配置的分支不存在时停止创建，远端明确报告分支已删除时也停止。网络不可用时仍可使用同名分支的本地远端跟踪引用。见[任务执行测试](../../apps/host/test/blood-w13-05-tasks-schedules.test.ts)和[工作树测试](../../packages/reposcan/test/worktree.test.ts)。

[准备工作树](../../packages/reposcan/src/worktree.ts)时，只有 Git 确认任务分支不存在才允许回退到默认起点。分支查询超时或失败会停止创建。首次新建任务 worktree（不涉及复用已有工作树、续跑、重开已有任务分支或 `local` 模式，同时覆盖普通 Git worktree 与 LayerFS）时，本机与 SSH 远端共用 [`prepareWorktree`](../../packages/reposcan/src/worktree.ts) 解析任务起点：未显式指定 `base` 且非同目录上游任务依赖时，优先以项目默认分支的最新远端基准切出（Git 项目只在绑定远端查找配置分支、`HEAD`、`main` 或 `master`，绑定远端消失或多远端下无法确定起点就停止。本地项目依次检查项目配置、`origin/HEAD`、其他远端 `HEAD`、`origin/main`、`origin/master` 和其他远端 `main`/`master`），建工作区前非交互式单分支 `git fetch --quiet` 更新对应 `refs/remotes/...`（绝不改动项目主目录的本地 `HEAD`、工作区脏文件、本地分支指针或分支跟踪设置），离线或远端不可达且本地已有缓存远端跟踪引用时安全回退到该缓存引用（`status: "cached_remote"`），不再受项目主目录停在 detached HEAD 或旧任务分支（如 `yuki/task-245`）污染；无上述默认远端分支的自定义分支或纯本地仓库沿用非任务本地分支的 `pull --ff-only` 等效同步规则；显式指定的提交、标签或 `#任务` 依赖作为固定基线不拉取。遇到无法回退的拉取失败、分叉、超时或鉴权失败时中止创建并给出可读可恢复的提示（不生成合并提交、rebase、强制重置或冒充同步成功），Git 原始输出写入主机日志或 SSH 主机详情。创建后的起点引用、提交哈希与同步结果保存在[任务记录](../../native/server/domain_tasks.blood)的 `task_workspace` 与 `run_started` 事件中，供[工作区差异比较](../../native/server/domain_workspace.blood)与[清理](../../native/server/domain_workspace_cleanup.blood)按同一基准对齐。

[清理](../../packages/reposcan/src/cleanup.ts)时，用完整分支引用核对合入情况。项目检出不可用时，默认起点、`HEAD` 和别名 `@` 都无法用于判断是否合入。基线短名有歧义或只剩同名标签时保留分支。普通 Git worktree 删除分支前，若提交不在基线历史中，还需要证明模拟合并不改变基线树，或在分叉后的基线历史中找到完全相同的文件树。历史比较最多检查最近 256 个提交，更早合入后又改过的分支可能保留。

本机和 SSH 主机用同一套规则检查 Git 忽略的文件。清理时会跳过可重新生成的目录，包括 Umi 的 `.umi-production/` 和 Husky 的 `.husky/_/`。这些目录里的忽略文件会随工作树删除。`.husky/pre-commit` 等自定义钩子和其他位置的 `_/` 仍按原规则检查。

已暂存、未暂存或未跟踪的改动都会阻止自动清理。即使设置了 `status.showUntrackedFiles=no`，[工作树扫描和删除](../../packages/reposcan/src/cleanup.ts)以及 [LayerFS 保存前后的检查](../../packages/reposcan/src/layerfs/workspace.ts)也会检查未跟踪文件。手动删除有未提交改动的工作树仍需明确选择丢弃改动。检查只影响当次 Git 命令，用户配置保持不变。见[复盘 039](../../postmortem/039-hidden-untracked-files-lost.md)。

## 任务关联的 PR

[任务详情](../../native/server/domain_tasks.blood)通过 `pullRequestLinks` 按添加顺序发布用户和执行者保存的链接。[关联表](../../apps/host/src/migrations/0082-task-pull-requests.sql)以任务和规范化的 HTTPS 链接去重，忽略查询参数和片段，每个任务最多保存 32 条。切换分支、更换工作树和重启都会保留记录，删除任务时一并清理。

用户在[输入框上方](../workspace/README.md#在一个任务里保留多个-pr)管理关联。只有当前执行者能调用 [`link_pull_request`](../../native/server/domain_tasks_mcp.blood) 添加链接。该轮停止、汇报完成或等待用户答复后，主机拒绝写入。创建普通或草稿 PR 的指令会提醒执行者在新建成功后调用，关联失败时报告原链接。分支查询本身不写入任务。添加和移除都不会切换检查目标、启动运行或改变交付授权。验证见[任务持久化](../../native/server/w3b6_tasks_tests.blood)、[执行者工具](../../apps/host/test/blood-w13-05-tasks-schedules.test.ts)和[交付隔离](../../native/server/domain_workspace_tests.blood)。

[联合审阅](../../apps/host/src/plugins/code-review/pull-requests.ts)只接受当前任务保存的 1 至 32 条不同链接。`codeReview.pullRequests` 在读取前核对整组链接，按所选目录找到执行机，每批并发读取最多三份差异。每次读取前后按[任务编号和链接](../../native/server/domain_tasks.blood)查询是否仍有关联，整组读取开始和结束时才装配任务详情。[客户端](../../apps/client/src/pages/chat/workspace-pr-review.ts)按批数计算读取时限，拿到快照后另行计算审查时限。主机再次核对关联后，按任务、目录、链接、两端提交和实际差异生成快照标识。`codeReview.reviewPullRequests` 只接受同一任务和目录下的近期快照，审查前和写入前都检查链接。快照过期或被淘汰时返回 `stale_comparison`，确认解除关联时返回 `pr_unlinked`。

同一快照的并发请求共用一次独立审查。仓库和编号进入文件路径，让同名文件的建议各自落在对应的差异上。提示词为每份 PR 保留篇幅，较短的 PR 把剩余空间让给较长的 PR。改名文件同时提供新旧路径。只有输入完整、模型返回的建议全部有效且每份文件都有导览才复用报告。缺失[导览](../../postmortem/111-incomplete-linked-review-cache.md)或[建议](../../postmortem/116-linked-review-missing-findings.md)时保留有效内容，刷新可重试。`linked-pr:` 标识的[报告](../../apps/host/src/plugins/code-review/store.ts)不参与工作区最新报告查询，任务横幅和本地修复入口仍指向本地差异。见[联审与隔离测试](../../native/server/domain_workspace_tests.blood)。

## 任务 PR 交付

[主机](../../native/server/domain_workspace_delivery.blood)按任务和目录保存一次确认的范围、最近的执行轮次、下一步和尝试次数。[迁移 0081](../../apps/host/src/migrations/0081-workspace-delivery.sql)给现有工作树增加可空的 `delivery` 字段。任务离开进行中或审核中、归档或改派时在同一事务内暂停。更换路径或分支会清除旧授权。读状态不会排队。确认时和执行者接收前，[重新核对](../../native/server/domain_workspace_delivery.blood)机器、路径、执行者、仓库、远端、分支、提交、PR 和本地内容。重复点击只能接受一次。多目录必须指定目标，切换任务执行者或检出后需要重新确认。

[运行队列](../../native/server/domain_tasks_orchestration.blood)入队前核对执行机和上一轮的编号，在同一事务中写入进度和执行轮次。仅在已有执行会话的任务工作树上运行，沿用空闲、依赖、待答问题和评审互斥检查。每次只向当前执行者发送一个动作，来源为 `pr-delivery`。[对话](../../native/server/domain_tasks_orchestration.blood)单独保留用户排队的消息。交付轮次拒绝插话、普通消息重试和中断自动续跑。暂停立即撤销后续授权。已经送出的动作需要在对话里停止，无法撤回已完成的远端操作。

[跟进规则](../../native/server/domain_workspace_delivery.blood)以执行机和 GitHub 回执为准。首次确认时直接判断下一步，此后复用[任务维护](../../native/server/host_boot_timers.blood)每 30 秒的时钟，只查询仍在跟进的工作树，重启后继续检查。执行中等该轮结束，读取失败稍后再查。新用户轮次、源提交意外变化、工作区变脏、目标变更、运行失败或修复没有产生新提交时暂停。自动修复优先处理冲突，再看 CI，每类最多三次。等待 CI 时不启动模型。完整检查明确成功后，主机沿用当前执行队列通知执行者，同一轮授权中同一个源提交只通知一次。若此时可按授权处理冲突或合并，主机在同一条指令里附上检查结果。仅收到通过通知时，执行者只在任务对话里汇报。合并要求显式授权、GitHub 明确批准、完整成功的检查和可合并状态，排除合并队列与已安排的自动合并。执行者必须重查条件并锁定源提交，合并请求只发一次。

每次交付入队时，主机在保存授权和运行的同一事务里写入一条 `pr_delivery` 系统消息。它只包含[操作和目标](../../native/server/domain_workspace_delivery.blood)，不包含检出路径、授权令牌或给执行者的完整指令。[任务聊天](../../native/server/domain_tasks_projection.blood)按运行编号关联回复和中断结果。交付不消费用户排队的消息，[恢复失败或中断的轮次](../../postmortem/115-delivery-recovery-queued-message.md)时也不会把后续消息记为本轮输入。重复提交、拒绝请求和等待检查都不会增加消息。见[复盘 114](../../postmortem/114-missing-pr-delivery-message.md)。

验证见[交付状态与恢复](../../native/server/domain_workspace_tests.blood)和[临时工作树上的执行轮次](../../native/server/domain_workspace_tests.blood)。

## 附属 Bug Review

[派单指引](../../native/server/domain_tasks_mcp.blood)让 Leader 在创建任务时根据风险决定是否开启评审，用户的明确要求优先。可在 `draft_task`、`create_subtask`、新建任务或确认草稿时开启。省略配置不会启动评审。同一父任务下最多给一个子任务指定评审。若多个子任务共同交付，Leader 应指定负责整合的执行者先汇集改动，再从该工作区送验一次。父子关系和任务依赖都不会自动合并工作树。纯计划仍从子任务派生状态。

[设置中的默认评审者](../../apps/client/src/pages/settings/tasks.tsx)与「按难度派单」共用同一 Host 维度，只影响已选择开启评审且在对应机器上执行的任务。旧主机未提供 `defaultBugReviewer` / `defaultBugReviewerByHost` 时隐藏设置项。[主机设置](../../native/server/domain_tasks_p1.blood)按 `machineId` 持久化 `defaultBugReviewerByHost`（兼容旧全局 `defaultBugReviewer` 回退），支持自动选择（`null`）、该机已配置的难度档位或该机上的具名智能体 / 运行配置 ID。删除某机器某档位最后一个候选时仅重置该机器对应档位的评审偏好，不影响其他机器。已删除或位于其他机器的默认智能体和运行配置不适用，安全回到自动选择。

[执行者解析](../../native/server/domain_tasks_p0.blood)优先使用本次指定的同机智能体、显式运行配置或[难度档位](#按难度派单)。只传 `bug_review: { enabled: true }` 时使用默认评审者。自动选择沿用主任务的档位，无档位时沿用其运行配置。同机同档的可用候选中优先选择不同运行时，再选不同模型，最后允许原模型。修改偏好不改变已有任务和已生成草稿的评审选择。确认草稿时可以改选或关闭评审。

[附属记录](../../apps/host/src/migrations/0068-task-bug-review.sql)经[子任务关联迁移](../../apps/host/src/migrations/0080-bug-review-subtask.sql)（`task_bug_review.review_task_id`）与父任务一对一绑定：开启 Bug 评审的任务由[看板](../../native/server/domain_tasks.blood)在同事务内保留父任务执行权（`runs_with_children = 1`），并创建挂在父任务下的真实 Bug 评审子任务 `#N`（`bugReviewTargetId` 指向父任务，`task_run.role = 'bug_review'` 记在评审子任务上）。该子任务自然显示在[左侧任务树](../../apps/client/src/navigation/task-tree.ts)中（评审通过标为 `done` 后在父任务关闭前保持可见，父任务结束后随父任务一同收起），点击直达标准任务页；评审子任务不新建独立 worktree 或 LayerFS 挂载，SQLite `task_workspace.path` 恒为空，运行时直接共享父任务工作目录并在[工作区面板](../../native/server/domain_workspace.blood)以只读方式复用父任务工作区（拒绝保存与提交）；不产生独立收件箱事项，也不允许跨 Worker `message_worker`、手动改父或直接发消息。

[执行器](../../native/server/domain_tasks_orchestration.blood)收到父任务送验总结后维持父任务进行中，同步将评审子任务转入 `in_progress`，等执行者退出、工作区保存后才运行评审。评审通过后子任务转入 `done`，升级交由人类确认时子任务转入 `in_review`（父任务随后验收 `done` 时同步将已升级的评审子任务收口为 `done` 并保留 `escalated` 结论与证据），取消或跳过评审（支持在父任务调用 `tasks.skipBugReview` 或直接取消评审子任务）将子任务转入 `cancelled`；归档或取消父任务联动停止并归档/取消评审子任务。升级前历史数据库中的旧附属记录（`review_task_id IS NULL`）仍按原只读弹窗兼容查看。

输入框上方的[评审胶囊](../../apps/client/src/pages/tasks/bug-review.tsx)可直达评审子任务页，旧记录回退只读弹窗。它和[分支、改动与 PR](../workspace/README.md#从输入框查看改动和创建-pr)共用一行。只读评审子任务没有交付权限。

- [评审工具](../../native/server/domain_tasks_bug_review.blood)只接受一次 `submit_bug_review`，只把附有证据的 blocker 或 major 交回原执行者。首次打回后，执行者再次送验时续跑评审子任务会话，按前后快照的树比较修复增量。默认且最多两轮。通过、到达上限、超时或异常均将父任务转入「审核中」，保留结论或告警。
- 父任务与评审子任务共享同一工作区互斥域（[`BugReviews.workspaceScope`](../../native/server/domain_tasks_bug_review.blood)）。[工作区绑定](../../native/server/domain_workspace.blood)把评审子任务映射到父任务的只读检出，[保存与提交](../../native/server/domain_workspace.blood)核对只读标记。运行与工作区清理互斥。用户插话会抢占评审、重置轮次并将评审子任务退回 `todo`。跳过、取消、完成或归档会停止评审。运行退出后先校验工作区，再允许后续运行。无法核对时保留快照锁，在主机重启或执行机重连时重试。送验总结会保留到父任务转入「审核中」或修复请求入队，两者与评审状态、子任务状态在同一事务中更新。即使点击跳过后主机重启，恢复流程也会处理尚未送验的总结。
- [宿主快照](../../packages/reposcan/src/workspace-guard.ts)用临时 Git 索引保存 HEAD、分支、原索引、工作区字节和未忽略的新文件，LayerFS 在前后保存检查点。启动与还原都核对工作树专用的 Git 索引路径，允许仓库内的项目子目录，拒绝同仓库的另一棵工作树。发现改写时还原并向父任务写入系统告警。忽略的缓存、工作区外的文件与外部服务不在还原范围内。

定向验证可运行 `pnpm exec vitest run apps/host/test/bug-review.test.ts apps/host/test/task-runs.test.ts apps/host/test/ssh-agents-worktrees.test.ts packages/reposcan/test/workspace-guard.test.ts` 和 `pnpm test:client test/task-workspace.test.tsx test/sidebar-task-tree.test.ts`。

## 新任务的描述附件

[新建任务](../../apps/client/src/pages/tasks/new-task.tsx)和[确认草稿](../../apps/client/src/pages/chat/task-draft-detail.tsx)共用 [prepareTaskSubmission](../../apps/client/src/services/upload-queue.ts)。没有待传文件时按用户选择创建。有文件时先创建积压任务，上传成功后通过一次 `tasks.update` 绑定文件并按原选择开工。部分失败时保留成功的文件并停留在积压区。主机收到 `initialAttachments` 时检查任务仍在积压区、描述未改且没有绑定其他文件，冲突时拒绝更新。见[上传提交测试](../../apps/client/test/upload-queue.test.ts)和[执行者实收测试](../../apps/host/test/blood-w13-05-tasks-schedules.test.ts)。

## 任务聊天时间线

[客户端连接](../../apps/client/src/services/host.ts)订阅 `tasks.<id>` 时请求 [compact](../../packages/client-wire-proto/src/index.ts)，重连时复用该选择。[主机](../../native/server/domain_tasks.blood)保留任务、运行记录和用量，用 [TaskStore.runStarts](../../native/server/domain_tasks.blood) 按写入顺序读取每轮的 `run_started` 时间，避免为详情联查全部评论。运行表的 `started_at` 包含准备工作，不能替代该时间。旧主机仍返回 `activity`，客户端从中提取相同的映射。未请求精简视图的连接继续收到完整日志。两种视图独立计算差异，同一视图的多个窗口可以共享读取。

有执行会话时，聊天正文走 `conversations.<id>` 和 `conversations.history`。无执行会话的旧任务保留只读 `timeline`。见[新旧订阅对照及翻页回归](../../apps/host/test/blood-w13-05-tasks-schedules.test.ts)和[重连回归](../../packages/client-transport/test/wire.test.ts)。

[任务主会话](../../apps/client/src/pages/chat/conversation-state.ts)在前台可见且滚到底部时，才把已加载的回复标为已读，包括[从历史页加载的回复](../../apps/client/test/task-follow-up.test.tsx)。打开[文件标签页](../../apps/client/test/center-tabs.test.tsx)或设置时保留未读。进度消息可能比正文更晚插入、更早结束。客户端和[主机](../../native/server/domain_conversations.blood)都不让已读位置越过仍在生成的正文，见[进度回归测试](../../apps/host/test/blood-w13-05-tasks-schedules.test.ts)。

[桌面侧栏](../../apps/client/src/navigation/chat-work.ts)订阅主机首屏提供的 `taskChats.unread`，旧主机上隐藏[未读数](../DESIGN.md#9-状态标记)。[主机](../../native/server/domain_tasks_projection.blood)按任务 ID 返回有未读回复的未归档任务。只计执行会话中超过已读位置、已结束的智能体回复。并入正文的进度和插话不另计，来源聊天、自由聊天和收件箱通知各自计算。

[任务变更](../../native/server/domain_tasks_projection.blood)或已读位置推进时更新计数。阅读只刷新会话和未读数，不改变审核状态，也无需重算任务列表和用量。见[跨窗口同步测试](../../native/server/w3b6_tasks_tests.blood)和[侧栏任务行测试](../../apps/client/test/project-task-later.test.tsx)。

在含两轮执行和 48 条长评论的同库测试中，`tasks.<id>` 的首屏 JSON 从 312,068 字节降至 5,151 字节。执行会话另传 262,724 字节，首屏 40 条，向前翻页再读 12 条，序号连续。该测量只覆盖这两个订阅目标。

[工作区](../../apps/client/src/app/workspace.tsx)把当前聊天宽度和对话索引设置传给 `ChatColumn`。[任务详情](../../apps/client/src/pages/tasks/task-detail.tsx)的主会话、临时会话和[子智能体记录](../../apps/client/src/pages/chat/center-subagent-tab.tsx)都从这里读取[阅读栏布局](../DESIGN.md#2-视觉主题)。调整外观后，已打开的任务也随之调整。任务页头、任务总览和文件面板不受影响。见[任务打开期间的宽度切换测试](../../apps/client/test/task-dispatch-overview.test.tsx)。

`task_run` 拥有排队与启动前状态，`message` 表只持久化真实因果顺序的消息，不再在 `run_queued` 时提前写入 `queued` 回复行。[任务对话](../../native/server/domain_tasks_orchestration.blood)在完成初始提示与记忆装配（并在进入串行队列后合并等待期间新到达的开工前输入）后，同步调用 [TaskChats.reserveReply](../../native/server/domain_tasks_projection.blood) 在时间线末尾创建执行者回复行，由 [Engine.turn](../../native/server/domain_conversations.blood) 转为 `working` 并注册 `work.active` 后再触发 `run_started`，避免推送未就绪的中间帧，并确保开工前到达的所有消息（Leader `record` / `steer` / `queue`、用户消息、跨 Worker 留言和系统提示）在持久化 `seq` 上严格早于执行回复。SSH 重连复挂（`resume`）时复用已有进行中的回复行；在 `queued`/`starting` 阶段即失败或被带原因中断时，[TaskChats.runEvent](../../native/server/domain_tasks_projection.blood)在清空待处理输入前于末尾补写终态回复行并保留 `inputIds`，静默撤回不留空行。排队与启动中的成员状态由 [TaskSchedule.pendingMemberStatus](../../native/server/domain_tasks_orchestration.blood) 经 [Views.membersOf](../../native/server/domain_conversations_projection.blood) 投影，重试幂等、并发写入守卫与无 `messageId` 停止由 [ConversationSchedule](../../native/server/domain_conversations_lane.blood) 协同 `task_run` 完成。

客户端[任务详情](../../apps/client/src/pages/tasks/task-detail-state.ts)从 `task.runs` 派生处于 `queued`/`starting` 的 `pendingRun`，由[会话页](../../apps/client/src/pages/chat/conversation.tsx)在对应回复行尚未出现时透传给[对话时间线](../../apps/client/src/pages/chat/conversation-timeline.tsx)在列表尾部渲染状态卡，并在主机声明 `tasks.interrupt` 时支持直接停止，真实回复行到达后无缝替换。对于升级前旧库中已预留 `seq` 的历史任务，[聊天索引](../../apps/client/src/pages/chat/insert-message.tsx)依据 `run_started` 时间戳在展示层将早于开工的各类顶层消息统一归位到预留回复上方（对新模型零重排），且避免将早于开工的旧留言误判为运行中插话或阶段汇报。分页、已读游标、未读计数、插话归属和跳转均以持久化 `seq` 为准。验证见[任务运行测试](../../apps/host/test/blood-w13-05-tasks-schedules.test.ts)、[任务聊天布局](../../apps/client/test/task-chat-ordering.test.tsx)和[插话归属](../../apps/client/test/insert-message.test.ts)。

[接收者选择](../../native/server/domain_conversations_send.blood) 在写入前检查机器和接收者。[任务调度](../../native/server/domain_tasks_orchestration.blood) 仅允许执行者回答，停止、重试与运行状态仍交给任务执行器处理，保留依赖和工作区检查。

普通聊天和任务聊天在用户插话时由[投递记录](../../native/server/domain_conversations_send.blood)按接收者保存进度。运行时确认后才写入 `joined` 和 `joinedReplies`。准备输入期间重启会将未发送的内容放回对应队列，重试原 `clientId` 读取同一条消息。启动时按原消息、接收者和回复核对已有加入关系，并检查本次 `inputId` 对应的 OAR 请求回执。明确拒收时转为排队。若运行时调用已经开始却查不到确认，主机会留下 `delivery_unknown` 失败行，用户核对后再决定是否重新发送。见[重启测试](../../native/server/domain_conversations_tests.blood)和[复盘 026](../../postmortem/026-steer-delivery-restart.md)。

插话仍在等运行时答复时，用户也可以停止该轮。任务聊天与内部评论沿用[会话投递规则](sessions.md#运行中收到排队消息)，按原轮次的停止原因判断迟到的拒收能否转为排队。停止之后新发的指令保留自己的投递机会。

### 独立 Blood Host 的任务执行

[执行入口](../../native/server/host_api.blood)在创建会话和启动 ACP 前，先检查清理锁，再与 `tasks.gate` 共用[依赖判定](../../native/server/host_subsystems.blood)。首次运行和重跑都要通过。运行中的任务不能获得清理锁，换用另一个会话 ID 也不能重复启动同一任务。

### 等待依赖时收到消息

[TaskRunner](../../native/server/domain_tasks_orchestration.blood) 的 `#pendingStart` 根据当前任务、依赖图和执行者的历史会话决定是否用待投递的消息启动运行。首次执行和显式重跑都要检查依赖。消息唤醒只有找到可续接的旧会话才能跳过首次执行的检查。尚无会话时，即使上一条排队记录已被手动中断，新消息也要等依赖满足。评审者的答复沿用独立队列。

上游取消时，[TaskBoard](../../native/server/domain_tasks.blood) 的 `blockOnCancelled` 撤回排队中的首次执行或重跑，保留 [conversation_input](../../native/server/domain_conversations_send.blood) 中的消息。系统因依赖标记的 `blocked` 任务会继续接收消息，直到 `#settle` 确定阻塞原因消失，再检查其余依赖。执行者开工时按序接收积压消息，经运行时确认开始才消费。用户对下游聊天执行「全部停止」会清除仍在等待的输入，即使此时没有运行。

### 重启接回与不可逆中断的单次安全续跑

[TaskRunner](../../native/server/domain_tasks_orchestration.blood) 在主机重启后优先对存活的本机 `SessionBroker` 与 SSH 远端任务会话执行无损接回（订阅 `ssh.onChange` 与 `localDaemon.onChange` 防连接瞬态挂死，`resume === true` 时同步将仍停在 `starting` 的运行推进到 `running`，停机期间的 `finish_task` 经守护进程 `mcpHoldMs` 挂起并在 `mcp.claim` 后幂等重放完成）。仅当守护进程托管的执行者运行（`#survivesRestart(run.machineId)`）确认原活进程已不可逆丢失（整机重启、本机 Broker 崩溃或在线守护进程返回 `{ gone }`），且运行原处于 `running`、`agentId === null`、未汇报、未提问且会话拥有有效 `nativeId` 时，先将旧运行结算为失败，再按 [interrupted-turn-continuation.ts](../../native/server/domain_sessions.blood) 规则在原会话与原工作树上以确定性运行 ID `yuki-continue-<runId>` 追加至多一次字面量 `continue` 续跑（零数据库迁移、绝不重放原始任务说明，且在非守护进程内模式、SSH 机器离线、任务已归档/不可执行、已汇报、等待 `ask_user` 答复、已有更新用户消息或待发输入队列非空时跳过；续跑运行本身若再次中断绝不再触发递归续跑）。验证见 [broker-reattach-fixes.test.ts](../../apps/host/test/blood-w13-04-sessions.test.ts) 与 [interrupted-turn-continuation.test.ts](../../native/server/session_w13_tests.blood)。

## LayerFS 安装会话与历史安装任务

主机通过 `layerfs.installChat`（[domain_layerfs.blood](../../native/server/domain_layerfs.blood)）为在线本机或 SSH 机器打开一条独立的临时安装会话，不依赖业务项目也不创建任务。会话固定提示智能体使用 `worktrees/.layerfs/build` 和 `worktrees/.layerfs/tools/local`（[layerfs_cli.blood](../../native/server/layerfs_cli.blood) 与 [cli.ts](../../packages/reposcan/src/layerfs/cli.ts) 自动探测该托管目录，无需修改 `PATH`），推送待执行回复唤醒智能体，并在智能体每轮回复结束后经 `domain_layerfs_on_reply` 自动检测、试挂载并启用 LayerFS，安装会话和首条消息一起保存。同机检查依次执行，检查完成后仅向仍绑定该机器且未归档的原会话写入结果。见[复盘 084](../../postmortem/084-layerfs-install-chat.md)。验证见 [layerfs_v2_tests.blood](../../native/server/layerfs_v2_tests.blood)。

主机不再注册创建安装任务的操作。带有 `layerfs_machine_id` 的历史任务仍在绑定的本机执行，使用原[专用目录](../../native/server/domain_layerfs.blood) `layerfs-tasks/<任务 ID>`，可继续处理问题并回看历史。

## LayerFS 工作空间

客户端、任务表和主机间协议继续使用 `worktree` 表示隔离模式，目录、分支名和子目录 cwd 沿用原规则。除[安装任务](#layerfs-安装会话与历史安装任务)外，`local` 仍在项目目录工作。已有 Git worktree 原地复用。独立 Blood Host 与远端守护进程（[remote_daemon_worktree.blood](../../native/server/remote_daemon_worktree.blood)）共用共享原生引擎 [layerfs_cli.blood](../../native/server/layerfs_cli.blood)、[layerfs_slots.blood](../../native/server/layerfs_slots.blood)、[layerfs_seed.blood](../../native/server/layerfs_seed.blood) 与 [layerfs_workspace.blood](../../native/server/layerfs_workspace.blood)，与 `@yuki/reposcan` 参考实现保持 v2.0.1 契约一致。

- [系统检查](../../packages/reposcan/src/layerfs/checks.ts)由任务分配和安装引导共用。引导通过 [layerGuide](../../packages/reposcan/src/layerfs/install.ts) 额外识别执行机的发行版、FUSE 设备和工具。第一次查看时按最近的已有父目录检查磁盘，不创建任务目录、下载安装包或试挂载。
- 选择引擎见 [layerfs/cli.ts](../../packages/reposcan/src/layerfs/cli.ts)。新任务在普通用户的 Linux 执行机上检查本地任务盘（ext4、XFS、Btrfs），并查找 [LayerFS CLI](https://github.com/Ephemeral-AI-Lab/layerfs/blob/v2.0.1/docs/install/README.md)、配套 daemon 和 Linux bundle、setuid fusermount3 及可读写的 /dev/fuse。自动探测只检查文件和执行条件，不校验版本。缺少条件时沿用 Git。macOS 默认沿用 Git。执行机可用环境变量 `YUKI_LAYERFS_BIN` 指向实验 CLI 的绝对路径，空值禁用 CLI，连已有 LayerFS 任务也无法打开。已有 LayerFS 记录必须用原引擎恢复，无法打开时保留现场，禁止改用空检出。
- [按机器安装和停用](../layerfs-install.md)由 [manageLayer](../../packages/reposcan/src/layerfs/install.ts) 处理。启用时，主机或远端程序先核对 `home get` 报告的版本与[固定版本](../../packages/reposcan/src/layerfs/release.json)一致，再在自己的任务盘上试挂载和保存，成功才写入 `worktrees/.layerfs/settings.json`。设置页的停用只改变后续新建，已有任务仍可用原引擎保存、重开和清理。macOS 可以在验证后启用。安装包不随 Git 仓库传播。已有完整程序或管理员禁用时不读取安装包。主机按执行机平台选择[管理员或随版本固定的包](../layerfs-release.md)，安装前复检，已启用时直接返回，不自动替换已有程序。
- 设置页的[磁盘统计](../../packages/reposcan/src/layerfs/storage.ts)只读本机或远端执行机的任务根目录。工作区扫描保留原有目录大小（Linux 用 `du -sb`，包含共享文件），另按任务记录、规范路径、项目和分支匹配 LayerFS 2 的 Linux host 写入层。每次扫描在执行机上读一次登记表，无法确认归属时显示占用未知。自动清理不读取这些统计，清理判断也不使用它们。
- Beta 页 LayerFS 详情按机器汇总所有项目的共享库和当前 daemon 的数字写入层数据库，按文件系统已分配的块统计，包含 SQLite 日志与共享内存文件。模板、工具和独立依赖缓存不计入。数据库可能有空闲页，文件系统也可能共享物理块，不能据此预测删除可释放的空间。缺少写入层统计时仅展示共享库，缺少共享库统计时隐藏汇总。验证见 [layerfs-storage.test.ts](../../packages/reposcan/test/layerfs-storage.test.ts)。
- 挂载槽位探测、上限调整与安全卸载由 [slots.ts](../../packages/reposcan/src/layerfs/slots.ts) 和 [unmountLayer](../../packages/reposcan/src/layerfs/workspace.ts) 提供，本机与 SSH 远端共用同一实现。`layerMountSnapshot` 通过 `readRawSandboxSlots` 以 LayerFS 底层真实占槽为单一事实来源（合并 `sandbox get`、`home/sandbox/host/workspace/*.json` 与 `daemons[].mounted`，对存在的 `.unmount` 侧车文件读失败 fail-closed 视为 `retained`，并结合目录探测与真实 Linux FUSE 下的 `/proc/mounts` 标注 `ghost` 幽灵槽与 `retained` 槽），绝不漏算幽灵槽或孤儿重复槽。`worktreeInventory` 经 `matchLayerSlots` 单次遍历在执行机本侧按 `realpath` 归属匹配 `layerMounted` 与 `layerSlotEntries`，由 [WorkspaceCleanup](../../native/server/domain_workspace_cleanup.blood) 按机单调刷新序号防乱序覆盖并推送至「设置 → 工作区」（新建 LayerFS 工作区后同步刷新）；`layerGuide` 同步在 `checks.slots` 下发槽位信息供「设置 → Beta」展示。`prepareLayer`、`takeLayer`、`removeDeadLayer`、`unmountLayer` 与 `checkpointWorkspace` 共用规范父目录锁键（`canonicalLockKey`）防止软链根目录绕过互斥；`prepareLayer` 新建 `ready: false` 注册后若挂载或初始化失败会自动回滚本次新资源，避免重试触发同号避让产生重复孤儿槽；`removeDeadLayer` 删除空目录前亦核对并卸载幽灵槽。`workspaces.unmountFinished` 与创建遇 `Capacity` 时的自动腾槽（`reclaimLayerSlot`）共用按机串行互斥队列与纯槽位层策略模块 [layerfs-reclaim.ts](../../native/server/domain_layerfs_reclaim.blood)（严格与 Agent runtime 进程管理解耦），按「非 `Retained` 幽灵槽 → 确凿归属本主机且无并发创建中任务的孤儿重复槽（防跨主机共享 SSH 误伤）→ 最久未动的无活跃运行已结束任务槽」顺序安全执行 `workspace commit` + `workspace unmount`（绝不传 `--discard` 或 `--force`，对 `Retained` 或沙箱读失败 fail-closed 不重发），遇 `Busy` / `Retained` 跳过并继续回收后续槽位且在日志记录跳过项。`layerfs.setLimit`（[setLayerLimit](../../native/server/domain_layerfs.blood)）校验整数 `1–256` 后调用 `layerfs machine update <linux-host|macos-host> --workspaces <K> --detail --json`；若 `host` 守护进程仍在运行，LayerFS 会返回 `InUse`（即使已卸载完仍需等待守护进程空闲退出），不强杀守护进程，按 `reason: "inUse"` 如实回传并提示先卸载挂载待其空闲退出后保存，新上限在下次守护进程启动时生效。验证见 [layerfs-slots.test.ts](../../packages/reposcan/test/layerfs-slots.test.ts)、[cleanup-run.test.ts](../../apps/host/test/blood-w13-09-workspace.test.ts)、[layerfs-slot-reclaim.test.ts](../../native/server/workspace_w13_tests.blood) 与 [layerfs.test.ts](../../native/server/workspace_w13_tests.blood)。
- [prepareLayer](../../packages/reposcan/src/layerfs/workspace.ts) 在执行机的 `worktrees/.layerfs/` 保管任务记录和私有 Store。常规任务按目录、Git 对象格式及当前锁文件依赖缓存指纹（含 `DEPS_CACHE_VERSION` 版本号）复用同一基础快照，升级依赖缓存布局版本后自动失效旧版基础快照，不再把 Git 提交或全量远端跟踪引用编入快照键；命中已有基础快照时仅在挂载目录内增量 `git fetch --quiet --prune` 并检出目标提交与远端引用（从上游任务或丢弃脏改动重建的独立快照仍按提交单独建立）。从本地 Git 对象检出跟踪文件，仅复用已完成的锁文件依赖缓存。冷安装仍在任务目录中进行。主目录的脏文件、忽略文件和 Git 配置不会整目录导入。任一远端 URL 含内嵌凭据都会被拒绝，非 `origin` 远端引用一并同步；清理与本机/远端 [DepsTidy](../../packages/reposcan/src/deps-tidy.ts) 会按上限自动回收未引用的基础快照项目与失效记录。
- 在 LayerFS 工作空间内启动的本机与远端会话通过 [`layerfsSessionEnv`](../../packages/reposcan/src/layerfs/workspace.ts) 在用户未显式配置 `pnpm_config_verify_deps_before_run` 时默认注入 `pnpm_config_verify_deps_before_run=warn`（不覆盖用户自定义值；运行时拒绝 `env` 选项时干净回退），避免 `pnpm@12+` 隐式运行 `verifyDepsBeforeRun` 并在 FUSE 上并发删除 `node_modules/.pnpm` 触发上游 EIO 锁死。
- 从基础快照 fork 并挂载后创建独立 Git 分支。每个目录有自己的 HEAD、index、refs 和对象库。面板在该目录执行 Git。依赖任务可从同目录上游任务已提交的本地分支开始，已卸载时从快照导出读取。项目仓库不会自动收到 Worker 的提交，向远端交付仍需获授权的 push 和 PR。首次新建任务时与普通 Git worktree 共用基准分支上游快进解析（仍不修改项目本地 HEAD）。
- 运行中每分钟、结束时、面板提交后和正常卸载前尝试保存文件系统快照。**保存范围含任务中新写入的忽略文件**，勿把凭据写入任务目录。工作区保存和 Git 提交彼此独立。守护进程崩溃时只能恢复最近成功保存的内容。主机离线期间不会调度远端定时保存。
- [清理](../../packages/reposcan/src/cleanup.ts)先按原规则检查。保存失败或挂载忙时停止，不强制卸载。正常清理卸载目录，保留快照供重开。请求删除分支时还需确认项目仓库已包含该提交且任务没有其他本地分支、标签或 stash。无法证明合入就保留。卸载目录不代表 Store 物理空间已释放，不应手动递归删除挂载目录。
- [任务说明](../../native/server/host_api_prompt.blood)会提醒使用 LayerFS 的 Worker 避免在挂载内运行 `pnpm install` 或清空 `node_modules`。显式安装不受上面的隐式检查开关保护。遇到锁文件漂移时，把要验证的提交和必要的未提交更改复制到普通文件系统上的独立临时检出，在那里安装和测试。只带回需要的源码改动，勿回拷依赖树或修改共享 Store。该提示不拦截 shell 命令，不改变普通 Git 工作树或已有的冷安装流程。

### LayerFS 挂载失活与恢复

本机和 SSH 执行机共用 [工作区实现](../../packages/reposcan/src/layerfs/workspace.ts)。根目录或 Git 标记返回 `EIO`、`ENOTCONN` 时，即使 CLI 状态正常，也按访问失效处理。扫描仍列出不可读的残留目录，列举上游工作树跳过受损挂载。下游依赖可从 Store 导出已保存分支。

1. 保存时通过 `workspace list --sandbox host --detail` 核对唯一的路径、句柄、项目、分支和调用方。核对通过才直接向 daemon 提交。即使提交成功也报告挂载失活，运行中不卸载。日志记录已确认的检查点或失败原因。
2. 重开时先保存，再普通卸载，收到确认且目录为空或已消失才重挂。旧版懒卸载留下空目录并撞上 `Exists` 时，最多按同一流程恢复一次。清理失活挂载前也要保全写入层，未要求丢弃改动的回收仍拒绝操作。
3. 遇到登记冲突、保存失败、忙碌、脏写入或 `Retained` 时停止。保留任务记录与数据，不强卸载、不重发失败的卸载、不关闭共享 daemon。查看本机日志或 SSH 主机详情，确认其他进程已释放后再处理忙碌挂载。
4. 若上游要求 `do not resend`，保留现场。使用执行机原来的 CLI，在原 `LAYERFS_ROOT=<工作树根>/.layerfs/runtime` 和 `LAYERFS_CALLER=yuki` 下，按日志的 `layerfs project export` 指引把已确认检查点导出到普通磁盘上新的私有绝对路径。核对 Git 分支和未提交文件。导出含忽略文件，不能找回未确认的写入。未确认保存时先保留写入层和 Store，交由管理员核查。v2.0.0 的 `workspace doctor` 可能误报正常。[v2.0.1](https://github.com/Ephemeral-AI-Lab/layerfs/releases/tag/v2.0.1) 可报告导致挂载失活的请求，大量并发删除仍有触发 EIO 的风险。

[恢复测试](../../packages/reposcan/test/layerfs-recovery.test.ts)覆盖故障与拒绝路径。已配置 LayerFS 的 Linux 可单独运行 `YUKI_TEST_LAYERFS_NATIVE=1 pnpm exec vitest run packages/reposcan/test/layerfs-recovery.test.ts -t "native LayerFS recovery"`，只对读取探针模拟 EIO，验证真实保存与重挂。按下方真挂载规则清理临时目录。事故证据见[复盘 022](../../postmortem/022-layerfs-retained-mount.md)。

## 约束

- 建和收 worktree 的 git 走洗净的环境，避免 `GIT_DIR` 把任务建到另一个仓库里。洗净函数有不止一处，见 [development.md](../development.md) 里的搜索记录。任务这条路径用的是 `gitEnv`。
- 依赖还没交付、或 SSH 主机没连上时，运行排队，不在错误的机器上开工。
- 失败和中断不改任务状态。没有汇报、没有等待答复、也没有最终正文时，这次运行算失败。
- 存下来的清单读不回来时（任务描述带的文件、动态记录带的数据不是写进去时的样子）按空的显示，主机日志记一行，一条坏记录不挡住整个看板（[store.ts](../../native/server/domain_tasks.blood)）。附件在盘上却读不出来时原因写「读不出来」，只有路径上确实没有东西才说「不存在」（[attachments.ts](../../native/server/domain_attachments.blood)）。
- 新检出不带项目目录里的未跟踪文件。[prepareDeps](../../packages/reposcan/src/deps.ts) 在目标旁的独占临时目录复制依赖，复制完成后才改名。发现目标已经存在（包括悬空链接）时保留原路径。复制失败时只清理本次临时目录。
- 依赖缓存的完成标记采用版本 3（`DEPS_CACHE_VERSION = 3`）。版本 2 及更早的缓存可能留下空文件或缺少 monorepo workspace 子包的 `node_modules`，因此普通复用、增量安装和 LayerFS 预填都会跳过旧标记；版本 3 同时缓存根 `node_modules` 与同一安装点下的 workspace 子包 `node_modules`（缓存内自动剔除跨设备回退生成的 `.pnpm-store`），克隆或复用已有工作树时将 `node_modules/.pnpm-workspace-state-v1.json` 中的绝对路径重定位到当前工作树（兼容不含根包键的 workspace 状态文件），且当已有工作树根 `node_modules` 已存在、锁文件摘要兼容且存在可用的版本 3 缓存时自动补齐缺失的 workspace 子包 `node_modules`；增量兄弟预填仅在同一文件系统设备内执行（避免跨 FUSE 设备整目录拷贝并触发包管理器换 store 清空 `.pnpm`）。升级后，同一份锁文件首次在空工作树中安装时会重建缓存，已有工作树的根依赖保留原样。

## 现有验证命令

- `pnpm test` 里的 `apps/host/test/task-runs.test.ts`、`cross-host-workers.test.ts`、`tasks.test.ts`、`worktree.test.ts`、`worktree-sync.test.ts`、`ssh-agents-worktrees.test.ts`、`cleanup.test.ts`、`cleanup-run.test.ts`、`workspaces.test.ts`。
- 规则本身：`packages/reposcan/test/worktree.test.ts`、`packages/reposcan/test/cleanup.test.ts`。
- LayerFS 离线验证用临时目录、真实 Git 和模拟 v2.0.1 CLI。TS 参考层运行 `pnpm exec vitest run packages/reposcan/test/layerfs.test.ts apps/host/test/blood-w13-05-tasks-schedules.test.ts apps/host/test/blood-w13-09-workspace.test.ts`；独立 Blood Host 与远端守护进程原生验证在 `native/server/` 下运行 `blood test --offline layerfs_cli.blood layerfs_v2_tests.blood task_checkout.blood workspace_engine_tests.blood workspace_w13_tests.blood w3c2_workspace_tests.blood w3b1a_remote_ws_tests.blood`。这组测试没有调用内核挂载。
- 真挂载验收需在已准备好的 Linux 上单独运行 `YUKI_TEST_LAYERFS_NATIVE=1 pnpm exec vitest run packages/reposcan/test/layerfs.test.ts -t "native LayerFS"`。它在临时目录创建合成仓库，并行挂载两个任务，分别暂存、提交、卸载和重开。指定的临时盘也要满足 Store 要求。结束后会打印并保留测试目录，确认挂载解除且 daemon 退出后再清理。断连挂载若仍报 I/O 错误则停止，保留记录供人工检查。
- 状态机：`pnpm tla`。

这些命令现在就能跑。没有单独的任务端到端发布流水线。

## 从任务聊天新建子任务

主机声明 `tasks.createSubtask` 时，可写任务的[输入框下方](../../apps/client/src/pages/chat/prompt-composer.tsx)右侧显示「新建子任务」。[需求框](../../apps/client/src/pages/chat/quick-subtask.tsx)独立于聊天草稿，只填写需求。两种方式都保留父任务的执行能力。

- **让智能体创建**通过 `conversations.send` 把需求交给当前执行者，要求它结合上下文，只调用一次 [`create_subtask`](../../native/server/domain_tasks_mcp.blood)。关闭「直接创建任务」设置时，按钮显示「让智能体拟稿」，沿用原有的草稿确认与超时规则。发送回执只表示请求已发送。缺少发送能力或任务正在等用户回答时隐藏此选项，避免新消息被当成答案。
- **直接创建**由[主机](../../native/server/domain_tasks.blood)从执行会话确定父任务，以用户身份创建一个子任务。首行用作标题，超过 64 个字符时缩略，完整需求保留在描述中。子任务沿用父任务的项目、机器、目录、执行者和临时模型。检查工作目录后再次核对父任务与执行者。同一次请求重试时复用 `clientMutationId`。原有看板批量创建的父任务汇总规则不变。

验证见[客户端交互测试](../../apps/client/test/quick-subtask.test.tsx)和[主机任务测试](../../native/server/domain_tasks_tests.blood)。

## 任务聊天换执行者

任务聊天复用单聊输入框里的智能体菜单。已取消的任务没有输入框，可在顶部先选好执行者再恢复。旧主机没有 `conversations.switchTaskAgent` 时隐藏入口。只能选项目所在机器上的普通智能体。归档任务、汇总子任务的计划、仍有运行或待处理输入和提问的任务不允许交接。

主机核对原执行者后，在同一事务里更换任务指派和执行聊天成员。切换本身不启动任务。重试最后一条失败回复时，调度器把原请求交给新执行者，沿用任务工作目录。后续消息在新执行者自己的会话里处理，换人后的首次续聊通过 [聊天交接](../../native/server/domain_conversations.blood) 附上有限的历史。旧消息保留原作者，项目的运行配置和智能体设置不变。

## 全局任务总览

全局 Leader 聊天右栏的「任务」页签与[待我处理](../task-reports.md#全局-leader-右栏的待我处理)并列。后者按来源请求或交付事件展示，允许同一任务同时有多条待处理事项。下文的任务分组只用于任务进度和总览。

[任务页](../../apps/client/src/pages/tasks/tasks.tsx)沿用 `tasks.list` 和 `tasks.archived`，按项目、执行者、父任务限定范围；全局任务页只保留「总览」与「列表」（以及已归档视图），单项目页直接展示「列表」，不再提供看板与计划视图。[overviewOf](../../apps/client/src/pages/tasks/overview-model.ts) 按任务 ID 去重，未归档记录优先。默认列出未归档任务，包括已取消项。输入搜索词时也检索范围内的归档记录。各视图共用 `taskMatcher`，空格分隔的词需全部命中，单独的 `#数字` 只匹配任务本身的编号。

[需求与运行分类](../../apps/client/src/pages/chat/leader-tasks-model.ts)沿用 `classifyLeaderTask`。待回复取自主机 `nextAction`、收件箱问题或执行会话的待答交互。待答交互按 `taskId` 计入总览并暂停对应的侧栏运行环，旧主机未给任务 ID 时才用活跃 Session 匹配。可验收、前置取消待决定和运行失败也排入待我处理。只有启动或运行中的执行任务算运行中。其他未结束项在等待中，已归档项不计入这些队列。

[BoardTaskView.completedAt](../../packages/client-contracts/src/tasks.ts) 仅在当前状态为 `done` 且有状态记录时提供。[SELECT_TASK](../../native/server/domain_tasks.blood) 按写入顺序取最近一条状态记录的时间，[viewOf](../../native/server/domain_tasks.blood) 随原列表下发。按客户端本地自然日计数，归档保留，评论不改写，重开移出，再完成按新时间计一次。旧主机缺失时间时不从更新时间推断。仅有时间未知的完成记录时显示未知，有当日记录时只计可证实的数量。

## 任务统计

[总览](../../apps/client/src/pages/tasks/workspace-overview.tsx)的「统计」复用任务列表。项目、执行者和父任务限定顶部读数的范围，搜索和状态筛选只改变下方时间轴、验收卡和执行者排行。点「审核中」或「晚点再看」即按对应状态筛选，再点恢复全部状态。

[SELECT_TASK](../../native/server/domain_tasks.blood) 按创建时间和写入顺序取最近一轮执行者运行，排除独立的审查运行。`runStartedAt` 在排队时可能是入队时间，只有真正启动过才下发 `runFinishedAt`。[客户端任务列表](../../native/server/domain_tasks.blood)请求计时投影时，[看板](../../native/server/domain_tasks.blood)调用 `TaskStore.waitPeriods` 一次批量读取选中任务的状态记录。按写入顺序从进入 `in_review` 或 `later` 算到离开该状态，当前段保留开放的结束时间。评论、编辑、后台运行和归档不改变分段。从完成或取消状态重开后重新累计。区间随 [BoardTaskView.waitPeriods](../../packages/client-contracts/src/tasks.ts) 下发，无需新增操作或数据库迁移。

[计时模型](../../apps/client/src/pages/tasks/timing-model.ts)只汇总未归档任务，跳过仅汇总子任务进度的父任务。每项交付最多贡献一次最近已完成的执行时长。每项任务先加总所有处于「审核中」的时段，再按当前处于「审核中」和「已完成」的两组任务分别求平均。「晚点再看」显示当前数量，累计时长包括已恢复任务的搁置记录。例如先等 52 分钟，晚点再看 16 小时，再等 8 分钟，验收等待合计 60 分钟，搁置合计 16 小时。缺失、逆序、重叠或超出有效范围的区间不参与相应统计。旧主机没有计时字段时保留任务和已知数量。

[时间轴](../../apps/client/src/pages/tasks/workspace-timing.tsx)按待我处理、运行中、等待中、晚点再看、历史排列，组内保留总览顺序。晚点再看默认收起，搜索或按状态筛选时自动展开。后台运行中的搁置任务只在该组出现一次。验收卡优先显示累计等待最久的可操作交付，点其他交付行切换。执行者按各自审核中任务的平均等待降序排列。交付操作复用[待我处理](../task-reports.md#全局-leader-右栏的待我处理)的事件与[能力检查](client-capabilities.md#任务统计与验收)。

验证见[主机看板](../../native/server/w3b6_tasks_tests.blood)、[执行轮次](../../apps/host/test/blood-w13-05-tasks-schedules.test.ts)、[计时和日期边界](../../apps/client/test/task-overview-model.test.ts)与[总览交互](../../apps/client/test/task-dispatch-overview.test.tsx)。

## Priority 与 Next Action 解耦

核心任务契约（[tasks.ts](../../packages/client-contracts/src/tasks.ts)、[inbox.ts](../../packages/client-contracts/src/inbox.ts)）将「Priority（人工置顶 `pinned` 与下游阻塞任务数 `downstreamBlockCount`）」与「Next Action（`deriveTaskNextAction` 派生的 `answer_question` / `unblock` / `review` / `fix_failure` / `in_progress` / `queued` / `later` / `backlog` / `done`）」清晰解耦，分别由 [TaskBoard](../../native/server/domain_tasks.blood) 与 [Tasks](../../native/server/domain_tasks.blood) 投影至看板与收件箱，并通过 [TaskTriageBadges](../../apps/client/src/pages/tasks/priority-badge.tsx) 展示。

### 任务置顶（`pinned`）

任务置顶复用现有 `task.pinned` 列（[`0064-task-priority.sql`](../../apps/host/src/migrations/0064-task-priority.sql)）与 `tasks.update` RPC，无额外迁移或线协议改动：

- **单点不变量与零迁移自愈**：契约层（[`tasks.ts`](../../packages/client-contracts/src/tasks.ts)）导出纯函数 `isTaskPinnable`（仅未归档且非 `later` / `done` / `cancelled` 任务可置顶）与 `compareTaskPinned`。宿主 [`TaskStore`](../../native/server/domain_tasks.blood) 在读侧（`recordOf`）过滤历史脏数据，在写侧（`update`）对最终不满足 `isTaskPinnable` 的状态切换或并发 `pinned: true` 请求静默归零不抛错，在 `archive` / `unarchive` / `#revive` 清零 `pinned`；仅切换 `pinned` 时保留原 `updated_at` 且不写 `task_activity` 噪声，取消置顶后任务落回原位。
- **全端排序拉齐**：平铺导航视图（侧栏任务视图 [`task-tree.ts`](../../apps/client/src/navigation/task-tree.ts)、经典项目视图 [`chat-list.tsx`](../../apps/client/src/navigation/chat-list.tsx) 的 `projectTasks`、任务页按父任务分组 [`workspace-list.tsx`](../../apps/client/src/pages/tasks/workspace-list.tsx)）将置顶项稳定置顶（有可见置顶子任务的根父任务冒泡上浮）；状态分栏视图（任务总览 [`overview-model.ts`](../../apps/client/src/pages/tasks/overview-model.ts)、Leader 右栏 [`leader-tasks-model.ts`](../../apps/client/src/pages/chat/leader-tasks-model.ts)、任务页按状态分组及手机/平板列表 [`list.tsx`](../../apps/client/src/pages/tasks/list.tsx)）仅在各自状态组内置顶，不打破 `attention → running → queued → history` 结构；[待我处理](../../apps/client/src/services/needs-you.ts)按事件时间倒序展示。
- **入口与克制 Tone UI 呈现**：桌面非 compact 任务顶栏（[`task-chat-layout.tsx`](../../apps/client/src/pages/tasks/task-chat-layout.tsx)）在「晚点再看」按钮左侧提供同规格 `pin` 图标按钮（仅 `isTaskPinnable && host.can("tasks.update")` 显示，已置顶以 `selected` 底色 + `ink` 图标反显），compact / 手机端收进标题详情弹层；左侧栏任务行（[`project-work.tsx`](../../apps/client/src/navigation/project-work.tsx)）支持右键 / 长按单项「置顶 / 取消置顶」菜单；收件箱右键菜单与 `isTaskPinnable` 保持一致。侧栏、总览、Leader 右栏与父任务分组头仅在 `task.pinned === true` 时显示 `12px` `muted` 线性图钉图标（仅因子任务冒泡上浮的父任务不画图钉），`TaskTriageBadges` 的置顶标签采用 `neutral` 色阶。验证见 [`task-rules.test.ts`](../../packages/client-contracts/test/task-rules.test.ts)、[`tasks.test.ts`](../../native/server/w3b6_tasks_tests.blood)、[`sidebar-task-tree.test.ts`](../../apps/client/test/sidebar-task-tree.test.ts)、[`task-overview-model.test.ts`](../../apps/client/test/task-overview-model.test.ts) 与 [`task-pin-ui.test.tsx`](../../apps/client/test/task-pin-ui.test.tsx)。

### 晚点再看（`later`）

`later` 是仅允许用户手动切入的未结束状态（[`status.ts`](../../native/server/tasks_engine.blood) 中 `reviewed: false, workable: false`，数据库迁移 [`0070-task-later-status.sql`](../../apps/host/src/migrations/0070-task-later-status.sql)）：

- **运行与静默**　切入 `later` 不中断正在启动或执行的轮次，也不清理或卸载工作区。即使用户在 `starting` 期间切入，[`TaskBoard.executorStarted`](../../native/server/domain_tasks.blood) 也会在写入事务中读取最新状态，保留 `later`。后台运行完成、调用 `finish_task`、附属 Bug Review 结算、发起 `ask_user` 或上游依赖取消时均保持 `later` 状态不变，总结照常写入该任务聊天，但退出收件箱与「待我处理」且不主动唤醒全局 Leader。来源聊天的[提示条](../../apps/client/src/pages/chat/conversation.tsx)和[侧栏](../../apps/client/src/pages/chat/conversation-panel.tsx)也不再显示或接管这些问题的快捷键，在任务本身仍能作答。
- **用户唤醒**：只有用户手动改状态、在任务聊天发送非 `record` 消息或回答挂起提问（含选择「不回答」，见[复盘 046](../../postmortem/046-parked-question-skip-stalled.md)）时（[`board.ts`](../../native/server/domain_tasks.blood) `recordMessage` / [`questions.ts`](../../native/server/domain_tasks_orchestration.blood) `answer`），才会自动转为 `in_progress` 并恢复执行；其他智能体或系统消息不改变 `later` 状态。
- **权限与父子关系**：Agent 工具不能将任务设为 `later`；子任务切入 `later` 不改写纯计划父任务的状态（[`board.ts`](../../native/server/domain_tasks.blood) `update`、[`graph.ts`](../../native/server/tasks_engine.blood) `derive`）。
- **排序与时间边界**：纯状态切入 `later`、`done` 或 `cancelled` 时保留原 `updated_at` 且不抬升 `lastActivityAt`（[`store.ts`](../../native/server/domain_tasks.blood) `TaskStore.update` 与 `SELECT_TASK`），避免老任务或其所属项目在搁置/关闭时跳到列表顶部；时间线 `task_activity` 记录、`completedAt`、收件箱清理、实时同步及 `archiveStale` 自动归档静默期仍按实际状态变更时间正常生效。离开上述状态或产生真实进展（编辑内容、评论、新运行等）时照常刷新 `updated_at` 与 `lastActivityAt`。
- **界面呈现**：左侧边栏不隐藏 `later` 任务，后台仍有运行中的轮次时继续显示蓝色运行环，结束后呈现安静的中性时钟图标；左侧栏「任务」视图（[`task-tree.ts`](../../apps/client/src/navigation/task-tree.ts)）默认不再因当前选中态滞留无活跃子任务的 `done` / `cancelled` 任务，标为完成或取消后即从活跃列表移出（勾选「历史」或存在活跃子任务时仍可见且不跳顶）；任务详情顶栏与「待我处理」审核卡片提供一键切入 `later` 入口。

- 同机同运行方式的任务派工、派工档位（`TaskTierRuntimeCandidate` / `TaskDispatch`）与附属 Bug Review 全链路保留并透传 `profileId`（[worker-runtime.ts](../../native/server/domain_tasks_p0.blood)）；跨机器或切换运行方式时自动清零，绝不将账号 Profile 带到其他机器。
