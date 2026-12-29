# 163: Blood 模式下定时任务绕过 Sessions/Blood 直调 OAR，导致所有 ACP 计划失败

2026-12-29 · Wave 5 T12 联调（#393 / #408）

## 发生了什么

在启用 Blood Broker 的真实 `startHost()` 上创建 Blood 原生 `acp` 智能体与定时任务（`schedules.create` 均成功），但定时任务触发或手动执行 `schedules.runNow` 时全部立即失败，报错 `Runtime 'acp' is not available`。此外按 `runtimeId: "acp"` 创建定时任务也会被当作未知运行时拒绝。

## 根因

- [主机装配](../apps/host/src/product.ts)构造 `HostSchedules` 时未注入 `sessions` 与 `localDaemon`，仅传入 `runtimeOf: (runtimeId) => runtimes.seats.get(runtimeId)?.runtime`（仅含本地 OAR 席位）。
- [本机调度](../apps/host/src/schedules/local.ts)在 `#prompt()` 中直接调用 OAR `runScheduledPrompt`，完全绕过了 Host `Sessions`/Blood 执行通道，导致无 OAR 席位的 Blood `acp` 运行时必然返回 `Runtime 'acp' is not available`。
- [计划定义](../apps/host/src/schedules/definition.ts)校验 `runtimeId` 时仅检查 `isAgentRuntime(runtime)`，未像 `Agents` 一样放行主机 `localDaemon.supportsBloodRuntime(runtime)` 声明的 Blood 运行时。

## 修复

- 在 [blood-runner.ts](../apps/host/src/schedules/blood-runner.ts) 中新增 Blood 定时执行路径：当本机运行在 Blood Broker 且 `localDaemon.bloodLaunchFor` 接管该运行时时，通过 `Sessions.oneshot` 走真实的 `Sessions`/Blood 执行链路，遵守单写原则（T12 仅提交提示词与 `runId` 并消费显式完成回执，不直接改写任何会话表、不访问 OAR），同时保留启动前撤销围栏、宿主停止清理、无头交互审批即时中止，并在工作树清理前释放 Blood 会话进程。
- 在 [local.ts](../apps/host/src/schedules/local.ts)、[definition.ts](../apps/host/src/schedules/definition.ts) 与 [product.ts](../apps/host/src/product.ts) 接入 `sessions` / `localDaemon`，保留非 Blood 计划的既有 OAR 行为及 ADR-0013 离线守卫。
- 新增撤回即失败的端到端回归 [blood-schedules-t12.test.ts](../apps/host/test/blood-schedules-t12.test.ts)，在 OAR 缺席且对 `acp` 投毒、旧 TS `Sessions.open` 禁用的真实 `startHost()` 上验证 Blood ACP 定时任务单次提交与投递、工作树隔离清理、无头交互审批中止、重启/错过窗口不重复触发，以及 ADR-0013 `machine_offline` 拒绝远端变更。

## 记住什么

- Blood 切换覆盖所有会话入口，不能只切聊天与任务而遗漏 `HostSchedules` 等无头调度入口；任何新建或改动调度路径都不得直接依赖 OAR 席位。
- 跨路径集成测试若只测 `schedules.create` 落盘而不实际执行 `runNow` / `tick`，会掩盖执行层旁路故障；核心子系统回归必须打通真实触发与完成回执。
