# 263 Antigravity 的整轮用量漏记，分项上报少算推理

2027-01-02 · 用户反馈

## 发生了什么

迁移到 Blood 后，Antigravity 的回复正常，上下文也有变化，用量却是零。Claude 和 Codex 上报的独立推理分项也未计入总量。

## 根因

[ACP 客户端](../native/server/acp_client.blood)只读取提示响应的结束原因。部分运行时只在此时上报整轮用量。Lody 扩展将普通输出与推理分开，而主机账本规定推理是输出的一部分。

## 修复

[响应解析](../native/server/acp_prompt_usage.blood)校验整轮总量并统一缓存和推理口径。已有逐步读数或已协商 Lody 用量扩展时不再追加汇总。扩展的推理量只加回输出一次。上下文读数保持独立。

## 记住什么

[远端测试](../apps/host/test/blood-remote-chat-exec.test.ts)把上下文占用与实际消耗设置成不同数字，核对缓存、推理和总量。用[协议测试](../native/server/acp_tests.blood)校验不同版本和不一致的计数。
