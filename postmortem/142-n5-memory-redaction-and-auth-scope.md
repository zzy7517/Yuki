# 142: 原生 Blood 记忆引擎入库未脱敏、漏查任务单独归档且全局 Leader 与蜂群授权范围漂移

2026-12-29 · Wave 2/3 审查（`blood-w2-memory` / `68482472`）

## 发生了什么

在 `native/server/memory_engine.blood` 中同步 `session_entry` 时，包含 `password=fixture_value` 等密钥正文的记录被原样写入 `memory_events`、双 FTS5 索引与 L1 `memory_session_index`。另外，任务单独归档（`task.archived_at` 非空但所属项目未归档）后，其执行会话在 `memory_sessions` 中仍保持可见；同时 `mem_resolve_scope` 先无条件拒绝 `scope = 'free'` 导致 `agent_home` 下的全局 Leader 入口（持久 `scope` 本就是 `'free'`）无法命中 `"personal"`，且宿主查询未读取 `conversation.swarm_id` 与 `conversation.workspace_task_id`。

## 根因

1. `append_memory_event` 与 `mem_set_hot_cache` 直接落盘原始正文，未按 [ADR-0010](../docs/adr/0010-memory-log-plugin.md) 与 `apps/host/src/redact.ts` 在写入 L2/FTS5/L1/L0 前执行密钥脱敏与超长截断。
2. `load_host_conversations` 只联查 `conversation` 与 `project`，未按 `apps/host/src/memory/log-source.ts` 动态左联 `task.archived_at` 并选择 `conversation.swarm_id` / `conversation.workspace_task_id`，导致单独归档的任务执行会话未被隐藏，蜂群工作者与任务临时会话缺少数据库级字段支撑。
3. `mem_resolve_scope` 把 `conv_scope == "free"` 拦截放在 `global_leader_conv_id` 判定之前，与 `apps/host/src/conversations/scope.ts`（`describeConversation`）中“全局 Leader 门户运行在 `agent_home` 且 `scope = 'free'`”的规则相矛盾。

## 修复

- 在 `native/server/memory_engine.blood` 新增纯线性扫描的 `mem_redact_secrets`（覆盖 PEM 私钥、URL 凭据、AWS/Slack/API/GitHub/Bearer 令牌及引号/行内中英文密钥键值对，并归一化 CRLF），在 `append_memory_event`（写入 `memory_events`、双 FTS5 及 L1 之前，含 `16_000` 字符截断与 `redacted` 标记）和 `mem_set_hot_cache` 统一强制执行。
- `load_host_conversations` 通过 `PRAGMA table_info` 兼容完整迁移库与老库，动态联查 `task.archived_at`、`conversation.swarm_id` 与 `conversation.workspace_task_id`；任一任务单独归档即通过 `hide_memory_session` 隐藏执行会话。
- 重排 `mem_resolve_scope` 严格对齐 `describeConversation`：`archived/deleted/task_archived/swarm_id` 与非法显式范围立即失败关闭；`task_id` 归当前项目；`workspace_task_id` 永不入库；`global_leader_conv_id` 在 `scope = 'free'` 下正确解析为 `"personal"`；其余 `free` 会话仍依[复盘 093](093-memory-log-conversation-scope.md) 排除。
- 在 `native/server/memory_engine_tests.blood` 固化 `spec-review redact`、`spec-review archived` 以及 L2/FTS5/L1/L0 脱敏、全局 Leader `free` 门户、`swarm_id`、`workspace_task_id` 与任务归档/解归档回归测试。

## 记住什么

1. 持久化日志与全文索引的脱敏必须放在唯一写入口（`append_memory_event` / `mem_set_hot_cache`），任何回放或同步路径都不得绕过。
2. 迁移宿主授权策略时，逐条核对单一事实来源 `describeConversation` 与 `MemoryLogSource` 的每一列（`task.archived_at`、`swarm_id`、`workspace_task_id`、`scope`），防止局部守卫误伤合法入口（如 `scope = 'free'` 的全局 Leader）。
