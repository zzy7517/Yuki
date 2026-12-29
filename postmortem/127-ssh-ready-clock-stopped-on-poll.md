# 127: SSH 控制主进程静默卡死时，建连超时不会触发

2026-12-29 · `ccd6d854`（PR #456）

## 发生了什么

当 OpenSSH 控制主进程（`ControlMaster`）启动后既不退出也不响应 `-O check` 时，主机本应在 `readyMs`（默认 60 秒）后判定建连超时并进入退避重试阶梯。实际上，第一轮轮询后计时器就永久停止，连接一直停在建连等待状态，永远不会超时或进入重连失败。

## 根因

- [SSH 连接管理](../apps/host/src/ssh/connection.ts)中原先的内部 `Clock.expired()` 在每次轮询判断是否超时时先调用 `this.stop()`，再比较 `this.#left <= 0`。
- 第一轮 `-O check` 尚未就绪时调用 `expired()` 会把 `#running` 清为 `false` 并冻结 `#left`；后续轮询不再调用 `start()`，导致剩余时间停在初始值附近，`expired()` 始终返回 `false`。
- 既有测试只覆盖立即退出的主进程与 askpass 超时路径，未注入持续静默超过 `readyMs` 的主进程。

## 修复

- 将可暂停就绪时钟提取为 [SSH 连接恢复策略](../apps/host/src/ssh/connection-policy.ts) 中的 `PauseableClock`，`expired()` 改为无副作用地检查 `remainingMs() <= 0`，不再停止运行中的时钟；askpass 等待用户输入时仍由显式 `stop()` / `start()` 暂停和恢复计费。
- 新增单元测试 [ssh-connection-policy.test.ts](../apps/host/test/ssh-connection-policy.test.ts)（`keeps counting across multiple expired() polls and freezes while paused for askpass`）与集成回归测试 [ssh-connection.test.ts](../apps/host/test/ssh-connection.test.ts)（`times out a silent master after readyMs, retries up the ladder, and pauses readyMs while askpass waits`）。撤回改动恢复 `expired()` 调用 `this.stop()` 时，两条测试均失败。

## 记住什么

- 查询类谓词（如 `expired()`、`remainingMs()`）不得附带改变运行状态的副作用；只有明确的状态迁移方法才允许启停时钟。
- 测试超时与退避策略时，必须覆盖「进程存活但持续无响应、跨越多轮轮询超过时限」的场景，并同时验证暂停窗口不会误触发超时。
