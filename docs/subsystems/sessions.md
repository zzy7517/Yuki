# 会话引擎

[记忆整理](memory.md)沿用单次会话的 naming 存储用途，并强制使用 Leader 的工具限制。整理会话不关联聊天或任务，也不挂载主机工具。

## 职责与边界

[聊天状态](../../apps/host/src/conversations/conversation-state.ts)持有聊天数据，[回复运行时](../../apps/host/src/conversations/reply-runtime.ts)组织[每轮回复](../../apps/host/src/conversations/reply-turns.ts)。底层会话的[启动](../../apps/host/src/sessions/opening.ts)、[运行时连接](../../apps/host/src/sessions/connections.ts)、[恢复](../../apps/host/src/sessions/recovery.ts)与[退出](../../apps/host/src/sessions/retirement.ts)共享会话的实例标识。

会话引擎把一条聊天或一次任务运行变成 oar 上的一段 CLI 会话：开、喂、收回事件、停、主机重启后接着读。主机不写自己的 agent loop。模型看到的工具由主机挂上，运行时自己的工具由 oar 的适配器交给 CLI。

不在这一页里的：任务什么时候排队（[任务](tasks.md)）、SSH 机器上进程是谁起的（[SSH 主机](ssh-hosts.md)）、oar 哪些能力有界面（[oar 接入](../oar-coverage.md)）。

在选用 [Blood Broker](../../native/server/broker_driver.blood) 的会话中，优先发送的消息完成后按 ID 出队，驱动拒收一条输入后继续处理下一条。迟到的失败回执不能结束后续轮次。原生 ACP 客户端用同一截止时间等待握手和打开会话，进度通知不会延长等待。见[队列复盘](../../postmortem/163-blood-held-queue.md)和[超时复盘](../../postmortem/168-acp-open-deadline.md)。

Blood Broker 收到运行时的取消确认后才清除当前轮和待审批项。取消被拒绝时，用户仍可插话和审批。两种会话引擎共用 [`/goal` 指令解析](../../apps/host/src/sessions/commands.ts)，只有成功设置新目标才发送提示。读取目标时以运行时报告的快照为准。见[会话控制测试](../../apps/host/test/blood-n3-parity.test.ts)。

本机探测、账号操作和会话启动共用[程序查找规则](../../native/server/domain_agents_connect.blood)，包括图形界面常缺少的 `~/.local/bin`。仅检测到 Claude 或 Codex 的路径时可以展示位置，用户允许复用后才能执行该程序。[WebSocket 延迟回复](../../native/server/host_boot_ws.blood)仅等待本机的模型探测并保留请求中的账号，SSH 结果直接返回。

[独立 Blood 主机](../../native/server/host_api.blood)在聊天和任务复用会话前核对项目、对话、任务、用途和智能体。本机与远端打开会话统一经 `host_session_resume_native_id` 核对持久化的 `context_sources_json.launch.supportsResume`、`profileId` 与 `restriction` 后才发送 `resumeNativeId`，非可恢复运行时（如 Claude 受限 Leader）改开新会话并保留系统指令；Claude `leader-acp` 统一生成并校验 UUIDv4 `--session-id`，取消轮次时先排空旧 `result` 再派发新提示。任务执行轮次先在执行聊天中预留带 `data.taskRunId` 的 `reply-<run>` 消息行，流式正文、终态收尾及原生工具审批/表单与普通聊天共用同一路径。Broker 与远端 `session.control` 经唯一 `host_api_session_control_live` 携带 `connGen`、遇 `stale_owner` 自动刷新重试一次并校验非 `rejected`。重启恢复经 `host_materialize_interrupted_continuations` 事务落库并调度续跑。见[复盘 268](../../postmortem/268-turns-acp-leader-task-reply-and-control-parity.md)。[SQLite 事务](../../native/server/host_db.blood)回滚时，主机在内存保留该轮，下一次输入前先补交原批次。补交失败返回 `commit_pending`，游标和累计用量停在上次成功提交的位置。关机时再尝试一次，仍失败则报告错误。见[独立主机回归](../../apps/host/test/blood-n7-standalone-e2e.test.ts)。

Codex 的原生线程保存在当前 CLI 使用的目录中。切换账号或 `CODEX_HOME` 后，[Leader 驱动](../../native/server/leader_acp.blood)只在 Codex 明确报告原线程缺失时提示切回原环境或使用 `/new`。新上下文由用户主动开启，聊天记录保留，失败的消息不会自动重发。

[聊天插话](../../native/server/domain_conversations_send.blood) 在调用运行时前标记发送尝试。发送响应中的 `joined` 和持久化消息都只包含已确认的成员。运行时返回请求号后，主机按回复和请求号匹配应用回执。明确拒收时沿用队列，控制请求超时或连接中断时标记 `delivery_unknown`，不自动重发。已写入的插话若未收到应用回执，最迟在原轮提交时标记送达未知。见[复盘 258](../../postmortem/258-steer-record-window.md)和[复盘 260](../../postmortem/260-missing-steer-receipts.md)。

## 事实来源

- [Sessions](../../apps/host/src/sessions/index.ts) 选择聊天或任务的会话实例，协调启动、重接与关闭。[SessionToolServers](../../apps/host/src/sessions/tool-servers.ts) 按本轮身份选择工具，启动取消和会话结束时释放已取得的服务。见[工具释放测试](../../apps/host/test/session-open.test.ts)。
- [SessionViews](../../apps/host/src/sessions/views.ts) 向 Wire 发布会话和子会话详情，订阅时读取当前实例。[上下文报告](../../apps/host/src/sessions/context-report.ts) 合并主机与运行时读数，查询历史记录时不启动进程或工具服务。
- [SessionStore](../../apps/host/src/sessions/store.ts) 读写[会话记录](../../apps/host/src/sessions/record.ts)、上下文、转录和用量。调用 `charge` 与 `reconcileRequests` 前由会话侧按 [spokeIn](../../apps/host/src/sessions/spoke-in.ts) 解析归属并只传入归属字段，用量模块不依赖 `sessions/`；计数快照、差分与重置接口位于 [counters.ts](../../apps/host/src/usage/counters.ts)。用途有 `chat`、`task`、`naming` 三种。原生会话 ID 和启动上下文在同一事务中保存，提交后才登记进程。每次提交把新增转录、请求账目、远端游标和计费基线写入同一个事务。历史按 `seq` 向前分页，旧条目保留原有 ID。见[旧库升级与分页测试](../../apps/host/test/session-store.test.ts)。
- [绑定参与者与会话](../../apps/host/src/conversations/participant-session.ts)时，接回已有会话保留 `participant.last_seq`，新建或替换独立会话时归零。旧版项目共用上下文切换实例时，取目标实例上次进度与清除上下文分界中较大的一项。旧会话迟到的退休操作只能解除仍指向它的绑定。见[会话存储测试](../../apps/host/test/session-store.test.ts)。
- [SessionLauncher](../../apps/host/src/sessions/launch.ts) 根据安装能力组装启动选项，处理运行时拒绝的可选参数。[Live](../../apps/host/src/sessions/live.ts) 持有进程、当前轮、排队输入、事件订阅和空闲计时器，并仅在原子提交成功后才把已提交行写入 `turn.rows`（防止 SQLite 事务回滚把未提交行泄漏进 `RunOutcome.rows`）。
- [SessionLifecycle](../../apps/host/src/sessions/lifecycle.ts) 按会话 ID 合并同时发生的启动和重接。释放时核对实例身份，旧实例的迟到回调不会移除新实例。启动前登记归属，关闭时撤销对应的启动和重接请求。主机关闭时分离守护进程，释放本机直连进程。若运行时迟到返回，启动方回收直连进程并跳过注册。见[并发与关闭测试](../../apps/host/test/session-lifecycle.test.ts)和[启动取消及落库失败回归](../../apps/host/test/session-open.test.ts)。
- [resumeStream](../../apps/host/src/sessions/rejoin.ts) 接回 Broker 或 SSH 上已有的进程，恢复工具桥和待答问题，按游标决定哪些事件应参与重放，并在 `await reconcile` 之后复核持久化 `record.nativeId` 归属（堵住复盘 083 的异步切换窗口）。
- 事件折进时间线：`apps/host/src/sessions/fold.ts`（经第二阶段 P0 实测评估，单写者 TypeScript 实现因避免 V8 UTF-16 ↔ Wasm 字符串/对象编组回退而保留为唯一实现，用量差分继续经 `usage/counters.ts` 委托给 `usage.blood`；见[韧性与边界回归测试](../../apps/host/test/session-resilience.test.ts)与[断线重接回放测试](../../apps/host/test/p6-ssh-disconnect-replay.test.ts)）。
- 失败时给人看的那句话：`apps/host/src/sessions/failure.ts`。
- 禁掉运行时自带的、会把问题问到没人的地方的工具：`disallowedToolsFor`（[launch.ts](../../apps/host/src/sessions/launch.ts)）。
- [Engine](../../apps/host/src/conversations/engine.ts) 分别为聊天和项目协作维护[回合队列](../../apps/host/src/conversations/turn-queue.ts)。同一范围内同一成员的回合依次执行，不同成员可并行。上一轮失败会通知调用方，后续回合仍会启动。只有队尾结束才通知该成员的回合已排空。见[队列测试](../../apps/host/test/turn-queue.test.ts)。
- [ReplyRuns](../../apps/host/src/conversations/reply-runs.ts)保存每个会话成员当前的执行实例。普通回复、任务、接回中的回复和原生排队回复按实例交接。启动通知已包含在 [Engine.turn](../../apps/host/src/conversations/engine.ts) 的异常处理内，通知失败也会[释放占用并结束待投递插话](../../apps/host/test/reply-runs.test.ts)。
- [ReplyRecovery](../../apps/host/src/conversations/reply-recovery.ts)在启动事务中区分待排队、可接回和已中断的回复。事务提交后，同一机器上的回复共享上线结果，每条回复仍在各自的回合队列中等候。等待期间收到停止请求会阻止续跑。见[并发与接回测试](../../apps/host/test/conversation-concurrency.test.ts)。
- [运行时选择](../../apps/host/src/conversations/runtimes.ts) 让命令查询使用聊天所在机器和目录。[ConversationQuestions](../../apps/host/src/conversations/questions.ts) 让聊天和收件箱共用一份待答记录。回答结束时核对请求 ID，保留等待期间出现的追问。见[并发回归](../../apps/host/test/conversation-concurrency.test.ts)。

