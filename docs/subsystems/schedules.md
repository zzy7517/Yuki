# 定时任务（Schedules）

## 职责与边界

定时任务按 Cron 周期在指定项目目录下自动开启一条**独立会话**执行提示词，完成后由主机记录结果，供全局 Leader 的「待我处理」展示，不进入任务看板。一期仅支持定时新建独立会话，不包含唤醒已有会话的 Heartbeat。

本机项目的定时任务由主机（`apps/host`）直接调度执行；SSH 远端机器上的项目定时任务同步到该机器的远端守护进程（`apps/remote`），即使本机休眠或 SSH 断连，远端仍独立按时触发，重连后把运行记录幂等同步回主机并生成独立会话与收件箱条目。

## 事实来源

- 协议与共享 Cron 引擎：`packages/client-contracts/src/schedules.ts`（`parseCronExpression`、`validateCronExpression`、`validateScheduleTimezone`、`computeNextCronRunAt`、`advanceCronRunPast`、`previewNextCronRuns`、`minCronIntervalMinutes`、`ScheduleCreatorKind`、`ScheduleView`、`ScheduleRunView`、`RemoteScheduleSpec`、`RemoteScheduleRun`）。
- 收件箱类型：`packages/client-contracts/src/inbox.ts`（`INBOX_ITEM_KINDS` 中的 `"schedule"`）与 `apps/host/src/tasks/inbox.ts`（`TaskInbox.schedule`）。
- 主机持久化：`apps/host/src/migrations/0054-schedules.sql`（`schedule`、`schedule_run`）、`apps/host/src/migrations/0071-schedule-creator.sql`（`created_by_kind`、`created_by_agent_id`、`created_by_conversation_id`）与 `apps/host/src/schedules/store.ts`（`SchedulesStore`）。
- [主机装配](../../apps/host/src/product.ts)创建 [HostSchedules](../../apps/host/src/schedules/index.ts)。它管理计划变更，把[客户端操作](../../apps/host/src/schedules/wire.ts)和[智能体工具](../../apps/host/src/schedules/tools.ts)接到同一套计划接口。只有用户操作提供 `runNow`。
- [本机调度](../../apps/host/src/schedules/local.ts)管理计时器、执行占位和会话。[SSH 同步](../../apps/host/src/schedules/remote.ts)管理连接订阅、归属绑定、快照和确认。[结果入库](../../apps/host/src/schedules/results.ts)统一生成运行历史、独立会话和收件箱条目。
- [远端守护进程](../../apps/remote/src/daemon/daemon.ts)通过[调度 RPC](../../apps/remote/src/daemon/schedule-rpc.ts)处理[协议](../../packages/remote-protocol/src/index.ts)请求。[远端调度](../../apps/remote/src/daemon/schedules.ts)中，`ScheduleStore` 管理计划归属、快照写入、运行占位和待确认回执，`createRemoteSchedules` 管理执行与停止。
- 客户端界面：`apps/client/src/pages/schedules/schedules.tsx`、`apps/client/src/pages/schedules/schedule-form.tsx`，由 `useFeatures().schedules` 按 `hello.ops` 门控；智能体创建的定时任务以中性来源徽标展示创建者；点击「待我处理」或运行记录中有关联会话的条目直接打开对应独立会话。

## 主要运行路径

### 创建和编辑

[计划定义](../../apps/host/src/schedules/definition.ts)校验五字段 Cron、IANA 时区、项目、目录和同机执行者。解析执行者返回后，主机按最新记录合并省略字段。若解析期间项目归档、目录归属改变、智能体被删除或绑定被其他编辑替换，主机返回 `version_conflict`，保留原记录。见[复盘 043](../../postmortem/043-schedule-binding-changed.md)。

智能体通过[对话工具](../../apps/host/src/tasks/conversation-tools.ts)调用 `list_schedules` 和 `manage_schedule`。[聊天范围检查](../../apps/host/src/schedules/agent-access.ts)决定可以操作哪些项目与计划。主机在写入前根据最终候选计划执行[智能体规则](../../apps/host/src/schedules/agent-policy.ts)。名额检查、重复检查和 SQLite 写入之间没有异步等待。用户手动操作不受智能体的频率和数量限制。见[复盘 044](../../postmortem/044-schedule-agent-quota-race.md)。

### 占位、执行与停止

两端按[相同规则](../../packages/runtimes/src/schedule-progress.ts)处理重启、到期、并发上限和运行结束。每秒优先处理最早到期的计划。本机 `tick` 同步占位并发起执行，手动和自动运行都持有占位，直到会话释放并清理工作区。即使启动超时已返回，重复触发仍会被拒绝。`waitForIdle` 和停机时的 `drain` 等待同一批占位释放。见[复盘 184](../../postmortem/184-schedule-timeout-release.md)。自动运行先预留下次触发时间，再准备目录。仅已结束的自动运行计入 `maxRuns`。完成时使用当前计划的频率，未改变频率时保留预占的时间下限，避免夏令时回拨造成重复触发。

