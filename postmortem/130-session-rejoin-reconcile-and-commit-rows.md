# 130: 会话重接在 `reconcile` 期间忽略身份变更，且提交失败会污染本轮已提交行

2026-12-29 · PR #458

## 发生了什么

远端或本机代理重接会话时，如果会话在等待原生用量对账（`reconcile`）期间已被新连接替换掉 `native_id`，旧的重接流程仍会带着过期的 `native_id` 返回成功结果（[复盘 083](083-stale-ssh-session-replay.md) 同类异步窗口）。此外，当 `SessionStore.append` 的 SQLite 事务中途失败并回滚时，虽然数据库与 `SessionRecord` 均未推进，但 `Live.#commit` 已提前把未提交的消息行写入 `turn.rows`，导致 `RunOutcome.rows` 向上游暴露未落库的幽灵消息。

## 根因

- [resumeStream](../apps/host/src/sessions/rejoin.ts) 在 `await remote.resume(...)` 之后检查了 `policy.closing() || policy.records.get(record.id)?.nativeId !== record.nativeId`，但在随后的 `await policy.reconcile(taken.session)` 返回后仅复查了 `policy.closing()`，漏掉了 `nativeId` 归属复核。
- [Live.#commit](../apps/host/src/sessions/live.ts) 在调用 `this.#onCommit(...)` 落库之前先执行了 `turn.rows.push(...rows)`；一旦 SQLite 事务抛出异常回滚，内存中该轮累计的 `turn.rows` 已被不可逆地污染。

## 修复

- 在 [rejoin.ts](../apps/host/src/sessions/rejoin.ts) 的 `await policy.reconcile(taken.session)` 之后同步补上 `policy.records.get(record.id)?.nativeId !== record.nativeId` 归属检查，归属变化时直接返回 `{ gone: true, why: "the owner of the session changed" }`。
- 在 [live.ts](../apps/host/src/sessions/live.ts) 将 `turn.rows.push(...rows)` 移到 `this.#onCommit(...)` 成功返回之后，确保数据库事务失败时内存中的本轮已提交行与持久化游标一起保持原状。
- 新增无头回归测试 [session-resilience.test.ts](../apps/host/test/session-resilience.test.ts) 覆盖 SQLite 事务回滚与跨 `await reconcile` 的 `native_id` 替换场景；撤回对应两处修复时两条测试均稳定失败。

## 记住什么

- 同一函数内每一次 `await` 之后都可能发生会话替换或宿主机关闭，跨异步边界必须完整复核资源身份（而不只检查关闭标志）。
- 任何代表「已提交结果」的内存累加器（如 `turn.rows`、持久化游标）只能在存储事务成功返回之后推进，绝不在提交前乐观写入。
