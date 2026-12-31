# 197 两文件 SSH 部署没有可用的 Claude 会话驱动

2026-12-30 · Wave 9 复审，基线 `248bec73`

## 发生了什么

SSH 记忆整理、任务和会话接回等 8 项回归失败。远程 Claude 启动被拒，Codex Leader 也没有走到沙箱检查。

## 根因

移除旧依赖后，远端仍向只提供安装信息的运行时请求会话。两文件部署没有本机 Blood Broker 可以接手。恢复会话时还有一处时序差异，Claude 可能先返回后台通知的结束事件。

## 修复

[会话启动](../apps/remote/src/daemon/session-options.ts)把 Claude 和受限 Codex 的外部执行请求交给[守护进程](../apps/remote/src/daemon/cli-session.ts)，沿用已筛选的 MCP 和账号环境。Claude 等待输入开始时按命令标识区分后台通知。

## 记住什么

检查注册表之外，还要用实际打包的远端程序验证[跨重启接回](../apps/host/test/ssh-agents-restart.test.ts)和[消息重放](../apps/host/test/ssh-agents-streams.test.ts)，区分复用活进程与恢复已退出的会话。
