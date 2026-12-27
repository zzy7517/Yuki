# 050 部分原生题号导致界面空白或漏答

2026-12-27 · 本地排查

## 发生了什么

运行时可以直接用问题原文作题号。题号为 `constructor` 时，问答卡片在渲染选项时出错。题号为 `__proto__` 时，提交的答案到达运行时前消失。

## 根因

普通对象的继承属性被当成了已有答案。逐项赋值也不能保证每个题号都写成可枚举的自有属性。

## 修复

[问答卡片](../apps/client/src/pages/chat/ask.tsx)用 Map 记录选择和文字。[协议](../packages/client-contracts/src/ask.ts)和[主机](../apps/host/src/conversations/questions.ts)用 Object.fromEntries 按原键构造结果，保留格式校验和已提问题过滤。

[卡片](../apps/client/test/global-question.test.tsx)、[解析](../packages/client-contracts/test/ask.test.ts)和[单聊](../apps/host/test/direct-chat.test.ts)分别验证显示与提交、非法值拒绝和运行时实际收到的答案。

## 记住什么

题号是外部文本。读写、筛选和序列化后，键名和数量都要原样保留。
