# 124 桌面端重试时切回了本机

2026-12-29 · [PR #453](https://github.com/zzy7517/Yuki/pull/453)

## 发生了什么

打开独立主机失败后，桌面端点「重试」会启动本机服务。模拟相同的断线和前台等待，Web 与 SSH 只拨号 4 次，手机拨号 7 次。

## 根因

[连接页](../apps/client/src/pages/connection/index.tsx)用应用启动方式决定重试目标。[连接服务](../apps/client/src/services/host.ts)又按系统和隧道类型选择退避策略。桌面端支持切换到独立主机之后，这两个判断都无法代表当前连接。

## 修复与防线

重试使用当前主机，返回本机或站点由用户单独选择。[已配对连接](../apps/client/src/services/paired-connection.ts)共享退避、暂停和错误分类。SSH 的网络可达性由本地连接器判断。只有它明确允许时，才可在建立连接前转交中继。

[重试与切换测试](../apps/client/test/relay-connection.test.tsx)检查连接目标和本机服务启动次数。[跨端时钟测试](../apps/client/test/mobile-wake.test.tsx)覆盖相同时间线、离线 SSH、授权撤销与手动重试。[传输测试](../apps/client/test/relay-transport.test.ts)检查旧回调、恢复凭据和回退边界。
