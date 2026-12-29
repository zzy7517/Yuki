# 176 ACP 复用请求号时旧答案关闭新表单，多选项可能漏交

2026-12-30 · Blood 生产会话审查

## 发生了什么

同一轮中，Agent 先后使用相同的 JSON-RPC 编号提问。旧窗口重发第一张卡的答案，第二张卡也被关闭。另一个表单只提交了备注，必答的多选项没有送达。

## 根因

驱动沿用可复用的 RPC 编号标识卡片。Host 只识别多选的 `items.anyOf`，客户端又要求填完备注，驱动收下答案前没有核对必答项和枚举。

## 修复

[表单驱动](../native/server/acp_input.blood)用轮次与事件序号标识卡片，只在回包时使用原编号。先核对必答字段和选项，再消费待答记录。Host 传递选项和可选标志，客户端允许留空备注。

## 记住什么

[协议测试](../apps/host/test/fixtures/acp-extensions/extensions.test.mjs)复用同一个编号，先发旧答案和越界选项，再核对正确回包。[客户端测试](../apps/client/test/global-question.test.tsx)和[主机测试](../apps/host/test/blood-cp1-formal-host.test.ts)分别验证按钮可用性和实际送达的数组。
