# 180 错用工具审批答复 ACP 表单，导致接回时丢失待答请求

2026-12-30 · Blood 会话拆分

## 发生了什么

离线测试中，Host 对一张多选表单发送了 `allow_once`。ACP 驱动拒绝了这条答复，但 Broker 已将表单移出接回清单。重启 Host 后，用户无法继续作答。

## 根因

工具审批和输入表单共用待答表。[Broker](../native/server/broker_rpc.blood) 先调用 `resolve_approval` 消费记录，再交给驱动核对请求类型。驱动仍在等表单，Broker 却已无法恢复它。

## 修复

Broker 在消费记录前核对 ACP 请求类型，拒绝用审批决定回答表单。[表单驱动](../native/server/acp_input.blood) 继续负责校验并提交实际答案。

## 记住什么

错误答复被拒后，还要验证原请求可以继续处理。[Host 回归测试](../apps/host/test/blood-cp1-formal-host.test.ts) 先错发审批，再重启 Host，确认原表单可以接回并提交多选答案。
