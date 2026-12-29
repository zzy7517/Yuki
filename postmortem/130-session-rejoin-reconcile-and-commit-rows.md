# 130: 会话重接在 `reconcile` 期间忽略身份变更，且提交失败会丢弃待提交数据并推进持久化游标

2026-12-29 · PR #458

## 发生了什么

1. **提交失败丢失数据并跳过游标（P1）**：当 `SessionStore.append` 的 SQLite 事务在回合中途（如 seq 11–14）抛出异常回滚时，`Live.#commit` 已经提前消费了 `Fold` 的待提交消息与用量增量并把未提交行写入了 `turn.rows`。待数据库恢复、回合结束（seq 15）触发最终提交时，空批次会把持久化 `remote_seq`（如 `10 → 15`）与 `charged_usage` 推进到未落库消息之后，导致重启重接永久跳过 seq 11–14 的消息、工具结果与用量记录。
2. **重接跨越 `reconcile` 漏查归属（复盘 083 同类窗口）**：远端或本机代理重接会话时，如果会话在等待 `reconcile` 期间已被新连接替换 `native_id`，旧重接仍会带着过期的 `native_id` 返回成功结果。

## 根因

- [Live.#commit](../apps/host/src/sessions/live.ts) 在调用 `this.#onCommit(...)` 落库之前就调用 `turn.fold.take()`、`turn.fold.takeRequests()` 并执行 `turn.rows.push(...rows)`；事务失败回滚后，待提交数据在内存中被丢弃，后续 `Live.#finish` 又无条件推进 `remote_seq` 与 `this.#charged`。
- [Live.prompt](../apps/host/src/sessions/live.ts) 在新回合前会尝试刷盘 `prePromptSeq`，未阻断前序回合最终提交失败后跳过未落库游标的路径。
- [resumeStream](../apps/host/src/sessions/rejoin.ts) 在 `await policy.reconcile(taken.session)` 之后仅复查了 `policy.closing()`，漏掉了 `policy.records.get(record.id)?.nativeId !== record.nativeId` 归属校验。

## 修复

- 在 [Fold](../apps/host/src/sessions/fold.ts) 新增 `peekRows()`、`peekRequests()` 与 `commitPending(rowCount, requestCount)`；[Live.#commit](../apps/host/src/sessions/live.ts) 改为先只读窥视并执行 `this.#onCommit(...)`，仅在 SQLite 事务成功返回后才消费 `Fold` 缓冲区并写入 `turn.rows`。
- 在 [Live.#finish](../apps/host/src/sessions/live.ts) 捕获最终提交异常：若提交仍失败，保持 `this.#charged` 与持久化 `remote_seq`/`charged_usage` 冻结在最后一次已提交位置，并标记 `#uncommittedTurn` 禁止后续 `prePromptSeq` 越过未落库事件。
- 在 [rejoin.ts](../apps/host/src/sessions/rejoin.ts) 的 `await policy.reconcile(taken.session)` 后补齐 `nativeId` 归属复核。
- 在 [session-resilience.test.ts](../apps/host/test/session-resilience.test.ts) 新增两条真 SQLite 回归用例（中途失败后 DB 恢复原子补齐提交；持续失败至回合结束冻结 `remote_seq`/`charged_usage` 并在重启重接时无损补回 seq 11–15 且不重复计费）以及跨 `reconcile` 的 #083 归属回归测试。

## 记住什么

- 任何「取出即清空」的缓冲区（`take()` / `takeRequests()`）都不能在持久化事务提交前消费，必须改为「先窥视、提交成功后再确认清空（peek-then-ack）」。
- 持久化游标（`remote_seq`）与计费基线（`charged_usage`）只能随着对应消息与账目在同一个成功事务里推进；一旦提交失败，宁可冻结游标交给重放兜底，也绝不能越过未落库事件。
- 同一函数内每一次 `await` 之后都必须完整复核资源身份，不能只检查关闭标志。