使用 [Git 隔离工作树](../../packages/reposcan/src/schedule-worktree.ts)时，调度器先独占创建临时目录，再从 HEAD 创建分离检出。撞名时本次运行失败，保留已有目录。清理前重新检查目录身份，工作树的清理与会话是否归档无关。见[复盘 040](../../postmortem/040-schedule-worktree-collision.md)。

[共享执行器](../../packages/runtimes/src/scheduled-prompt.ts)在探测运行时前后以及创建会话后核对执行资格。暂停撤销准备中的自动运行，立即恢复也只允许后续触发。撤销的占位不计次，不生成历史或收件箱条目。用户可以手动触发暂停中的计划。无头会话收到交互请求时立即中止并记为失败。

主机恢复时启动本机计时器并刷新 SSH 连接。两端停止时取消并释放活动会话。主机还会注销机器变化订阅和逐台机器的监听，迟到事件无法重新注册监听。见[复盘 042](../../postmortem/042-schedule-watch-after-stop.md)。

### 回执和会话

SSH 连接建立后，主机先绑定归属、拉取并确认已完成的回执，再同步最新计划。单项编辑使用 `schedules.upsert`。远端持久化到 `~/.yuki-remote/schedules/state.json`，运行完成后用 `schedules.runUpdated` 通知在线主机。未确认的回执保留在 `pendingRuns`，重连拉取时主机按运行 ID 去重。运行中的记录只用于判断占用。断线期间无法仅凭本地历史判断远端是否正在执行。

主机和守护进程共用[回执校验](../../packages/remote-protocol/src/schedule-run.ts)。主机跳过残缺回执，不确认、不入库。手动执行收到无效或未完成的回执时返回 `bad_state`。守护进程恢复时保留有运行 ID 的损坏记录，并在可识别计划 ID 时保留归属。这些记录不发送，也不单独阻止守护进程空闲退出。见[复盘 045](../../postmortem/045-malformed-schedule-receipts.md)。

本机在准备工作区前一次读取运行时和账号，直到释放占位都使用这份绑定。远端占位用 `profileId` 报告实际账号，`null` 表示默认账号。旧守护进程省略该字段，主机在当前连接内沿用首次观察到的绑定。见[复盘 067](../../postmortem/067-schedule-account-rebound.md)。

远端占位保存 `RemoteScheduleRun.definition`，包括执行时的提示词、归档设置、项目、目录、执行者及调度参数。主机按执行时的归属生成独立会话，按当前计划判断是否完成。无法核实原目录时保留运行记录。旧守护进程没有快照，无法确认原文时标注不可用。

