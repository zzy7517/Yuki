# 126 同一条 SSH 记录换了机器，配对弹窗仍显示旧二维码

2026-12-29 · [PR #454](https://github.com/zzy7517/Yuki/pull/454) 合入前审查

## 发生了什么

桌面为 A 打开配对弹窗，另一端将这条 SSH 记录改为 B。弹窗显示 B 的名字，扫码却会连接 A。取码过程中修改也能复现。

## 根因

[机器列表](../apps/client/src/pages/settings/ssh/ssh-hosts.tsx)按记录 ID 复用行。名称随列表更新，邀请只在打开时生成。[连接器](../apps/host/src/devbox/connector.ts)只接收 ID，也无法发现桌面选择之后、请求到达之前发生的修改。

## 修复

桌面记住所选记录的版本，记录更新时关闭弹窗并丢弃迟到的响应。Host 在 SSH 取码前后核对版本。[桌面测试](../apps/client/test/ssh-hosts.test.tsx)覆盖已出码和等待回包两种时序，[主机测试](../apps/host/test/relay-e2e.test.ts)验证旧版本请求被拒绝。

## 记住什么

配对码与机器名称应来自同一次选择。测试要在保留记录 ID 的情况下替换目标，并检查复制入口和二维码是否一起消失。已复制的链接仍遵循原来的有效期。
