# 定时任务（Schedules）

## 职责与边界

定时任务按 Cron 周期在指定项目目录下自动开启一条**独立会话**执行提示词，完成后将结果送入**收件箱（Inbox）**，不进入任务看板。一期仅支持定时新建独立会话，不包含唤醒已有会话的 Heartbeat。

本机项目的定时任务由主机（`apps/host`）直接调度执行；SSH 远端机器上的项目定时任务同步到该机器的远端守护进程（`apps/remote`），即使本机休眠或 SSH 断连，远端仍独立按时触发，重连后把运行记录幂等同步回主机并生成独立会话与收件箱条目。

## 事实来源

- 协议与共享 Cron 引擎：`packages/client-contracts/src/schedules.ts`（`parseCronExpression`、`validateCronExpression`、`validateScheduleTimezone`、`computeNextCronRunAt`、`advanceCronRunPast`、`previewNextCronRuns`、`minCronIntervalMinutes`、`ScheduleCreatorKind`、`ScheduleView`、`ScheduleRunView`、`RemoteScheduleSpec`、`RemoteScheduleRun`）。
- 收件箱类型：`packages/client-contracts/src/inbox.ts`（`INBOX_ITEM_KINDS` 中的 `"schedule"`）与 `apps/host/src/tasks/inbox.ts`（`TaskInbox.schedule`）。
- 主机持久化：`apps/host/src/migrations/0054-schedules.sql`（`schedule`、`schedule_run`）、`apps/host/src/migrations/0071-schedule-creator.sql`（`created_by_kind`、`created_by_agent_id`、`created_by_conversation_id`）与 `apps/host/src/schedules/store.ts`（`SchedulesStore`）。
- 主机调度与远端同步：`apps/host/src/schedules/index.ts`（`HostSchedules`，提供统一领域方法 `getView` / `createSchedule` / `updateSchedule` / `pauseSchedule` / `resumeSchedule` / `deleteSchedule` / `listRuns`），由 `apps/host/src/product.ts` 注册 `schedules` 目标与 7 项操作（`create`、`update`、`pause`、`resume`、`delete`、`runNow`、`runs`），在 `product.recover()` 启动并在 `apps/host/src/host.ts` 停止。
- 智能体 MCP 自主管理工具：`apps/host/src/schedules/tools.ts`（`sessionScheduleTools`：`list_schedules`、`manage_schedule`），挂载于 `apps/host/src/tasks/conversation-tools.ts`（全局 Leader、项目聊天与普通自由聊天），不向 Task Worker、Bug Reviewer、任务工作区临时聊天及定时任务自身的无头运行会话开放。
- 远端独立调度：`apps/remote/src/daemon/schedules.ts`（`createRemoteSchedules`）、[共享 RPC 契约](../../packages/remote-protocol/src/index.ts) 与[调度请求处理](../../apps/remote/src/daemon/schedule-rpc.ts)（`schedules.bind` / `sync` / `upsert` / `delete` / `runNow` / `pullRuns`）与 `apps/remote/src/daemon/daemon.ts`（1 秒 `sweep` 驱动、`hasActiveWork()` 保活、`hasInFlightRuns()` 保护 `daemon.stop({ ifIdle: true })`）。
- 客户端界面：`apps/client/src/pages/schedules/schedules.tsx`、`apps/client/src/pages/schedules/schedule-form.tsx`，由 `useFeatures().schedules` 按 `hello.ops` 门控；智能体创建的定时任务以中性来源徽标展示创建者；点击收件箱或运行记录中的条目直接打开对应独立会话。

## 启动、编辑与迟到的回执

[共享执行器](../../packages/runtimes/src/scheduled-prompt.ts)在探测安装状态前后以及创建会话后检查计划是否仍存在、目标是否一致、自动触发是否仍获准执行。暂停会撤销正在准备的自动运行，立即恢复也只允许后续触发。被撤销的占位不计次，也不生成历史和通知。手动触发可在暂停期间运行。执行者解析返回后，主机从最新计划合并未提交的字段。解析依赖的目标或执行者已经改变时返回 `version_conflict`。

