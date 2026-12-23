# SQLite 原始日志记忆插件增强设计（参考 Obelisk 检索思路）

- 日期：2026-12-23
- 关联：[ADR-0010 以宿主插件方式落地 SQLite 原始日志与三层记忆](../adr/0010-memory-log-plugin.md) · [长期记忆](../subsystems/memory.md)
- 协议与合规声明：本设计仅借鉴开源社区显式检索与无损归档思路（Clean-room 独立实现），不引入任何外部 `AGPL-3.0` 代码或依赖，全部实现归属本项目 `Apache-2.0` 许可。

## 1. 背景与目标

Yuki 已通过内置宿主插件 `yuki.memory-log`（`memory-log.db`）落地三层本地记忆（L2 原始事件日志 + `unicode61`/`trigram` 双 FTS5、L1 会话目录与主题指针、L0 热缓存）及范围硬隔离的 MCP 工具集。结合对显式上下文检索实践的调研，本轮针对日常编码排障与检索准确性补齐四项高性价比能力：

1. **防当前会话自引用与锚点窗口读取**：
   - 在检索与列表结果中显式标注 `isCurrentSession: true`，避免模型将当前活跃对话误判为独立历史依据；
   - `memory_read` 支持以命中序号 `around_seq` 为中心展开前后窗口（`before`/`after`），减少模型手工推算 `from_seq..to_seq` 的往返。
2. **引擎级单语句 SQL 校验与自检探针加固**：
   - `memory_query` 保留 `readOnly: true` + `enableDefensive(true)` + 动态 `TEMP VIEW` + `setAuthorizer` 白名单硬隔离；
   - 以 Node 24 `StatementSync.sourceSQL` 取代纯手写词法扫描判断多语句，消除字符串字面量/注释中含分号导致的误拒与边界漏洞；
   - 强化 `selfTest()`，通过 `SAVEPOINT` 探针同时验证双 FTS5 增改删、只读授权边界、单语句校验与压缩编解码可用性。
3. **编码排障结构化视角（文件修改史与失败工具聚合）**：
   - 同步 `session_entry` 与 `task_activity` 时提取并索引 `file_path`（工具操作路径）与 `is_error`（失败工具输出 / `run_failed` 任务活动）；
   - 在 `v_events` 只读视图暴露这两列，并新增范围隔离的 MCP 工具 `memory_file_history` 与 `memory_failures`。
4. **超 16KB 截断事件的脱敏无损压缩归档**：
   - 保持热表 `events` 与双 FTS5 仍按 16,000 字符截断以维持轻量检索性能；
   - 对超过 16,000 字符的事件，在**先完成密钥脱敏**后，将完整正文（单条上限 512,000 字符）经 `node:zlib`（`deflate`）压缩存入独立 `event_blobs` 表；
   - 扩展 `memory_read` 支持按 `event_id` + `offset`/`limit` 分片读取完整脱敏原文，彻底保留长堆栈与构建日志证据。

## 2. 非目标与硬约束

- 不改变既有 `mastra`、`everos` 路径；既有客户端 Wire 契约（`MemorySearchHit`、`MemoryCacheEntry`、`readMemory` 等）保持完全向后兼容，仅以能力门控方式新增一条只读操作 `conversations.readMemoryEvents`（旧主机自动隐藏入口）。
- 不引入任何外部数据库、原生 C++ 插件、Embedding 或强制 LLM 依赖。
- 严格维护 Yuki 主机侧作用域硬隔离（`personal` vs `project-<id>`，已归档/删除的会话、任务与项目不可见）：
  - 新增工具与 `memory_read(event_id)` 必须复用每次调用实时解析的 `SessionMemoryScope`；
  - `event_blobs` 不加入 `memory_query` 允许视图白名单，禁止绕过作用域直接读取原始 BLOB。
- 脱敏先行：`event_blobs` 永远只存 `redactSecrets` 脱敏后的文本，绝不落盘原始密钥。
- 兼容既有 `memory-log.db`：通过幂等 `PRAGMA table_info` + `ALTER TABLE` 与 `CREATE TABLE IF NOT EXISTS` 原地平滑升级。

## 3. 数据模型与存储变更

目标文件：`apps/host/src/plugins/memory-log/store.ts`、`apps/host/src/plugins/memory-log/redact.ts`。

### 3.1 `events` 表增量列与索引

在现有 `events` 表基础上新增三列（旧库启动时幂等 `ALTER TABLE` 补齐）：

