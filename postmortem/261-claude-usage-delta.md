# 261 Claude Code 完成回复后用量仍是零

2027-01-02 · 用户反馈

## 发生了什么

Claude Code 的会话有上下文读数，输入、输出和缓存用量却全为零。已经打开的用量页也不会在回复后更新。

## 根因

[适配器客户端](../native/server/acp_usage.blood)已按模型去重并计算增量。[驱动](../native/server/driver.blood)把分项编码为 `usage_delta`。本机 Broker 与 SSH 各有一份解析代码，都只识别标准 `usage_reported`。
没有收到分项时，主机仍写一行零值。原测试只检查行数。提交完成后也没有通知用量订阅者。

## 修复

两种连接共用[事件解析](../native/server/host_api.blood)。[主机](../native/server/host_api_turns.blood)按既有基线还原累计计数，保留模型、推理、缓存和报价。确认账本新增记录后再通知订阅者。

## 记住什么

[集成测试](../apps/host/test/blood-remote-chat-exec.test.ts)在发消息前订阅用量。按相同范围重复上报，检查只有一条账目，分项、总数和页面订阅一致。标准 ACP 保留作对照。
