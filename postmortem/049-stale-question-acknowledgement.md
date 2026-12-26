# 049 提问弹层收到失效回执仍按成功关闭

2026-12-27 · 本地排查

## 发生了什么

两个窗口同时作答时，后提交的一方可能看到弹层关闭，以为自己的选择已生效。断线重连时，部分卡片仍能提交。

## 根因

[任务问题](../apps/host/src/tasks/questions.ts)和[原生问题](../apps/host/src/conversations/questions.ts)在问题已被处理时都能正常返回 `answered: false`。客户端只有部分入口读取了这个字段，且各自判断连接和能力。

## 修复

[跨轮问题](../apps/client/src/pages/chat/approvals.tsx)在表单与卡片共用提交逻辑。[原生卡片](../apps/client/src/pages/chat/ask.tsx)在所有入口检查回执。主机没有相应能力时保留题面，连接恢复前禁用提交。只有成功回执才触发完成回调。

[无头回归](../apps/client/test/global-question.test.tsx)模拟过期回执、重连和缺少能力。[任务页回归](../apps/client/test/task-question.test.tsx)检查只读回复不绑定数字快捷键。

## 记住什么

一次调用正常返回仍可能没有改变业务状态。每个入口都要覆盖另一窗口抢先处理的情况。
