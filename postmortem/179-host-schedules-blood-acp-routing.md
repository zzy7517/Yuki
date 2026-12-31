# 179: Blood 模式下定时任务绕过 Sessions/Blood 直调 OAR，导致所有 ACP 计划失败

2026-12-29 · Wave 5 T12 联调（#393 / #408 / #454）

## 发生了什么

在启用 Blood Broker 的真实 `startHost()` 上创建 Blood 原生 `acp` 智能体与定时任务（`schedules.create` 均成功），但定时任务触发或手动执行 `schedules.runNow` 时全部立即失败，报错 `Runtime 'acp' is not available`。按 `runtimeId: "acp"` 创建定时任务也会被当作未知运行时拒绝。此外在 Blood 会话打开或运行中途发生删除、切换目标、超时或 `host.stop()` 时，若未同步撤回并排空 Blood 会话，会漏发提示词或遗留存活的 ACP 子进程与工作树清理竞态。

## 根因

- [主机装配](../apps/host/src/product.ts)构造 `HostSchedules` 时未注入 `sessions` 与 `localDaemon`，仅传入 `runtimeOf: (runtimeId) => runtimes.seats.get(runtimeId)?.runtime`（仅含本地 OAR 席位）。
- [本机调度](../apps/host/src/schedules/local.ts)在 `#prompt()` 中直接调用 OAR `runScheduledPrompt`，完全绕过了 Host `Sessions`/Blood 执行通道，导致无 OAR 席位的 Blood `acp` 运行时必然返回 `Runtime 'acp' is not available`。
- [计划定义](../apps/host/src/schedules/definition.ts)校验 `runtimeId` 时仅检查 `isAgentRuntime(runtime)`，未放行主机 `localDaemon.supportsBloodRuntime(runtime)` 声明的 Blood 运行时。
- [SessionContexts.oneshot](../apps/host/src/sessions/contexts.ts) 在释放阶段仅清理旧 TS `live` 句柄而未释放 Blood 托管会话，且 [HostResources](../apps/host/src/host-resources.ts) 在 `localDaemon.detach()` 前未等待定时任务完成中止与会话释放。

## 修复

- 在 [blood-runner.ts](../apps/host/src/schedules/blood-runner.ts) 中新增 Blood 定时执行路径：当本机运行在 Blood Broker 且 `localDaemon.bloodLaunchFor` 接管该运行时时，通过 `Sessions.oneshot` 走真实的 `Sessions`/Blood 执行链路，遵守单写原则（T12 仅提交提示词与 `runId` 并消费显式完成回执，不直接改写任何会话表、不访问 OAR）。
- 在 [contexts.ts](../apps/host/src/sessions/contexts.ts) 中为 `oneshot` 增加 `canStart`（在 `startSession` 之后、`prompt` 之前复核删除/改目标/暂停）与 `onRelease`，并在 `release` / `releaseAfterTurn` 中释放 Blood 托管会话；在 [index.ts](../apps/host/src/schedules/index.ts)、[local.ts](../apps/host/src/schedules/local.ts) 与 [host-resources.ts](../apps/host/src/host-resources.ts) 中补齐删除与改目标撤销、非粘性 `dispose`、超时期间延后工作树清理，以及 `localDaemon.detach()` 前 `schedules.drain()`。
- 在 [definition.ts](../apps/host/src/schedules/definition.ts) 与 [product.ts](../apps/host/src/product.ts) 接入 `sessions` / `localDaemon`，保留非 Blood 计划的既有 OAR 行为及 ADR-0013 离线守卫。
- 新增撤回即失败的端到端回归 [blood-schedules-t12.test.ts](../apps/host/test/blood-schedules-t12.test.ts)，覆盖 OAR 缺席/投毒且禁用旧 `Sessions.open` 下的单次提交投递、工作树清理、无头交互审批即时中止、重启/错过窗口不重复触发、ADR-0013 `machine_offline` 拒绝、以及 `startSession` 中途删除/改目标/`stop()`/超时与 `host.stop()` 中途排空零遗留进程。

## 记住什么

- Blood 切换必须覆盖所有无头会话入口（含 `HostSchedules` 与 `Sessions.oneshot` 的释放路径），不得直接依赖 OAR 席位或假设只有旧 TS `live` 句柄需要清理。
- 任何异步 `startSession` 之后都必须在发送提示词前重新校验执行资格，并在 `localDaemon.detach()` 之前排空所有本地定时会话的 `abort`/`dispose` 与工作树清理。
