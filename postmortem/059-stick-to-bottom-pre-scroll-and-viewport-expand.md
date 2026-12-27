# 059: 首次滚动前内容增高误脱离贴底，以及视口扩大后上滑无法脱离贴底

2026-12-27 · PR #410（TLA-ts V3、V20，继 Postmortem 001 后复发）

## 发生了什么

在聊天时间线的贴底状态机中出现两类边界误判：

1. 列表在首次 `onScroll` 之前收到 `onContentSizeChange` 增高（如长高 24pt），紧接着在 `scrollToEnd` 生效前收到首次 `onScroll`，状态机误将离底距离当作用户上滑并脱离贴底。
2. 视口扩大（如 `100 -> 140`）且未伴随中间 `onScroll` 时，用户随后上滑 40pt（离底 40pt）仍保持 `sticking = true`。

## 根因

- `apps/client/src/pages/chat/stick-to-bottom.ts` 的 `onContentSizeChange` 在首次滚动前直接覆盖 `contentHeight`，导致首次 `onScroll` 分支看到 `geo.contentHeight <= previousKnownContent`，把先到达的内容增高全部算成了用户上滑距离。
- `onScroll` 为过滤视口扩大引发的被动 `scrollTop` 钳位，对所有帧都用 `min(topUp, bottomUp)` 扣减整段视口增量；当 `onLayout` 扩大视口时 `scrollTop` 本身并未被钳位且没有触发中间 `onScroll`，下一次真实上滑会被旧 `lastScroll.viewportHeight` 抵消。

## 修复

- 在 `stick-to-bottom.ts` 记录首次 `onScroll` 前的初始布局内容高度 `preScrollInitialContent`，首次滚动判定扣除 `geo.contentHeight - preScrollInitialContent` 的已增长高度，同时保留无增长时的真实首次上滑脱离行为。
- 将视口扩大被动钳位扣减收窄到同帧内容增高且旧 `scrollTop` 超出新视口最大偏移的实际钳位量（`viewportClamp`），在保留输入框回缩发送不误脱离的同时，恢复视口扩大后的真实上滑脱离。
- 回归测试：`apps/client/test/stick-to-bottom.test.ts` 新增 V3 与 V20 用例并保留既有视口回缩发送用例；TLA-ts `stick-to-bottom-geometry`、`stick-to-bottom-callbacks` 与 `v3-stick-to-bottom-first-event` 全部通过。

## 记住什么

1. 扣除视口扩大导致的被动 `scrollTop` 钳位时，只能扣除实际超出 `maxScrollTop` 的钳位量，不能拿整个视口增量抵消后续真实上滑。
2. 首次 `onScroll` 到达前，初始布局高度与后续流式增长必须分开记录，确保 `onContentSizeChange` 与 `onScroll` 任意先后顺序下语义一致。
