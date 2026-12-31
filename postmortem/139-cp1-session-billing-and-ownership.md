# 139 CP1 生产会话切换中的丢账、跨连接接管、审批默认放行与启动竞态

2026-12-29 · Wave 2 CP1 集成审查（基线 `2b3ea252`）

## 发生了什么

1. **生产入口未接通**：正式 `startHost()`（`apps/host/src/host.ts`）未向 `Sessions` 注入 `bloodLaunch`，且 `SessionTurns.run` 仅拦截纯字符串输入，跳过 `Conversations` / `Tasks` 的延迟输入函数（`prepare(live)`）。
2. **回滚后第二轮丢账并挂死首轮等待者**：第一轮外部工具已落盘但终批 SQLite 回滚（`commitAck(ok: false)`）后，数据库恢复再发第二轮会直接调用 `eng.begin_turn` 覆盖上一轮未确认的 `Fold`，丢失首轮 3 行记录与 500/100 token 账单，首轮等待者永不结束。
3. **跨连接接管后旧连接仍能取消，且启动期停止不生效**：第二连接 `session.attach` 接管后，旧连接调用 `abort` 仍被放行并清空待审批，新连接也未在重连时恢复 `pendingApprovals`；`Sessions.run` 在异步 `startSession` 期间被 `stop` 且 `go=false` 时未在启动返回后复核，继续完成并计费。
4. **审批存在默认放行风险**：`broker_rpc.blood` 在缺省 `turnId` 时借用 `active_turn_id`，对缺少显式 `decision` 的 `answered` 载荷默认解释为 `allow_once`。
5. **并发被拒的 prompt 污染原任务归属**：`BloodSessionClient.prompt` 在调用 `control` 前覆写会话级 `#taskRuns`，第二个请求被拒 `-32007` 后将第一轮的 `task_run_id` 改成了 `NULL`。

## 根因

- 正式 Host 装配未复用 `LocalDaemon` 的 Blood 驱动配置；`SessionTurns.run` 将函数输入直接交给旧 `Live` 路径。
- Blood Broker 仅以 `session.running || eng.phase == .Running` 拦截新 `prompt`，忽略已结束但仍持有未确认批次的 `SessionEngine`；`session.control` 缺少 `client.conn_gen == eng.identity.conn_gen` 校验，审批入口对缺省字段做宽松兜底。
- Host 侧把 `taskRunId` 存在可变的会话级 `Map` 中而非绑定到已分配的不可变轮次，且 `runTurn` 缺少异步 `startSession` 返回后的 `go`/stop 复核。

## 修复

- 在 `LocalDaemon` 暴露生产 `bloodLaunchFor` / `supportsBloodRuntime` 并在 `apps/host/src/host.ts` 直接接入 `Sessions`；`SessionTurns.run`、`ReplyRuns` 与 `SessionControls.answerQuestion` 统一支持延迟输入函数与 Blood 审批回路，并用正式 `startHost()` 测试（[blood-cp1-formal-host.test.ts](../apps/host/test/blood-cp1-formal-host.test.ts)）在禁用旧 `Live`/`Fold`/`append`/`open` 的条件下验证聊天、任务、审批、拒绝、取消与重启重连。
- `native/server/broker_rpc.blood` 对所有真实驱动控制请求强制核对 `client.conn_gen == owner_gen`，`session.attach` 释放旧连接在途批次并返回 `pendingApprovals`；存在未确认批次时拒绝新 `prompt`（`-32007`）并立即重发恢复批次；审批强制校验显式 `(requestId, turnId, decision)`，零借用、零默认放行。
- `apps/host/src/sessions/blood-engine.ts` 改为按 `(sessionId, turnId)` 不可变存储 `taskRunId`，在检测到前批回滚时先冲刷并提交前批再发下一轮，并在 `startSession` 与延迟输入返回后立即复核 `go`/stop；同时区分干净检出与强制原生构建（`YUKI_REQUIRE_BLOOD_BIN=1` / `YUKI_TEST_SERVER_BIN`）。
- 回归覆盖：[blood-cp1-e2e.test.ts](../apps/host/test/blood-cp1-e2e.test.ts)（Test 5–7）与 [blood-cp1-formal-host.test.ts](../apps/host/test/blood-cp1-formal-host.test.ts)。

## 记住什么

- 生产切换必须经由正式 `Host` 与真实用户入口验收，绝不用测试夹具替代正式装配。
- 会话引擎未拿到 `commitAck(ok: true)` 前，上一轮账本与行记录不得被新轮次覆盖；任何控制操作都必须核对当前连接代次与明确轮次归属；审批永远 fail-closed。
