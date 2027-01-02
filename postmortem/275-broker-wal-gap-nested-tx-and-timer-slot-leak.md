# 275: Broker 丢失 WAL 分段静默跳帧或挂死、删除会话嵌套事务卡住派发且定时器槽位单调泄漏

2027-01-02 · 本地排查

## 发生了什么

独立 Blood 主机在会话持久层与调度层暴露四处严重可靠性缺陷：第一，Broker 磁盘 WAL 分段缺失或损坏时，重放静默跳过丢失记录或令订阅客户端与延迟回执永久挂死，且 `session.records` 返回不完整的 `.Ok`；第二，删除活跃对话时 `execution_dispatch` 永久卡在 `delivered` 态，删除草稿的三次 `DELETE` 也非原子；第三，系统资源采样遇到异常数值（`available > total`、零核/零内存、乘法溢出或 `NaN`/`±Inf`）会触发算术崩溃或输出非法值，且 `generations.json` 写盘非原子、中继私钥未擦除；第四，线协议节流器的 `TimerHeap.pos` 随连接/订阅进出单调增长泄漏内存。

## 根因

1. [broker_ring.blood](../native/server/broker_ring.blood) 的 `broker_load_segment` 将 I/O 错误与非法 UTF-8 吞成空 `Vec`，`BrokerRing.next` 从磁盘段静默回退到内存热环，[broker_rpc.blood](../native/server/broker_rpc.blood) 的 `broker_pump_client` 把 `.None` 当成 `continue`；`BrokerRing.all` 也未 fail-closed。
2. [domain_conversations_p1.blood](../native/server/domain_conversations_p1.blood) 的 `domain_conv_handle_remove` 在尚未提交的 `BEGIN IMMEDIATE` 事务内调用 `host_api_stop_conversation_turn`，后者内部再开 `db.with_transaction()` 触发 SQLite 嵌套事务报错并被吞掉，同时持写锁等待子进程退出；`domain_conv_handle_discard_draft` 未使用事务。
3. [broker_resources.blood](../native/server/broker_resources.blood) 缺少 `available <= total`、零除与 `.is_finite()`/上界钳位守卫；[host_broker_client.blood](../native/server/host_broker_client.blood) 用 `.tmp.<pid>` 写 `generations.json`；[domain_relay_devbox.blood](../native/server/domain_relay_devbox.blood) 与 [host_relay.blood](../native/server/host_relay.blood) 加载中继身份后未擦除私钥。
4. [wire_state.blood](../native/server/wire_state.blood) 的 `next_timer_slot` 每次分配递增槽号，退订或断连后从未回收，导致 `TimerHeap.pos` 无限膨胀。

## 修复

- 在 [broker_ring.blood](../native/server/broker_ring.blood)、[broker_rpc.blood](../native/server/broker_rpc.blood) 与 [broker_rpc_dispatch.blood](../native/server/broker_rpc_dispatch.blood) 让 `broker_load_segment`/`BrokerRing.all` 返回 `Result`，缺失/损坏磁盘段一律 fail-closed，经统一 `broker_emit_session_gap` 向客户端发出 `session.gap` 或 `BROKER_ERR_GAP` 并使延迟回执失败。
- 在 [domain_conversations_p1.blood](../native/server/domain_conversations_p1.blood) 与 [domain_conversations_send.blood](../native/server/domain_conversations_send.blood) 改为先 `COMMIT` 再优雅停止活跃轮次，并将 `discardDraft` 的三次删除收入单个 `db.with_transaction()`。
- 在 [broker_resources.blood](../native/server/broker_resources.blood) 补齐算术与 `.is_finite()` 守卫，在 [host_broker_client.blood](../native/server/host_broker_client.blood) 改用 `Fs.write_atomic`，在 [domain_relay_devbox.blood](../native/server/domain_relay_devbox.blood)/[host_relay.blood](../native/server/host_relay.blood) 返回仅含公钥的 `DrelayPublicIdentity` 并 `defer wipe()`；在 [wire_state.blood](../native/server/wire_state.blood) 引入 `free_timer_slots` 回收槽位。
- 在 [broker_tests.blood](../native/server/broker_tests.blood)、[domain_conversations_tests.blood](../native/server/domain_conversations_tests.blood) 与 [host_base_tests.blood](../native/server/host_base_tests.blood) 补齐回归用例。

## 记住什么

- SQLite 事务内禁止调用会再开事务或阻塞等待子进程的跨模块函数；先在事务中收集待停止 ID，严格在 `COMMIT` 之后执行外部副作用。
- WAL 缺失或损坏永远表示序列缺口（fail-closed 通知 `session.gap`），绝不能回退到内存热段静默跳过历史记录。
- 面向长驻服务的内部索引槽位（如 `TimerHeap`）必须具备回收机制，外部/系统指标转换必须做零值、溢出与 `.is_finite()` 守卫，私钥内存必须随作用域 `defer wipe()`。
