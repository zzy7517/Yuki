# 162: 等待审批时重启 Host，Blood 任务无法接回并丢弃待答审批

2026-12-29 · Wave 4 N3/N6 联调

## 发生了什么

Blood 原生会话正在执行任务并等待工具审批时重启 Host。Broker 与代理进程仍存活，但新 Host 无法接回原任务运行，旧审批卡片无法恢复，任务随后卡死或被误判为失联。

## 根因

- `SessionRecovery.resumeChat()` 已有 Blood 分支，但 `SessionRecovery.resumeTask()` 漏掉了 Blood 路径，重启后直接走旧 TS `attach` 路径，在 Blood 托管会话上失败或找不到运行态。
- `TaskConversation.#open` 假设恢复结果必然携带旧 TS `taken.live` 句柄，且未向恢复流程传入 `onAsk` 回调，无法把 Broker 保留的待答审批重新投递到任务的活跃回复消息上。
- 既有 CP1 重启测试只覆盖聊天入口，没有覆盖任务工作树加工具审批场景下的 Host 重启接回。

## 修复

在 [SessionRecovery](../apps/host/src/sessions/recovery.ts) 中为 `resumeTask()` 补齐 Blood 分支，经由 [BloodSessionClient.resumeTask](../apps/host/src/sessions/blood-engine.ts) 以 `taskRunId` 重接 Broker 会话并重放未决审批；在 [TaskConversation](../apps/host/src/tasks/conversation.ts) 中把 `onAsk` 绑定到对应 `taskRunId` 的活跃回复，并允许恢复后的 `Execution` 不依赖旧 TS `live` 句柄。

[N3 正式入口回归](../apps/host/test/blood-n3-parity.test.ts) 在任务等待工具审批期间重启 Host，断言新 Host 复接同一 Broker PID、恢复待答审批卡片、用户批复后任务单次完成并精确记账。

## 记住什么

会话恢复的聊天与任务入口必须成对核对，Blood 接管路径不得假设旧 TS `live` 句柄存在；端到端重启回归要同时覆盖聊天与带审批的任务运行。
