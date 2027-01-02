# 282: 远端与登录探测管道满缓冲死锁、超 4 MiB 帧静默丢失、终态任务复活及频道水位吞错漏扫

2027-01-02 · 本地排查

## 发生了什么

远端守护进程、登录环境探测与域后台引擎在高压和错误场景下出现多处死锁、静默丢消息或状态倒退：子进程向 `stderr` 输出超过 8/16 KiB 捕获上限后因停止排空写满操作系统 64 KiB 管道缓冲而死锁至超时；超过 4 MiB 的远端 RPC 响应被静默丢弃导致调用方永久挂起，半关闭客户端连接持续重新挂起 `.Readable` 引发 EOF 忙等，退出 PTY 淘汰还错误地驱逐了最新条目；上游任务完成后会把已停止/失败的下游 `todo` 任务复活重启；瞬时 SQLite 失败会错误 ACK 并永久丢失远端定时计划回执，或使频道轮询 `done_scan_max_rowid` 越过未扫描行并永久漏扫。

## 根因

1. [login_env.blood](../native/server/login_env.blood) 的 `login_env_run_probe` 与 [remote_daemon_runtime_ext.blood](../native/server/remote_daemon_runtime_ext.blood) 的 `remote_rt_run_bounded_io` 在达到捕获字节上限后停止读取 `stderr`（未继续读取并丢弃至 EOF），写满管道即死锁。
2. [remote_daemon_pty.blood](../native/server/remote_daemon_pty.blood) 的 `remote_send_result` 忽略 `encode_wire_frame` 超 4 MiB 错误未回发错误帧，退出 PTY 超过 32 个时按尾部驱逐了刚退出的条目；[remote_daemon.blood](../native/server/remote_daemon.blood) 在 `client.peer_eof` 下刷新完写出队列后仍重新注册 `.Readable`，且 `ev.hangup` 未置 `peer_eof`。
3. [domain_tasks.blood](../native/server/domain_tasks.blood) 的 `dt_sync_downstream_deps_tx` 未校验任务是否已有历史 `task_run`，将已停止/失败的 `todo` 任务再次入队；[domain_schedules_remote.blood](../native/server/domain_schedules_remote.blood) 将瞬时 SQLite 错误与孤儿计划混为同一分支并发送 ACK；[domain_channels_runtime.blood](../native/server/domain_channels_runtime.blood) 的 `domain_channels_poll` 在 `MAX(rowid)` 或活跃/完成查询报 `SQLITE_BUSY` 时仍推进或归零 `done_scan_max_rowid`。

## 修复

- 在 [login_env.blood](../native/server/login_env.blood) 与 [remote_daemon_runtime_ext.blood](../native/server/remote_daemon_runtime_ext.blood) 实现有界保留、持续排空至 EOF 的管道读取器并正确处理 `WouldBlock`/`EINTR`；在 [remote_daemon_pty.blood](../native/server/remote_daemon_pty.blood) 为超 4 MiB 响应回发紧凑 `response_too_large` 错误帧并按 `(exited_at_ms ASC, idx ASC)` 淘汰最旧退出 PTY；在 [remote_daemon.blood](../native/server/remote_daemon.blood) 对 `peer_eof` 连接永不重挂 `.Readable` 并在 `ev.hangup` 置位。
- 在 [domain_tasks.blood](../native/server/domain_tasks.blood) 仅对尚无任何 `task_run` 的初始任务自动入队；在 [domain_schedules_remote.blood](../native/server/domain_schedules_remote.blood) 区分 `Ingested`/`OrphanedSchedule`/`RetryableError` 三态，瞬时数据库错绝不 ACK；在 [domain_channels_runtime.blood](../native/server/domain_channels_runtime.blood) 追踪 `max_rid_ok`/`active_ok`/`new_done_ok`，仅全部成功时推进 `done_scan_max_rowid`。
- 在 [domain_tasks_swarms_tests.blood](../native/server/domain_tasks_swarms_tests.blood)、[w3b1a_remote_ws_tests.blood](../native/server/w3b1a_remote_ws_tests.blood) 与 [w3c6_channels_tests.blood](../native/server/w3c6_channels_tests.blood) 补齐 128 KiB stderr、超 4 MiB 错误帧、半关闭 EOF 轮询、最旧 PTY 淘汰、终态不复活与水位 SQL 错误回归测试。

## 记住什么

- 限制子进程 `stdout`/`stderr` 内存保留上限时，只能停止「追加缓冲」，绝不能停止「读取管道」，否则输出超 64 KiB 必定触发双向管道死锁。
- 任何水位游标推进（如 `done_scan_max_rowid`）或外部回执确认（如远端计划 ACK）都必须在所有依赖查询全部成功的前提下才可提交，瞬时 SQL 错误必须保持原位等待重试。
- 面向半关闭连接（`peer_eof`）的 `Poller` 只能按需监听 `.Writable` 排空待发帧，绝不能重新监听 `.Readable` 造成空转忙等。
