# 032 MCP 桥接测试清理目录时模拟 CLI 仍在退出

2026-12-26 · [PR #393](https://github.com/zzy7517/Yuki/pull/393)

## 发生了什么

[Commit gate 的主机第 4 分片](https://github.com/zzy7517/Yuki/actions/runs/51954249508/job/160632863874)中，V-48 通过了桥接接管断言，随后删除临时目录时出现 `ENOTEMPTY`。
这次失败出现在为[复盘 031](031-duplicate-test-mcp-shim.md)增加文件日志之后。

## 根因

- [三个手动桥接用例](../apps/remote/test/daemon.test.ts)启用了 `YUKI_SCRIPT_LOG`，结束时只断开客户端，仍有活动会话。
- [模拟 CLI](../apps/remote/test/fixtures/scripted-cli.mjs)在标准输入关闭时也会追加日志。[清理逻辑](../apps/remote/test/yard.ts)等到守护进程退出就开始删除目录，独立进程组中的 CLI 此时仍可能重新创建日志文件。

## 修复

通过会话记录 `scripted/mcp-config` 核对模拟 CLI 实际收到的服务列表，取消这三个用例的文件日志。用例结束前显式等待 `session.control` 的 `dispose` 完成。

在 V-48 中移除这一步，新增断言会发现 `bridge-handoff` 仍连接且有一个待处理请求。恢复后桥接列表为空，三个手动桥接用例连续三轮通过。

## 记住什么

- 用已有的通信通道确认子进程收到了什么，减少测试额外引入的文件写入。
- 删除测试目录前，等用例启动的子进程退出。只等守护进程退出可能遗漏独立进程组。
