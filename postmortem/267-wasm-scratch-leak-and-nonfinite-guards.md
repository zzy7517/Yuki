# 267: Wasm 复用缓冲未校验边界导致残留字节泄漏，非有限浮点绕过限流与 CPU 守卫

2027-01-02 · 本地排查

## 发生了什么

在 Wasm 桥接层调用 `sessionCounters` 或 `frameSize` 时，传入截断切片或夸大的 `available` 长度会读出上一次调用遗留在共享 Wasm 堆上的脏字节；当系统监控或中继限流收到 `NaN`/`±Infinity` 输入（如 `elapsed = +Infinity` 或 `cpuCores = NaN`）时，比较守卫被绕过，返回 `NaN` 或非法正信用额；此外 Wasm 线性内存扩容后未刷新视图会导致 `TypedArray` 脱离失效。

## 根因

1. [sysmon.blood](../native/core/sysmon.blood) 的 `yuki_sessions` 未先清零共享输出切片且缺少行/查询/输出长度校验；`yuki_cpu` 仅用 `< 0` 守卫，无法拦截 `NaN`/`±Infinity`。
2. [frame.mjs](../packages/native/src/frame.mjs) 的 `frameSize()` 未在拷贝到持久化 13 字节 Wasm 头缓冲前校验 `offset`/`available` 与 `bytes.length`、`u32::MAX` 及 `fields.length`，导致短切片回读旧帧头。
3. [relay.blood](../native/transport/relay.blood) 的 `yuki_relay_credit` 未对全部 4 个 `f64` 入参（`left`、`elapsed`、`limit`、`size`）执行 `.is_finite()` 校验，`(0, +Inf, 0, 0)` 产生 `NaN`、`(500, NaN|-Inf, 1000, 100)` 返回正值而非失败关闭 `-1.0`。
4. [runtime.mjs](../packages/native/src/runtime.mjs) 在 `rasterFrame`、`scanText`、`gitWorking`、`diffSections` 等 Wasm 调用后沿用旧 `Uint8Array` 视图，遇到 `memory.grow()` 即失效。

## 修复

- 在 [sysmon.blood](../native/core/sysmon.blood) 与 [relay.blood](../native/transport/relay.blood) 补齐全部 `f64` 入参的 `.is_finite()` fail-closed 守卫、负时间回拨归零与输出切片清零/边界校验，并重建 Wasm 产物。
- 在 [frame.mjs](../packages/native/src/frame.mjs) 入口严格校验切片与 `u32` 边界，不足 13 字节时清零 `fields` 并返回 `0`；在 [runtime.mjs](../packages/native/src/runtime.mjs) 所有 Wasm 写入/返回读出前统一刷新视图。
- 在 [sysmon.test.ts](../packages/native/test/sysmon.test.ts)、[trap-retirement.test.ts](../packages/native/test/trap-retirement.test.ts) 与 [golden-vectors.ts](../packages/relay-core/test/golden-vectors.ts) 增加截断、非有限值与内存扩容回归用例。

## 记住什么

- 共享/池化的 Wasm 静态或堆缓冲在每次调用前必须先校验边界并清零（或覆盖全量输出槽），防止跨请求数据泄漏。
- 浮点数安全守卫绝不能依赖 `x < 0` 或 `!(x >= 0)` 隐式排除 `NaN`/`Infinity`，所有来自外部或时钟计算的 `f64` 入口必须显式调用 `.is_finite()`。
