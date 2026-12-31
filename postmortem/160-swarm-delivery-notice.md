# 160 蜂群唤醒消息被客户端当作普通文本

2026-12-29 · N4 集成复审

## 发生了什么

Blood 写入的工作者唤醒消息能进入 Host 队列，但客户端只展示正文，丢失来源和帖子关联。

## 根因

原生事务把内部游标写进消息，漏掉客户端需要的 `deliveryKind`、`postSeqs` 和可选的 `from`。此前测试只检查事件名和正文。

## 修复与验证

从同一份投递内容构造通知和游标。用真实迁移库写入两条帖子的唤醒，在 Host 读取后交给 [systemNoticeOf](../apps/host/test/fixtures/blood-swarm-consumer.ts) 校验。修复前返回 `text`，修复后返回带发送人和两个帖子序号的 `swarmDelivery`。
