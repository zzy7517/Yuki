# 045: 残缺的定时回执会打断整批同步

2026-12-27 · #409 审查（`a2e62bce`）

## 发生了什么

模拟 SSH 通知只带运行 ID，主机把缺失的计划 ID 传入 SQLite，触发参数错误。同样的回执排在批次开头时，后续正常结果没有入库。
手动执行如果只收到运行中的占位，主机也会返回成功并尝试确认。测试在隔离目录中复现，未观察到实际用户数据丢失。

## 根因

[主机](../apps/host/src/schedules/remote.ts)和[守护进程](../apps/remote/src/daemon/schedules.ts)直接把带 ID 的对象当作完整回执。
守护进程重启时能把残缺的运行占位改写为失败结果，主机接收时又缺少完整性检查。

## 修复

两端采用[同一份回执校验](../packages/remote-protocol/src/schedule-run.ts)，[兼容测试](../packages/remote-protocol/test/schedule-run.test.ts)覆盖缺少定义或归属的旧格式。
[主机测试](../apps/host/test/schedules.test.ts)检查通知、批量拉取和手动执行。残缺记录不入库、不确认，合法记录仍可同步。
[重启测试](../apps/remote/test/schedules.test.ts)验证守护进程保留可识别的损坏记录与归属，不把它上送或计为活跃工作。

## 记住什么

磁盘快照和跨进程消息都要在使用前验证。确认意味着对方可以删除副本，只有完整且归属可核实的回执才能进入确认流程。
