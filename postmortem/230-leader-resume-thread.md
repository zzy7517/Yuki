# 230 Codex Leader 进程退出后原聊天无法继续

2026-12-30 · #460

## 发生了什么

Leader 退出后，在同一聊天中再次发送消息，Host 报驱动没有声明加载或恢复会话的能力。

## 根因

Host 已保存 Codex 线程 ID，[受限驱动](../native/server/leader_acp.blood)却只接受新建会话。原有首轮回归没有重建驱动。

## 修复

Codex 驱动声明 `session/resume`，用保存的 ID 调用 `thread/resume`，不重复加载已保存的消息。恢复时重新确认只读沙箱、审批策略和线程 ID，校验失败则拒绝接回。

## 记住什么

[回归测试](../apps/host/test/blood-w13-02-adapters.test.ts)必须在同一聊天中让厂商进程退出，再发送下一条。分别验证成功回复、错线程和权限不符。
