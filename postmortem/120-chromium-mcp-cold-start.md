# 120 无头 Chromium 冷启动时浏览器 MCP 测试超时

2026-12-28 · [主线 Commit gate](https://github.com/zzy7517/Setsuna/actions/runs/52242576520)

## 发生了什么

[浏览器端到端测试](../apps/host/test/browser-mcp-and-wire.test.ts)在第一次调用 `browser_open` 时失败。用例耗时 15.37 秒，日志只显示 `isError` 为真。

## 根因

测试沿用了[浏览器引擎](../packages/browser-engine/src/runtime.ts)等待 DevTools 端点的 15 秒默认上限。让 Chromium 延迟 17 秒启动，两次都在同一断言失败。读出 MCP 返回的错误后，确认本地复现是等待端点超时。原 CI 日志没有保留错误正文。

## 修复

这条测试与[浏览器引擎集成测试](../packages/browser-engine/test/chromium.integration.test.ts)和[产物分享测试](../apps/host/test/artifact-sharing.test.ts)统一，允许 Chromium 用 30 秒启动。断言失败时附上 MCP 错误正文。产品默认值和用例总时限保持不变。

## 记住什么

验证冷启动时，用 `YUKI_CHROME_PATH` 指向临时启动脚本，仅在收到 `--remote-debugging-port` 参数时等待 17 秒，再原样传参执行无头 Chromium。正常和延迟启动时都要跑完该文件的 3 项测试。
