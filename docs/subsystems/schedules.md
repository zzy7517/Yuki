# 定时任务（Schedules）

## 职责与边界

定时任务按 Cron 周期在指定项目目录下自动开启一条**独立会话**执行提示词，完成后将结果送入**收件箱（Inbox）**，不进入任务看板。一期仅支持定时新建独立会话，不包含唤醒已有会话的 Heartbeat。

本机项目的定时任务由主机（`apps/host`）直接调度执行；SSH 远端机器上的项目定时任务同步到该机器的远端守护进程（`apps/remote`），即使本机休眠或 SSH 断连，远端仍独立按时触发，重连后把运行记录幂等同步回主机并生成独立会话与收件箱条目。

## 事实来源

- 协议与共享 Cron 引擎：`packages/client-contracts/src/schedules.ts`（`parseCronExpression`、`validateCronExpression`、`validateScheduleTimezone`、`computeNextCronRunAt`、`advanceCronRunPast`、`previewNextCronRuns`、`minCronIntervalMinutes`、`ScheduleCreatorKind`、`ScheduleView`、`ScheduleRunView`、`RemoteScheduleSpec`、`RemoteScheduleRun`）。
- 收件箱类型：`packages/client-contracts/src/inbox.ts`（`INBOX_ITEM_KINDS` 中的 `"schedule"`）与 `apps/host/src/tasks/inbox.ts`（`TaskInbox.schedule`）。
- 主机持久化：`apps/host/src/migrations/0054-schedules.sql`（`schedule`、`schedule_run`）、`apps/host/src/migrations/0071-schedule-creator.sql`（`created_by_kind`、`created_by_agent_id`、`created_by_conversation_id`）与 `apps/host/src/schedules/store.ts`（`SchedulesStore`）。
- [主机装配](../../apps/host/src/product.ts)创建 [HostSchedules](../../apps/host/src/schedules/index.ts)。它管理计划变更，把[客户端操作](../../apps/host/src/schedules/wire.ts)和[智能体工具](../../apps/host/src/schedules/tools.ts)接到同一套计划接口。只有用户操作提供 `runNow`。
- [本机调度](../../apps/host/src/schedules/local.ts)管理计时器、执行占位和会话。[SSH 同步](../../apps/host/src/schedules/remote.ts)管理连接订阅、归属绑定、快照和确认。[结果入库](../../apps/host/src/schedules/results.ts)统一生成运行历史、独立会话和收件箱条目。
- [远端守护进程](../../apps/remote/src/daemon/daemon.ts)通过[调度 RPC](../../apps/remote/src/daemon/schedule-rpc.ts)处理[协议](../../packages/remote-protocol/src/index.ts)请求。[远端调度](../../apps/remote/src/daemon/schedules.ts)中，`ScheduleStore` 管理计划归属、快照写入、运行占位和待确认回执，`createRemoteSchedules` 管理执行与停止。
- 客户端界面：`apps/client/src/pages/schedules/schedules.tsx`、`apps/client/src/pages/schedules/schedule-form.tsx`，由 `useFeatures().schedules` 按 `hello.ops` 门控；智能体创建的定时任务以中性来源徽标展示创建者；点击收件箱或运行记录中的条目直接打开对应独立会话。

## 主要运行路径

### 创建和编辑

[计划定义](../../apps/host/src/schedules/definition.ts)校验五字段 Cron、IANA 时区、项目、目录和同机执行者。解析执行者返回后，主机按最新记录合并省略字段。若解析期间项目归档、目录归属改变、智能体被删除或绑定被其他编辑替换，主机返回 `version_conflict`，保留原记录。见[复盘 043](../../postmortem/043-schedule-binding-changed.md)。

智能体通过[对话工具](../../apps/host/src/tasks/conversation-tools.ts)调用 `list_schedules` 和 `manage_schedule`。[聊天范围检查](../../apps/host/src/schedules/agent-access.ts)决定可以操作哪些项目与计划。主机在写入前根据最终候选计划执行[智能体规则](../../apps/host/src/schedules/agent-policy.ts)。名额检查、重复检查和 SQLite 写入之间没有异步等待。用户手动操作不受智能体的频率和数量限制。见[复盘 044](../../postmortem/044-schedule-agent-quota-race.md)。

### 占位、执行与停止

两端按[相同规则](../../packages/runtimes/src/schedule-progress.ts)处理重启、到期、并发上限和运行结束。每秒优先处理最早到期的计划。本机 `tick` 同步占位并发起执行，调用方通过 `waitForIdle` 等待本机自动运行结束。自动运行先预留下次触发时间，再准备目录。仅已结束的自动运行计入 `maxRuns`。完成时使用当前计划的频率，未改变频率时保留预占的时间下限，避免夏令时回拨造成重复触发。