同一轮引导消息按接受顺序准备和投递。前一条仍在加载附件时，后到的纯文字也排队等待。停止、换轮和重连时仅处理属于当前执行实例的回执。见[引导投递复盘](../../postmortem/079-steer-order-and-receipts.md)。

[插件激活](../../apps/host/src/plugins/manager.ts)为每次启用单独持有回调和释放函数。停用、卸载和部分启用失败时撤销资源并使旧上下文失效，再启用时不会接受前一次的迟到回调。见[生命周期测试](../../apps/host/test/plugin-lifetime.test.ts)。

## 主机装配与恢复

[产品装配](../../apps/host/src/product.ts)先创建聊天记录和时间线，记忆、共享汇报和引擎读取同一份数据。引擎就绪后创建任务板，随后通过 `Engine.connectProduct` 连接任务调度、工作区查询和会话事件。[任务注册](../../apps/host/src/tasks/index.ts)时才接入定时计划、协作工具和聊天目标。

连接就绪后，主机按聊天、协作请求、定时计划、原生子会话的顺序恢复。正常退出时先停止在途工作，释放产品时断开任务调度。断开后再查询任务聊天归属会明确报错，避免回退到普通聊天。[启动测试](../../apps/host/test/host-startup.test.ts)与[释放测试](../../apps/host/test/product-dispose.test.ts)覆盖中途失败和清理。

## 临时模型

[ADR-0009](../adr/0009-agent-and-runtime-selection.md) 移除了客户端的临时模型按钮。工具派活、旧客户端和已有覆盖仍沿用以下规则。

[迁移 0045](../../apps/host/src/migrations/0045-model-overrides.sql) 将临时模型分别保存在聊天、任务上。聊天更换回复者时清除，任务验收不使用 Worker 的覆盖值。会话记录另存上次启动使用的覆盖值。[Sessions.open](../../apps/host/src/sessions/index.ts) 在切换或清除覆盖值时释放旧进程，下一次启动按本轮快照选择模型，保留历史和会话关联。不会写入智能体预设或共用运行配置。验证见[启动参数测试](../../apps/host/test/leader-roles.test.ts)。

## 聊天列表

[主机会话视图](../../apps/host/src/conversations/views.ts)按普通或归档列表批量读取参与者、在途回复状态和消息摘要。已读位置、预览和尾条时间使用每个聊天自己的消息顺序。工作区任务元数据按需批量补齐。[回归测试](../../apps/host/test/rules.test.ts)对照单条摘要并检查增加聊天数时 SQLite 语句次数保持不变。

2026-12-27 在内存 SQLite 中对照优化前后的 `Views.summaries()`。500 个普通聊天各有 1 名成员、40 条消息，其中 50 个聊天的末条回复正在生成，各带 64 KiB 数据。两次返回的 JSON 逐字节一致。相对 `28c38516`，每次列表读取调用 `prepare` 的次数从 5,502 降到 5。预热 3 次后取 15 次中位数，耗时从 301 毫秒降到 18 毫秒。这里只测主机生成列表，不含网络或界面。

## 会话名称

跟随会话名称时，单聊和项目聊天先用首条消息起名。任务执行会话也不预设名称，任务页始终保留任务编号和标题。主机从本地和 SSH 的根会话读取[原生标题](../../apps/host/src/sessions/title.ts)，包括打开和恢复时的通知。

在「设置 › 聊天」选择取名配置后，[ChatTitles.afterTurn](../../apps/host/src/conversations/title.ts) 在成功的一轮结束时检查是否缺少名称。仍是临时标题的聊天用首条消息，未命名的任务执行会话用任务请求，各自最多自动问一次。没有配置、失败或超时就保留原来的名称。迟到的原生名称优先，手动命名的聊天不再跟随。显式选择「再加一次精修」仍直接请求精修聊天标题。

[Sessions](../../apps/host/src/sessions/index.ts) 按会话保存任务执行名称。续跑共享名称，重跑从空名称开始。任务详情的 `runs[].sessionTitle` 可缺省，界面只显示最近一次执行者的会话名。审阅会话不触发取名请求。验证见 `session-title.test.ts`、`chat-title.test.ts` 和 `task-runs.test.ts`。

