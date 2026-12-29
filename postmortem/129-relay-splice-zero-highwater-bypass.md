# 129: 中继转发高水位为 0 时，零积压快路径绕过队列背压规则

2026-12-29 · `aac529bb`（PR #456）

## 发生了什么

中继双端拼接转发在目标套接字无积压时走 JS 快路径直接发送，跳过 `yuki_relay_queue` 规则检查。当 `highWaterBytes` 配置为 `0` 时，本应按背压规则入队并在超限时以 `4429 backpressure_limit` 关闭连接，快路径却直接放行帧发送，与 [relay.blood](../native/transport/relay.blood) 中的 `yuki_relay_queue` 语义不一致。

## 根因

- [中继拼接转发](../packages/relay-core/src/splice.ts) 的零积压快路径条件写成 `open && buffered === 0 && dir.queue.length === 0 ? 0 : transport.yuki_relay_queue(...)`，假定了 `buffered === 0` 必然满足 `buffered < highWater`。
- `yuki_relay_queue`（[native/transport/relay.blood](../native/transport/relay.blood)）的直发条件是 `open != 0 && frames == 0.0 && buffered < high`；当 `high == 0` 时 `0 < 0` 为假，应返回入队（`1`）或超限关闭（`2`）。
- 同次审计还发现 [splice.ts](../packages/relay-core/src/splice.ts) 与 [control.ts](../packages/relay-core/src/control.ts) 对 `yuki_relay_queue`、`yuki_relay_flow` 和 `yuki_relay_control` 的未知返回码未按失败关闭（fail-closed）处理。

## 修复

- 在 [splice.ts](../packages/relay-core/src/splice.ts) 为零积压快路径补上 `highWater > 0` 守卫，使其与 `yuki_relay_queue` 的 `buffered < high` 条件完全等价；同时收紧 `yuki_relay_queue`、`yuki_relay_flow`（未知分支以 `4429` 关闭两端）和 `yuki_relay_control`（未知返回码抛错并由外层 `try/catch` 干净断链）为失败关闭。
- 新增黄金向量与回归测试 [relay-rules.test.ts](../packages/relay-core/test/relay-rules.test.ts)（`Node splice enforces queue byte/frame limits and highWater=0 equivalence`）；撤回 `highWater > 0` 守卫时该测试立即失败（期望直发 0 帧，实际发出 1 帧）。

## 记住什么

- 在 Blood/Wasm 规则函数前面加 JS 快路径时，快路径条件必须是规则函数直通条件的严格子集，逐项核对边界等号（如 `0 < 0`）。
- 规则边界测试必须覆盖 `0` 等退化阈值，并将规则引擎的未知返回码一律按失败关闭处理。
