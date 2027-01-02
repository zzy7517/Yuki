# 265: 独立 Blood 主机在 MCP/插件链路、SQL 漂移、软链与分块解析、ACP 协议及热路径上存在多处静默失效与卡顿

2027-01-02 · 本地排查

## 发生了什么

对独立 Blood 主机（`native/server/`）与内建 Bitget 行情插件（`yuki.market-watch`）做端到端审查与压测后，集中暴露出六类问题：浏览器/协作/收件箱/MCP 与插件隔离工作进程在多条路径上退化为占位、断联或代理穿透失效；7 处原生 SQL 查询因列名或绑定序号漂移被 `try` 静默吞掉；`places_is_exec_file` 沿用会拒绝软链接的 `stat` 判断导致 48 处调用在 Homebrew/Nix/mise 环境下失灵，且多处重复实现的 HTTP chunked 解码存在 `u64` 乘法/移位溢出；ACP/Broker/远端会话在环境变量、系统提示词、用量记账与断线重连上偏离既有契约；同时存在 `redact_url_creds` O(N²) 阻塞主线程 14.35 秒、ACP 管道每 10ms 仅读 8 KiB、同步登录 shell + 无条件 `PRAGMA quick_check` 拖慢热启动至 811–959ms、列表投影 N+1 查询与 TSX 分块重复编译等严重性能退化。

## 根因

1. **MCP/浏览器/协作/插件与鉴权边界未闭环**：[host_mcp_server.blood](../native/server/host_mcp_server.blood) 的 `host_mcp_default_execute` 在未命中工具时返回伪造回显而非 fail-closed，[host_api_mcp_wire.blood](../native/server/host_api_mcp_wire.blood) 漏接 22 个 `browser_*` 工具与 `answering_request_id` 收口，[host_broker_client.blood](../native/server/host_broker_client.blood) 在 `session.start` 返回前未服务 `mcp.write` 导致 15 秒预载死锁；[host_boot.blood](../native/server/host_boot.blood) 未清除并统一清洗 `YUKI_SUPERVISOR*` 环境变量；[host_boot_ws.blood](../native/server/host_boot_ws.blood) 与 [host_tx.blood](../native/server/host_tx.blood) 在独立 `--data-dir` 桥接鉴权、设备撤销关闭码竞态（`4408` 抢在 `4401` 前）与 `plugins`/`relay.devbox` 作用域判定上失配；内建 Bitget 插件（`yuki.market-watch`）因 [blood-host-launcher.ts](../apps/host/src/blood-host-launcher.ts) 与 [extensions_serve.blood](../native/server/extensions_serve.blood) 丢弃代理变量与 `--import` 预载、把瞬时 `EINTR`/超时升级为整进程崩溃停用、同步阻塞 WS 心跳且 `ops` 帧晚于 `reply` 发送而频繁失效。
2. **静态 SQL 模式漂移被 `try` 静默吞没**：7 处静态查询（`skill.path`、`task_worktree`、`task_question.answered_at`、`ssh_connection.machine_id`、`conversation.directory_id`、`project.style_prompt` 以及 `da_lookup_subscription_usage` 绑定越界 `SQLITE_RANGE`）在运行时直接报 SQLite 错误，但外层 `try ... is .Ok(...)` 静默回退为空值，导致工作区机器归属、回复风格与额度查询静默失效。
3. **Blood 0.0.28 软链 `stat`（PM 249）、UTF-8 边界切片与重复 chunked 解码器**：`places_is_exec_file` 与多处内联检查直接按 `stat` 判定普通文件，未先解析软链接目标；8 份重复 HTTP chunked 解码器中有 5 份未防十六进制长度 `u64` 溢出；[domain_workspace_pr.blood](../native/server/domain_workspace_pr.blood) 等多处按字节下标切片截断多字节 UTF-8。
4. **ACP/Broker/会话协议与环境契约漂移**：非隔离会话误剥离同厂商凭据、远端打开漏传 `appendSystemPrompt`/`outputSchema` 与 `Gone` 重开重试、[domain_conversations.blood](../native/server/domain_conversations.blood) 输出非法 `modelOverride: null`、Lody 丢弃 `.Metered`/`.Signal`、父子会话 `source_seq` 冲突，以及离线远端 `schedules.update` 在非迁移编辑时绕过 fail-closed 守卫。
5. **热路径算法退化与单线程事件循环阻塞**：[memory_engine_query.blood](../native/server/memory_engine_query.blood) 的 `redact_url_creds` 逐字符扫描 `://` 呈 O(N²)；[host_boot.blood](../native/server/host_boot.blood) 在 `--ready-file` 前同步跑 `login_env`（约 794ms）且每次热重启无条件执行 O(DB) `PRAGMA quick_check`；事件循环在活跃探针/空闲会话上 `Poll.wait` 节拍失配（空闲 179 次/秒，或漏含 `model_probes`/`quota_probes`/`magpie_probes` 导致 `agents.runtimes` 慢等 7 秒）；列表投影（`conversations`/`tasks`/`inbox`）含大量关联子查询与读路径写库；[host_api_mcp_wire.blood](../native/server/host_api_mcp_wire.blood) 与 `Fold` 逐 delta 复制拼接呈 O(N²)；[domain_artifacts_p1.blood](../native/server/domain_artifacts_p1.blood) 每次分块读取新建一次性 `ArtScriptCache` 导致 512 KiB TSX 重复编译。

