# Leader 长期记忆

## 入口和范围

[设置 → 记忆](../../apps/client/src/pages/settings/memory.tsx) 只在主机同时提供 `conversations.setMemory`、`conversations.testMemory` 时显示。页面内将两类能力拆为独立并行配置卡片，彼此互不互斥、可同时开启：

1. **长期记忆（偏好与决定）**：在 `Mastra · 本地存储` 与 `EverOS Cloud` 之间二选一，先选服务和配置，再开启；测试连接可在关闭时单独执行，只发送固定样本。
2. **历史日志索引（SQLite）**：独立开关控制宿主插件 [SQLite 原始日志插件](../../apps/host/src/plugins/memory-log/index.ts)（`yuki.memory-log`），无需整理模型或 API 密钥即可随时开启，与 Mastra 或 EverOS 并行运行且状态独立。

主机初始均关闭，设置对连接到同一个 Yuki Host 的客户端生效。存量配置在加载时平滑迁移：原配置为 `provider: "sqlite"` 时自动迁移为长期记忆关闭（默认回落至 `mastra` 并保留原有模型/密钥配置）+ 历史日志索引按原 `enabled` 开启/关闭；原配置为 `mastra` 或 `everos` 时保持不变。

[主机](../../apps/host/src/memory/product.ts) 依据实际聊天、项目和回复者选择范围，客户端、Worker 和模型不能指定任意检索范围。

