# 125 SSH 回退许可到达前，客户端已取消连接

2026-12-29 · [PR #453](https://github.com/zzy7517/Yuki/pull/453)

## 发生了什么

SSH 端口接受连接后不回应。客户端每轮都在第 10 秒放弃，下一轮仍从 SSH 开始。隔离容器中的 OpenSSH 在 10,025 毫秒后才让连接器返回 4410。另一个风险出现在主机写入成功但回包丢失时，普通任务表单没有请求编号，首次 SSH 配对也可能重复登记设备。

## 根因

[Wire](../packages/client-transport/src/index.ts)从拨号开始就使用心跳时限。OpenSSH 在此后启动，自身也等 10 秒。测试只注入立即返回的拒绝。任务测试手动传入请求编号，未覆盖界面提交。配对测试在收到确认后才断开。

## 修复与防线

- SSH 建连预算覆盖连接器、中继接入和握手，已连接时保留原心跳期限。[客户端时钟测试](../apps/client/test/mobile-wake.test.tsx)分别验证两个阶段。
- [新建任务](../apps/client/test/new-task-scope.test.tsx)在未确认时复用请求编号，编辑后换号。重跑按失败轮次区分。
- [配对恢复](../apps/client/test/relay-transport.test.ts)先用原设备密钥认证。仅在 SSH 主机明确回复未登记时才重试配对。身份变化和撤销必须暂停。[中继测试](../packages/relay-core/test/splice.test.ts)验证只传递允许的认证错误。
