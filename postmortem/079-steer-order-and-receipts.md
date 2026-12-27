# 079 先发的附件被后发的文字越过

2026-12-27 · 对话追加输入与运行时回执

## 发生了什么

同一轮中先发图片再发文字，运行时先读到文字。历史多人话题里，首位成员处理缓慢时，另一位成员也会收到乱序输入。关闭轮次后到达的成功回执还会让已结束的记录多一行。

## 根因

[Engine](../apps/host/src/conversations/engine.ts)逐个等待成员，准备完附件才进入[每轮的发送队列](../apps/host/src/conversations/execution.ts)。[Live](../apps/host/src/sessions/live.ts)在接收回执后继续写入先前捕获的轮次，没有核对它是否已结束。

## 修复

提交用户消息时为每个目标回复独立排队，准备附件、发出请求和确认送达都按该回复的顺序执行。结束时可取消尚在准备的输入，已经发出的请求仍等回执。迟到的成功回执只确认送达，不能重开记录或点亮任务。

## 记住什么

把准备、发出和回执三个时段分别卡住。[并发测试](../apps/host/test/conversation-concurrency.test.ts)检查实际到达顺序，[控制测试](../apps/host/test/conversation-execution.test.ts)检查关闭不等待上传，[会话测试](../apps/host/test/session-open.test.ts)检查回执和已结束记录的序号。
