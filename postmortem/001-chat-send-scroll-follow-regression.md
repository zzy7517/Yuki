# 001: 发消息不自动滚底、反而弹出「回到最新」

2026-12-26 · #433（PR #324 回归，历史同类见 PR #248）

## 发生了什么

聊天页发消息后（多行发送、短会话首次溢出、插话折叠或刚点过时间线），列表停在原位不滚底，回复到达后反而弹出「回到最新」按钮。

## 根因

- `stick-to-bottom.ts` `onScroll` 只看 `prevScrollTop - scrollTop`，把输入框清空回缩（视口变高）、插话折叠（内容变矮）和短会话首次溢出误判为主动上滑，直接置 `sticking = false`，随后回复触发 `unseenActivity` 弹出按钮。
- 发送后的 `pendingFollow` 被先到的 `onLayout` 或旧高度 `onScroll` 提前清掉；且提前把 `distanceFromEnd` 伪写成 `0`，导致 `onScrollEnd` 跳过补滚。
- 视口落后在原生跟底阈值（`2px`）与脱离阈值（`24px`）之间时，原生不滚、JS 也不兜底。
- `conversation-timeline.tsx` 发送时未清 `tapHolding` 和待执行的 `restore`，且 `sendingId` effect 排在 `tailSignature` 之后。

## 修复

- `stick-to-bottom.ts`：用 `lastScroll` 扣除视口增高与内容收缩钳位，保护发送同帧布局抖动与无基线首次溢出；不再由 `onLayout`/旧高度 `onScroll` 提前消费 `pendingFollow`；去掉假 `distanceFromEnd = 0`；在 `sticking && upwardAccum === 0` 且越过 `2px` 时由 `onContentSizeChange` 补滚。
- `conversation-timeline.tsx` / `conversation-state.ts`：发送时清 `tapHolding`、取消 `restore`/`locating`、`sendingId` effect 前置。
- 回归测试：`stick-to-bottom.test.ts`（+6 条）与 `timeline-follow.test.tsx`（+3 条）。

## 记住什么

1. 视口变高、内容变矮都会让 `scrollTop` 被动变小，判上滑必须同时看视口上下缘。
2. 不要在异步 `scrollToEnd` 完成前把 `distanceFromEnd` 伪写成 `0`。
3. 原生跟底阈值（`2px`）与脱离阈值（`24px`）之间要留 JS 兜底，且 `onLayout` 不能吞掉发送后的 `pendingFollow`。
