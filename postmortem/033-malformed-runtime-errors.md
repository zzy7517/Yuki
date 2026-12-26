# 033 远端错误缺少字段时，主机仍按会话丢失处理

2026-12-26 · 远端协议复核（`e66f0444`）

## 发生了什么

[SSH 回放测试](../apps/host/test/ssh-replay.test.ts)传入缺少会话 ID 的 `session_not_found`，主机还原出了 ID 为字符串 `"undefined"` 的专用错误。[会话恢复](../apps/host/src/sessions/index.ts)会据此判定旧会话无法续接。

另一个用例传入 `resumeCwd: null`，主机在构造错误时抛出类型异常，覆盖了远端的原始消息。问题在模拟报文中复现，未观察到实际会话丢失。

## 根因

[守护进程](../apps/remote/src/daemon/errors.ts)和[主机](../apps/host/src/ssh/runtimes.ts)分别维护同一组字段。主机只按 `kind` 选构造函数，对其余字段直接断言类型或转成字符串。

## 修复

[协议包](../packages/remote-protocol/src/runtime-errors.ts)配对定义每种错误的编码与解码。缺失关键字段、未知的目录恢复原因和无效的错误名称都不会再触发错误的恢复分支或丢掉原消息。

回放测试覆盖合法 v1 报文、缺失可选字段的旧报文和异常输入。旧版 `other_cwd` 没有 `savedCwd`，主机仍保留远端实际发来的目录信息。

## 记住什么

- 错误类型会影响主机接下来采取的操作。恢复专用错误前先检查支撑该判断的字段。
- 编解码测试既要验证正常往返，也要独立构造当前发送端不会发出的旧报文或损坏报文。
