# 202 通用设置接口暴露主机交接和配对记录

2026-12-30 · Wave 11A 复审，基线 `ef12e173`

## 发生了什么

新库的首屏设置包含 `host.writer_epoch`。设置接口可以直接读写同表的交接代次、设备权限元数据和配对邀请。客户端写入无效代次还会阻止主机下次启动。

## 根因与修复

内部记录和用户设置共用 `setting` 表。[数据库访问层](../native/server/host_db.blood)现在从所有对外列表和快照排除内部键，[操作入口](../native/server/host_api.blood)用同一规则拒绝按键访问。主机和设备库仍能在各自事务内读写这些记录。

[交接事务](../native/server/host_tx.blood)在写入前核对当前代次。关闭子系统或收尾任务失败时，主机保留未正常退出的标记。

## 回归

[客户端测试](../apps/host/test/blood-n7-client-parity.test.ts)检查首屏、单键读写与删除。[内核测试](../native/server/host_kernel_tests.blood)验证过期写者不能覆盖有效交接记录。
