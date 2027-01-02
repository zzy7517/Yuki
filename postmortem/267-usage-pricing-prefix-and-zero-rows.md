# 267 用量统计将带前缀模型与零 token 补录判为未定价

2027-01-02 · 用户反馈

## 发生了什么

用量页显示 `claude:opus`（`0 · 3 条未定价`）和 `antigravity:gemini-4-neon`（`0 · 7 条未定价`），且缺少供应商报价的实时轮次落库后 `cost=0, price_known=0`，在手动刷新目录前会话、聊天和任务统计无法计入金额。

## 根因

[定价归一化](../native/server/domain_usage_pricing.blood)的前缀白名单缺少 `antigravity`、`kimi`、`acp.<slug>` 等运行时前缀，也未剥离与当前 `provider` 同名的 `<provider>:` 前缀，尾部去标签时把 `antigravity:gemini-4-neon` 截成了 `"antigravity"`，导致内置目录里的 `google/gemini-4-neon` 查价失败。[账本提交](../native/server/host_db_dispatch.blood)在缺少逐条用量增量时会无条件插入 0 token 补录行，[用量计价](../native/server/domain_usage.blood)又将无单价的 0 token 行标为 `price_known = false`，且 5 处 `INSERT INTO usage` 均硬编码写入 `cost = 0, price_known = 0`。此外，会话打开与事件处理保留了 `<runtime>:` 前缀，[ACP 打开流程](../native/server/acp_client.blood)忽略了 `session/new|load` 返回的模型，轮次前的 `ModelChanged` 也会被事件围栏丢弃。

## 修复

扩展[定价归一化](../native/server/domain_usage_pricing.blood)白名单并剥离匹配当前 `provider` 及 `acp.<slug>` 的前缀，同步复用在[自定义单价匹配](../native/server/domain_usage.blood)。[账本提交](../native/server/host_db_dispatch.blood)跳过 0 token 补录行，5 处[用量落库](../native/server/host_db.blood)改为写入时即按缓存目录和自定义单价计算 `cost` 与 `price_known`，[主机启动](../native/server/host_boot.blood)预热目录并重算历史未定价行。0 token 行无报价时按 0 美元已定价处理，非零 token 的模糊别名仍保持未定价。会话打开、重连、[ACP 客户端](../native/server/acp_client.blood)和[受限 Leader](../native/server/leader_acp.blood)统一剥离前缀并同步解析后的模型 ID，[轮次处理](../native/server/host_api_turns.blood)将 `ModelChanged` 纳入会话级事件。

## 记住什么

新增运行时或 ACP 前缀时，通过[归一化回归测试](../native/server/domain_usage_pricing.blood)验证 `<provider>:<model>` 不会被尾部去标签截断；写入账本必须经统一计价入口，并用[用量集成回归](../native/server/w3c11_usage_sub_upgrade_tests.blood)守住跳过 0 token 补录、0 token 零费用已定价与非零别名未定价边界。
