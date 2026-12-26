# 001: 聊天页发送消息后不自动下滑、反而弹出「回到最新」按钮

2026-12-26 · #433（回归自 PR #324 / 历史同类见 PR #248）

## 发生了什么

在 PR #324 引入 `stick-to-bottom.ts` 状态机与「回到最新」浮层胶囊后，用户在聊天页（全局 Leader、项目/自由聊天、任务聊天及运行中插话）主动发出消息时，会出现时间线停在原位不再自动滚底、随后在回复或流式首包到达时反而弹出「回到最新」按钮的现象。

触发最集中的场景包括：

- 多行输入或带粘贴块/附件发送时，输入框清空回缩带动列表视口增高；
- 短会话首次溢出视口或切换会话后尚无 `prevScrollTop` 基线时发消息；
- 运行中插话折叠（`indexInserts`）或虚拟列表行高重测造成 `scrollTop` 被动下移；
- 视口距离底部落在原生跟底阈值（`2px`）与脱离阈值（`24px`）之间的死区，或点击时间线后 150ms 内立即发送。

## 根因

`apps/client/src/pages/chat/stick-to-bottom.ts`、`conversation-timeline.tsx` 与 `conversation-state.ts` 存在四处叠加的状态机与事件时序缺陷：

1. **非用户滚回被误判为主动上滑并立刻脱离跟底**：`onScroll` 仅以 `previousTop - geo.scrollTop` 判断上滑，未扣除输入框清空回缩导致的视口增高钳位（`viewportHeight` 变大）与插话折叠/虚拟列表高度修正导致的内容收缩钳位（`contentHeight` 变小）；同时在无 `prevScrollTop` 基线时，直接把内容增长造成的 `distance >= 24px` 计入 `upwardAccum` 并置 `sticking = false`，紧接着回复更新触发 `unseenActivity`，弹出「回到最新」按钮。
2. **`pendingFollow` 与 `chasingEnd` 在新消息布局前被过早消费**：发送触发 `requestStickToBottom` 后，先于新行 `onContentSizeChange` 到达的 `onLayout`（输入框回缩）或旧内容高度下的 `onScroll`（`distance <= 2px`）直接清零 `pendingFollow` / `chasingEnd`；且 `onContentSizeChange` 在 `animated === false` 时把 `chasingEnd` 置为 `false`，导致紧随其后的回复行不再追底。
3. **2px–24px 死区缺少 JS 兜底且 `distanceFromEnd` 被提前伪清零**：`<List>` 原生 `autoscrollToBottomThreshold` 为 `2px`，脱离阈值为 `24px`；视口一旦落后超过 `2px` 且 `upwardAccum === 0`，原生不滚而 `onContentSizeChange` 又直接返回 `none`；同时 `requestStickToBottom` / `onContentSizeChange` 在真正滚动前就把 `distanceFromEnd` 伪写为 `0`，导致 `onScrollEnd` 误以为已到底而跳过最终补滚。
4. **时间线外围竞态**：`sendingId` effect 排在 `tailSignature` effect 之后（滚动脱离态下发消息会先闪一下未读胶囊）；发送未清理 150ms `tapHolding`（期间 `maintainVisibleContentPosition` 为 `undefined`）；且未取消待执行的 `restore` / `locating` 锚点恢复。

## 修复

- **第一性原理几何上滑判据**（`stick-to-bottom.ts` `onScroll`）：记录上次滚动时的 `prevScrollContentHeight` 与 `prevScrollViewportHeight`，以 `effectiveDeltaUp = min(topUp, bottomUp)` 精确扣除内容收缩与视口扩展钳位；无基线 `prevScrollTop` 时仅在原已溢出且本次未增高时才允许脱离。
- **消除 `pendingFollow` 早消与虚假距离清零**（`stick-to-bottom.ts`）：`onLayout` 与旧高度 `onScroll` 均不再消费 `pendingFollow`；移除 `distanceFromEnd = 0` 伪写，保留真实余距供 `onScrollEnd` 补滚；在 `sticking && upwardAccum === 0` 且已超出 `2px` 或尚无滚动基线时由 `onContentSizeChange` 补发 `scrollToEnd`。
- **发送优先级与时序收口**（`conversation-timeline.tsx` / `conversation-state.ts`）：发送时立即清除 `tapHolding`、取消未完成的 `restore`/`locating`、将 `sendingId` effect 前置于 `tailSignature` 之前，并在 `detached` 时使用 `deferToLayout: true` 等 live tail 布局后滚底。
- **回归守卫**：在 `apps/client/test/stick-to-bottom.test.ts` 新增 6 条状态机回归测试（覆盖输入框回缩钳位、旧高度 `onScroll` 保活、短会话首次溢出、插话收缩、发送布局同帧虚拟列表 `scrollTop` 抖动与 `onScrollEnd` 补滚；撤回改动后 7/14 失败），在 `apps/client/test/timeline-follow.test.tsx` 新增 3 条端到端回归测试。

## 记住什么

1. **视口增高与内容收缩都会导致 `scrollTop` 被动变小**：判断是否为用户主动上滑，必须同时校验视口上缘（扣除内容收缩）与视口下缘（`scrollTop + viewportHeight`）是否真正上移，切忌只看 `prevScrollTop - scrollTop`。
2. **不要提前把异步滚动结果的 `distanceFromEnd` 伪写为 `0`**：发出 `scrollToEnd` 不等于已经到达底部，状态机只能从真实几何事件更新距离，否则 `onScrollEnd` 兜底与二次判断全会失真。
3. **原生跟底阈值（2px）与脱离阈值（24px）之间必须闭合**：任何依赖 `maintainVisibleContentPosition` 的跟底状态机，都必须在视口已落出原生阈值且无用户上滑意图的路径上保留 JS 兜底，并禁止 `onLayout` / 旧高度 `onScroll` 提前吞掉发送后的待布局滚动。