本机与远端结果都写入 `ownContext: true`、`taskId: null` 的会话，按 `archiveOnFinish` 归档会话，向收件箱写入未读的 `schedule` 条目。[Leader 右栏](../task-reports.md#全局-leader-右栏的待我处理)显示未归档且未延后的未读结果，成功和失败都可查阅。查看运行会话后结果移出右栏，历史保留在运行记录中。见[右栏测试](../../apps/client/test/leader-tasks-rail.test.tsx)。

## 有远端计划的归档、暂停和删除

[ADR-0013](../adr/0013-remote-schedule-changes.md)要求项目归档和删除、智能体和账号删除、计划暂停和删除，以及转移计划的原执行方，在变更前在线核实所有关联机器。离线、归属不明或连接中途更换时，拒绝本次请求。强制删除也必须核实。重连后用户可再次提交，主机没有离线操作队列。无关的本地项目不需要等待 SSH。

[远端变更](../../apps/host/src/schedules/change.ts)使用按能力协商的 `schedules.guard`。每次请求都核实当前连接和守护进程的在途占位。首次发布时保存远端调度目录的标识，以后绑定必须匹配，防止同一机器记录改指别处时误判空闲。旧守护进程仍能按原有能力接新任务、回传回执，只在无法提供变更证明时要求重连升级。

1. 主机先核对全部目标的连接和能力。各[远端](../../apps/remote/src/daemon/schedule-store.ts)按绑定和令牌检查计划、占位和账号，暂时阻止这些计划的新触发。删除遇到在途工作时拒绝。账号核对还包括远端实际保存的执行绑定和启动时的账号。
2. 所有目标都同意后，远端将暂停或撤下定义写盘，保留未确认的回执。主机复核原连接和完整计划，再在同步事务中更新本机记录、暂停关联计划。项目软删除保留计划历史。SQLite 事务内不等待网络。
3. 主机释放各连接的占位，连接断开时守护进程也会释放。跨机器写入没有分布式事务。若部分远端已写入、其余目标失败，本机保留原状态，仍在线的目标按本机快照恢复，掉线的目标重连后恢复。见[复盘 081](../../postmortem/081-ssh-schedule-offline-deletion.md)。

同一机器的同步依次执行。同步途中收到的多次请求合并为下一轮，使用当时的连接和最新计划。新主机仍能恢复旧主机遗留的离线归档和软删除。已绑定的守护进程按快照移除失效计划。[旧协议](../../apps/host/src/schedules/legacy-snapshot.ts)只能逐条删除。远端计划 ID、机器、项目及目录必须与本地记录一致，且回执不能指向其他目标。软删除后保留的计划可以用于核对删除目标，不能据此确认回执。见[复盘 038](../../postmortem/038-remote-schedule-after-archive.md)。

新版守护进程在运行占位写盘后，通过 `schedules.runUpdated` 向绑定的主机报告开始。重连时 `schedules.pullRuns` 也能返回运行中的占位。[主机](../../apps/host/src/schedules/remote.ts)核对计划、机器和执行时的项目目录，只在当前连接有效时将已核实的项目、执行者和启动时使用的账号计入[在途工作](../../apps/host/src/work-in-flight.ts)。结束回执或后续快照移除占用。远端撤销准备中的占位后，向所属主机发送 `schedules.runDiscarded`。主机按运行 ID 立即释放占用，并忽略同一轮拉取中该运行的旧状态。见[复盘 068](../../postmortem/068-ssh-schedule-discard.md)。运行中不写完成历史、不确认。缺少启动通知无法证明空闲。

## 独立 Blood Host

`yuki-server host` 的[事件循环](../../native/server/host_boot.blood)每秒检查本机到期计划，按到期顺序分配最多两个并发名额。启动时跳过离线期间错过的窗口。UTC 以外的时区读取系统 `/usr/share/zoneinfo` 的转换表。夏令时跳过不存在的时刻，重复小时只运行一次。表尾仍需季节性转换但无后续记录时返回错误。自动运行在[同一事务](../../native/server/host_db.blood)中写入占位并预留下次时间。暂停只阻止自动触发。手动触发不消耗自动运行次数，派发与握手后仍需核对这次运行的归属和状态。每次运行创建独立 ACP 会话，需要交互时结束并记录失败。

[运行入口](../../native/server/host_api.blood)按计划区分幂等键，显式运行 ID 也必须属于目标计划。运行结果、会话与用量在同一事务提交后才发布完成事件。提交失败时仅重试数据库操作，不重复发送提示词。

[项目归档或软删除](../../native/server/host_client_ops.blood)与暂停该项目启用中的本机计划在同一事务提交，成功后发布暂停事件。已发送的提示词继续收尾，删除项目须先归档并等待在途运行结束。创建、触发和到期扫描都核对项目是否存在且未归档。关联远端计划的项目无法在独立 Host 上归档或删除，暂停中的远端计划也需要在线核实。见[项目生命周期回归](../../apps/host/test/blood-n7-client-parity.test.ts)。

独立 Host 当前只执行自身创建的 `primary` 本机计划。显式项目目录必须属于该项目且位于本机。独立 Host 尚无远端计划变更确认通道，因此拒绝创建、执行、暂停或删除远端计划，启动和关机清理也跳过远端占位。原有 SSH 计划继续由上文的主机与远端守护进程管理。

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

独立 Host 的到期执行、幂等归属、写入故障恢复、无头审批和远端拒绝由[原生集成测试](../../apps/host/test/blood-n7-full-host-e2e.test.ts)覆盖，随 `node scripts/native.mjs server:test` 运行。

共享的触发、重启和清理规则由 `pnpm exec vitest run packages/runtimes/test/schedule-progress.test.ts packages/reposcan/test/schedule-worktree.test.ts` 验证。旧版及异常回执由 `pnpm exec vitest run packages/remote-protocol/test/schedule-run.test.ts` 验证。

- Cron、预览与最小间隔：`pnpm exec vitest run packages/client-contracts/test/schedules.test.ts`
- 主机定时任务、并发上限、撤销围栏与收件箱：`pnpm exec vitest run apps/host/test/schedules.test.ts`
- 智能体 MCP 定时任务工具与安全护栏：`pnpm exec vitest run apps/host/test/schedule-tools.test.ts`
- SSH 远端独立触发、并发上限、撤销围栏与重启恢复：`pnpm exec vitest run apps/remote/test/schedules.test.ts`
- 多连接归属隔离与断线重连由 `pnpm exec vitest run apps/remote/test/daemon.test.ts` 验证。另见[复盘 024](../../postmortem/024-ssh-schedule-ownership.md)。
- 客户端定时任务页与来源徽标：`pnpm --filter @yuki/client exec nsh test test/schedules.test.tsx --headless`
- 全量提交门：`pnpm run check`