| 入口                                                                                                | 可读取               | 加入整理队列             |
| --------------------------------------------------------------------------------------------------- | -------------------- | ------------------------ |
| 首页 Leader                                                                                         | 个人偏好             | 新的用户文字             |
| 历史主聊天（旧版创建），由运行配置的智能体回复                                                      | 个人偏好、本项目决定 | 新的用户文字，写入本项目 |
| 其他项目单聊和任务执行                                                                              | 仅本项目             | 无                       |
| 普通私聊、[任务临时会话](../workspace/README.md#任务临时会话何时保存)、旧话题、外部渠道、运行时命令 | 无                   | 无                       |

普通聊天从 [Engine](../../apps/host/src/conversations/engine.ts) 组装提示词时读取：本地长期记忆（Mastra）与 SQLite 原始日志索引的 L0/L1 目录在同一存活会话内仅在 `fresh === true` 首轮注入一次（避免每轮重复注入），截断按换行保整行；EverOS 云端按当前用户消息每轮检索（普通项目单聊同样透传当前用户消息作为查询词）。当长期记忆与 SQLite 原始日志索引同时开启时，首轮提示词会并行拼接两者的受控注记（互不覆盖、无重复注入），非首轮仅保留 EverOS 的按轮检索以及 SQLite 对全局 Leader（个人 + 全部未归档项目与任务）和普通项目单聊（仅当前项目）的本地 0 Token 稀有词预检线索注入（[precheck.ts](../../apps/host/src/plugins/memory-log/precheck.ts)，任务 Worker 不启用，也不改变 Mastra / EverOS 的查询文字与隐私边界）；消息入队与同步各自独立执行，一方失败不阻断或污染另一方的状态。SQLite 记忆插件的 `formatPromptNote` 不再在组装提示词时自增 `hot_cache.hit_count`（防止旧条目饿死新缓存），排除当前 `conv:<conversationId>` 自身的 L1 摘要与当前执行任务仅含 `seq 1..1` 描述的冗余行回灌，对 L0 热缓存联查 `source_event_ids` 对应的原始事件日期，对 L1 会话目录优先提取自然语言消息（存量 `source = 'auto'` 目录在升级启动时自动一次性净化、保留 `llm` 精炼摘要；仅在无自然语言消息时回退至末尾事件）、按 `task_id` 合并同一任务的执行会话与任务活动记录、附带可读日期（`YYYY-MM-DD`）与项目名（`projectName`）并在 4000 字符行级预算内整行截断，并在稀有词预检命中时将最多 3 条高置信度历史线索（总预算 ≤ 400 tokens，含 `session_id`、时间、`seq` 与截断时的 `原文 N 字` 提示；默认排除当前触发消息与当前会话最近 10 条消息；无命中或预检异常时静默返回空）拼接在输出末尾。长期记忆注记头与记忆 MCP 工具提示词均附带时间锚点（相对日期锚定原始事件日期、不把过去计划或承诺视作已完成）与跨项目防串味（引用跨项目记录前先核对当前工作区文件）约束。任务在[发起新的一轮](../../apps/host/src/tasks/conversation.ts)时读取。已在运行的会话加入的补充消息不重新组装提示词。项目范围使用稳定的项目 ID，不跟随路径、模型或 SSH 机器。整理只处理文字，不送附件、工具输出、汇报、助手回复或历史聊天。超过 16000 字符、常见密钥格式和命令跳过。模式筛选无法保证识别所有秘密。

全局 Leader 的 SQLite 预检会同时查个人和项目历史。回忆触发检测、词项与中文子词提取、强制标识符识别与边界匹配、Token 估算、重叠子词独立命中计数、候选排序、片段窗口截断与单批 Token 预算格式化均由 [terms.ts](../../apps/host/src/plugins/memory-log/terms.ts) 与 [precheck-rules.ts](../../apps/host/src/plugins/memory-log/precheck-rules.ts) 交由 [Blood](../../native/core/memory.blood) 执行；查询裁剪与链接改写、SQLite FTS5/LIKE 与权限范围隔离留在宿主。如果查询中识别出域名、带扩展名的文件路径或数字任务编号（如 #450、TASK-450），候选记录必须包含其中至少一个完整标识符。HTTP(S) 链接可匹配历史里的裸域名。高频标识符只用来核对其他稀有词召回的记录。片段优先保留该标识符。时间等普通数字表达不强制匹配，普通项目单聊沿用原有预检规则。见[预检回归测试](../../apps/host/test/memory-log-plugin.test.ts)与[纯规则测试](../../apps/host/test/memory-log-precheck-pure.test.ts)。

## SQLite 日志增量同步

默认由 TypeScript 插件维护日志。显式启用的 [Blood 记忆服务](../../native/server/memory_serve.blood)使用独立的表，当前仅供分阶段验证。启动前、停用后或启动失败时，旧接口也不能打开 Blood 日志库。日志库和主库必须是不同文件。预检、提示和按 ID 读取都会先刷新主库可见性，失败时停止本次读取。切换前仍需接通记忆面板和工具、迁移旧日志并验证回滚。见[隔离验证](../../apps/host/test/blood-memory-n5.test.ts)。

[日志写入](../../apps/host/src/plugins/memory-log/journal.ts)在同一数据库更新原始事件与对应的会话索引。[目录查询](../../apps/host/src/plugins/memory-log/directory.ts)负责按范围读取会话、主题和缓存。[SQLite 探测](../../apps/host/src/plugins/memory-log/sqlite-probe.ts)独立判断当前环境的数据库能力。

[主库读取器](../../apps/host/src/memory/log-source.ts)负责主库事件、修订和归档语义，[同步器](../../apps/host/src/plugins/memory-log/host-sync.ts)只编排索引写入和游标。首次同步和历史补扫使用相同的会话范围，恢复旧数据库时也保留已保存的范围。见[补扫回归](../../apps/host/test/memory-log-cursors.test.ts)。

已运行预览版 `0074-message-history-revisions` 的主机按[完整旧名和 SQL 摘要](../../apps/host/src/db.ts)识别此次迁移，保留已有修订号。主线的 `0074-interactive-artifacts` 独立执行。见[两种升级路径的测试](../../apps/host/test/db.test.ts)。

[MemoryLogStore.syncFromHost](../../apps/host/src/plugins/memory-log/store.ts) 把主库读取和日志写入交给 [HostLogSync](../../apps/host/src/plugins/memory-log/host-sync.ts)。它在同一连接上合并消息与工具事件、补录任务活动并刷新 [L1 会话索引](../../apps/host/src/plugins/memory-log/session-index.ts)，全部成功后才提交。查询侧分别提供 [全文检索](../../apps/host/src/plugins/memory-log/search.ts)、[只读 SQL](../../apps/host/src/plugins/memory-log/readonly-query.ts) 和 [L0 缓存](../../apps/host/src/plugins/memory-log/hot-cache.ts)。

同步按行号追踪新增消息，另记还没完成的回复。编辑重跑会在原问题上改文字，删除旧回复后还可能复用行号。[主库迁移 0075](../../apps/host/src/migrations/0075-message-history-revisions.sql) 记录删除过的最大行号。新消息复用旧行号时递增接收会话的历史修订号，即使消息发往另一个会话也能补齐。修改已完成消息的正文会递增会话历史修订号和该消息的文字修订号。重跑不改正文时，旧问题只记一次。

同一次删尾后，复用旧行号的消息共用修订号。同步游标回到缩短后的末尾，后续追加的消息从新位置读取。下一次同步仅对历史修订号变化的可见会话补扫旧行号范围内的消息，未完成的替换回复跟踪到结束。已同步的问答和来源指针保留，索引按消息 ID 与文字修订号追加新证据。旧日志的修订号为零。补扫结果、游标与修订号在同一事务提交，失败下次重试。暂停期间仍由主库记录修订号，恢复时只补录主库仍保留的正文。

工具记录和任务活动分别保存末行的行号与来源标识。删除任务后，其他会话或任务可能复用原行号。同步时会核对游标处的记录，标识改变、消失或旧索引仅存行号时，从游标与当前表末尾中较小的位置往前补查。每次同步每张表最多补查 256 行，同时正常读取游标后的新增记录。插件在每批之间让出事件循环，空闲时也继续补查。后台补查失败时 30 秒后重试，停用时取消定时器。处理中再次复用尾行时，立即读取替换行，并把已经查过的范围合并到下一轮。本轮进度持续向前，每次重新核对可见范围。补入的证据追加到日志，原有证据 ID 和顺序保留。补查进度和新增事件在同一事务内提交。验证见[日志游标回归](../../apps/host/test/memory-log-cursors.test.ts)。

[memory.readScope](../../apps/host/src/memory/product.ts) 通过 [MemoryLogPlugin.readScope](../../apps/host/src/plugins/memory-log/index.ts) 一次读取缓存和会话目录。启用索引时每次请求同步一次，核对当次的全局 Leader、项目、聊天与任务的可见性，跳过未变的会话元数据写入。同步失败向调用方报错。暂停时可读已保存的数据，没有日志库时直接返回空列表。验证见[记忆日志测试](../../apps/host/test/memory-log-plugin.test.ts)。

## 阅读已保存的记忆

在桌面聊天的[右侧边栏](../../apps/client/src/pages/chat/conversation-panel.tsx)或手机的[聊天信息](../../apps/client/src/pages/chat/conversation-info.tsx)中，展开[个人记忆或项目记忆](../../apps/client/src/pages/chat/memory-panel.tsx)即可阅读和刷新。默认收起，旧主机未提供 `conversations.readMemory` 时隐藏。面板按需请求内容，记忆正文不进入聊天列表、消息记录或通用状态推送。关闭长期记忆后，未提供 `memory.overview` 的旧主机在设置的记忆页仍可展开阅读已保存的个人长期记忆；当长期记忆与 SQLite 原始日志索引同时开启时，全局 Leader 与历史主聊天的记忆面板内提供「长期记忆 / 历史日志」切换器（通过 `conversations.readMemory` 的 `source` 参数分别读取），普通项目单聊直接读取本项目的 SQLite 原始日志与热缓存。重新开启后入口回到全局 Leader 的任务页签。项目记忆仍可在项目聊天阅读。

当主机在 `hello.ops` 声明 `memory.overview` 时，[设置 → 记忆](../../apps/client/src/pages/settings/memory.tsx)下方常驻展示[已保存的记忆文档](../../apps/client/src/pages/settings/memory/browser.tsx)浏览器：顶部显示本地 SQLite 存储路径与全局计数/体积概览，按「个人记忆」与全部未归档且未逻辑删除的项目切换作用域，在纯自然语言的三个标签页中管理「记住的事」（支持手动新增、内联查看出处原文、移除、切换已移除列表一键恢复，以及在长期记忆关闭时继续分页阅读该作用域已保存的 Mastra/EverOS 观察）、检索并点开阅读「对话记录」完整正文（支持工具记录折叠、长文分片展开与分页加载更多），以及实时预览并复制该作用域的「整篇文档 (MD)」（由 [markdown.ts](../../apps/client/src/pages/settings/memory/markdown.ts) 纯前端只读拼装，绝不额外落盘 `.md` 文件）。对应受控 Wire 接口为 `memory.overview`、`memory.readScope`、`memory.setNote`、`memory.removeNote`、`memory.restoreNote`、`memory.readEvents`、`memory.searchSessions`、`memory.readSession`，全部在[主机](../../apps/host/src/memory/product.ts)侧按活项目列表强制校验 `scope` 仅限 `personal` 或当前未归档未删除的项目，拒绝已归档/已删除项目、普通私聊、外部渠道及任务临时会话，且在尚未生成 `memory-log.db` 时只读浏览不会在磁盘上创建空库文件。

- [主机](../../apps/host/src/memory/product.ts)根据聊天 ID 确认范围，响应前再次检查。首页只显示个人记忆，历史主聊天只显示本项目记忆。任务、其他聊天、已归档的聊天和已归档的项目都不能读取。不为阅读创建任何聊天（主聊天已不再创建，只有旧库里已有的历史主聊天命中这条分支）。
- [Mastra](../../apps/host/src/memory/mastra.ts) 按行边界分页展示当前有效观察的完整文本（每页最多 8000 字符，支持 `page >= 2` 与 `hasMore` 翻页），不受聊天注入长度限制。读取不需要调用模型或等待 SSH 重连。已有观察经反思压缩后，面板显示压缩后的版本。
- [EverOS Cloud](../../apps/host/src/memory/provider.ts) 在用户展开时通过 [v2 get](https://docs.evermind.ai/api-reference/memory/get-memories-%5Boss-+-cloud%5D) 读取相同用户与项目的 episode 正文，每页最多 20 条。需要已保存的密钥。读取不发送聊天原文，不触发提炼。
- [SQLite 原始日志插件](../../apps/host/src/plugins/memory-log/index.ts)（见 [ADR-0010](../adr/0010-memory-log-plugin.md) 与[增强设计](../design/memory-log-enhancements.md)）通过宿主插件管理器 [HostPluginManager](../../apps/host/src/plugins/manager.ts) 挂载，由 `logIndex.enabled` 独立控制启停（并在「设置 → 插件」同步展示启停状态与跳转入口）。它按游标无损同步主机 SQLite 中的 `message`、`session_entry`（工具调用与输出，附带规范化 `file_path` 与 `is_error` 标记）和 `task_activity` 到独立的 `memory-log.db`（L2 原始事件日志 + `unicode61`/`trigram` 双 FTS5 索引 + 超 16KB 脱敏正文的 `event_blobs` 压缩归档），自动维护带 `(session_id, start_seq, end_seq)` 指针的 L1 会话目录与带来源事件追踪和失效链的 L0 热缓存。无需密钥或整理模型即可开启。启用后，L2 全文检索保持 `unicode61` + `trigram` 严格 `AND` 优先，当多词查询（过滤停用词后 ≥ 2 个有效词）严格命中不足 `limit` 时自动回退执行纯 FTS5 `OR` 检索并按「词覆盖度 + BM25 + 时间新鲜度」重排补足；`memory_overview` 与 `memory_search` 对项目作用域条目附带可读 `projectName`（`sessions.project_name` 在旧库启动时幂等原地补列并在同步时回填），`memory_overview` 对 L0 热缓存附带 `source_event_ids` 关联事件的原始记录日期 `sourceDate`。面板支持在当前授权范围内检索 L2 原始日志（`conversations.searchMemory`）、查看 L0 热缓存条目关联的 L2 来源原文依据（`conversations.readMemoryEvents`）以及查看、作废和一键恢复当前范围内的 L0 热缓存（`conversations.listMemoryCache` / `setMemoryCache` / `invalidateMemoryCache` / `restoreMemoryCache`，恢复已失效或被覆盖条目为 `active` 时自动将同键现存 `active` 条目标为 `superseded`，客户端按 `host.can("conversations.restoreMemoryCache")` 对旧主机隐藏历史折叠区与恢复按钮），普通项目单聊也可展开查看本项目记忆。
- 启用历史日志索引（`logIndex.enabled`）后，[Tasks.serveConversationTools](../../apps/host/src/tasks/index.ts) 会向全局 Leader、项目聊天与任务执行会话自动挂载范围隔离的记忆 MCP 工具（`memory_overview`、`memory_sessions_list`、`memory_search`、`memory_read`、`memory_file_history`、`memory_failures`、`memory_query`、`memory_cache_set`、`memory_cache_invalidate`），与 Mastra / EverOS 并行运行时无重复注册。全局 Leader 可检索个人范围与所有未归档项目，项目聊天与任务 Worker 仅限当前项目；检索与列表对当前活跃会话标注 `isCurrentSession: true` 以防自引用；`memory_read` 支持区间（`from_seq`/`to_seq`）、锚点窗口（`around_seq` + `before`/`after`）及按 `event_id` 分片读取超长事件的脱敏压缩全文；[get_task](../../apps/host/src/tasks/tools.ts) 会动态核对当前会话是否仍挂载 `memory_read`，仅在目标任务未归档且落入当前授权范围时于渐进披露尾注中提供对应的 `memory_read(session_id="conv:<executionConversationId>")` 指针（已归档任务的执行会话在 `memory-log` 同步时一并标为归档隐藏），便于按需读取未进 `task_activity` 的普通执行者回复与工具日志；`memory_query` 在独立 `readOnly: true` 连接上通过按范围生成的 `TEMP VIEW`（`v_events` 含 `file_path`、`is_error`、`has_full_text`，不暴露 `event_blobs`）、SQLite `setAuthorizer` 与 `StatementSync.sourceSQL` 单语句校验禁止直读基表、写操作、多语句及非白名单函数。
- 展开期间可以刷新。切换聊天或保存记忆配置会重置面板，避免迟到的响应显示在另一处。读取失败时显示错误，保留本次展开已成功读取的页面。Mastra 与 EverOS 观察在面板中保持只读；SQLite 历史日志索引仅开放当前授权范围内 L0 热缓存的作废与可逆恢复，不修改 L2 原始事件日志。

## 存储与传输

- [Mastra](../../apps/host/src/memory/mastra.ts) 按需加载。观察和反思共用所选 Claude Code 或 Codex 配置，复用其机器、模型、思考等级和登录，消耗该运行时的额度。每次使用独立的受限会话，不挂载 Yuki 工具，不继续用户的会话。SSH 配置会将待整理文字和同一范围的既有观察发送到该机器。结果存在 Yuki 主机数据目录的 `leader-memory.db`。本地存储不保证模型推理离线。
- [EverOS Cloud](../../apps/host/src/memory/provider.ts) 使用 v2 的 add、flush、search 和 get。API 密钥保存在主机数据目录的 `everos.key` 或 `everos.key.next`，在支持 POSIX 权限的系统上文件权限为 0600。客户端只能读到是否已配置。开启后符合条件的用户消息和检索文字会发给云端。Worker 的检索用固定的项目约定查询，不直接上传任务描述。取回的记忆会随提示词送给实际回复的运行时。
- 提示中的记忆是历史资料，服从当前指令，不改变执行权限。已进入模型上下文的内容不会因关闭开关而从原生会话撤回。

## 后台处理和失败

[LeaderMemory](../../apps/host/src/memory/index.ts) 将来源消息 ID 和范围放入主机设置，重启后继续。[项目归档](../../apps/host/src/project-update.ts)会移除该项目尚未送出的消息，恢复项目也不会重新排队。已经发出的请求无法撤回，云端已接收的消息仍按原规则重试提炼。发送前重新检查来源，已删除、已归档或不再属于同一范围的消息跳过。短时间内同一范围的消息合并成批，最多八条。SSH 离线时等待重连。其他失败在后台退避重试。EverOS 确认接收一批消息后，队列会记录待提炼的会话 ID，提炼失败重启后只重试 flush。检索最多等 2.5 秒，失败照常聊天；连续 3 次读取超时后触发 20 分钟休眠熔断直接返回空（不影响并行开启的本地 SQLite 历史日志注记），窗口到期后以单飞试探（single-flight probe）放行一次读取并在成功后重置超时计数，修改长期记忆配置时亦立即重置熔断状态。新决定进入记忆有延迟，重要操作仍以当前明确指令为准。

关闭后暂停队列，保留已有记忆。客户端更换整理配置、服务或密钥时关闭开关，需再次开启。切换服务或替换密钥会丢弃旧队列，既有记忆留在原服务。移除密钥不会删除云端数据。

换密钥时，[LeaderMemory.configure](../../apps/host/src/memory/index.ts) 先写入未使用的文件，再在同一笔 SQLite 事务中切换文件、更新配置和清空旧队列。重启只使用已提交的文件名，旧版配置沿用 `everos.key`。事务失败后，旧队列仍使用旧密钥。

密钥文件在、却读不出来（权限不够、磁盘出错）时不算没配：开关和「已配置」保持原样，日志记一行，整理显示失败并照常退避重试，记忆面板读不出来，此时再打开开关会提示 `The service key could not be read`。每次用到密钥都重新读文件，能读了就接着用，不需要重启。读不出来期间文件被删掉，按没给密钥处理。只有文件不存在才算没给密钥。

## 验证

- `pnpm exec vitest run apps/host/test/leader-memory.test.ts`
- `pnpm exec vitest run apps/host/test/memory-log-plugin.test.ts`
- `pnpm exec vitest run apps/host/test/memory-log-precheck-pure.test.ts`
- `pnpm exec vitest run apps/host/test/ssh-agents.test.ts -t "holds memory"`
- `pnpm test:client test/leader-memory.test.tsx --release`
- `pnpm test:client test/memory-panel.test.tsx --release`

使用临时数据目录、本地 libSQL、脚本化模型、模拟 SSH 和模拟云端响应。不验证真实模型的提炼质量或云端配额。

### 原生日志的长文本

[Blood 日志引擎](../../native/server/memory_engine.blood)在脱敏后按 UTF-16 单位截取检索正文，最多 16,000。较长的正文在同一事务另存至 `memory_event_texts`，最多 512,000 单位并注明省略长度。按事件 ID 读取时再次核对授权范围，已归档、删除或缺失的正文不会返回。见[重启读取测试](../../native/server/memory_engine_tests.blood)。

原生引擎使用独立的 SQLite 文本表。现有 Host 日志插件仍读写自己的压缩表。升级存量库需要单独验证转换和回滚，旧版已截去的内容无法从摘要还原。