SSH 运行占位保存 `RemoteScheduleRun.definition`，包括当时的提示词、归档设置、项目、目录、执行者及调度参数。主机按执行时的归属生成会话，按当前计划决定是否完成。当前目录已经无法核实时保留运行记录。手动回执不推进触发时间。旧守护进程没有快照，无法确认原文时标注不可用。

## 主要运行路径

1. 用户在客户端「定时任务」页新建或编辑任务（`schedules.create` / `schedules.update`），或由对话智能体经 `yuki` MCP 工具（`manage_schedule` 的 `create` / `update` / `pause` / `resume` / `delete`）直接调用 `HostSchedules` 同一套领域方法；主机校验 5 字段 Cron、IANA 时区、活跃项目与同机执行者，计算下次 UTC 触发时间并落盘 SQLite，实时推送到客户端「定时任务」页。
2. 若目标项目在本机，`HostSchedules` 的 1 秒循环按 `nextRunAt` 最早到期优先顺序、受并发上限（默认同时 2 个）约束地原子占位并推进下次触发时间，按 `isolation`（`local` 或独立 Git worktree）准备目录；异步目录检查/worktree 创建完成后、拉起 `oar` 会话前再次核对数据库中的任务状态（若期间被暂停或删除则直接中止，绝不拉起过期会话）；以无人值守选项运行无 `yuki` MCP 工具的 `oar` 会话（遇交互提问 `app_request` 立即中止并记失败），落盘为 `ownContext: true` 且 `taskId: null` 的独立会话，按 `archiveOnFinish` 归档该会话，并写入一条未读的 `kind: "schedule"` 收件箱条目。
3. 若目标项目在 SSH 主机，主机在每次 SSH 连上时绑定归属、拉取回执并同步计划，单条创建和修改走 `schedules.upsert`；远端守护进程持久化至 `~/.yuki-remote/schedules/state.json`，即便无主机连接也保持驻留并按时触发（同样受并发上限与拉起前暂停/删除围栏保护）。运行结束后若主机在线则经 `schedules.runUpdated` 实时推送，离线则保留在 `pendingRuns` 等待重连拉取，主机按 `run.id` 幂等生成独立会话与收件箱条目并确认回执。

## 项目归档和删除

[项目操作](../../apps/host/src/project-ops.ts)落库后，主机立即暂停该项目的活跃计划，并按机器异步同步。项目软删除会保留计划历史，即使本地已经暂停，主机仍会通知远端。同一机器的同步依次执行。同步途中收到的多次请求合并为下一轮，使用当时的连接和最新计划。

已绑定的守护进程从本机快照中移除归档和删除项目的计划。[旧协议](../../apps/host/src/schedules/legacy-snapshot.ts)只能逐条删除。远端计划 ID、机器、项目及目录必须与本地记录一致，且回执不能指向其他目标。软删除后保留的计划可以用于核对删除目标，不能据此确认回执。

SSH 断开期间远端仍可独立触发，重连时重新同步。项目操作返回成功只表示本机状态已经更新。见[复盘 038](../../postmortem/038-remote-schedule-after-archive.md)。

## 同一 SSH 账号下的计划归属

一个远端账号可以被多台主机使用。每个连接在首次调度操作前以 `schedules.bind` 绑定本机数据库中持久化的主机 UUID 和目标 SSH 机器 UUID。重连复用这组标识，两个主机或同一主机的两个目标登记互不清空对方的计划。它们仍共享远端 Unix 账号的权限，标识仅用来区分数据归属。

- 守护进程将计划 ID 到归属标识的映射写入第二版状态快照。同步、修改、手动执行和删除都限制在当前归属，批量同步先校验整批计划。推送与拉取回执使用同一范围。删除后如有待确认回执，归属一直保留到最后一条回执确认。
- 旧快照中的计划和回执没有归属。只有主机在绑定时提交了对应的本地计划 UUID 才能认领。空库连接不会认领或删除任何旧记录。一直没有匹配主机的计划沿用原调度状态。
- 远端未声明 `schedules.bind` 时，主机不提交全量快照。逐条更新、删除和手动执行前先读取旧远端快照。若存在同 ID 计划或回执，其项目和目录必须能在本机数据库中核实。无法核实则跳过写入和回执确认。升级后仍无法确认归属的记录会保留。旧主机向新版远端发起的未绑定调度请求会收到 `bad_request`。

