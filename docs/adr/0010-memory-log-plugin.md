# ADR-0010 以宿主插件方式落地 SQLite 原始日志与三层记忆

- 日期　2026-12-22
- 状态　Accepted
- 相关　[ADR-0008 Leader 记忆与执行配置分离](0008-leader-memory.md) · [长期记忆](../subsystems/memory.md)

## 背景

[ADR-0008](0008-leader-memory.md) 确立了长期偏好归 Leader、项目约定归项目、且记忆与执行配置分离的方向。现有本地（Mastra）与云端（EverOS）后端均采用写入时预压缩（open-loop observation/reflection）加首轮注入模式，且仅处理用户文字，天然会丢弃排查命令、工具输出与任务上下文细节。

受 Hatchery《The bitter lesson for agent memory》与 Orca 插件边界（清单、最小能力声明、显式启停生命周期与可回收注册）启发，主机引入一层轻量宿主插件骨架，并以首个内置宿主插件 `yuki.memory-log` 落地三层记忆机制：

- **L2（Event Log）**：独立 SQLite 数据库（`memory-log.db`，WAL 模式），按游标无损增量同步主机 `message`、`session_entry`（含工具调用与输出）和 `task_activity`，写入前做密钥脱敏，并建立 `unicode61` + `trigram` 双 FTS5 全文索引以兼顾英文代码符号与中文检索。
- **L1（Index）**：基于 L2 自动维护会话目录（`session_index`）与主题指针（`topic_pointers`），所有条目强制携带 `(session_id, start_seq, end_seq)`，只充当可追溯目录而非替代原文；可选配置模型进一步精炼目录文案。
- **L0（Hot Cache）**：高频稳定事实缓存（`hot_cache`），带 `source_event_ids` 来源指针、命中计数、过期时间与状态（`active` / `superseded` / `invalidated`），更新同键时将旧记录标为 `superseded` 并链向新记录，不静默销毁历史。

## 已决定

1. **宿主插件骨架（`apps/host/src/plugins/`）**：
   - 每个宿主插件声明 `manifest`（`id`、`name`、`version`、`capabilities`）与 `activate(ctx)` / `deactivate()` 生命周期。
   - 插件通过受控 `HostPluginContext` 注册线协议操作、会话 MCP 工具与提示词注记，所有注册返回释放函数，停用或宿主关闭时自动回收资源与数据库连接。
2. **闭环检索与范围硬隔离**：
   - 启用 `sqlite` 记忆服务后，主机向符合条件的对话与任务会话挂载只读检索与缓存维护 MCP 工具（`memory_overview`、`memory_sessions_list`、`memory_search`、`memory_read`、`memory_file_history`、`memory_failures`、`memory_query`、`memory_cache_set`、`memory_cache_invalidate`），并对当前活跃会话标注 `isCurrentSession: true`。
   - 检索范围完全由主机依据当前聊天、项目和角色裁定，模型不可指定任意范围：全局 Leader 可查个人范围及所有未归档项目；项目聊天与任务 Worker 仅限当前项目（旧主聊天按既有规则含个人范围）；普通私聊、任务临时会话、外部渠道与已归档对象不开放记忆工具。
   - `memory_query` 仅在独立 `readOnly: true` 连接上执行，开启 `enableDefensive(true)`，通过按允许范围动态生成的 `TEMP VIEW`（`v_sessions`、`v_events`、`v_session_index`、`v_topic_pointers`、`v_hot_cache`，不含 `event_blobs`）配合 SQLite `setAuthorizer` 与 `StatementSync.sourceSQL` 单语句校验禁止直读基表、写操作、`PRAGMA`、`ATTACH` 及非白名单函数，并强制行数与字节上限。超 16KB 脱敏正文经 `deflate` 压缩存于 `event_blobs`，仅经范围校验的 `memory_read(event_id)` 按片读回。
3. **零写入成本优先与平滑兼容**：
   - `sqlite` 记忆服务不强制依赖 API 密钥或整理模型即可开启与测试；模型配置为可选项，仅用于按需精炼 L1 目录。
   - 原有 `mastra` 与 `everos` 路径、配置与测试保持兼容；关闭开关后停止同步、卸下会话 MCP 工具并保留已保存数据。
