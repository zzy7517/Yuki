# 196 移除旧运行时后，Leader 首条消息找不到驱动

2026-12-30 · Wave 9 复审，基线 `248bec73`

## 发生了什么

只安装 Codex CLI 的主机在自动模式下回复 Leader 第一条消息时，报告本机没有 Codex。

## 根因

[复盘 191](191-codex-leader-launch.md) 的自动选路仍指向旧驱动。退场时，测试注入了已经验证的 ACP 命令，绕过了用户的默认路径。

## 修复

[自动选路](../apps/host/src/runtime-adapters.ts)用同一份 [Blood 程序](../native/server/leader_acp.blood)启动受限 CLI。Codex 必须回读工具开关和只读沙箱。显式覆盖继续单独检查权限。普通会话缺少 Adapter 时直接明确报告缺失项。

## 记住什么

删除驱动前，保留[无覆盖的真实 Host 入口](../apps/host/test/blood-cp1-formal-host.test.ts)，同时验证只有 CLI 和另装了未经验证的 Adapter 两种情况。
