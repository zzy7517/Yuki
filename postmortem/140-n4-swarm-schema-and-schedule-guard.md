# 140: 原生蜂群投递 SQL 偏离真实迁移列、漏检解绑成员，远端计划守卫漏检缺失连接代次且 `apply` 未落盘变更

2026-12-29 · Wave 2/3 N4 审查（`f276fa59`）

## 发生了什么

在真实 Host 迁移库（`0001`–`0084`）上预编译原生蜂群投递 SQL 时，`INSERT INTO message` 和 `INSERT INTO conversation_input` 因写入不存在的 `body` / `event` 列直接报错；在独立样例库中将工作者会话的 `conversation.swarm_id` 置空解绑后，`swarm_commit_delivery_tx` 仍把消息写入队列。此外，当远端计划变更未传入 `expected_gens` 连接代次快照时，`sched_evaluate_guard` 仍放行删除操作，且守护进程侧 `SchedRemoteGuardState.apply` 只把预留标记为 `applied` 而未真正暂停或删除计划记录。

## 根因

- `native/server/swarms_engine.blood` 早期使用简化表结构（`message.body`/`event`、`conversation_input.body`）建库与测试，未对着 `apps/host/src/migrations/0001-init.sql`、`0032`/`0077-steer-delivery.sql`、`0083`、`0084-swarm-delivery.sql` 的真实列和 `CHECK ((message_id IS NULL) <> (note IS NULL))` 约束做预编译验证，也未在同一事务内复查 `conversation.swarm_id`/`task_id`、`paused`、`stop_epoch` 与已有 `swarm_delivery` 游标。
- `native/server/schedules_engine.blood` 的 `sched_evaluate_guard` 仅在找到匹配 `machine_id` 且 `expected_conn_gen != remote.conn_gen` 时拒绝，导致缺省或空 `expected_gens` 切片静默放行，违反 ADR-0013 失败关闭要求。
- `SchedRemoteGuardState.apply` 仅改写内存预留标志，没有按 `apps/remote/src/daemon/schedule-store.ts` 执行暂停（`status = Paused, next_run_at = None`）或删除定义并持久化到磁盘，离线/重连/重启后的计划结果未经真实存储验证。

## 修复

- 在 `native/server/swarms_engine.blood` 中将 `swarm_init_sqlite_schema` 与 `swarm_commit_delivery_tx_guarded` / `swarm_commit_delivery_tx` 对齐真实 Host 迁移列（递增 `conversation.last_seq`，写入 `message(id, conversation_id, seq, kind, author, text, data, ...)`、`conversation_input(conversation_id, message_id, reply_id)` 与 `swarm_delivery`），并在同一 SQLite 事务内原子核对 `paused`、`retired`、`stop_epoch`、`conversation.swarm_id`/`task_id`、`archived`/`deleted_at` 以及 `swarm_delivery` 游标去重。
- 在 `native/server/schedules_engine.blood` 中将 `sched_evaluate_guard` 改为失败关闭：任意受影响远端机器缺少非零 `expected_conn_gen` 快照或与实时 `conn_gen` 不符即返回 `machine_offline`（`queued_for_later = false`）；扩展 `SchedRemoteGuardState` 持有真实计划记录与待确认回执，`apply` 与 `sched_daemon_apply_and_persist` 真正执行暂停/删除并落盘，通过 `sched_daemon_load` 验证重启与重连后状态。
- 在 `native/server/tasks_schedules_tests.blood` 永久合入 `spec-review stale worker delivery`、`spec-review missing conn generation`，以及加载全部真实 Host 迁移（`0001`–`0084`）与 ADR-0013 离线/重连/重启的回归测试。

## 记住什么

- 原生数据库模块的测试必须加载仓库内真实的 `apps/host/src/migrations/*.sql`（含 `machine-library` 迁移与 `-- rebuild: foreign keys off` 规则），禁止只靠手写简化建表语句验收 SQL。
- 涉及守卫与归属判断（连接代次、会话绑定、`stop_epoch`）一律采用「显式证明存在且匹配才放行」的失败关闭写法，缺失快照绝不能被空循环跳过。
- 两阶段协议的 `apply` 必须执行真实的持久化状态变更，并在关库重开后核对最终状态，避免只测内存标记位。