| 列名            | 类型与默认值                 | 含义                                                    |
| --------------- | ---------------------------- | ------------------------------------------------------- |
| `file_path`     | `TEXT`（可空）               | 从工具调用参数解析并规范化后的路径（`\` 统一转为 `/`）  |
| `is_error`      | `INTEGER NOT NULL DEFAULT 0` | 工具执行报错或 `task_activity` 为 `run_failed` 时置 `1` |
| `has_full_text` | `INTEGER NOT NULL DEFAULT 0` | 是否在 `event_blobs` 存在脱敏完整压缩原文               |

配套部分索引（仅索引有值/报错行，几乎零额外开销）：

- `events_file_path ON events (file_path) WHERE file_path IS NOT NULL`
- `events_is_error ON events (is_error, ts DESC) WHERE is_error = 1`

### 3.2 `event_blobs` 无损压缩归档表

```sql
CREATE TABLE IF NOT EXISTS event_blobs (
  event_id INTEGER PRIMARY KEY REFERENCES events (id) ON DELETE CASCADE,
  codec TEXT NOT NULL,
  char_length INTEGER NOT NULL,
  payload BLOB NOT NULL
);
```

- 写入策略：`redactEventText(raw)` 先调用 `redactSecrets(raw, { normalizeLineEndings: true })`。若脱敏后长度 `<= 16_000`，仅写 `events.content`，不写 `event_blobs`；若超过 `16_000`，`events.content` 保留 16,000 字符截断文本 + `[truncated N chars]` 尾注，同时将脱敏后全文（上限 `512_000` 字符，超出时附加 `[blob capped: omitted M chars]`）以 `deflateSync` 压缩后在同一 `SAVEPOINT` 内写入 `event_blobs` 并置 `has_full_text = 1`。
- 读取策略：`readEventFull(scopes, eventId, offset, limit)` 通过 `JOIN sessions` 校验 `scope IN (...) AND archived = 0 AND deleted = 0`，有 `event_blobs` 时 `inflateSync` 解压还原，否则回退读取 `events.content`，按 `[offset, offset + limit)` 切片返回（单次上限 `48_000` 字符）。

### 3.3 `v_events` 只读视图扩展

`queryReadOnly` 动态生成的 `TEMP VIEW v_events` 增加 `e.file_path, e.is_error, e.has_full_text` 三列，仍严格受 `s.scope IN (...) AND s.archived = 0 AND s.deleted = 0` 约束。

## 4. 解析与校验细节

### 4.1 `file_path` 与 `is_error` 提取规则

- **`file_path`（仅 `tool_call`）**：
  - 支持对象或 JSON 字符串形态的 `item.arguments`；
  - 按优先级读取常见路径键：`file_path`、`filePath`、`path`、`target_file`、`targetFile`、`filename`、`file`、`notebook_path`；
  - 兼容补丁类工具参数（`patch` / `input` 文本首处 `*** (Update|Add|Delete) File: <path>`）；
  - 规范化：去除首尾空白、统一 `/` 分隔符、折叠重复 `/`（保留前导 `/`）、过滤含换行/NUL 或超 1024 字符的非法值。
- **`is_error`（`tool_result` 与 `task_activity`）**：
  - `tool_result`：优先信任结构化布尔字段（`msg.isError` / `msg.is_error` / `msg.error` 为 `true` 时置 `1`，显式为 `false` 时置 `0`）；仅在运行时未提供显式布尔状态时，按正文开头错误前缀或非零退出码（`Error:`、`Command failed`、`Exit code [1-9]\d*`、`Command/Process exited with code [1-9]\d*`，不跨行误匹配普通代码正文）判定；
  - `task_activity`：`act.kind === "run_failed"` 标记为 `1`。

### 4.2 引擎级单语句 SQL 校验

`queryReadOnly` 在 `reader.prepare(trimmed)` 之后读取 `stmt.sourceSQL`，验证 `trimmed.slice(stmt.sourceSQL.length)` 仅由空白字符与 SQL 注释（`-- ...\n` 或完整闭合的 `/* ... */`）组成；若 `sourceSQL` 缺失、存在未闭合注释或任何第二条语句的词元则直接拒绝（fail-closed）。

## 5. MCP 工具与宿主集成变更

目标文件：`apps/host/src/plugins/memory-log/tools.ts`、`apps/host/src/plugins/memory-log/index.ts`。

1. **当前会话标注（`isCurrentSession`）**：
   - `MemoryLogPlugin.activate` 向 `buildMemoryLogTools` 注入动态 `currentSessionId: () => string | null`（经 `this.conversationSessionId(...)` 解析 `sessionCtx.conversationId`）；
   - `memory_overview`（顶层 `currentSessionId` 及 `sessionIndex`/`topicPointers`）、`memory_sessions_list`、`memory_search`、`memory_read`、`memory_file_history`、`memory_failures` 对匹配当前会话的条目附加 `isCurrentSession: true`（非当前会话省略该键）。
2. **`memory_read` 三模式统一入口**：
   - 区间模式（兼容旧调用）：`session_id` + 可选 `from_seq` / `to_seq` / `max_chars`；
   - 锚点窗口模式（新增）：`session_id` + `around_seq` + 可选 `before`（默认 3，0–50）+ `after`（默认 3，0–50）+ `max_chars`，返回额外 `anchorSeq`；禁止与 `from_seq`/`to_seq` 混用；
   - 完整事件分片模式（新增）：`event_id` + 可选 `offset`（默认 0）+ `limit`（默认 24000，1–48000），禁止与 `session_id`/序号参数混用。
3. **新增只读 MCP 工具**：
   - `memory_file_history`：入参 `{ file_path, limit?, session_id? }`，支持精确路径与归一化后缀匹配（如 `store.ts` 匹配 `apps/host/src/plugins/memory-log/store.ts`），返回授权范围内最新到最旧的工具操作记录；
   - `memory_failures`：入参 `{ limit?, session_id?, tool_name? }`，返回授权范围内最新到最旧的失败工具输出与失败任务活动。
4. **工具提示词（`MEMORY_LOG_TOOL_INSTRUCTIONS`）更新**：
   - 告知模型优先区分 `isCurrentSession: true`（当前对话而非独立历史证据）；
   - 说明 `memory_read(around_seq=...)`、`memory_read(event_id=..., offset=...)`、`memory_file_history` 与 `memory_failures` 的用途。
5. **客户端 L0 证据溯源查看（`conversations.readMemoryEvents`）**：
   - 主机注册只读 Wire 操作 `conversations.readMemoryEvents`（`unordered: true`），入参 `{ conversationId, eventIds (1..5), offset?, limit? }`，严格校验边界并复用 `searchScopesFor(conversationId)` 鉴权后单次调用 `memoryLog.readEventsFull(...)`（底层压缩块缺失或损坏时失败关闭，映射为 `Refusal("memory_unavailable", ...)`）；
   - 客户端 `MemoryPanel` 在主机声明 `conversations.readMemoryEvents` 且 L0 缓存条目携带 `sourceEventIds` 时展示「依据 / Evidence」按钮，单次批量拉取并展开最多前 5 条关联 L2 原文依据（来源会话归档或缺失时显式提示「来源日志不可用」，刷新面板或失效缓存时清空旧依据并拦截过期在途响应），旧主机自动隐藏该入口。

## 6. 验证计划

在 `apps/host/test/memory-log-plugin.test.ts` 新增覆盖以下行为的自动化测试（所有测试均在撤回对应实现后会失败）：

1. **旧库平滑升级**：模拟不含新列和 `event_blobs` 的旧版 `memory-log.db`，打开 `MemoryLogStore` 后自动补齐列、索引与归档表，原有数据无损可读。
2. **脱敏无损压缩归档**：写入 >16KB 且包含密钥的载荷，验证热表 `events.content` 被截断并脱敏、`event_blobs` 压缩保存完整脱敏正文（绝不含原始密钥）、`memory_read(event_id, offset, limit)` 可分页无损读回全部脱敏内容，且跨作用域/已归档会话读取被拒绝。
3. **结构化排障工具**：同步包含文件编辑工具调用（对象/JSON 字符串/`apply_patch`）、成功/失败 `toolResult`、`run_failed` 任务活动的记录，验证 `memory_file_history`（精确与后缀匹配、作用域隔离）、`memory_failures`（含 `tool_name` / `session_id` 过滤与作用域隔离）及 `v_events` 新列可查。
4. **当前会话标记与锚点窗口**：验证 `memory_search` / `memory_sessions_list` / `memory_overview` / `memory_file_history` / `memory_failures` 准确为当前动态会话标 `isCurrentSession: true` 且不误标其他会话；验证 `memory_read(around_seq, before, after)` 正确定位窗口并拒绝与 `from_seq`/`to_seq` 混用。
5. **引擎级单语句 SQL 校验**：验证含 `;` 的字符串字面量与注释（如 `SELECT 'a; b' AS s FROM v_events -- ; comment`）不再被误拒，而真实多语句（`SELECT 1 FROM v_events; SELECT 2`）与未闭合块注释仍被拒绝，同时 `selfTest()` 覆盖探针校验。
6. **提交门**：运行 `pnpm run check`（全量类型检查、`dprint check`、`lint:client`、`pnpm test`、`pnpm test:client`）。
