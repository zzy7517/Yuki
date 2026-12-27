# 061: Worker 向 Leader 请示与汇报的系统消息在聊天流中退化为居中裸摊纯文本

2026-12-27 · Task #464

## 发生了什么

Worker 通过 `ask_leader`（`worker_question`）或 `report_to_leader`（`worker_report` / 合批 `worker_batch`）向全局 Leader 门聊天发送消息后，整段带 `[Worker #N (...) "..." question — not a user instruction]`、`Context:`、Markdown 标题与 `(Reply to this Worker using comment_task #N.)` 尾注的原始提示词直接以 12px 居中浅灰纯文本裸摊在 Leader 聊天流里。

## 根因

- `Engine.deliver`（`apps/host/src/conversations/engine.ts`）设计约定是将主机投递给智能体的 `kind: "system"` 行在客户端画成默认折叠的卡片，原调用方 `agent_request_result` 由 `apps/client/src/pages/chat/agent-request.tsx` 承接。
- `2bbd173c`（#249 新增 `report_to_leader` / `ask_leader`）与 `368012af`（#427 新增 2s 合批 `worker_batch`）均仅改动 `apps/host/**`，未在 `packages/client-contracts/src/system-notice.ts` 与 `apps/client/src/pages/chat/system-notice.tsx` 注册对应事件。
- 未知的 `kind: "system"` 事件命中 `systemNoticeOf` 的 `{ kind: "text", text: message.text }` 兜底分支，被 `SystemNotice` 按单行居中提示样式原样铺开。

## 修复

- 在 `packages/client-contracts/src/system-notice.ts` 新增 `workerUpdate` 解析分支，识别 `worker_question`、`worker_report` 与合批 `worker_batch`，剥离内部协议头尾，不影响主机写入与 Leader 接收的完整上下文，同时兼容历史已落库消息。
- 在 `apps/client/src/pages/chat/system-notice.tsx` 复用 `Card` + `Disclosure` 渲染默认折叠的单行卡片，展开后以左对齐 `Markdown` 展示正文；保留时间线行 ID，不破坏「待我处理 → 查看来源」跳转。
- 回归测试：`packages/client-contracts/test/product.test.ts` 与 `apps/client/test/system-notices.test.tsx` 覆盖单条请示与合批解析、默认折叠状态与展开渲染。

## 记住什么

1. 凡是通过 `Engine.deliver` 新增 `kind: "system"` 的 `data.event`，必须在同一 PR 里同步处理 `packages/client-contracts/src/system-notice.ts` 与客户端渲染，避免落入居中纯文本兜底。
2. 客户端对宿主写入的内部提示文本做展示解包时，应保持主机原始载荷不变并兼容历史落库行，优先复用既有 `Card` + `Disclosure` 原语。