使用 [Git 隔离工作树](../../packages/reposcan/src/schedule-worktree.ts)时，调度器先独占创建临时目录，再从 HEAD 创建分离检出。撞名时本次运行失败，保留已有目录。清理前重新检查目录身份，工作树的清理与会话是否归档无关。见[复盘 040](../../postmortem/040-schedule-worktree-collision.md)。

[共享执行器](../../packages/runtimes/src/scheduled-prompt.ts)在探测运行时前后以及创建会话后核对执行资格。暂停撤销准备中的自动运行，立即恢复也只允许后续触发。撤销的占位不计次，不生成历史或收件箱条目。用户可以手动触发暂停中的计划。无头会话收到交互请求时立即中止并记为失败。

主机恢复时启动本机计时器并刷新 SSH 连接。两端停止时取消并释放活动会话。主机还会注销机器变化订阅和逐台机器的监听，迟到事件无法重新注册监听。见[复盘 042](../../postmortem/042-schedule-watch-after-stop.md)。

### 回执和会话

SSH 连接建立后，主机先绑定归属、拉取并确认已完成的回执，再同步最新计划。单项编辑使用 `schedules.upsert`。远端持久化到 `~/.yuki-remote/schedules/state.json`，运行完成后用 `schedules.runUpdated` 通知在线主机。未确认的回执保留在 `pendingRuns`，重连拉取时主机按运行 ID 去重。运行中的记录只用于判断占用。断线期间无法仅凭本地历史判断远端是否正在执行。

主机和守护进程共用[回执校验](../../packages/remote-protocol/src/schedule-run.ts)。主机跳过残缺回执，不确认、不入库。手动执行收到无效或未完成的回执时返回 `bad_state`。守护进程恢复时保留有运行 ID 的损坏记录，并在可识别计划 ID 时保留归属。这些记录不发送，也不单独阻止守护进程空闲退出。见[复盘 045](../../postmortem/045-malformed-schedule-receipts.md)。

本机在准备工作区前一次读取运行时和账号，直到释放占位都使用这份绑定。远端占位用 `profileId` 报告实际账号，`null` 表示默认账号。旧守护进程省略该字段，主机在当前连接内沿用首次观察到的绑定。见[复盘 067](../../postmortem/067-schedule-account-rebound.md)。

远端占位保存 `RemoteScheduleRun.definition`，包括执行时的提示词、归档设置、项目、目录、执行者及调度参数。主机按执行时的归属生成独立会话，按当前计划判断是否完成。无法核实原目录时保留运行记录。旧守护进程没有快照，无法确认原文时标注不可用。

本机与远端结果都写入 `ownContext: true`、`taskId: null` 的会话，按 `archiveOnFinish` 归档会话，向收件箱写入未读的 `schedule` 条目。

## 项目归档和删除

[项目操作](../../apps/host/src/project-ops.ts)落库后，主机立即暂停该项目的活跃计划，并按机器异步同步。项目软删除会保留计划历史，即使本地已经暂停，主机仍会通知远端。同一机器的同步依次执行。同步途中收到的多次请求合并为下一轮，使用当时的连接和最新计划。

已绑定的守护进程从本机快照中移除归档和删除项目的计划。[旧协议](../../apps/host/src/schedules/legacy-snapshot.ts)只能逐条删除。远端计划 ID、机器、项目及目录必须与本地记录一致，且回执不能指向其他目标。软删除后保留的计划可以用于核对删除目标，不能据此确认回执。

新版守护进程在运行占位写盘后，通过 `schedules.runUpdated` 向绑定的主机报告开始。重连时 `schedules.pullRuns` 也能返回运行中的占位。[主机](../../apps/host/src/schedules/remote.ts)核对计划、机器和执行时的项目目录，只在当前连接有效时将已核实的项目、执行者和启动时使用的账号计入[在途工作](../../apps/host/src/work-in-flight.ts)。结束回执或后续快照移除占用。远端撤销准备中的占位后，向所属主机发送 `schedules.runDiscarded`。主机按运行 ID 立即释放占用，并忽略同一轮拉取中该运行的旧状态。见[复盘 068](../../postmortem/068-ssh-schedule-discard.md)。运行中不写完成历史、不确认。旧守护进程可能只通知结束，缺少可核实归属的占位不会产生删除限制。

SSH 断开期间远端仍可独立触发，重连时重新同步。项目操作返回成功只表示本机状态已经更新。见[复盘 038](../../postmortem/038-remote-schedule-after-archive.md)。

## 同一 SSH 账号下的计划归属

一个远端账号可以被多台主机使用。每个连接在首次调度操作前以 `schedules.bind` 绑定本机数据库中持久化的主机 UUID 和目标 SSH 机器 UUID。重连复用这组标识，两个主机或同一主机的两个目标登记互不清空对方的计划。它们仍共享远端 Unix 账号的权限，标识仅用来区分数据归属。

