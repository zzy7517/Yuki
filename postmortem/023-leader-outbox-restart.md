# 023: Worker 收到成功回执，重启后 Leader 没收到请示和汇报

2026-12-26 · 架构审查，主机基线 `218ce6fa`

## 发生了什么

Worker 调用 `ask_leader` 和 `report_to_leader` 都收到「已发送」。若主机在合批定时器触发前退出，重启后全局 Leader 的聊天里看不到请示和汇报，收件箱也没有汇报记录。

## 根因

- [工具](../apps/host/src/tasks/tools.ts)把消息交给 [LeaderReportBatcher](../apps/host/src/tasks/leader-report-batcher.ts) 就返回成功。待发消息只存在内存中，Leader 忙碌或触发限流时等待更久，关机就会丢失。
- 合批器先移除整批消息，再依次写聊天和收件箱。写入失败只记日志，若直接重放整批，又可能重复写入聊天。

## 修复

- [迁移 0078](../apps/host/src/migrations/0078-leader-delivery.sql) 增加待投递事件和投递时间。[LeaderDelivery](../apps/host/src/tasks/leader-delivery.ts) 落库后才返回「已排队」，重启时按序恢复并复核接收者、轮次和任务状态。
- [Engine.deliver](../apps/host/src/conversations/engine.ts) 在同一事务内写入聊天、待处理回复、汇报收件箱和限流时间，并移除已投递事件。提交后才唤醒 Leader，失败则保留事件重试。
- [回归测试](../apps/host/test/leader-outbox.test.ts)在重启后让收件箱写入失败，解除故障后只收到一条合并消息。另在忙碌和限流期间多次重启，确认消息不会丢失或提前投递。

## 记住什么

1. 明确区分「已排队」和「已送达」，每种回执都要有重启后可核对的记录。
2. 验证重试时让最后一步写入失败，检查前面的写入是否一起回滚、重试后是否只投递一次。
