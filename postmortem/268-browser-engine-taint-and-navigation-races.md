# 268: 浏览器引擎下载与响应体异步竞态绕过密钥污点隔离，导航期间快照绑定过期元素引用

2027-01-02 · 本地排查

## 发生了什么

在 `packages/browser-engine` 中，当页面敏感态（`secretTaint`）在文件下载中途或异步拉取 `Network.getResponseBody` 期间开启又关闭时，本应被隔离的敏感下载内容或响应体仍会泄漏给智能体；并发页面导航或标签关闭期间，`snapshot()` 还会将旧文档的 `@eN` 元素引用提交到新页面；另外视口覆盖失败时会污染 `currentViewport()` 并破坏后续超限帧回退状态。

## 根因

1. [downloads.ts](../packages/browser-engine/src/downloads.ts) 仅在下载开始时检查污点，未在 `downloadProgress`、完成与读取后再次锁存，且未校验 `readDownloadChunk()` 的 `maxBytes` 合法性，也未追踪清理未归属延迟下载文件。
2. [tab-diagnostics.ts](../packages/browser-engine/src/tab-diagnostics.ts) 在 `await Network.getResponseBody` 后未重新检查 `item.tainted`/`recorded.tainted`，且未在 `loadingFinished`/`loadingFailed` 上锁存污点。
3. [tab-actions.ts](../packages/browser-engine/src/tab-actions.ts) 的 `snapshot()` 缺少跨 `await` 的导航代际栅栏，导航触发 `reset()` 后旧快照仍写回 `#refMap`。
4. [screencast.ts](../packages/browser-engine/src/screencast.ts) 在 `Emulation.setDeviceMetricsOverride` 成功前就提交 `#viewport`，且回退时未恢复 `limitToCssPixels`。

## 修复

- 在 [downloads.ts](../packages/browser-engine/src/downloads.ts) 校验有限正数 `maxBytes`、全生命周期锁存污点（进度/完成/读后复核）并追踪清理未归属下载；在 [tab-diagnostics.ts](../packages/browser-engine/src/tab-diagnostics.ts) 于 `getResponseBody` 返回后及加载终态复核锁存污点。
- 在 [tab-actions.ts](../packages/browser-engine/src/tab-actions.ts) 引入随 `reset()` 递增的单调 `#resetEpoch` 并在提交 `#refMap` 前校验存活与代际；在 [screencast.ts](../packages/browser-engine/src/screencast.ts) 将状态提交后移到 CDP 成功后并在回退路径恢复 `limitToCssPixels`。
- 在 [r4-security-and-races.test.ts](../packages/browser-engine/test/r4-security-and-races.test.ts)、[aria-and-tab.test.ts](../packages/browser-engine/test/aria-and-tab.test.ts) 与 [cdp-and-screencast.test.ts](../packages/browser-engine/test/cdp-and-screencast.test.ts) 补齐异步竞态与回滚回归测试。

## 记住什么

- 安全污点（taint）守卫跨异步边界必须采用单调锁存语义（`before || during || after`），只在入口检查一次会被异步窗口绕过。
- 任何写回页面级缓存（如 DOM `@eN` 引用或视口状态）的异步 CDP 调用，必须在 `await` 后核对导航代际与远端确认结果。
