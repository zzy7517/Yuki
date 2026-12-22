# 定时任务（Schedules）

## 职责与边界

定时任务按 Cron 周期在指定项目目录下自动开启一条**独立会话**执行提示词，完成后将结果送入**收件箱（Inbox）**，不进入任务看板。一期仅支持定时新建独立会话，不包含唤醒已有会话的 Heartbeat。

本机项目的定时任务由主机（`apps/host`）直接调度执行；SSH 远端机器上的项目定时任务同步到该机器的远端守护进程（`apps/remote`），即使本机休眠或 SSH 断连，远端仍独立按时触发，重连后把运行记录幂等同步回主机并生成独立会话与收件箱条目。

## 事实来源

- 协议与共享 Cron 引擎：`packages/client-contracts/src/schedules.ts`（`parseCronExpression`、`validateCronExpression`、`validateScheduleTimezone`、`computeNextCronRunAt`、`advanceCronRunPast`、`ScheduleView`、`ScheduleRunView`、`RemoteScheduleSpec`、`RemoteScheduleRun`）。
- 收件箱类型：`packages/client-contracts/src/inbox.ts`（`INBOX_ITEM_KINDS` 中的 `"schedule"`）与 `apps/host/src/tasks/inbox.ts`（`TaskInbox.schedule`）。
- 主机持久化：`apps/host/src/migrations/0054-schedules.sql`（`schedule`、`schedule_run`）与 `apps/host/src/schedules/store.ts`（`SchedulesStore`）。
- 主机调度与远端同步：`apps/host/src/schedules/index.ts`（`HostSchedules`），由 `apps/host/src/product.ts` 注册 `schedules` 目标与 7 项操作（`create`、`update`、`pause`、`resume`、`delete`、`runNow`、`runs`），在 `product.recover()` 启动并在 `apps/host/src/host.ts` 停止。
- 远端独立调度：`apps/remote/src/daemon/schedules.ts`（`createRemoteSchedules`）、`apps/remote/src/protocol.ts`（`schedules.sync` / `upsert` / `delete` / `runNow` / `pullRuns`）与 `apps/remote/src/daemon/daemon.ts`（1 秒 `sweep` 驱动、`hasActiveWork()` 保活、`hasInFlightRuns()` 保护 `daemon.stop({ ifIdle: true })`）。
- 客户端界面：`apps/client/src/pages/schedules/schedules.tsx`、`apps/client/src/pages/schedules/schedule-form.tsx`，由 `useFeatures().schedules` 按 `hello.ops` 门控；点击收件箱或运行记录中的条目直接打开对应独立会话。

## 主要运行路径

1. 用户在客户端「定时任务」页新建或编辑任务，提交 `schedules.create` / `schedules.update`；主机校验 5 字段 Cron、IANA 时区、活跃项目与同机执行者，计算下次 UTC 触发时间并落盘 SQLite。
2. 若目标项目在本机，`HostSchedules` 的 1 秒循环在到期时原子占位并推进下次触发时间，按 `isolation`（`local` 或独立 Git worktree）准备目录，以无人值守选项运行 `oar` 会话（遇交互提问 `app_request` 立即中止并记失败），落盘为 `ownContext: true` 且 `taskId: null` 的独立会话，按 `archiveOnFinish` 归档该会话，并写入一条未读的 `kind: "schedule"` 收件箱条目。
3. 若目标项目在 SSH 主机，主机在创建/修改及每次 SSH 连上时调用 `schedules.pullRuns` 与 `schedules.sync`；远端守护进程持久化至 `~/.yuki-remote/schedules/state.json`，即便无主机连接也保持驻留并按时触发。运行结束后若主机在线则经 `schedules.runUpdated` 实时推送，离线则保留在 `pendingRuns` 等待重连拉取，主机按 `run.id` 幂等生成独立会话与收件箱条目并确认回执。

## 重要约束

- 时区按 IANA 墙钟时间计算：春季夏令时跳时窗口跳过，秋季夏令时重复时间仅在首次触发一次。
- 不做宕机漏触回放（重启或离线期间错过的窗口快进跳过），不自动重试瞬态失败；仅当目标项目不存在/已归档，或工作目录确认不存在/非目录（`ENOENT` / `ENOTDIR`）时永久标为 `completed` 并通过收件箱通知失败原因，瞬态目录访问错误仅记单次运行失败；指定 `isolation: "worktree"` 但隔离工作树创建失败时直接判定本次运行失败，绝不回落到主检出目录无隔离执行；项目归档、项目软删除或所指派智能体软删除时自动暂停活跃定时任务并同步/清理 SSH 远端守护进程。
- 重启恢复时，主机与远端都将持久化的 `running` 记录标为失败，不尝试接管旧进程。
- 客户端仅在主机通过 `hello.ops` 声明 `schedules.*` 时显示导航与操作入口。

## 现有验证命令

- Cron 与时区/DST：`pnpm exec vitest run packages/client-contracts/test/schedules.test.ts`
- 主机定时任务、独立会话与收件箱：`pnpm exec vitest run apps/host/test/schedules.test.ts`
- SSH 远端独立触发与重启恢复：`pnpm exec vitest run apps/remote/test/schedules.test.ts`
- 全量提交门：`pnpm run check`