## 重要约束

- 时区按 IANA 墙钟时间计算：春季夏令时跳时窗口跳过，秋季夏令时重复时间仅在首次触发一次。
- 不做宕机漏触回放（重启或离线期间错过的窗口快进跳过），不自动重试瞬态失败；仅当目标项目不存在/已归档，或工作目录确认不存在/非目录（`ENOENT` / `ENOTDIR`）时永久标为 `completed` 并通过收件箱通知失败原因，瞬态目录访问错误仅记单次运行失败；指定 `isolation: "worktree"` 但隔离工作树创建失败时直接判定本次运行失败，绝不回落到主检出目录无隔离执行；项目归档、项目软删除或所指派智能体软删除时自动暂停活跃定时任务并同步/清理 SSH 远端守护进程。
- 并发上限与拉起前撤销围栏：本机 `HostSchedules.tick` 与远端 `RemoteSchedules.tick` 默认最多同时执行 2 个定时运行（按到期时间升序调度，其余到期项在下一秒有空闲槽位时立即拾取）；异步目录/worktree 准备完成后、拉起运行时前重新校验最新任务状态，期间被暂停或删除的定时任务不会再拉起会话。
- 智能体自主管理护栏（`apps/host/src/schedules/tools.ts`）：
  - **结构性防自我繁殖**：定时运行会话不挂载 `yuki` MCP 服务器，无法调用任何定时任务变更工具；
  - **防高频死循环**：智能体创建、修改 Cron 或恢复定时任务时，经 `minCronIntervalMinutes` 校验任意两次触发间隔不得低于 5 分钟；
  - **数量与重复保护**：单项目活跃定时任务上限 10 个、全主机活跃上限 30 个、全主机未结束上限 50 个；同项目同目录同 Cron 且同名或同提示词默认拒绝重复创建（除非显式传 `allow_duplicate: true`）；
  - **范围与归属隔离**：项目聊天仅可管理当前绑定项目的定时任务；全局 Leader 与自由聊天必须指定活跃代码项目（拒绝 `agent_home` 与归档项目），执行者必须与目标项目目录同机；默认不暴露 `runNow` 避免单轮循环刷会话；
  - **来源透明**：智能体创建的定时任务写入 `created_by_kind = 'agent'`、`created_by_agent_id`、`created_by_conversation_id`，在左侧栏「定时任务」页带来源徽标立即可见、可编辑、可暂停或删除。
- 重启恢复时，主机与远端都将持久化的 `running` 记录标为失败，不尝试接管旧进程。
- 绑定独立账号 Profile 的定时任务在本机与 SSH 远端（`RemoteScheduleSpec.profile`）均按该 Profile 的隔离目录与环境运行；若 Profile 已被删除或远端守护进程缺少 `runtime.profilePrepare` 能力，则拒绝降级为默认账号并显式失败/跳过同步。
- 客户端仅在主机通过 `hello.ops` 声明 `schedules.*` 时显示导航与操作入口。

## 现有验证命令

- Cron、预览与最小间隔：`pnpm exec vitest run packages/client-contracts/test/schedules.test.ts`
- 主机定时任务、并发上限、撤销围栏与收件箱：`pnpm exec vitest run apps/host/test/schedules.test.ts`
- 智能体 MCP 定时任务工具与安全护栏：`pnpm exec vitest run apps/host/test/schedule-tools.test.ts`
- SSH 远端独立触发、并发上限、撤销围栏与重启恢复：`pnpm exec vitest run apps/remote/test/schedules.test.ts`
- 多连接归属隔离与断线重连由 `pnpm exec vitest run apps/remote/test/daemon.test.ts` 验证。另见[复盘 024](../../postmortem/024-ssh-schedule-ownership.md)。
- 客户端定时任务页与来源徽标：`pnpm --filter @yuki/client exec nsh test test/schedules.test.tsx --headless`
- 全量提交门：`pnpm run check`
