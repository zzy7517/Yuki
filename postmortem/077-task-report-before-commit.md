# 077 任务汇报回滚后客户端仍收到审核通知

2026-12-27 · 主机任务结算

## 发生了什么

在临时数据库里拒绝 `finish_task` 的最后一笔写入后，任务仍是「进行中」，看板订阅者却已经读到了「审核中」。

## 根因

[TaskRunner.submit](../apps/host/src/tasks/runner.ts) 在同一次事务中保存汇报、改变任务状态并标记运行已汇报。[看板](../apps/host/src/tasks/board.ts)只记录自己发起的事务层数，前两步结束就通知收件箱和客户端并检查依赖队列，外层仍可能回滚。

## 修复

[Store.afterCommit](../packages/host-core/src/store.ts) 将通知和调度留到最外层提交后执行。回滚时丢弃这些操作。监听器写入的新事务独立处理。

## 记住什么

在事务最后一笔写入注入故障，同时核对订阅和重试。[回归测试](../apps/host/test/task-runs.test.ts)检查失败后没有通知，重试成功后只能看到已提交的状态。
