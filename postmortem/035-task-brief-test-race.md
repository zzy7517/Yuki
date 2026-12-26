# 035 任务中断测试在运行时收到任务说明前就检查输入次数

2026-12-26 · [PR #397](https://github.com/zzy7517/Yuki/pull/397)

## 发生了什么

[Commit gate 主机第 4 分片](https://github.com/zzy7517/Yuki/actions/runs/51958311348/job/160645571373)在模拟主机中断前失败。任务已经显示为 `running`，模拟运行时记录的输入仍是零条，测试预期一条。

## 根因

[任务对话](../apps/host/src/tasks/conversation.ts)把启动回调交给 [ConversationEngine.turn](../apps/host/src/conversations/engine.ts) 的 `onWorking`。引擎先登记活动回复并触发回调，[TaskRunner](../apps/host/src/tasks/runner.ts) 随即写入 `running`。引擎随后才调用会话发送输入。测试只等数据库状态，可能在这两步之间读取输入列表。

## 修复

[中断恢复用例](../apps/host/test/interrupted-turn-continuation.test.ts)同时等待任务运行和模拟运行时收到输入，再核对输入恰好一条且包含任务标题。测试提前退出时也会关闭第一台主机。

临时让模拟运行时晚 100 毫秒记录输入，原断言连续两次失败，修复后通过。移除延迟后，该用例连续三轮通过，同文件的六项测试全部通过。

## 记住什么

- 验证输入是否送达时，等接收端记录输入。任务状态只说明主机已开始处理。
- 先等首条输入，再单独断言总数，重复发送时能直接看到实际次数。
