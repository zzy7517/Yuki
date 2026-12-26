# 026: 主机重启后，尚未发出的插话显示已加入

2026-12-26 · 架构审查，主机基线 `218ce6fa`

## 发生了什么

普通聊天和任务聊天中，主机在为插话读取附件时退出，运行时还没收到指令。重启后客户端用同一 `clientId` 重试，却得到「已加入」的回执。

## 根因

- [Engine.send](../apps/host/src/conversations/engine.ts) 选定接收者后就把 `joined` 和 `joinedReplies` 写入用户消息，此时还要准备输入、等待轮次启动。
- 只有拒收回调会撤销标记并重新排队。进程退出后回调丢失，重试只能读回旧标记。若指令已经发出但回执丢失，直接重发又可能执行两遍。

## 修复

- [迁移 0077](../apps/host/src/migrations/0077-steer-delivery.sql) 增加按消息和接收者区分的投递记录，与用户消息一同提交。[Running](../apps/host/src/conversations/execution.ts) 在调用前为每次尝试生成独立的 `inputId`，[Live.steer](../apps/host/src/sessions/live.ts) 按此次尝试保存回执。
- [SteerDeliveries](../apps/host/src/conversations/steers.ts) 只在确认接收后标记「已加入」。未发出或明确拒收时，普通聊天保留待答消息，任务聊天重新排队。已发出却无法确认的指令标记为 `delivery_unknown`，后续轮次也不自动重发。
- [重启测试](../apps/host/test/steer-recovery.test.ts)分别在准备输入、等待接收、已获回执时用数据库快照重启并重试。[停止测试](../apps/host/test/task-runs.test.ts)验证迟到的拒收不会再启动一轮。

## 记住什么

1. 准备、发出、确认之间都可能重启，恢复时要核对具体那次投递的回执。
2. 用故障时刻的快照验证恢复。正常关机会让回调先执行完，掩盖崩溃时的状态。
3. 用户主动停止后，迟到的回执不能恢复已撤销的投递。
