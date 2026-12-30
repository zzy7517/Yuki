# 226 独立 Host 启动 Leader 时到数据目录查找自身程序

2026-12-30 · #460

## 发生了什么

Mac 上的独立 Host 可以列出 Codex 模型。向全局 Leader 发送第一条消息时却报缺少 `yuki-server`，并提示重新配置 Codex。

## 根因

未指定部署路径时，驱动把数据目录当成安装目录，去找 `bin/yuki-server`。[复盘 196](196-leader-driver-retired.md) 之后的测试分别验证了显式驱动和直接运行子命令，漏掉了独立 Host 自己定位子命令的过程。

## 修复

[启动器](../native/server/adapter_bundle.blood)默认通过 `std.sys.Process.self_path()` 获取当前程序路径，再运行受限的 `leader-acp`。保留显式覆盖、可执行文件检查和沙箱回执校验。新增[真实 Host 首轮测试](../apps/host/test/blood-w13-02-adapters.test.ts)，只替换厂商 CLI，经过运行配置、Leader 建立、发送和回复。

## 记住什么

验收默认启动路径时，把数据和程序放在不同目录，移除驱动路径覆盖。单独验证子命令无法覆盖父进程如何找到它。
