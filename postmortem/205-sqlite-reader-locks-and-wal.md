# 205 SQLite 只读检查释放其他连接的锁并改写主库

2026-12-30 · Wave 11A 复审

## 发生了什么

在隔离目录持有独占锁，再由同一进程只读打开该文件。另一个进程随后也能取得独占锁。另一次测试中，写者退出后留下已提交的 WAL，`db-check` 发现未知迁移并拒绝降级，但退出时把 WAL 写回主库并删除了 WAL。

## 根因

- 为识别 WAL，[只读入口](../native/server/c/sqlite_shim.c)自行打开文件读取头部。POSIX 会在关闭该描述符时释放本进程在同一文件上的记录锁，SQLite 仍认为自己持锁。
- 为兼容 macOS 的 WAL 读取，检查器用可写连接并限制 SQL。`query_only` 和授权回调都管不到最后一个连接关闭时的自动检查点。

## 修复

通过 SQLite 自己的文件句柄读取头部。给读连接设置 `SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE`，保留尚未写回主库的 WAL。

## 记住什么

[锁测试](../native/server/sqlite.blood)要从另一个进程实际竞争。验证[只读检查](../apps/host/test/blood-n7-host-db.test.ts)时，既要看能否读到 WAL 中的提交，也要等最后一个连接退出后逐字节比对主库和 WAL。