[任务自由聊天](../workspace/README.md#任务自由聊天与首发落库)在首条消息被接受时保存，后续由聊天引擎在任务当前工作目录中独立运行。

## 下一句建议

开启[自动建议下一句](client-capabilities.md#自动建议下一句)后，[主机](../../apps/host/src/conversations/reply-suggestions.ts)按需读取当前会话末条已完成的答复及其对应的用户消息，截取正文，交给原智能体单独生成一条建议。仅支持能限制工具的 Codex 和 Claude Code。沿用 [Sessions.oneshot](../../apps/host/src/sessions/index.ts) 的 `naming` 用途和计费归属，启用 `restricted`，不挂载主机工具。额外调用的用量计入聊天，建议不会进入聊天时间线或原会话上下文。

模型沿用当前聊天的选择。找不到对应的用户消息时跳过生成。请求不阻塞发送。主机最多缓存 64 个聊天的结果，原会话和模型不变时，同一条回复的同一版本共用一次调用。关闭开关会取消在途请求并清空缓存。超时、失败、没有合适的建议或回复过期时返回空结果。验证见[主机测试](../../apps/host/test/reply-suggestions.test.ts)。

## 原生会话路径持久化

[迁移 0050](../../apps/host/src/migrations/0050-session-native-file.sql) 在 `session` 表上记录 `native_session_file` 与 `native_file_verified_at`。[Sessions](../../apps/host/src/sessions/index.ts) 在打开、SSH 接回与单轮结束时，对支持 OAR `nativeSessionFile()` 的运行时记录经脱敏和文件校验的路径；会话更换 `native_id` 或退休替换（`#replace`）时清零。[Sessions.probeNativeFile](../../apps/host/src/sessions/index.ts) 只查询已存活进程，从不为查路径唤醒或重启已关闭的 CLI。验证见 [task-session-locate.test.ts](../../apps/host/test/task-session-locate.test.ts)。

## 会话级可执行命令采集与工作目录缓存

[sessionCommands](../../apps/host/src/sessions/commands.ts) 与原生标题提取同构，在 [Live](../../apps/host/src/sessions/live.ts) 的 `rawEvents` 帧订阅上从根会话原始帧中提取运行态上报的可执行斜杠命令（ACP `available_commands_update` 与 `session/new|resume|load` 的 `availableCommands`，以及 Claude `system/init` 的 `slash_commands`；Broker/SSH 重连时额外前扫 `skipBefore` 之前的已保留记录；非法格式视为未知，显式空数组 `[]` 表示该会话无命令）。[命令查询](../../apps/host/src/sessions/connections.ts)按机器、运行时和工作目录隔离。优先读取该会话最近的上报，缺失时查同目录缓存。显式空数组覆盖旧值。缓存最多保留 128 项。

本机 Blood 会话的命令和上报时间由 [Broker](../../native/server/session_context.blood) 持有。Host 通过 `session.commands` 查询，断开时不读取旧的 TS 缓存。本机 Live 和 SSH 会话沿用各自的事件流。[两个菜单入口](../../apps/host/src/conversations/wire.ts)都能读取上报的命令，已配置的 Blood ACP 会话无需额外注册 OAR 运行时。具备独立查询能力的运行时仍由 [readSlash](../../apps/host/src/conversations/inventory.ts) 合并命令元数据和技能。验证见 [会话命令](../../apps/host/test/session-commands.test.ts)和 [Blood 正式入口](../../apps/host/test/blood-n3-parity.test.ts)。

## 主机启动和回收

[startHost](../../apps/host/src/host.ts) 在每项资源创建后立即交给 [HostResources](../../apps/host/src/host-resources.ts) 管理。主机先配置数据库和通信服务，然后建立 SSH、Broker、会话和 MCP 依赖，再由 [registerProduct](../../apps/host/src/product.ts) 注册产品操作。产品完成注册后才恢复未结束的工作，最后打开客户端端口。

启动失败和正常停机共用同一条关闭路径。先停掉工作来源和监听器，再撤回排队输入、分离守护进程、等待在途会话和任务收尾，最后释放工具、端口、产品注册、通信服务和数据库。产品注册开始前由主机释放 SSH，注册开始后由产品接管。某一步清理失败仍会执行后续步骤，启动失败时向调用方保留最初的错误。见[启动失败回归](../../apps/host/test/host-startup.test.ts)。

## 主要运行路径

[Blood ACP 扩展](../acp-extensions.md)按握手逐项开放。插话请求写入后，只有匹配当前会话、轮次及请求 ID 的注入确认才进入转录。新 Host 接管后废弃旧控制回执，保留正在执行的 prompt 和用量水位。输入表单沿用审批归属，选择和备注分别传递。见[接管回归](../../apps/host/test/blood-broker-n1.test.ts)和[正式 Host 测试](../../apps/host/test/blood-cp1-formal-host.test.ts)。

本机启用 Blood Broker 且具备 `session.engineV1` 时，[会话入口](../../apps/host/src/sessions/turns.ts)通过 [BloodSessionClient](../../apps/host/src/sessions/blood-engine.ts) 优先按已持久化的运行时会话与游标接回。仅在会话尚未创建或 Broker 明确报告不存在时启动驱动。运行中的取消须携带轮次标识。终批回滚后，Host 自动请求一次补交，持续失败会结束本次等待并保留待交账目。下次输入前先补账，不能重发工具调用。[Broker](../../native/server/broker_rpc.blood) 在旧轮未结清时拒绝会启动新轮的输入。通过 `node scripts/native.mjs server:test` 验证客户端重启接回、账本恢复和取消归属。

[本机驱动选择](../../apps/host/src/local-daemon/index.ts)对聊天、任务和[定时计划](../../apps/host/src/schedules/blood-runner.ts)使用同一入口。计划仅检查本机归属，由会话按账号与权限选择实际驱动。默认自动模式下，未验证 Leader 权限的 ACP Adapter 不参与受限驱动选择，仍由原驱动强制检查沙箱。其余自动探测只在可执行文件缺失时回退。强制 ACP 或显式指定 Adapter 时，无法保证权限则拒绝启动。[版本探测](../../apps/host/src/runtime-adapters.ts)与正式启动使用相同的隔离账号环境。

独立 Blood Host 通过[运行中的程序路径](../../native/server/adapter_bundle.blood)启动 `leader-acp` 子命令。显式驱动覆盖优先，路径无效时拒绝启动。安装目录和数据目录可以分开，无需向数据目录复制程序。Codex 和 Claude 仍经过[受限驱动](../../native/server/leader_acp.blood)检查。见[无覆盖首轮对话测试](../../apps/host/test/blood-w13-02-adapters.test.ts)。

Codex Leader 报告连接重试后，若本轮连续 60 秒没有进展，驱动请求中断并返回可重试的连接错误。收到本轮输出会清除计时。进程退出后，Host 用保存的线程 ID 通过 `session/resume` 和 `thread/resume` 接回，沿用 Host 的消息历史。线程 ID 不符或只读沙箱未获确认时拒绝继续。

任务、蜂群和全局 Leader 聊天的原生 ACP 驱动要求 Broker 声明 `session.acpTaskMcpV1`。Host 保管 HTTP 凭据，Broker 通过 ACP 的 `mcpServers` 只注入本次会话的 `yuki` 工具。接回时先核对身份和游标，再切换私有套接字链接。[工具中继](../../apps/host/src/sessions/blood/task-shim.mjs)在断开时拒绝未决请求，不重发已提交的操作。驱动退出时释放链接。见[正式入口回归](../../apps/host/test/blood-cp1-formal-host.test.ts)。

Host 在 [BloodSessionClient](../../apps/host/src/sessions/blood-engine.ts) 统一校验连接代次，组织启动、接回与释放。各模块按状态的存续时间划分。

- [驱动](../../apps/host/src/sessions/blood/drivers.ts)保存启动身份和任务工具的连接。即使数据库级联删除了会话，仍能按原作用域回收驱动。
- [提交](../../apps/host/src/sessions/blood/turn-commits.ts)负责 SQLite 确认、终批重试和等待结果。提交失败时任务归属随未交批次保留。Host 不留存已提交的批次历史。
- [排队输入](../../apps/host/src/sessions/blood/holds.ts)按输入 ID 管理等待者。Blood 决定出队顺序，Host 只在收到开始确认后记录对应轮次。
- [控制](../../apps/host/src/sessions/blood/controls.ts)关联在途请求与回执。目标操作采用 [Blood 协商](../../native/server/acp_extensions.blood)给出的传输方式。[审批](../../apps/host/src/sessions/blood/approvals.ts)负责展示和回复，Broker 在消费请求前区分工具审批与输入表单，见[复盘 180](../../postmortem/180-acp-form-approval-mismatch.md)。

以下流程描述使用 Live 的会话。

[任务调度器](../../apps/host/src/tasks/schedule.ts)通过 `acceptsInput` 单独判断一轮能否接收插话和普通重试。[PR 交付](tasks.md#任务-pr-交付)的独立动作与用户消息分开，两者沿用相同的运行结果和错误处理。

1. 聊天或任务需要一个执行者时，`Sessions` 按智能体的运行时和机器打开会话。本机用装在这台机器上的 CLI；SSH 主机用 `ThinRuntime`，进程在那边。
2. `Live` 把用户输入交给 oar，把运行时事件交给 `fold.ts`。运行中再来的输入按已接受的 steering 规则送（见 [ADR-0001](../adr/0001-default-steer-while-running.md)）。
3. 任务会话额外挂上主机工具。`finish_task` / `ask_user` 的结果写回任务，不由会话引擎决定任务状态机。
4. 主机停止时，直连的本机进程退出。Broker 和 SSH 会话保留在守护进程里，重启后从已提交的游标继续读取。

[附属 Bug Review](tasks.md#附属-bug-review) 通过 `conversation.bug_review_task_id` 关联主任务。新开和接回评审会话时仅向运行时提供 `submit_bug_review`，跳过浏览器与 MCP 目录。[运行时限制](../../packages/runtimes/src/bug-review.ts)为 Codex 指定只读沙箱，为 Claude 禁用写入、派工和提问工具。其余运行时共用宿主工作区守门。

[会话引擎](../../apps/host/src/conversations/engine.ts)的 `pendingAsks` 将运行时的原问题、请求 ID 和所属任务一同交给收件箱。原会话和[待我处理](../task-reports.md#全局-leader-右栏的待我处理)共用 `answerAsk`。同一请求在等待运行时确认期间只转发一次，过期的答复不能用于同一回复里的下一次提问。

[ACP 表单](../../native/server/acp_input.blood)按轮次和事件序号标识每次提问。接管保留待答 ID，重复使用的 RPC 编号只用于回包。驱动在消费卡片前检查必答项和枚举。客户端允许可选备注留空，旧卡片没有可选标志时仍按必答处理。插话、子代理停止和目标变更的确认规则见 [ACP 控制协议](../acp-extensions.md)。

本机 Broker 与 SSH 通过 [host_parse_driver_event](../../native/server/host_session_stream.blood) 读取相同的用量事件。[会话主机](../../native/server/host_api_turns.blood)把已去重的模型增量加到当前基线，缓存读写只计一次。账本新增记录后刷新 `usage` 订阅。上下文占用单独展示。见[复盘 261](../../postmortem/261-claude-usage-delta.md)。

[回放](../../native/server/host_session_stream.blood)按 Broker 记录序号与已提交进度比较。接回原流时沿用游标，启动新流时清空旧流游标。两者都从会话恢复模型用量基线，包含缓存与推理。见[复盘 262](../../postmortem/262-usage-after-reconnect.md)。

[ACP 整轮用量](../../native/server/acp_prompt_usage.blood)从匹配本轮的 `session/prompt` 响应读取。Antigravity、Vibe 和兼容 ACP 需有可核对的总量。Grok 读取 `_meta.usage`，OpenCode 仅采用 2.0.22 起的 2.x 整轮统计。已由逐步事件或 Lody 扩展负责的轮次不叠加响应汇总。分项进入账本时，输入不含缓存，输出包含推理。见[复盘 263](../../postmortem/263-acp-prompt-usage.md)。

[受限 Leader](../../native/server/leader_acp.blood)在接入层统一换算成请求增量。Claude 优先取最终结果，缺失时保留助手消息用量。Codex 对线程累计值取差分，重接时缺少基线则仅取最后一次调用。见[复盘 264](../../postmortem/264-leader-usage-recount.md)。

[Blood Fold](../../native/server/session_fold.blood) 按分项写入用量账本。无助手文字也只计一次。ACP 计时用单调时钟，Broker 接收事件时写入 Unix 毫秒。分项保留模型和可选报价，明确零价优先于目录价格。见[账本回归](../../apps/host/test/blood-usage-ledger.test.ts)。

## 全局回复风格

[设置 › 聊天 › 回复风格](../../apps/client/src/pages/settings/chats.tsx)中的「ADHD 模式」默认关闭。主机通过 [conversations.settings](../../apps/host/src/product-targets.ts) 下发 `adhdMode`。客户端仅在主机提供 `conversations.setSettings` 且下发该字段时显示开关。[saveChatSettings](../../apps/host/src/conversations/title.ts) 把开关单独存在 `setting` 表的 `reply.adhdMode` 键下。只改开关时保留取名设置，只改取名时保留开关。

[迁移 0066](../../apps/host/src/migrations/0066-project-adhd-mode.sql) 的 `project.adhd_mode` 列原样保留。旧值不会开启全局模式。主机不再下发项目级字段，也忽略旧客户端通过 `projects.update` 发来的 `adhdMode`。

[SessionLauncher](../../apps/host/src/sessions/launch.ts) 启动本机或 SSH 会话时，按 [replyStyle](../../apps/host/src/reply-style.ts) 选择内置规则。开启后适用于全局 Leader、自由聊天、项目聊天、任务 Worker（含跨项目子任务）及任务工作区自由聊天。取名、记忆整理等一次性后台会话（`naming`）和附属 Bug Review 跳过这项设置。切换不会打断活跃会话，恢复原生会话时沿用运行时已有的指令保留策略。[上下文报告](../../apps/host/src/sessions/context-report.ts) 优先使用启动快照，缺少快照时按相同规则估算。

支持 `appendSystemPrompt` 的运行时收到追加了规则的智能体指令。否则，[Sessions.run](../../apps/host/src/sessions/index.ts) 在新会话首条被接受的普通输入中附上规则，斜杠命令保持原样。主机不下载技能或修改用户的技能目录。

验证见[设置与取名](../../apps/host/test/chat-title.test.ts)、[会话范围](../../apps/host/test/leader-roles.test.ts)、[跨项目子任务](../../apps/host/test/cross-host-workers.test.ts)、[附属评审](../../apps/host/test/task-runs.test.ts)、[指令回退](../../apps/host/test/session-resume.test.ts)、[SSH 启动](../../apps/host/test/ssh-agents.test.ts)和[聊天设置](../../apps/client/test/chats-settings.test.tsx)。

## 聊天里的说明和答复

[Fold](../../apps/host/src/sessions/fold.ts)只把根智能体的 `text_delta` 记作助手文本。对 Antigravity 通过 `call_mcp_tool({ ServerName, ToolName, Arguments })` 发起的懒加载 MCP 工具调用，[Fold](../../apps/host/src/sessions/fold.ts)在事件折叠边界将其归一化为 `mcp__<ServerName>__<ToolName>` 与解包后的参数（含延迟到达的 `tool_call_input`；缺少有效 `ServerName`/`ToolName` 或非 Antigravity 运行时保持原样），使 `render_ui`、`show_widget` 及其他 `yuki` / 外部 MCP 工具在实时流式、历史回放、任务折叠视图与产物保存链路中与 Claude/Codex 保持一致。运行时接受插话时先收住正在输出的消息，插话前后的文字各留在原位。[回复](../../apps/host/src/conversations/reply.ts)把连续的末尾文字合成正文，之前的说明与思考、工具、插话分开保存。[任务历史](../../apps/host/src/conversations/views.ts)默认返回说明和正文，展开过程时才取思考原文和工具详情。汇报后的答复见[任务汇报](../task-reports.md#任务聊天里的汇报和答复)。

[聊天时间线](../../apps/client/src/pages/chat/conversation-timeline.tsx)区分普通聊天和只读视图。普通聊天的写入权限随连接和会话状态变化。[子智能体](../../apps/client/src/pages/chat/center-subagent-tab.tsx)和[评审记录](../../apps/client/src/pages/tasks/bug-review.tsx)只读，仍可加载历史。子智能体视图保留提纲和文件跳转。只读入口不提供编辑、插入、重试或引用动作，缺少返回操作时也不显示返回按钮。

[Blood 主机](../../native/server/host_api_turns.blood)把本轮文字与工具进度合并到同一条工作中的助手消息。节流窗口结束后，即使没有新事件，轮询也会发布最后一段变化。[回复内容](../../apps/client/src/pages/chat/conversation-policy.ts)在没有 `runFrom` 的工作中消息上直接读取该行，有会话起点时只读本轮会话流。排队中的消息不借用上一轮正文。

普通聊天和任务聊天共用[消息流](../../apps/client/src/pages/chat/message.tsx)。[单条消息](../../apps/client/src/pages/chat/message/model.ts)组织发送者身份、正文和[运行状态](../../apps/client/src/pages/chat/message/run.ts)，流式转终态时保留阅读者展开的步骤和预留高度。[普通气泡和插话](../../apps/client/src/pages/chat/message/bubble.ts)共用行宽与附件占位计算。[运行记录](../../apps/client/src/pages/chat/process-segments.ts)按插话、执行者进度汇报和任务提交的正式报告分段。等待答复时，当前段的普通说明随进度显示，停止和查看全部留在最新的执行段。早先被插话或汇报隔开的段落可以先收起。出现答复后，同段的普通说明与工具调用合为一条记录。没有工具的说明仍直接可见。中断或失败且没有答复时，保留说明。

[工具摘要](../../apps/client/src/pages/chat/run/tool-line.ts)显示当前操作或分类计数，失败项数单独标红。展开后按原顺序显示说明与工具，思考内容仍需单独展开。合并前手动打开过的记录保持展开，收起时一起收起。切换对话再回来时从[当前客户端的会话记忆](../../apps/client/src/pages/chat/chat-view-memory.ts)恢复。工具结果、子智能体输出和内部提示不会当作公开说明。排版见[字阶](../DESIGN.md#5-字阶行高字重)。验证见[流式回复](../../apps/client/test/live-reply.test.tsx)、[任务追问](../../apps/client/test/task-follow-up.test.tsx)、[插话顺序](../../apps/client/test/task-chat-ordering.test.tsx)和[子智能体标签页](../../apps/client/test/center-subagent-tabs.test.tsx)。

## 从刻度跳到一轮问答

[对话索引](../../apps/client/src/pages/chat/turn-index.ts)只读取[消息列表](../../apps/client/src/pages/chat/conversation-timeline.tsx)已加载、合并过插话的行。每条独立用户消息开始一轮，多条回复归入同一轮。开头单独出现的回复可以定位，但不计入四次提问的显示门槛。系统通知不单独生成刻度，预览只截取公开正文。加载更早消息时，按消息 ID 重新对应轮次，不另行请求主机历史。

[左侧刻度](../../apps/client/src/pages/chat/conversation-outline.tsx)随可见首行标出当前轮，跟随最新消息时标出末轮。点击后按该刻度的消息 ID 解析最新列表下标，沿用手动导航的脱离跟随逻辑。新输出不会把读者带走。发送消息或回到最新时恢复跟随。见[长目录与短对话](../../apps/client/test/conversation-layout.test.tsx)、[定位后收到新输出](../../apps/client/test/timeline-follow.test.tsx)和[分轮规则](../../apps/client/test/turn-index.test.ts)。

## 草稿读取和历史编辑

[草稿控制器](../../apps/client/src/pages/chat/composer-draft.ts)读取失败时保留原始数据，等用户重试成功后再允许写入。迁移先确认新键写入成功，再清除旧键。[历史编辑器](../../apps/client/src/pages/chat/composer-rewind.tsx)只编辑目标消息的正文，原稿和上传队列留在原会话。取消或提交成功后显示原稿，提交失败保留编辑内容。撤回排队消息、申请编辑锁或原位编辑与保存期间，暂停历史编辑入口，避免卸载持有锁和原稿的输入框。验证见[存储故障测试](../../apps/client/test/composer-storage.test.tsx)和[跨聊天交互测试](../../apps/client/test/chat-task-navigation.test.tsx)。

## 运行中收到排队消息

[Engine](../../apps/host/src/conversations/engine.ts) 把排队消息的正文、文件说明和运行时支持的图片交给下一轮。插话组装上下文时略过仍在等这个智能体处理的用户消息。任务的输入仍由任务调度器逐条投递。

普通聊天与任务聊天都按[收到插话的轮次](../../apps/host/src/conversations/execution.ts)判断拒收后能否排队。用户已经停止该轮时，迟到的拒收结果只修正原消息的插话归属，不再创建回复或唤醒下一轮。停止之后新发的消息正常投递。自然结束或主机关机期间未送达的插话仍可排队恢复。验证见[任务与单聊双连接测试](../../apps/host/test/task-runs.test.ts)和[轮次控制测试](../../apps/host/test/conversation-execution.test.ts)。

[Live.enqueue](../../apps/host/src/sessions/live.ts) 在运行时接受排队输入时返回该轮的完成结果句柄。会话结束后，排队方仍能通过它等到结果。[HeldRecalls](../../apps/host/src/conversations/recall.ts) 按接收者暂留投递顺序，直到所有撤回请求和时间线删除有了结果。

撤回只对时间线末尾、所有回复仍由运行时排队保管的消息生效。如果等待撤回时有新消息到达，或有接收者未同意撤回，保留原消息，已撤出运行时的回复在原位置改走普通投递。撤回失败不表示对方已经读过。回归用例见 [held-messages.test.ts](../../apps/host/test/held-messages.test.ts)。

## Claude Code 恢复时的后台通知

Claude Code 恢复会话时，后台任务通知可能先于刚提交的输入完成。收到原生排队回执后，[promptEvents](../../apps/host/src/sessions/prompt-events.ts) 等对应输入开始，或等明确包含该输入的结果。在此之前，通知自己的输出和结束事件不会写成用户请求的回复。输入被撤销或进程退出仍会结束等待。未报告排队的旧版 CLI 沿用原有行为。

SSH 重连从保留的记录重建待处理输入，任务状态观察也读取游标之前的记录，正文只从已保存位置续接。回归见 [Claude 回合](../../apps/host/test/claude-prompt.test.ts) 和 [SSH 任务续跑](../../apps/host/test/ssh-agents.test.ts)。

## 运行时用量

[宿主价格目录](../../apps/host/src/usage/pricing.ts)按供应商、模型与自定义覆盖查价。[Blood](../../native/core/usage.blood) 负责阶梯价与缓存节省计算、累计计数重置与差分（经 [counters.ts](../../apps/host/src/usage/counters.ts)），以及多行批量按[用量分组](../../apps/host/src/usage/aggregate.ts)独立累计，按来源、父会话和状态区分估算、子请求和失败。非负且有限的供应商报价优先，推理量已包含在输出中。任务与会话保留“无报价”和“零费用”的区别。验证见[计价和分组测试](../../apps/host/test/native-usage.test.ts)与[计数测试](../../apps/host/test/usage-counters.test.ts)。

[独立 Blood 主机](../../native/server/host_db.blood)的 `usage.requests` 和 `usage.summary` 读取账本中的供应商报价。缺少有效报价时，仅采用 `price_known = 1` 的有效存储费用，不按当前目录重新计价。明细以 `priceKnown` 区分零价和未知价。汇总用 `unpricedCount` 记录未知价的请求数，已知费用先相加，再四舍五入到微美元（`costMicros`）。账本[写入路径](../../native/server/host_db_dispatch.blood)跳过零 token 补录行，并在落库时直接结合内存缓存目录与自定义单价计算 `cost` 和 `price_known`（主机启动时预热目录并重算历史未定价行）；[模型归一化](../../native/server/domain_usage_pricing.blood)剥离已知运行时、当前 `provider` 及 `acp.<slug>` 前缀，零 token 无报价行按 0 美元已定价处理，非零 token 模糊别名保持未定价。见[主机接口回归](../../apps/host/test/blood-n7-client-parity.test.ts)和[复盘 267](../../postmortem/267-usage-pricing-prefix-and-zero-rows.md)。

本机与 SSH 机器都使用 [codexRequests](../../packages/runtimes/src/native-usage.ts) 读取 Codex 原生日志。事件类型可写在载荷之后。响应按回合和输入、输出数量寻找对应计数，逐条核对可选的缓存和推理用量。累计计数的差额只在同一回合内扣减，压缩记录单独统计。见[解析测试](../../packages/runtimes/test/native-usage.test.ts)和[记账测试](../../apps/host/test/request-usage.test.ts)。

运行时按累计数上报用量时，[Fold](../../apps/host/src/sessions/fold.ts) 每轮只记差数，「到上一轮为止已计入的数」作为基线存在会话的 `charged_usage` 里。这个基线在、却读不出来时（写入被截断、不是一份基线）当作未知，不当作 0：下一轮每个计数器的第一次上报只用来对齐起点、不计入，主机日志记一行，之后的轮次照常只记差数。见 [fold-usage.test.ts](../../apps/host/test/fold-usage.test.ts)。

## 图片输入能力

独立 Blood 主机在 [api_start_acp_turn](../../native/server/host_api_turns.blood) 打开或复用会话之后，才按 ACP `initialize` 协商得到的权威三态能力 `sess.engine.capabilities.images == .Some(true)`（本机直连、本地 Broker 与远端 SSH 守护进程一致）决定 `HostAttachmentTarget.takes_images`，再调用 [host_compose_chat_turn_prompt](../../native/server/host_api_prompt.blood) 或 [host_build_task_briefing](../../native/server/host_api_prompt.blood) 组装提示词与图片块。支持视觉的运行时收到 `open it at <path>` 与图片块（远端先经 `ssh_put_bytes_env` 推送，再由 [api_remote_build_prompt_params](../../native/server/host_api_remote.blood) 随 `session.control(op: "prompt")` 透传；内联 Base64 超过 2.5 MiB 时自动改为执行机本地 `{ mimeType, path }` 引用并由 [broker_parse_prompt_images](../../native/server/broker_rpc_dispatch.blood) 读取编码，出站 `session/prompt` 行上限为 64 MiB）；不支持视觉的运行时优雅降级为 `this runtime takes no images` 而不中断本轮；历史背景行通过 `include_image_blocks: false` 保留路径而不重复编码旧图；任务执行聊天经 `host_attachment_owner_for_conv` 与 `conversations.attach`/`conversations.send` 共用 `.Task` 附件目录。受限 Claude/Codex Leader（[leader_acp.blood](../../native/server/leader_acp.blood)）声明 `promptCapabilities.image: true` 并分别编码为 Anthropic Base64 `image` 块与 Codex `ImageUserInput` `data:` URL。验证见 [w3d2_turn_assembly_tests.blood](../../native/server/w3d2_turn_assembly_tests.blood)、[leader_acp.blood](../../native/server/leader_acp.blood) 与[复盘 266](../../postmortem/266-remote-image-delivery-and-vision-capability.md)。

## 上下文来源与精确分项缓存

[迁移 0069](../../apps/host/src/migrations/0069-session-context-sources.sql) 在 `session` 表增加 `context_sources_json`、`context_breakdown_json` 与 `context_breakdown_at`（不加入热路径 `COLUMNS`，仅按需读写）。[Sessions](../../apps/host/src/sessions/index.ts) 与 [context-sources.ts](../../apps/host/src/sessions/context-sources.ts) 将「上下文来源」分为两层：

- **宿主已注入来源（跨全运行时、冷态/休眠可用）**：在 `#openRuntime` 记录实际被运行时接受的指令（`appendSystemPrompt` / 首轮 `firstTurn` / 恢复 `keptOnResume` 及字符规模）、Rust 构建加速提示、MCP 服务器、附加目录、禁用工具/受限模式；在 [Engine](../../apps/host/src/conversations/engine.ts) 与 [TaskConversation](../../apps/host/src/tasks/conversation.ts) 记录最近一轮注入的记忆、Leader 与位置说明、共享任务报告、简报/迁移历史及附件与产物；对升级前尚未记录过的冷态会话，按数据库配置派生 `basis: "configured"` 基线，明确标注按字符规模统计、非模型精确计费 token。
- **运行时精确分项与快照缓存（按能力渐进增强）**：`sessions.<id>.liveFacts` 发布 `contextBreakdown` 布尔能力位（`live.session.contextBreakdown !== undefined`）。`sessions.breakdown` 支持可选参数 `includeRuntime`（默认 `true`；`false` 仅读宿主来源与已缓存快照，不触发 OAR 精确查询）。仅在会话存活且支持时按需调用一次 `Session.contextBreakdown()` 并按会话持久化最近快照（更换 `native_id` 时清零）；空闲回收或重启后返回带时间戳的缓存快照（`status: "cached"`），实时读取失败时保留宿主来源与已有快照并返回可读错误，解析失败视为未知。客户端 [ContextSourcesView](../../apps/client/src/pages/chat/context-sources-view.tsx) 由 [ContextTray](../../apps/client/src/pages/chat/context-tray.tsx) 与 [MemberContext](../../apps/client/src/pages/chat/run/member-context.tsx) 共用。验证见 [context-sources.test.ts](../../apps/host/test/context-sources.test.ts) 与 [composer-tone.test.tsx](../../apps/client/test/composer-tone.test.tsx)。

## 约束

- 给人看的失败原因是一句英文，不含状态码和堆栈。运行时原话留在日志和该行的 `error` 里。
- 声明不接受主机工具的运行时，轮到它执行任务时才失败，时间线上留一句说明。
- 空闲会话会被收掉。收一个会话不取消同一台机器上另一个会话里的任务运行。

## 现有验证命令

- `pnpm test` 覆盖会话的开、停、折叠和任务运行（`apps/host/test/task-runs.test.ts` 以及聊天相关的 host 测试）。运行时用 oar 的脚本化实现，不起真实的模型进程。
- 客户端不验证会话引擎。界面只画主机已经推过来的时间线。

[SessionWork](../../packages/runtimes/src/session-work.ts) 将原生任务的生命周期与父回复分开。Codex 的子线程重新开工时由子线程上报，完成时由父线程上报；主机在 [NativeChildren](../../apps/host/src/sessions/native-children.ts) 中按同一 `childKey` 分流子线程的公开 `text_delta`、`model` 与 `tool_call_*` 事件，不污染父会话转录与计费基线，跨轮重新开工（`completed` → `running`）按轮次追加而不覆盖旧轮次。Claude Code 前台与后台（父回合结束后）子智能体按完整 `agentPath` 归集，嵌套孙智能体保留 `parentId` 与 `depth` 层级而不拍平；`task_started` 确立的显式标题作为稳定的 `name` 保留，后续 `task_updated` 中的瞬时工具进度描述（如 `system/task_progress` 的 `Running ...`）不覆写已确立标题且无其他状态变化时不产生冗余广播。Mistral Vibe 的启动来自父会话 ACP 上 `agents.spawn` 的结构化 `_meta`，由锁定的 OAR 补丁投影成 `task_started`，标为 `summary_only` 且 `noTerminalEvent: true`；`agents.list` 与失败的 `agents.spawn` 不产生条目。Antigravity（`agy acp`）的启动来自父会话 ACP 上 `invoke_subagent` 确认创建的 `tool_call_update`（`status: "completed"` 且非错误），由同一 OAR 补丁（`antigravityTaskViews`）投影成后台 `task_started`（提取 `Role`/`TypeName`/非 `inherit` 的 `Model` 与可选 `childSessionId`，存在 `childSessionId` 时直接作为 `taskId`），在 [NativeChildren](../../apps/host/src/sessions/native-children.ts) 中标为 `summary_only` 且 `noTerminalEvent: true` 并附带脱敏截断后的 `Prompt` 摘要；未确认的 `in_progress`、失败或取消的调用、`define_subagent`、`send_message` 及 `manage_subagents list` 均不产生幽灵条目。在父工具层，[NativeChildren](../../apps/host/src/sessions/native-children.ts) 额外处理 Antigravity `manage_subagents` 的 `kill`（按 `ConversationIds` 精准收敛为 `stopped`，并与 OAR `task_ended` 幂等去重）、`kill_all` 以及 `list` 返回的结构化 JSON 列表（同步 `unspecified`/`stopped`/`completed`/`failed`/`idle` 等非运行态与显式空列表，同时为无初始 `childSessionId` 的唯一匹配条目补绑会话 ID；缺失或非 JSON 输出视为未知，不做文本猜测）。因 Antigravity 与 Mistral Vibe ACP 不转发子回合结束事件，[SessionWork](../../packages/runtimes/src/session-work.ts) 不将其启动长期挂在 `#active` 中，避免空闲 CLI 进程泄漏或阻塞旧代 `SessionBroker` 排空；同时 [Live](../../apps/host/src/sessions/live.ts)、[Sessions](../../apps/host/src/sessions/index.ts) 与 [Tasks](../../apps/host/src/tasks/index.ts) 在父轮次结束（`completed` → `completed`，`aborted`/`failed` → `stopped`）、任务进入 `in_review`/`done`/`cancelled`、进程退出/关闭/释放（在 `dispose` 前即完成收敛）以及主机重启恢复（`recoverNativeChildren` 与新开非重接会话水合前）对 `noTerminalEvent: true` 或失去活进程的未收敛条目做确定性收敛并写回 SQLite、推送给客户端，不再永久停留在 `running`；客户端在 [children.tsx](../../apps/client/src/pages/chat/children.tsx)（`effectiveNativeChildStatus`）对旧主机遗留的 `noTerminalEvent` 且父会话已结束的条目同样兜底收敛展示。子智能体历史通过 SQLite 持久保留。

[NativeChildSteps](../../apps/host/src/sessions/native-child-steps.ts) 负责步骤脱敏和预算裁剪。[原生子会话存储](../../apps/host/src/sessions/native-child-store.ts)合并流式写入，从 SQLite 读取历史详情，并在恢复时收尾。见[步骤与详情测试](../../apps/host/test/native-children-detail.test.ts)。

[迁移 0052](../../apps/host/src/migrations/0052-native-children.sql) 在 `session_native_child` 中按父会话持久化有界的子智能体元信息与脱敏、截断后的公开步骤快照（单会话最多 24 个子智能体、单子智能体最多 200 步及 128 KiB 上限、单步输出上限 4000 字符），随任务或会话删除级联清理；不下发未脱敏原始帧。单步文本/工具输入输出裁剪只记在对应步骤上（如 `step.outputTruncated`、`step.truncated`，工具卡片内显示局部「预览已截断」），不触发子智能体全局 `size_limit` 警告横幅；仅当触及 200 步或 128 KiB 总保留预算时才记为 `step_limit` / `size_limit`。`sessions.<id>.nativeChildren` 仅广播轻量摘要（进程空闲释放、`letGoTask` 或重启后回退读 SQLite 摘要列，不重建已清理的 worktree）。按需明细通过 `sessions.nativeChildDetail` 校验 `session`、`childKey` 及可选的 `taskId`/`conversationId` 归属，返回历史快照、`seq` 游标与动态只读流目标（经现有 `Wire` `FramePacer` 按 `meta`/`committed`/`tail` 分节合批推送，页签关闭即退订）。SSH 与本机 `SessionBroker` 重连经 `rejoinBackground`、分段 WAL/Ring 与 `nativeWorkPrefix` 恢复并发子智能体，早期记录淘汰时显式标出 `prefix_evicted`，收到 `session.gap` 时显式标出 `session_gap` 并通过 `Mirror.resync` 降级重对齐继续流式接收。

## 本机 MCP 按行转发

本机直连和远端的无凭据 MCP 进程共用[套接字转发器](../../packages/mcp-bridge/src/socket-shim.mjs)。本机 Broker 与 SSH 的帧代理也通过[同一读取器](../../packages/mcp-bridge/src/line-reader.mjs)调用 [Blood](../../native/core/mcp.blood) 处理分行和字节上限。SSE 由 Blood 拼接数据字段、去除首尾空白并跳过空事件。[主机桥接层](../../packages/mcp-bridge/src/local-bridge.ts)管理凭据、上游 HTTP 和请求关联。已发出的调用不因转发器退出而重试。验证见[本地桥接测试](../../apps/host/test/local-mcp-bridge.test.ts)。

## 本机独立 SessionBroker 与重启无缝接回

本机默认通过 [LocalDaemon](../../apps/host/src/local-daemon/index.ts) 按需拉起脱离宿主进程的 [SessionBroker](../../apps/host/src/local-daemon/broker-main.ts)（复用 `@yuki/remote/daemon`、`build: "host"` 保留含 `pi` 在内的全部本机运行时，直连本机 Unix Socket / Windows Named Pipe，MCP 桥走 [local-mcp-shim.mjs](../../apps/host/src/local-daemon/local-mcp-shim.mjs)）。本机 `pi` 运行时在 [offer.ts](../../packages/runtimes/src/offer.ts) 中默认以 OAR 的 `createPiRuntime({ execution: "subprocess" })` 独立子进程模式运行（可通过 `YUKI_PI_IN_PROCESS=1` 回退），防止单条 `pi` 会话异常或内存泄漏拖垮共享的 `SessionBroker` 进程。

本机 Broker 与 SSH 共用 [Antigravity Leader 启动保护](ssh-hosts.md)。若 yuki 桥接带着未答请求断开且没有新连接接管，守护进程在发布会话前释放它。主机只在收到专用拒绝码后重试一次。旧代 Broker 不发送该码，原有会话继续按旧行为运行。验证见[启动与接管测试](../../apps/remote/test/leader-preload.test.ts)。

每个主机版本按构建指纹（`defaultBrokerFingerprint()`，兼容 monorepo 源码树与 `pnpm deploy` 打包目录，按本机入口、`@yuki/remote` 与 `@yuki/runtimes` 及其工作区生产依赖的相对文件名和内容哈希，覆盖 MCP 代理、记录模块和资源库 SQL，另计安装后 OAR 的代码与版本，搬迁不变）在 `<dataDir>/local-daemon/gen-<fingerprint>/` 下隔离运行并在 `generations.json` 索引代次。打包后的桌面宿主（`YUKI_PACKAGED=1`、非 Windows）启动 Broker 时自动附带 `--login-shell` 以补齐登录 Shell `PATH` 与运行时环境。主机启动时先完成 `startMcp()` 与 `sessions.useMcp(mcp)` 再执行 `ssh.resume()`、`product.recover()` 与 `rejoinMachine()`，并订阅 `localDaemon.onChange` 以防连接瞬态（`"trying"`）导致接回挂死，确保接回的本机 Broker 与 SSH 会话保留 HTTP MCP Catalog 桥；主机停机时先 `ssh.halt()`、停 Relay 与更新器、撤回已排队但未开工的 hold 并标记 `sessions.closing()`，随后经 `sessions.detachRemote({ deferToolClose: true })` 先同步将所有远端/Broker `Live` 置为 `#detached = true`，紧接着 `localDaemon.detach()` 断开客户端 socket，再关闭延迟释放的宿主 HTTP MCP 工具端口，使停机窗口既无误判 `failed` 竞态，又让在途 MCP 工具调用平稳进入守护进程的 `mcpHoldMs` 挂起与幂等重放窗口。带凭据的 stdio MCP 服务器在拒绝 `mcpServerCredentials` 的运行时上由本机 `SessionBroker`（[daemon.ts](../../apps/remote/src/daemon/daemon.ts)，`build === "host"`）通过 [selectMcpServers](../../apps/remote/src/daemon/permissions.ts) 合并 `login.overlay` 后本地桥接，随会话生命周期管理。

[SessionStore](../../apps/host/src/sessions/store.ts) 重开新守护进程流时重置 `remote_seq`，并在重接时自愈历史陈旧游标（`remote_seq > ringLastSeq`，同步落库清零 `remote_seq = NULL`）；`Live.#finish` 主动刷盘 `remote_seq`，`Live.prompt` 在发送新提示词前将上一轮已推进但未落库的内存游标安全落库；`session.attach` 通过 `rootTurnRunning(entry)` 仅上报根回合/待处理 Prompt 的真实运行态（排除后台子智能体与 60s 静默窗口），使裁剪窗口跳过 `turn_started` 时仍准确判定 `underWay` 且主回合结束后立即回到 `false`，并通过 `pendingRequests` 恢复早于 `skipBefore` 的未决 `toApp` 交互提问；[Engine](../../apps/host/src/conversations/engine.ts) 的 `#scheduleHeld` 在 `outcome.detached` 时不再误标为 `stopped`，[ReplyRecovery.#rejoin](../../apps/host/src/conversations/reply-recovery.ts) 按 `isSoloChat` 保留独立自由聊与 Leader 聊的 `hostQuestions`，当 `resumed === null` 且未写入 `runFrom`（Prompt 从未送达守护进程）时按中断诚实结算而不标为 `done` 也不误发续跑。

主机升级或重启时只断开客户端连接而不终止 Broker；新主机启动经 `tryConnectExisting()` 自动探测同代、旧代及 Phase-2 单 socket 遗留 Broker：同代作为当前代接管，仍有活跃或未读会话的旧代作为排空代（draining legacy）继续托管存量会话直至完成，空载旧代通过 `daemon.stop({ ifIdle: true })` 请求停机。[本机代理管理器](../../apps/host/src/local-daemon/index.ts)共用同一代的在途握手，主机停止后不再登记晚到的连接。旧代仅在确认已空闲停机后清理目录，断线或拒绝停机时保留接回所需的文件，见[复盘 099](../../postmortem/099-local-daemon-lifetime.md)；所有新开会话及旧会话完成后的后续轮次自动路由到当前新代 Broker。由于本机已打开 `nativeId` 的任务与普通聊天均由 `SessionBroker` 托管，`product.interruptible()`（[product.ts](../../apps/host/src/product.ts)）与 `tasks.localRuns()`（[tasks/index.ts](../../apps/host/src/tasks/index.ts)）不再阻塞普通升级（仅保留尚未完成启动的 `starting` 窗口、本机定时任务及禁用 Broker 模式）。下次启动自动接回存活的本机任务运行（[TaskRunner](../../apps/host/src/tasks/runner.ts)）、进行中的普通聊天回复（[Engine.rejoinMachine](../../apps/host/src/conversations/engine.ts) + [Sessions.resumeChat](../../apps/host/src/sessions/index.ts)）与后台原生子智能体（`rejoinBackground`）。手动派发的子智能体元信息经[迁移 0061](../../apps/host/src/migrations/0061-manual-children.sql) 持久化至 `session_manual_child`，在 `Live.detach()` 时不终止远端/Broker 子进程。挂起的 `toApp` 交互提问由守护进程跟踪并随 `session.attach` 重放，[Live.watchAsk](../../apps/host/src/sessions/index.ts) 立即恢复等待态。`supervisor.mjs` 在主机非预期崩溃时按指数退避自动拉起并带滑动窗口熔断；`cursor-cli.ts` 通过 [guardProcessGroup](../../packages/runtimes/src/process.ts) 防止父进程异常终止后遗留孤儿进程。验证见 [agent-resilience.test.ts](../../apps/host/test/agent-resilience.test.ts)、[broker-reattach-fixes.test.ts](../../apps/host/test/broker-reattach-fixes.test.ts)、[offer.test.ts](../../packages/runtimes/test/offer.test.ts)、[native-children.test.ts](../../apps/host/test/native-children.test.ts) 与 [native-children-detail.test.ts](../../apps/host/test/native-children-detail.test.ts)。

## 不可逆中断回合的单次安全自动续跑

当且仅当活进程已确认不可逆消失无法无损接回（例如整机重启、本机 `SessionBroker` / CLI 进程崩溃或 OOM、非 Broker 进程内宿主意外崩溃，或在线守护进程返回 `{ gone }`）时，主机无需新增数据库迁移或热路径写盘，直接基于既有持久化运行状态（聊天：`status === "working"` 且写入了 `runFrom`；任务：`status === "running"`、`agentId === null`、`!reported`、`!asked`；且原会话未退休并拥有 `nativeId !== null`）通过纯函数规划器 [interrupted-turn-continuation.ts](../../apps/host/src/sessions/interrupted-turn-continuation.ts) 提供单次安全自动续跑兜底：

- 存活的 `SessionBroker` 与 SSH 守护进程始终优先无损接回；进程内模式优雅 `stop()`、正常完成、普通失败、用户主动停止、`waiting_for_input` / `ask_user` 以及 SSH 机器离线均绝不触发自动续跑。
- 绝不重放原用户 Prompt 或任务说明：先将旧回合结算为中断（`restart` / `run_failed`），再以确定性系统消息 ID `yuki-continue-<interruptedTurnId>`（`data.event = "interrupted_turn_continuation"`，客户端通过 [system-notice.ts](../../packages/client-contracts/src/system-notice.ts) 与 [system-notice.tsx](../../apps/client/src/pages/chat/system-notice.tsx) 渲染双语轻提示）向原会话发送字面量 `continue` 并继承原运行配置。
- 严格至多自动续跑一次且幂等：以 `yuki-continue-` 前缀同时阻断重复创建与“续跑本身再被中断→崩溃循环”；对话/任务/项目已归档、任务不可执行、存在更新的用户消息或待发队列非空时一律跳过（人类优先）。验证见 [interrupted-turn-continuation.test.ts](../../apps/host/test/interrupted-turn-continuation.test.ts) 与 [product.test.ts](../../packages/client-contracts/test/product.test.ts)。

## 隔离账号 Profile 生命周期

- 绑定了独立账号 Profile（[runtime-profiles.ts](../../apps/host/src/runtime-profiles.ts)）的会话与手动子智能体（`sessions.subagent`）在本机通过主机准备的 `0o700` 目录与环境覆盖注入，在 SSH 远端经不透明 `profile` 引用由远端守护进程制备，并随 `session.attach` 与 `already_exists` 保留/核对 `profileId` 身份，防止重连丢号或跨账号接管；Codex 原生用量补账（`reconcile` / `session.nativeUsage`）同步解析对应 Profile 的隔离目录。
- 重新登录或退出登录后自动释放该 Profile 下空闲的 CLI 进程；删除 Profile 时先在数据库原子置入删除态阻断新绑定与新登录、取消并等待进行中的登录流程退出、校验原生 `logout` 结果（未确认或失败时保留目录与重试/强制删除入口，绝不静默伪造清理成功），同时保留历史对话与任务记录并在后续复用已删 Profile 时快速失败。

[registerProduct](../../apps/host/src/product.ts) 在创建服务后用 `sessions.connectProduct` 一次接入会话工具、浏览器工具和用量通知。技能位置回调从当前主机的资源记录读取已启动的技能服务。各领域注册操作并立即登记对应的注销函数。完成装配后才调用 `recover`。中途出错时，产品释放已经登记的资源，主机按[清理顺序](../../apps/host/src/host-resources.ts)释放其余资源。验证见[装配失败](../../apps/host/test/product-dispose.test.ts)和[启动回滚](../../apps/host/test/host-startup.test.ts)。
