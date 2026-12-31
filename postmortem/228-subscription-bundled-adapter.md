# 228 底栏无法读取随包 Codex 和 Claude 的订阅额度

2026-12-30 · #460

## 发生了什么

Mac 上已能列出本地模型，底栏却没有额度。两个来源的刷新结果都是 `usage_unsupported`，没有可显示的窗口。

## 根因

[复盘 210](210-subscription-quota-probe.md) 的测试把 Adapter 放在 PATH。随包方式把 Adapter 和 Node 放在独立目录，额度探针仍然只在 PATH 中查找。测试实例还缺少实际的 Adapter 产物。

## 修复

[本机探针](../native/server/subscription_probe.blood)复用运行配置和随包启动器，使用已选的 CLI 和对应的账号目录。仍支持只安装 PATH Adapter 的独立主机。摘要或版本校验失败时拒绝运行。

[Wire 回归](../apps/host/test/blood-w13-02-adapters.test.ts)清空全局 Adapter 路径，指定两份 CLI，验证刷新响应和订阅推送都带有实际读数。

## 记住什么

验收桌面额度时检查最终包里的 Adapter、Node 和登录态。模型列表可以离线获取，不能据此判断有可用额度。
