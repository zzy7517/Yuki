# 074: 点击结果遗漏了页面同步输出的控制台错误

2026-12-27 · [PR #425](https://github.com/zzy7517/Yuki/pull/425)

## 发生了什么

[真实 Chromium 测试](../packages/browser-engine/test/chromium.integration.test.ts)点击按钮，按钮的处理器立即调用 `console.error`，但返回的 `effects.newConsoleErrors` 里没有这条错误。[提交门](https://github.com/zzy7517/Yuki/actions/runs/52130487913/job/161195958812)因此失败。

## 根因

[页签](../packages/browser-engine/src/tab-actions.ts)收到鼠标释放回执后查询导航历史，随即读取控制台缓冲区。浏览器进程能在渲染进程送达控制台事件前答复这两个请求。此后到达的错误会进入页签日志，但点击结果已返回。

## 修复

最后一次释放鼠标后，通过 `Runtime.getIsolateId` 与渲染进程往返一次，再读取点击结果。请求最多等一秒，导航切换渲染进程或请求失败时保留已有事件。

[回归测试](../packages/browser-engine/test/aria-and-tab.test.ts)让渲染进程在收到只读请求时才发送错误，检查错误只归入第一次点击。第二次模拟渲染进程被替换，检查没有重发点击。

## 记住什么

跨进程收集操作结果时，先确认事件由哪个进程发送。回归测试应控制回执与事件的先后顺序，避免依赖机器负载。