- 守护进程将计划 ID 到归属标识的映射写入第二版状态快照。同步、修改、手动执行和删除都限制在当前归属，批量同步先校验整批计划。推送与拉取回执使用同一范围。删除后如有待确认回执，归属一直保留到最后一条回执确认。生成完成回执时固定通知接收方，落盘成功后才发送。即使等待期间计划 ID 被其他主机复用，接收方也不会改变。见[复盘 041](../../postmortem/041-schedule-notification-owner.md)。
- 旧快照中的计划和回执没有归属。只有主机在绑定时提交了对应的本地计划 UUID 才能认领。空库连接不会认领或删除任何旧记录。一直没有匹配主机的计划沿用原调度状态。
- 远端未声明 `schedules.bind` 时，主机不提交全量快照。逐条更新、删除和手动执行前先读取旧远端快照。若存在同 ID 计划或回执，其项目和目录必须能在本机数据库中核实。无法核实则跳过写入和回执确认。升级后仍无法确认归属的记录会保留。旧主机向新版远端发起的未绑定调度请求会收到 `bad_request`。

## 重要约束

- 时区按 IANA 墙钟时间计算：春季夏令时跳时窗口跳过，秋季夏令时重复时间仅在首次触发一次。
- 不做宕机漏触回放（重启或离线期间错过的窗口快进跳过），不自动重试瞬态失败；仅当目标项目不存在/已归档，或工作目录确认不存在/非目录（`ENOENT` / `ENOTDIR`）时永久标为 `completed` 并通过收件箱通知失败原因，瞬态目录访问错误仅记单次运行失败；指定 `isolation: "worktree"` 但隔离工作树创建失败时直接判定本次运行失败，绝不回落到主检出目录无隔离执行；项目归档、项目软删除或所指派智能体软删除时自动暂停活跃定时任务并同步/清理 SSH 远端守护进程。
- 两端默认并发上限为 2。达到上限时，剩余到期项等待下一次有空位的调度。
- 智能体工具仅挂载于全局 Leader、项目聊天与普通自由聊天。Task Worker、Bug Reviewer、任务工作区临时聊天和定时执行自身均无法使用。
  - **防高频死循环**：智能体创建、修改 Cron 或恢复定时任务时，经 `minCronIntervalMinutes` 校验任意两次触发间隔不得低于 5 分钟；
  - **数量与重复保护**：单项目活跃定时任务上限 10 个、全主机活跃上限 30 个、全主机未结束上限 50 个。提高运行次数上限使已完成计划恢复活跃时也要核对名额。同项目同目录同 Cron 且同名或同提示词默认拒绝重复创建（除非显式传 `allow_duplicate: true`）；
  - **范围与归属隔离**：项目聊天仅可管理当前绑定项目的定时任务；全局 Leader 与自由聊天必须指定活跃代码项目（拒绝 `agent_home` 与归档项目），执行者必须与目标项目目录同机；默认不暴露 `runNow` 避免单轮循环刷会话；
  - **来源透明**：智能体创建的定时任务写入 `created_by_kind = 'agent'`、`created_by_agent_id`、`created_by_conversation_id`，在左侧栏「定时任务」页带来源徽标立即可见、可编辑、可暂停或删除。
- 重启恢复时，主机与远端都将持久化的 `running` 记录标为失败，不尝试接管旧进程。
- 绑定独立账号 Profile 的定时任务在本机与 SSH 远端（`RemoteScheduleSpec.profile`）均按该 Profile 的隔离目录与环境运行；若 Profile 已被删除或远端守护进程缺少 `runtime.profilePrepare` 能力，则拒绝降级为默认账号并显式失败/跳过同步。
- 客户端仅在主机通过 `hello.ops` 声明 `schedules.*` 时显示导航与操作入口。

## 现有验证命令

共享的触发、重启和清理规则由 `pnpm exec vitest run packages/runtimes/test/schedule-progress.test.ts packages/reposcan/test/schedule-worktree.test.ts` 验证。旧版及异常回执由 `pnpm exec vitest run packages/remote-protocol/test/schedule-run.test.ts` 验证。

- Cron、预览与最小间隔：`pnpm exec vitest run packages/client-contracts/test/schedules.test.ts`
- 主机定时任务、并发上限、撤销围栏与收件箱：`pnpm exec vitest run apps/host/test/schedules.test.ts`
- 智能体 MCP 定时任务工具与安全护栏：`pnpm exec vitest run apps/host/test/schedule-tools.test.ts`
- SSH 远端独立触发、并发上限、撤销围栏与重启恢复：`pnpm exec vitest run apps/remote/test/schedules.test.ts`
- 多连接归属隔离与断线重连由 `pnpm exec vitest run apps/remote/test/daemon.test.ts` 验证。另见[复盘 024](../../postmortem/024-ssh-schedule-ownership.md)。
- 客户端定时任务页与来源徽标：`pnpm --filter @yuki/client exec nsh test test/schedules.test.tsx --headless`
- 全量提交门：`pnpm run check`
