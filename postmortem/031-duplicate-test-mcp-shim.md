# 031 手动模拟的 MCP 连接被测试进程抢占

2026-12-26 · [PR #393](https://github.com/zzy7517/Yuki/pull/393)

## 发生了什么

[Commit gate 的主机第 4 分片](https://github.com/zzy7517/Yuki/actions/runs/51953374889/job/160630040452)在验证同一会话先后启动多个 MCP 服务时失败。
第二个模拟服务断开，主机已收到两次关闭通知，状态查询却仍显示 `shim: true` 和一个等待答复的请求。故障出现在测试夹具中。

## 根因

- [守护进程测试](../apps/remote/test/daemon.test.ts)自己发送 `mcp.open`，依次模拟探测、正式调用和下一轮连接。
- [模拟运行时](../apps/remote/test/fixtures/scripted-runtime.cjs)还把相同的服务配置交给[模拟 CLI](../apps/remote/test/fixtures/scripted-cli.mjs)，后者会异步拉起另一个进程，连接同一桥接并发送初始化请求。
- [守护进程](../apps/remote/src/daemon/daemon.ts)把新连接设为当前连接。关闭通知只说明对应连接已结束，此时另一个进程可能已经接管。

## 修复

手动建立连接的三处用例共用 `manualBridgeSession`。守护进程仍创建桥接，模拟运行时向 CLI 发送空的自动启动列表。自动调用工具和断线重接的用例保留原有默认行为。

回归断言检查子进程实际收到的服务列表。修复前列表中有 `yuki`，修复后为空。原有关闭、连接状态、调用次数及后续接管断言全部保留。

## 记住什么

- 测试手动接管某个连接时，先查夹具是否也会启动它。
- 验证子进程实际收到的配置，避免依赖进程启动的先后顺序。
