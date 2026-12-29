# 178 ACP 把目标预算参数当成正文

2026-12-30 · Blood 生产会话审查

## 发生了什么

启用目标扩展后，`/goal --tokens 0 work` 可能绕过校验，直接把参数作为目标交给模型。

## 根因

[171](171-blood-rejected-session-controls.md) 修复了普通目标命令。随后加入的 ACP 分支在进入共用解析前就选择了传输通道。

## 修复

两个入口共用[目标参数解析](../apps/host/src/sessions/commands.ts)。错误预算返回语法提示，合法预算在无法表达它的 ACP 扩展上明确拒绝。普通目标仍按协商结果发送。

## 记住什么

[生产会话回归](../apps/host/test/blood-n3-parity.test.ts)同时开启目标的两种传输能力，覆盖非法预算、合法预算和无预算目标。