## 修复

- **全链路闭环与安全边界**：在 [host_api_mcp_wire.blood](../native/server/host_api_mcp_wire.blood)、[host_mcp_server.blood](../native/server/host_mcp_server.blood)、[host_broker_client.blood](../native/server/host_broker_client.blood)、[host_api_turns.blood](../native/server/host_api_turns.blood)、[host_boot_ws.blood](../native/server/host_boot_ws.blood)、[host_boot_timers.blood](../native/server/host_boot_timers.blood) 与 [host_tx.blood](../native/server/host_tx.blood) 补齐 `browser_*`/协作应答/收件箱/定时与交付钩子、`host_mcp_default_execute` fail-closed、`session.start` 并发服务 `mcp.write`、独立 `--data-dir` 非管理员 `X-Yuki-Caller-Scopes` 与 `1001 device_revoked -> 4401` 映射、`plugins`/`relay.devbox` 作用域守卫；为 Bitget 插件（`yuki.market-watch`）打通代理透传、`NODE_USE_ENV_PROXY=1`、非致命 `EINTR`/超时容错、崩溃自动恢复、非阻塞 RPC、`ops` 先于 `reply` 刷新及回退 `builtin_root` 解析。
- **消除全部 7 处 SQL 漂移**：修复所有 7 处列名/表名与参数绑定错误，并用 85 份真实迁移对全部 1,871 条非测试静态 SQL 完成 `sqlite3_prepare_v2` 静态校验（0 失败）与 `host_sql_*` 占位符计数审计（0 失配）。
- **收拢单一权威基础原语**：在 [host_util.blood](../native/server/host_util.blood) 统一软链解析 `host_is_exec_file`/`host_find_in_path`、4 个 UTF-8/UTF-16 边界原语、零分配范围比较/写入及 `host_is_supervisor_env_key`/`host_sanitized_child_env`；在 [host_sql.blood](../native/server/host_sql.blood) 统一 `host_escape_like_literal`；在 [host_wire.blood](../native/server/host_wire.blood) 统一防溢出 RFC 9112 chunked 解码器并删除全部 7 份重复实现。
- **热路径实测优化**：`redact_url_creds` 改写为 O(N) `find_from("://")`（200 KiB 由 14.35s 降至 <1ms）；[host_boot.blood](../native/server/host_boot.blood) 改为 `--ready-file` 后异步可取消 `fork` 采集 `login_env`（单次 `Env.Overlay` 生效），配合 [host_db_migrations.blood](../native/server/host_db_migrations.blood) 干净交接跳过 `quick_check` 与 [sqlite.blood](../native/server/sqlite.blood) PRAGMA 调优，热启动由 811–959ms 降至 16–17ms；事件循环按活跃流/活跃探针/空闲会话/定时器精准计算 `Poll.wait` 并移除主循环 `Clock.sleep`；批量化 `conversations`/`tasks`/`inbox` 投影并将 `ArtScriptCache` 持久化到 `HostSubsystemsState`、消除 `Fold`/delta 热点 O(N²) 拷贝。
- **回归守卫**：全量 799/799 Blood 原生测试、`packages/native` 与 `packages/browser-engine` 单测、以及全部 30/30 个 `blood-*.test.ts` Vitest E2E 套件（含 200 KiB `redact_url_creds`、chunked 溢出、软链可执行文件、分离 `--data-dir` 桥接与远端 Claude Turn-2 恢复回归）全部通过。

## 记住什么

- **不要让 `try` 静默掩盖 SQL 模式漂移**：任何对核心表的新增或改写查询都必须对照全部迁移执行真实 `sqlite3_prepare_v2` 校验，并避免在只读投影路径中混入写库维护或吞掉 SQL 错误。
- **跨模块基础能力只在单一底层修复，不在单个域打补丁**：可执行文件软链判定（`host_is_exec_file`）、UTF-8/UTF-16 边界切片（`host_utf8_*`）、环境变量清洗（`host_sanitized_child_env`）和 HTTP chunked 解析（`host_wire_*`）必须收口到共享底层，防止同根缺陷在 7–48 处副本中反复复发。
- **单线程 `Poller` 上所有 I/O、异步探针与插件 RPC 必须显式纳入唤醒条件且保持 O(N)**：新增任何后台探针队列或子进程管道时，同步检查 `poll_wait_ns` 快速唤醒分支与非阻塞排空上限；面向大文本/高频 delta 的扫描与拼接禁止按字符回退重扫或整串重分配。
