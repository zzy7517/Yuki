# 102 插入消息弹窗读取失败后覆盖了原草稿

2026-12-28 · PR #424

## 发生了什么

在智能体仍在回复时，用户可以从消息旁的弹窗追加文字。若打开弹窗时存储暂时不可读，弹窗仍会给出空白编辑器。回归测试先存入一份草稿，再让读取抛错。输入新文字后，底层存储只剩新文字。

## 根因

[013](013-draft-storage-read-failure.md) 和 [098](098-malformed-outbox-recipients.md) 保护了主输入框。弹窗另用 [doc-draft.ts](../apps/client/src/components/editor/doc-draft.ts) 保存纯文档。它在读取结束时无条件允许编辑，也没有校验解析后的文档结构。读取异常、内容损坏和从未保存过草稿都会打开空白编辑器。

## 修复

弹窗与[主输入框](../apps/client/src/pages/chat/composer-storage.ts)共用[文档结构校验](../packages/client-contracts/src/composer-doc.ts)。只有存储明确返回缺失或读到完整文档才允许编辑和保存。[弹窗](../apps/client/src/pages/chat/insert-message.tsx)在读取失败时允许重读，写入失败时保留当前正文并允许重写最新版本。

[回归测试](../apps/client/test/doc-draft.test.ts)注入读取错误、损坏的子节点和写入故障，直接核对底层键、重试恢复的正文和连续保存的顺序。

## 记住什么

审查草稿保护时要逐个核对持久化入口，包括工具栏和弹窗。读取完成前或读取失败后，编辑器卸载时的自动保存也不得替换原记录。
