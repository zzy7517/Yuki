# 代码坏味道清单

2026-12-26 对照 `246e640b` 与本轮工作区复核了原来的 74 条记录。移出 10 条，补入 2 条重复实现，现存 **66 条**，其中重复 14、职责 28、缝隙 18、状态 3、出错 1、死码 2。另有 9 个架构候选。

每行链接到当前源码入口，按函数或字段名定位。编号沿用 #156、#178、#250 历次走查的编号，已移出的编号保留在历史记录中。影响和成本是维护估计，单项表示只估了影响。尚待验证的运行时行为列在第 9 节。

## 1. 最值得先做的

1. **明确消息和会话写入边界。** 先列出所有读取消息 JSON 的 SQL，再为参与者绑定和重绑补同一组序列号测试。涉及缝隙 7、17、18。
2. **核对远端运行的可见性。** 模拟主机离线、远端正在执行计划时归档和删除项目，记录主机收到运行状态的时点。涉及职责 29、缝隙 48。
3. **统一任务创建和技能目录规则。** 给任务板与工具输入同一组缺省参数，为技能复制、哈希和扫描准备同一棵目录。涉及重复 2、34、62。
4. **缩小客户端的耦合面。** 优先处理仍很宽的聊天组件接口和 ui、components 的双向依赖。涉及职责 11、35 和缝隙 28、29、52。

### 可读性基线

[扫描脚本](../scripts/readability.mjs) 对提交与工作区使用同一套规则。下表按指标独立统计，同一函数可能同时出现在多行。可用 `pnpm readability --details` 定位。具体口径见[开发说明](development.md#可读性检查)。

| 指标                       | `246e640b` | 本轮工作区 |
| -------------------------- | ---------- | ---------- |
| 扫描的 TypeScript 文件     | 1042       | 1058       |
| 文件至少 1000 行           | 75         | 74         |
| 函数跨度至少 300 行        | 157        | 154        |
| 分支至少 40 个             | 24         | 22         |
| 控制流嵌套至少 6 层        | 9          | 7          |
| 形参至少 7 个              | 18         | 16         |
| 达到扫描阈值的相同函数体组 | 3          | 2          |

## 2. 同一条规则写了几份

| 编号   | 源码入口                                                                                           | 现状与影响                                                                                                                                                  | 影响 / 成本 |
| ------ | -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| 重复2  | [host/tasks/board.ts](../apps/host/src/tasks/board.ts)                                             | 任务创建时，任务板、`conversation-tools.ts` 和 `tools.ts` 分别校验入参、选择默认值和构造错误。新增字段要核对三个入口。                                      | 中/中       |
| 重复9  | [host/ssh/shell-places.ts](../apps/host/src/ssh/shell-places.ts)                                   | `resolveShellPlace`、`listShellPlace` 与 `walkShellPlace` 在远端用 shell 实现目录规则，需与 places 和 reposcan 的本地实现对照。                             | 中/大       |
| 重复17 | [client-contracts/composer-menu.ts](../packages/client-contracts/src/composer-menu.ts)             | `fuzzyScore` 与 `places/match.ts` 的路径匹配分开打分。若预期排序不同，需要把差异写进例子。                                                                  | 中/中       |
| 重复27 | [remote/daemon/errors.ts](../apps/remote/src/daemon/errors.ts)                                     | Rust 的环境与错误处理已共用。运行时错误仍由守护进程生成 `kind`，由主机 `ssh/runtimes.ts` 的 `rebuildRemoteError` 另行解码。                                 | 中/中       |
| 重复34 | [machine-library/skills/files.ts](../packages/machine-library/src/skills/files.ts)                 | 文件复制、哈希与 `skills/more.ts` 的目录扫描各有过滤规则。检查 `venv`、隐藏目录和依赖目录在每条路径下是否应该保留。                                         | 中/中       |
| 重复43 | [client/components/editor/selected-text.ts](../apps/client/src/components/editor/selected-text.ts) | 选区取文与 `view-source.ts` 分别遍历文档节点。新增节点要核对复制、选区和展示路径。                                                                          | 中/中       |
| 重复47 | [client/services/time-format.ts](../apps/client/src/services/time-format.ts)                       | 时间显示中的语言判断和 `i18n` 目录、`localizedText` 内联文案并存，文案检查难以覆盖所有分支。                                                                | 中/小-中    |
| 重复62 | [host/tasks/graph.ts](../apps/host/src/tasks/graph.ts)                                             | 任务图、任务板和草稿校验各自使用普通错误或 `Refusal`。同一拒绝原因出现在哪一层会影响调用方拿到的错误形状。                                                  | 中低/中     |
| 重复66 | [client/services/features.ts](../apps/client/src/services/features.ts)                             | `useFeatures` 混用精确操作名、前缀匹配与首次连接前的不同默认值。补入口时容易选错未连接状态。                                                                | 中低/中     |
| 重复76 | [host/tasks/workspace-git.ts](../apps/host/src/tasks/workspace-git.ts)                             | 聚合路径共用 reposcan 的 `workspace-ops.ts`，本地回退路径仍单独解析 Git 输出和差异，改动要覆盖两条路径。                                                    | 中/中       |
| 重复78 | [host/schedules/index.ts](../apps/host/src/schedules/index.ts)                                     | 两端已共用 `runScheduledPrompt`。本机 `createLocalWorktree` 与远端 `daemon/schedules.ts` 的 `createScheduleWorktree` 仍分别管理工作树，调度循环也分开维护。 | 中/中       |
| 重复84 | [client/pages/settings/overview.ts](../apps/client/src/pages/settings/overview.ts)                 | 区段描述已统一可见性、提示和订阅目标。面板选择仍在 `settings.tsx`，实时目录摘要仍会订阅可用区段并创建运行时列表。按需加载前应先验证摘要需求。               | 中低/小-中  |
| 重复85 | [client/pages/projects/add/clone-step.tsx](../apps/client/src/pages/projects/add/clone-step.tsx)   | `cloneFailureText` 与 `pages/projects/git-checkout-dialog.tsx` 的函数体相同。新增克隆错误时要对照两个弹窗。                                                 | 低/小       |
| 重复86 | [host/plugins/code-review/index.ts](../apps/host/src/plugins/code-review/index.ts)                 | `codeReview.get` 和 `plugins/diff-explain/index.ts` 中的 `diffExplain.get` 都根据目录与版本参数选择精确报告或最新报告。需同步维护回退条件。                 | 低/小       |

## 3. 一个模块管了太多事

| 编号   | 源码入口                                                                                           | 现状与影响                                                                                                                                | 影响 / 成本 |
| ------ | -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| 职责1  | [host/product.ts](../apps/host/src/product.ts)                                                     | 会话事件已在恢复前统一连接与释放。`Engine` 构造参数里的 `scheduleFor`、工作区查询等闭包仍引用稍后构造的 `tasks`，调用时机影响初始化顺序。 | 中/中       |
| 职责2  | [host/sessions/index.ts](../apps/host/src/sessions/index.ts)                                       | 启动参数与重试逻辑已经收拢。会话视图与工具选择仍由 Sessions 共同处理，回复执行与停止仍由 Engine 协调。                                    | 中/大       |
| 职责3  | [machine-library/skills/index.ts](../packages/machine-library/src/skills/index.ts)                 | `Library` 既是外部服务，又给 `skills/more.ts` 提供大量辅助操作。后者只导入类型，问题在接口范围。                                          | 中/大       |
| 职责4  | [remote/daemon/daemon.ts](../apps/remote/src/daemon/daemon.ts)                                     | 各组 RPC 已分离，MCP 桥接的归属、重接与超时仍由守护进程协调，需与 `daemon-state.ts` 一起读。                                              | 中/中       |
| 职责6  | [client-contracts/context-usage.ts](../packages/client-contracts/src/context-usage.ts)             | 契约包除数据类型外还提供 `displayContext`、`displaySpend`、`composer-draft.fileSize` 和 `tool-shape.summarizeArgs` 等展示规则。           | 中/中       |
| 职责7  | [reposcan/layerfs/workspace.ts](../packages/reposcan/src/layerfs/workspace.ts)                     | 工作区直接启动子进程。安装、清理与依赖处理也各自调用系统工具，无法只替换一处进程入口来测试失败分支。                                      | 中/中-大    |
| 职责8  | [client/pages/settings/mcp/server-form.tsx](../apps/client/src/pages/settings/mcp/server-form.tsx) | `ServerForm` 同时处理草稿、校验、JSON 切换、请求构造与提交。字段变化时很难单独验证格式转换。                                              | 中-低/小    |
| 职责9  | [host-core/pipe/wire-service.ts](../packages/host-core/src/pipe/wire-service.ts)                   | `Wire` 同时提供操作注册和传输能力，还公开 `registry`、`state`。普通业务模块可以接触到连接内部状态。                                       | 中          |
| 职责10 | [client-contracts/wire.ts](../packages/client-contracts/src/wire.ts)                               | 客户端的连接状态机仍与共享数据形状在同一个包内发布，协议变更和客户端重连行为共用一个发布边界。                                            | 中          |
| 职责11 | [client/pages/chat/conversation.tsx](../apps/client/src/pages/chat/conversation.tsx)               | 选择器和任务会话参数已分组。`ConversationTimeline` 与 `Composer` 仍分别接收大量可选值和回调。继续按实际调用场景检查互斥组合。             | 中          |
| 职责12 | [client/pages/chat/members.tsx](../apps/client/src/pages/chat/members.tsx)                         | `AgentPicker` 已区分互斥模式。`StewardMenu` 仍用 1500 毫秒计时器清除切换中的乐观显示，慢响应下要核对回显。                                | 低          |
| 职责13 | [host-core/pipe/state-sender.ts](../packages/host-core/src/pipe/state-sender.ts)                   | `pending` 为单个订阅者重新取得快照，`wire.ts` 为每个区段计算版本。批量 `push` 可以共享快照，按连接调度的路径仍要单独评估成本。            | 中          |
| 职责14 | [runtimes/cursor-cli.ts](../packages/runtimes/src/cursor-cli.ts)                                   | Cursor 的环境目录、MCP 写入、模型解析和会话启动同处一文件，修改命令行兼容规则需要翻阅多段无关逻辑。                                       | 中/中       |
| 职责16 | [client/app/workspace.tsx](../apps/client/src/app/workspace.tsx)                                   | 工作区入口同时组合窗口、返回键和 Escape、任务和设置路由、命令面板与通知。快捷键优先级依赖装配顺序。                                       | 中/高       |
| 职责18 | [client/services/attention.tsx](../apps/client/src/services/attention.tsx)                         | 标题、角标、已读基线和通知共用响应逻辑。手工生成的 `stamp` 决定哪些字段变动会触发提醒。                                                   | 低中/中     |
| 职责19 | [client/components/menu.tsx](../apps/client/src/components/menu.tsx)                               | `MenuSub` 在渲染期间向 `pages` 写入菜单项，上下文默认值也包含可变 Map。读者需要追踪注册和销毁时机。                                       | 中低/中     |
| 职责20 | [client/components/editor/systems.ts](../apps/client/src/components/editor/systems.ts)             | 文本系统在模块级创建插件实例，部分插件如 `plugins/quote.ts` 又在 `setup` 中保存编辑器句柄。共用实例前要核对每个插件的生命周期。           | 中/中       |
| 职责21 | [client/components/editor/markdown.ts](../apps/client/src/components/editor/markdown.ts)           | `fewerEscapes` 通过反复回读整篇文档校验转义，尝试上限为 120 次。长文性能取决于候选转义数量。                                              | 中/高       |
| 职责22 | [client/components/editor/view-source.ts](../apps/client/src/components/editor/view-source.ts)     | `markdownSource` 处理占位符和块结构时另行推断 Markdown 语法。解析器升级时需要对照代码块与附件混排。                                       | 中低/高     |
| 职责25 | [client/pages/chat/center-changes-tab.tsx](../apps/client/src/pages/chat/center-changes-tab.tsx)   | 差异行构建已提取到 `workspace-change-rows.ts`。加载并发、展开状态与视图同步仍分布在标签页和 `workspace-state.ts`。                        | 中/中-高    |
| 职责26 | [client/pages/projects/projects.tsx](../apps/client/src/pages/projects/projects.tsx)               | 项目筛选、批量操作和多端视图同处一个页面。详情页 `project-detail.tsx` 又同时管理目录、仓库、配置与归档弹窗。                              | 中/高       |
| 职责29 | [host/schedules/index.ts](../apps/host/src/schedules/index.ts)                                     | `HostSchedules` 同时负责操作注册、本地调度、执行结果物化、远端同步与事件处理。尤其需要核对断线和迁移时的归属。                            | 中/中-高    |
| 职责30 | [host/sessions/native-children.ts](../apps/host/src/sessions/native-children.ts)                   | 子会话的脱敏、持久化、轮次切分、实时投影和预算裁剪在同一模块内，历史与实时展示路径都依赖这些规则。                                        | 中/中       |
| 职责31 | [relay/server.ts](../apps/relay/src/server.ts)                                                     | 待配对连接的释放已交给 `pending-attaches.ts`。服务端仍兼管控制与数据连接，主机侧 `relay/bridge.ts` 同时维护配对、重连和数据通道。         | 中/中-高    |
| 职责32 | [reposcan/workspace-ops.ts](../packages/reposcan/src/workspace-ops.ts)                             | Git 输出解析、分支比较和工作区操作仍在同一文件，`workspaceDiffBatch` 同时处理多种差异来源和异常。                                         | 中/中-高    |
| 职责33 | [host/ssh/hosts.ts](../apps/host/src/ssh/hosts.ts)                                                 | `SshHosts` 仍一起管理机器记录、SSH 连接、资源状态和文件访问。配置导入与 shell 目录访问已经独立。                                          | 中/大       |
| 职责34 | [host/projects.ts](../apps/host/src/projects.ts)                                                   | 项目仍兼管目录绑定、在途工作判定和统计。任务操作注册、调度和收件箱已经拆分，任务板仍同时处理创建、依赖与流转。                            | 中/大       |
| 职责35 | [client/pages/chat/message.tsx](../apps/client/src/pages/chat/message.tsx)                         | 任务回报文本已复用契约。消息组件仍同时处理流式状态、排版和会话订阅，`navigation/chat-list.tsx` 仍编排分组、拖拽和菜单。                   | 中高/高     |

## 4. 层和层之间的约定

| 编号   | 源码入口                                                                                                 | 现状与影响                                                                                                                                                          | 影响 / 成本 |
| ------ | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| 缝隙1  | [client/pages/settings/usage.tsx](../apps/client/src/pages/settings/usage.tsx)                           | 编辑价格时按小写模型名匹配。主机 `usage/pricing.ts` 还展开供应商别名和模型名变体，展示与计费可能选中不同的行。                                                      | 中/中       |
| 缝隙4  | [client-contracts/operations.ts](../packages/client-contracts/src/operations.ts)                         | `OPERATION_ACTIONS` 以外仍定义 `PROVIDER_ACTIONS` 等兼容操作。只检查主目录无法判断这些操作在当前主机是否可用。                                                      | 中/中       |
| 缝隙7  | [host/projects.ts](../apps/host/src/projects.ts)                                                         | `#hasWorkInFlight` 跨查任务、消息和计划等多张表。修改运行状态、删除或归档规则时容易漏掉这些外部读取者。                                                             | 中高/中     |
| 缝隙10 | [client/services/problem-text.ts](../apps/client/src/services/problem-text.ts)                           | `readable` 通过文本形状决定是否采用主机错误原文。reposcan 的 `WorktreeFailure` 文案变化可能让具体原因变成通用提示。                                                 | 中/小-中    |
| 缝隙12 | [host/projects.ts](../apps/host/src/projects.ts)                                                         | 本机路径的 `compareKey`、SSH 的 `remoteKey` 与技能目录 `skills/place.ts` 对大小写有不同处理。需要按文件系统区分预期差异与错误。                                     | 中/中       |
| 缝隙17 | [host/conversations/store.ts](../apps/host/src/conversations/store.ts)                                   | 已集中解析 `joinedReplies` 和任务结果标题。跨模块查询仍以 `json_extract` 读取 `wokeBy`、`taskReport`、`taskRunId` 等键，见 `tasks/shared-reports.ts`、`agents.ts`。 | 中高        |
| 缝隙18 | [host/sessions/store.ts](../apps/host/src/sessions/store.ts)                                             | 会话存储与 `conversations/store.ts` 都写 `participant.session_id`，更新或保留 `last_seq` 的条件不同。需要明确绑定与重绑的区别。                                     | 中          |
| 缝隙20 | [client/pages/chat/workspace-state.ts](../apps/client/src/pages/chat/workspace-state.ts)                 | `annotationAccess` 手动拼接任务、会话、成员和连接状态，授权读取仍依赖多个区段的到达次序。                                                                           | 中          |
| 缝隙22 | [client/components/editor/plugins/mention.tsx](../apps/client/src/components/editor/plugins/mention.tsx) | 编辑器提及菜单直接依赖 `keyCount`、`lastKey` 和 `coordsAtPos` 的结果形状。底层插件改变事件约定时需要同步更新。                                                      | 中/中高     |
| 缝隙28 | [client/navigation/group-actions.tsx](../apps/client/src/navigation/group-actions.tsx)                   | 导航层直接引入页面模块，`chat-list.tsx`、`free-chats.tsx` 等也依赖页面细节，页面改名会同时影响导航。                                                                | 中/中       |
| 缝隙29 | [client/components/index.ts](../apps/client/src/components/index.ts)                                     | 同一控件可通过 components、ui 或具体文件导入，追踪实现时要经过不同的转发层。                                                                                        | 中低/小-中  |
| 缝隙36 | [host/conversations/store.ts](../apps/host/src/conversations/store.ts)                                   | `ConversationRecord` 同时用可选属性与可空字段表示缺省。读取时需要区分数据库空值、字段不存在和传输省略。                                                             | 低/中       |
| 缝隙37 | [host/tasks/workspace-git.ts](../apps/host/src/tasks/workspace-git.ts)                                   | 仍依赖 `Binary file ... matches`、`nothing to commit` 及 `NO_AUTHOR` 文本判断 Git 结果，行为与运行环境的输出格式耦合。                                              | 中/中       |
| 缝隙43 | [host/projects.ts](../apps/host/src/projects.ts)                                                         | 创建项目仍写兼容列 `leader_agent_id`、`follows_home`。客户端 `conversation-state.ts` 仍读取 `leaderAgentId`，清理前需确定旧主机兼容范围。                           | 低/小       |
| 缝隙44 | [host/layerfs-chat.ts](../apps/host/src/layerfs-chat.ts)                                                 | 安装临时会话保存在 `layerfs.installChats` 设置中，删除与失效检查需手工跟踪会话生命周期。                                                                            | 中低/中     |
| 缝隙45 | [host/plugins/memory-log/host-sync.ts](../apps/host/src/plugins/memory-log/host-sync.ts)                 | 主库 SQL 已集中到同步模块。它仍直接解析业务表字段、归档与修订规则，迁移要连同旧主库读取和游标补查一起验证。                                                         | 高/中-高    |
| 缝隙48 | [host/schedules/index.ts](../apps/host/src/schedules/index.ts)                                           | 远端回传路径会跳过运行中的记录。项目和智能体的在途检查查询本地 `schedule_run`，还需验证离线执行时的可见性与删除边界。                                               | 中/小-中    |
| 缝隙52 | [client/ui/dialog.tsx](../apps/client/src/ui/dialog.tsx)                                                 | ui 引入 components 的通知、主题等实现，`components/notifications.tsx` 又引入 ui 的按钮与文本。两个目录仍双向依赖。                                                  | 中/中       |

## 5. 同一个事实存了几份

| 编号   | 源码入口                                                                                       | 现状与影响                                                                                                                     | 影响 / 成本 |
| ------ | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ----------- |
| 状态2  | [host/ssh/remote.ts](../apps/host/src/ssh/remote.ts)                                           | `#seen` 保存高水位，`session.lastSeq` 可因缺口回退，`adopt` 又从高水位初始化。梳理调用者时要区分本地已见和服务端可重放的位置。 | 低/中       |
| 状态6  | [client/pages/tasks/task-detail-state.ts](../apps/client/src/pages/tasks/task-detail-state.ts) | 详情页有本地 `changing`，`services/host.ts` 还维护按行和字段的乐观显示。需要区分请求中和等待主机回显。                         | 低/小       |
| 状态11 | [client/services/pictures.ts](../apps/client/src/services/pictures.ts)                         | 图片 `entries`、编辑器 `view-source.ts` 的 `kinds` 与通知队列都有模块级状态。要逐个检查切机、页面卸载和缓存清理的归属。        | 中/中       |

## 6. 出错、清理和数据正确性

| 编号   | 源码入口                                                                             | 现状与影响                                                                                                               | 影响 / 成本 |
| ------ | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ | ----------- |
| 出错10 | [host/tasks/workspace-comparison.ts](../apps/host/src/tasks/workspace-comparison.ts) | `committedDiff` 每次先解析比较范围再获取原始条目和单文件差异。多文件连续展开时的重复开销需要实测，优化不能跳过快照校验。 | 低          |

## 7. 兼容契约与待确认的死代码

| 编号   | 源码入口                                                               | 现状与影响                                                                                                       | 影响 / 成本 |
| ------ | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ----------- |
| 死码1  | [client-contracts/index.ts](../packages/client-contracts/src/index.ts) | 仍导出 `captain`、`providers`、`routines` 等兼容契约。客户端仍有读取者，删除前应查实际支持的主机版本和操作目录。 | 中/小       |
| 死码10 | [client/ui/index.ts](../apps/client/src/ui/index.ts)                   | `Kbd` 和 `TimeField` 只找到定义和转发，暂未找到页面消费者。`Separator` 已用于上下文来源和工作区检查，移出本条。  | 低/小       |

## 8. 架构候选（9 个）

| 原编号 | 下一步                                                                     | 对应条目       |
| ------ | -------------------------------------------------------------------------- | -------------- |
| 1      | 将剩余消息控制键和 SQL 查询的字段约定收在一起。                            | 缝隙17         |
| 2      | 检查 Engine 构造期对任务查询的依赖，沿用恢复前连接、退出时释放的生命周期。 | 职责1          |
| 4      | 区分当前支持的操作和旧主机兼容契约，核对客户端读取者。                     | 缝隙4、死码1   |
| 5      | 区分共享的数据形状、展示函数和连接状态机。                                 | 职责6、职责10  |
| 6      | 请求失效已有统一入口，下一步按差异视图和批注的调用者缩小工作区接口。       | 职责25、缝隙20 |
| 7      | 让技能扫描只依赖实际需要的 Library 方法。                                  | 职责3          |
| 8      | 先测量目录摘要订阅成本，再判断哪些面板可以延迟订阅。                       | 重复84         |
| 9      | 按会话视图、工具提供方分别收窄 Sessions 接口。                             | 职责2          |
| 10     | 明确 UI 基础控件的依赖方向，逐步移除纯转发出口。                           | 缝隙29、缝隙52 |

## 9. 还要再核实的

- 连接首次同步失败时，核对 `followSession` 的重试时点和聊天地址的有效期。用不同窗口同时更改任务状态，检查乐观显示和实际回显。
- 对照支持的协议版本，核对 `ThinRuntime` 未提供的运行时信息、旧客户端功能入口和桌面更新地址格式。
- 在隔离的两端环境验证远端定时计划执行期间的删除限制、并发部署时的临时文件归属以及旧守护进程的兼容行为。
- 平台相关的依赖安装、清理与文件系统大小写规则需在对应平台验证。下方旧走查中的外部依赖版本、覆盖范围和行号均以当时的提交为准。

## 10. 历史走查中未发现问题的范围

以下保留 #250 等历次走查结论，供回查当时的判断依据。

记下来，免得下次再查一遍。

- **计时器的清理**：任务的两只、runner 的存档、归档器、清理器、会话的闲置回收、SSH 的保活、客户端的更新监视，都核过有清理的路径。
- **SSH 连接池**：没有文件描述符或连接泄漏。
- **部署的 `.part`、哈希、改名三步**本身是可靠的；hosts.ts 没有发现默认值盖掉用户设过的值（更新是逐字段保留的，重新添加整行覆盖是写明的产品决定）。
- **定价规则**只有主机一份，客户端的用量都是视图。
- **包的依赖方向**：`packages/` 没有反过来依赖 `apps/`；客户端没有 import 主机或远端的内部模块（问题在格式和文本的耦合上，见「缝隙」）。
- **渠道消息的归一化**集中在 `parse.ts`。
- **runtimes 包**：`stopProcessGroup`、`leaderOptions` 的调用签名一致；用量读取的超时主机和远端当前一致；`writeMcp` 把 `~/.cursor/*` 链进临时 HOME 是有意的（让 CLI 读到登录状态）。
- **`inSequence` 和 `inContext` 两把锁**：所有获取路径的顺序都是先 lane 后 context，没有反着拿的。
- **角色门控（#209 后）**：全局 Leader 的判定集中在 `tasks/standing.ts` 的 `leaderRole`，collab/tasks/product 各处经它取角色，没有发现绕开判定直接给权的路径。
- **任务临时会话的隔离（#210）**：`toolServer` 对 workspaceTaskId 会话返回 undefined、`workspaceLocation` 校验机器与目录、send 不接受客户端传路径；未发现越权路径。
- **自由聊天顶栏浮层（#212）与软删除历史名称兜底（#256）**：`navigation/free-chats.tsx` 纯视图状态干净；客户端 `host.projectDisplay` / `host.deletedProjects` 对历史已软删项目的名称回退未见崩溃路径。
- **删不掉的**（搬走或删掉都不划算）：`ConversationSchedule`、`Running`、`process.ts`、`publish()` 本身、按内容哈希算的版本号、契约包里的 Wire 类、`leader.ts`、`dictation.ts`、`magpie-usage.ts`、`native-usage.ts`、`cursor-models.ts`。

## 附：已经处理过的

**修了的（PR #189，17 个提交）**：一条回复只会结束一次 · 全局 Leader 的选择读不出来时不再当成「没人选过」 · MCP server 写了不是 JSON 的东西后进程不再留着 · MCP 的 SSE server 不收请求时调用到时间就结束 · 「智能体自己就有的」不把别的机器上的智能体算成已有 · MCP 里同一个判断只用一份 · Cursor CLI 的输出里中文不再被切坏 · 渠道重试时不再堆积 abort 监听器 · Discord 的旧心跳计时器不再留着 · SSH 主机构建失败后再连接会重新构建 · SSH 传文件最多等十五分钟 · 探测脚本只读 · 升级：状态文件读不出时不再放行第二次升级 · 工作区：git 数不出改动行数时不再显示成零 · 工作区：分支比较失败时日志里留下原因 · 删掉没人用的 `addTaskTokenTotals` · 删掉走不到的执行者范围检查。

**修了的（PR #189 之后，12 个提交，按维护者定的做法，一个决定一个提交）**：问运行时「拒绝什么」问不到时不开工 · 判断不了项目目录是不是仓库时在 worktree 里干活 · 用量的底数读不出来时不再把过去的用量记第二遍 · 记忆的服务密钥读不出来时不算没配置 · 更新页在状态文件读不出来时写明暂时不能更新 · 两个分支互相合入过时写明无法确认是否合入 · MCP 的配置文件没读到头时页面说出来（顺带修了文件截断在列表里时主机会卡十几秒） · Magpie 的读数读不出来时保留上次的 · 停掉渠道或主机重启时正在进行的请求立刻取消 · 读不出来不再说成「不存在」（工作区的文件、附件、任务的清单） · 新建任务时粘贴的图片传失败，任务照建并提示 · 文档。

**#178 复核（2026-12-21，基线 4859edca）从清单里拿掉的**：

- `重复65`（静默小时规则「跨端双份」）：主机侧根本没有这份规则——`inbox.snooze` 收的是客户端算好的时间戳，基线与现在都一样；误报，全文见下。
- 各条的误报子句移进下面「查过，报告说错了的」：出错7 的「无 loopback 校验、无 64MB 上限、无 5s 超时」、状态11 的「completed 定时器（无 teardown）」、出错10 的「refresh() 重算全部机器×五源」、死码2 的「TASK_ARCHIVE_DAYS 没人用」。
- 随 #209 重写 leader.ts 消失的实例：状态11 的 leader preferences Map、重复63/重复68 各一份（其余份仍在，条目保留）。
- 状态2 的「从已淘汰 seq 恢复、误报 dead」场景：按代码否定（#replay 从 -1/earliest-1 全量重挂、消费方无调用方），条目降为低影响的记账矛盾，保留。
- 重复35 的第四份（skills/http.ts）在走查基线就已不存在，条目按三份改写后保留。

**修了的（#178 修复轮，2026-12-21，20 条：9 条整条删行、出错12 由主线 #213 先行修掉同样删行、10 条收窄后保留）**：重复13（composer 两处 `@` 提及边界正则统一收全角 `；：`，契约包补了测试）· 重复18（host places.ts 改用契约包导出的 repoName，删本地份）· 重复58（admin「account」动作声明收进契约包 product.ts，remote/runtimes 改引用）· 缝隙42（48 个源文件头的 VENDORED.md 指向改为 scripts/vendor/ETA_COMMIT，DESIGN.md/font-candidates.md 的活引用一并改）· 状态10（卡片数据删掉无人读的 `number` 死键）· 出错4（archiver evict、sessions dispose/tools.close 的静默 catch 补 warn）· 出错8（#loadCards 超时收成 MAGPIE_CARDS_MS 常量，头文档改「bounded six ways」）· 出错11（local-host.ts、chip.tsx、plan.tsx 共 10 处硬编码英文收进 i18n）· 出错12（中央终端「重新打开」：主线 #213 已改为开新标签、移除旧标签并删掉无调用方的 replaceTerminalId，记录跟着新 PTY 走，行随之删除；本轮原备的 replaceTerminal 方案弃用，不另留一份）· 死码2（删掉零引用的 SERVICE_PROTOCOL 与无外部引用的 classifyCloneFailure 导出）。收窄保留的 10 条：重复12（三处内联联合收成具名 ReasoningEffort）· 重复29（host 校验改引用 PROTOCOL）· 重复36（collab 两份 clip 收拢）· 重复37（skills 三份 said 收成 place.ts 一份）· 重复38（mcp/skills 共用 json-columns.ts）· 重复48（三处鉴权 GET 共用 authed-fetch.ts）· 重复49（三处文案 switch 改穷举，静默空白消除）· 重复52（DEFAULT_PORT 收成 ssh-hosts.ts 导出）· 缝隙32（deliverReport 的 alreadyDelivered 改必传）· 出错1（memory 整理失败补 warn 带 reason）。

**修了的（DEV-10 清理轮，2026-12-21，40 条全部整条删行）**：重复6（图片 MIME/扩展名规则统一至契约包 `isPictureType`/`isPictureExtension`/`isPictureFileName`）· 重复7（`uploadTaskFiles` 与 `createUploadQueue` 共用 `sendFileInChunks`）· 重复12（`ReasoningEffort` 改为由 `ThinkingLevel` 派生 `Exclude<ThinkingLevel, "off" | "ultra">`）· 重复19（`.git` 与控制字符校验移入 `PathRules.validName`，`mkdir` 与 `folderNameOk` 统一）· 重复20（`projects.ts` 移除本地 `displayPath`，改用 `PathRules.display`）· 重复21（worktree 目录/分支名构造与解析收敛至 `reposcan/branches.ts`）· 重复22（`worktree.ts` 改用 `markers.ts` 严格校验 `isWorktreeCheckout`，拒绝空 `.git`）· 重复24（`reposcan` 导出 `byName` 替换 `cleanup.ts`/`deps.ts` 的 `localeCompare`）· 重复28（`remote/protocol.ts` 导出 `decodeAllFrames`/`isJsonFrame`，`mcp-shim.ts` 去除魔法数字 `1`/`2`）· 重复29（`SENTINEL`/`SENTINEL_REFUSED` 插值引用 `PROTOCOL`）· 重复30（`UNATTENDED_SESSION_MS`/`DAEMON_IDLE_MS` 统一导出自 `remote/protocol.ts` 供 host 与 daemon 共用）· 重复31（`YUKI_MCP_BRIDGE_NAME` 导出自 `@yuki/runtimes` 供四处共用）· 重复35（`skills/git-source.ts` `folderOf` 补齐 `\`/`\0`/`.` 拒绝，与 `safeKey` 对齐）· 重复36（新增 `apps/host/src/text.ts` 统一收敛 6 处文本截断）· 重复37（`tasks/index.ts`/`skills/place.ts` 复用 `store.ts` `messageOf`，`runtimes/offer.ts` 补齐 cause 链）· 重复38（`json-columns.ts` 扩展 `jsonObject`/`jsonArray` 替换 `questions.ts`/`cleanup.ts` 裸 `JSON.parse`）· 重复40（`ASK_MS` 从 `host/git.ts` 导出供 `skills`/`tasks`/`upgrade` 共用）· 重复41（`tasks/index.ts` `isRepository` 改用共享 `runGit`）· 重复44（`services/pictures.ts` 直接 re-export 契约包 `fileSize`，消除 `attachment.tsx` 双份导入）· 重复45（`status.tsx` `runText` 改调 `runStateText(task.runStatus, "log")`，修复 `failed` 误显 Stopped）· 重复46（`machine-detail.tsx` 导出 `machineStatusTone`，修复 `online + outdated` 详情页误显绿色 Online）· 重复50（`server-form.tsx` 抽取共享 `updatePayload` 组装 `mcp.update`）· 重复52（`sshAddress` 在 `ssh-host-form.tsx` 复用，统一省略 `:22`）· 重复54（`agent-machine.ts` 导出 `compareByName` 统一多处名称排序）· 重复56（`status.tsx` 导出 `planNowThen` 供 `TaskSummary` 与 `board-card.tsx` 共用）· 重复59（`runtimes/{admin,leader,offer}.ts` 运行时分发改编译期穷尽 `switch`/类型表并补 `admin.test.ts` 断言）· 重复60（`native-usage.ts` 预过滤正则与分支共用 `CODEX_RECORD_TYPES`，自动发现最高 `state_<N>.sqlite`）· 重复69（`RuntimeAdmin.runValidated` 消除 `product.ts` 本地重复校验）· 缝隙5（`REMOTE_ROOT_NAME`/`AGENT_SOCKET_NAME`/`AGENT_PID_NAME`/`VERSION_BUILD_RE` 收拢至 `remote/protocol.ts`）· 缝隙8（`tasks/questions.ts` 导出 `QUESTION_COMMENT_PREFIX`/`isQuestionComment` 供 `inbox.ts` 调用）· 缝隙25（`channels/mark.ts` 导出 `stripChannelMark` 与 `inboundText` 共址维护）· 缝隙27（`subscription/index.ts` `reasonOf` 改用显式类型守卫）· 缝隙35（`workspace-comparison.ts` 新增 `isValidBranchRef` 校验客户端传入分支名后再拼 refspec）· 出错1（`WorkspaceStatusView.isGit` 改可选，`workspace-state.ts` 选中仓库读失败时不再合成 `isGit: false`）· 出错2（`RemoteRuntimes.dispose()` 与 `#ended` 清理 `#rustActivations`，`hosts.remove()` 清理 `#watchers`/`#runtimes`）· 出错3（`daemon.ts` `startSession` 加 `startingHostIds` 防并发 TOCTOU，`entry.ops` 有界 256 条淘汰）· 出错5（`tasks/usage.ts` `row.taskRunId !== null` 不命中时不再落入旧会话/任务猜测）· 出错6（`cursor-cli.ts` `rawModels` 增加按可执行路径 60s TTL + inflight 缓存）· 出错7（`cursor-hooks.ts` 常量注入 `RELAY_SCRIPT`，`cursor-cli.test.ts` 补齐 `parent_tool_call_id`，`cursor-hooks.test.ts` 补真实 Node 执行测试）· 死码3（删除全仓零调用的 `Wire.focus()`、`focusedIntervalMs` 与 `FOCUSED_INTERVAL_MS`）。

**修了的（DEV-13 清理轮，2026-12-21，21 条整条删行 + 2 条收窄保留）**：重复5（Discord/Slack/钉钉 WebSocket 连接、信号清理与心跳收敛至 `channels/socket.ts` `connectSocket`）· 重复11（`skills/index.ts` take-in 校验序列收敛至 `#importStaged`，补齐 `create` 二次 `refuseTaken` 并清理失败 staging）· 重复23（`reposcan/scan.ts` 导出 `SKIPPED_DIRS` 供 `deps.ts` 共用，修复 `vendor/`、`dist/`、`build/`、`.venv/` 下误装依赖）· 重复25（`reposcan/git.ts` 导出 `NON_INTERACTIVE_GIT_ENV` 并补 `GCM_INTERACTIVE=never`，`places/clone.ts` 对齐 `GIT_ASKPASS`/`SSH_ASKPASS`）· 重复32（新增 `host/market-cache.ts` 收敛 `mcp/market.ts` 与 `skills/market.ts` 的 TTL/inflight 缓存、8s 超时及 6 项代理环境变量并统一异常 warn）· 重复33（新增单一清单 `apps/remote/library-migrations.json` 与 `remote/library-migrations.ts` `LIBRARY_MIGRATIONS`，`scripts/remote.mjs`、`remote/daemon/library.ts`、`host/ssh/deploy.ts` 三处共用）· 重复42（新增 `client/services/time-format.ts` 收敛客户端时间格式化，修复 `channels.tsx` 跟随系统 locale 而非应用语言）· 重复48（`client/services/authed-fetch.ts` 定义具名超时预算常量 `AUTHED_GET_TIMEOUTS` 替换三处散落字面量）· 重复63（核实主线去 Eta 后全仓零 `"eta.` 持久化键，直接核销删行）· 重复67（`pages/tasks/status.tsx` 以单一 `statusAppearance` 派生 `tones`/`SubtaskSegments`/`progressColor` 消除 `backlog` 颜色漂移，`list.tsx` 抽 `taskRowStateText`）· 重复68（`client/services/stored.ts` 新增 `createStoredSignal` 原语统一防异步读覆盖竞态与持久化，替换 6 个客户端偏好模块）· 重复70（`host/usage/requests.ts` 抽取 `isRequestBoundary` 统一并写明 `"delta"`/`"legacy"` 不走长上下文阶梯定价的原因）· 缝隙11（`host/projects.ts` 新增 `remoteProjectAt` 按 `remoteKey` 匹配，`machine-work.ts` 远程 `projectAt` 不再走本机 `realpath`）· 缝隙21（`workspace-state.ts`/`workspace-list.tsx` 以 `offset`/`setOffset` 替换暴露的可变 `offsets` 对象）· 缝隙32（`tasks/report.ts` `deliverCompletion` 补必传 `alreadyDelivered` 并在 `tasks/index.ts` 接入，`tasks/proposals.ts` `write` 缝内强制 `requireNoDuplicate`）· 缝隙39（`subscription/reading.ts` 修正 `windowIdOf` 注释与三层兜底实现一致）· 缝隙41（`memory/provider.ts` `cloudMemory` 统一 `CLOUD_TIMEOUT_MS` 与 `signal` 传播，为 `read` 补齐跨项目/跨应用/跨用户元数据过滤）· 状态1（`upgrade/status.ts` 写入前重读磁盘状态并让出被接管写入权，`upgrade/index.ts` 在 `/restart` 响应丢失且监督进程已接管时保持交接不回滚，`supervisor.mjs` 写入前同步并校对归属）· 状态4（`reposcan/layerfs/install.ts` 新增 `createLayerGuard()` 支持实例隔离，`host/product.ts` 与 `remote/daemon/services.ts` 改用独立守卫）· 状态5（`host/rust-acceleration.ts` 统一由 `#record` 观测状态变化自动 `#bump` generation）· 出错13（核实 `+` 菜单渲染期分配终端号已随重构消失，修复 `center-add-menu.tsx` `refreshAddMenu` 读失败先清空再静默吞错）。收窄保留 2 条：缝隙4（`operations.ts` 与 `product.ts` 两份同名 `AgentArgs` 已合为唯一导出接口，优先清单第 4 项随之移除）· 出错10（已修 `workspace-git.ts` `newLinesOf` 并发化与 `commitAll` `rev-parse` 告警、`sessions/title.ts` 门控、`sessions/children.ts` 常量提取，并核实 `"notFound"` 为全 `skills`/`mcp` 跨端既有错码）。

**修了的（DEV-13 二轮复查与直修，2026-12-22，在 `456e98b6` 基线上新增 7 条较大坏味道并直修 8 处好修项）**：缝隙24（`pipe/state-sender.ts` 与 `wire-service.ts` 新增类型化 `warnOnMissingState` 选项，移除 `host.ts` 按日志子串抑制的 `pipeWarn` 并补 `pipe.test.ts`）· 重复49 收窄（`settings/updates/view-model.ts` 抽取共享 `standingWord`，收敛 `update.tsx` 与 `overview.ts` 双份 Standing 文案）· 职责15 收窄（清理 `pages/tasks/plan.tsx` 3 处同分支死三元）· 新发现直修 5 处：`reposcan/worktree.ts` `taskBranchExists` 复用 `refExists`；`places/clone.ts` `QUIET_ENV` 对齐 `SSH_ASKPASS_REQUIRE: "never"`；`client/pages/chat/center-changes-tab.tsx` 删重复 `marks` 表改用 `workspace-tree.ts` `changeLetter`；`reposcan/layerfs/cli.ts` 导出 `LAYERFS_VERSION` 与 `linuxBundleArch` 供 `host/layerfs-chat.ts` 共用；`host/tasks/locate-session.ts` `displayPathOf` 改用共享 `PathRules.display`。同轮登记 7 条新增较重坏味道至正文：`重复74`、`重复75`、`职责24`、`职责25`、`职责26`、`职责27`、`缝隙44`。

**修了的（DEV-17 走查与修复轮，2026-12-22，共 58 项：整条删行既有清单 `重复49`、直修近期 6 大功能与 `#241` 共 57 处 Bug/坏味道，并新增登记 12 条较重结构性坏味道）**：

- **既有清单删行与注记清理（2 项）**：`重复49` 整条删行（`settings/updates/view-model.ts` 新增 `upgradeStateTitle`，收敛 `update.tsx` 与 `upgrade-overlay.tsx` 残余的双份 `UpgradeStatusView["state"]` 文案 switch）；`client/services/inbox-trail.ts` 修正失真静默小时注释。
- **Zero-trust Relay（19 项）**：(1) `pages/connection/index.tsx` 新增 `pendingRelay` 修复 `yuki://pair?v=2` 深链丢 `relay` 配置；(2) `services/host.ts` `openAutoRelaySocket` 切 Relay 前屏蔽旧直连回调修复 2s 回落误杀与孤儿 socket；(3) `host/relay/bridge.ts` 拒绝无签名 `relay-moved` 劫持配置与外泄 `joinSecret`；(4) `bridge.ts`/`devices.ts`/`relay/store.ts` 消费单次 `pairNonce`、校验 `deviceId` 格式、拒绝覆写/复活已吊销设备；(5) `apps/relay/src/server.ts` 新增 30s `detachedHosts` 支持 `controlResumeSecret` 恢复与超时/停机清理并补全配对连接 `deviceId` 追踪；(6) `relay-contract/crypto.ts` `E2eeSession.decrypt` 改 `counter !== expected` 禁止静默丢帧；(7) `relay-transport.ts` 修正 `selectDialCredential` 的 `first.kind === "pending"` 并在 `createRelayProfileFromOffer` 校验 `deriveRelayHostId`；(8) `bridge.ts` 修复指数退避 `#connectedSince > 0` 重置条件；(9) `bridge.ts`/`relay-panel.tsx` 补 data leg `recvChain.catch`、`#disconnectControl` 清理 `#pendingControl`、`configure` 关闭旧 `#activeLegs` 且 `joinSecret === undefined` 保留原密钥；(10) `apps/relay/src/splice.ts` 按 `bufferedAmount` 差值统计真实排空防单大帧误杀 `4429` 且空闲停表消除 40Hz 空转；(11) `apps/relay/src/server.ts` `maxConnsPerHost` 纳管 `pendingAttaches` 并串行化控制面消息；(12) `devices.ts`/`tasks/index.ts` `MutationDedup.runAsync` 加内存 `#inFlight` 防并发 TOCTOU、`tasks.create` 补 `directoryIds`/`projectIds` 去重哈希；(13) `relay-transport.ts`/`attachment-files.tsx`/`upgrade-watch.ts`/`relay-panel.tsx` 补分片下载 `AbortSignal`、`upgrade-watch` 纳入 `relay` 变更与 QR 生成容错；(14) `apps/relay/src/store.ts` 修复 `verifyCredential` grace 分支返回 `grace_expires_at`、同 hash 重放保留有效 `grace`、`invites` SQL 补 `relay_host_id` 过滤；(15) `relay-panel.tsx` 改按 `lastSyncedUrl` 同步 `urlDraft` 修复退格清空被写回且复制失败不再弹成功 toast；(16) `services/pictures.ts` 透传 `AUTHED_GET_TIMEOUTS.picture` 超时 `AbortSignal`；(17) `pages/connection/diagnostics.ts` 改用 `new URL("/up", ...)` 修复尾部 `/` 与大写协议误诊；(18) `apps/relay/src/main.ts` 补 `--port <= 65535` 校验与 `stop` 防重入；(19) `relay-contract/protocol.ts` `parsePairingOffer` 校验 `r.url` 为合法 `ws:`/`wss:`。
- **定时会话 Schedules（13 项）**：(20) Host 与 Remote `modelIdOf` 剥离 `<runtime>:` 前缀防真实 OAR 报错；(21) 修复 `agent.machineId === null` 跨机错配并排除 `systemRole`；(22) Host/Remote `finally` 无条件清理临时 `schedule-worktrees/sched-*`；(23) 修复 DST 秋季回拨双触发（`computeNextCronRunAt` 向前覆盖 2 小时窗口、结束态保留 `Math.max(claimFloor, ...)`）；(24) 本地/远端单次执行加超时保护与活跃 session 追踪、`stop()` 先 abort/dispose 活跃会话、`product.interruptible()` 纳管本地运行中定时任务；(25) 归档独立对话补推 `archivedConversations`；(26) `countCompletedRuns` 与远端 `runCount` 仅统计 `trigger = 'schedule'`；(27) 损坏 `state.json` 先备份为 `.corrupt.<ts>`、已删 schedule `runUpdated` 发送 `ackRunIds`、`RemoteSchedules.sync` 保护在途 `nextRunAt` 与单调 `runCount`；(28) `statsBySchedule` 改用窗口函数 `ROW_NUMBER()` 消除同毫秒非确定排序；(29) `pages/schedules/schedules.tsx` `openRuns` 加 `runsRequestSeq` 防慢响应覆写；(30) `schedules.update` 显式 `agentId: null` 清空旧 `runtimeId` 使改回项目默认 Agent 生效；(31) `schedules.update` 修改 `maxRuns` 同步重算 `status`/`nextRunAt`；(32) `pages/schedules/schedules.tsx` `formatClock` 改用共享 `services/time-format.ts` `shortDateTime` 并消除 `lastRunAt!`。
- **SQLite 三层记忆日志插件（10 项）**：(33) `queryReadOnly` 禁止 `SQLITE_RECURSIVE`、移除 `printf` 并加 `PRAGMA busy_timeout = 2000`；(34) 插件停用态禁止工具重开 `#store` 泄漏句柄、`refineSession` 恢复后检查活跃与中止态；(35) `SessionToolContext` 支持动态 `conversationId` 回调实时解析 `SessionMemoryScope` 消除共享会话与 Global Leader 越权泄漏；(36) `syncFromHost` 基于 `meta` 表实现 `rowid` 增量游标同步消除热路径全表扫描；(37) 同会话 `message`/`session_entry` 按时间戳归并分配 `seq` 并对失权及宿主硬删会话标 `deleted = 1`；(38) `redactEventText` 补全 JSON 引号键值/截断 PEM/URL 凭据/AWS/Slack 脱敏、修正截断字数负数风险、`m.data` 解析失败 fail-closed；(39) `memory_cache_invalidate` 收窄至 `[scope.writeScope]`、`upsertTopicPointer` 校验归属与 `endSeq >= startSeq` 并执行真 upsert；(40) 切 SQLite 解除旧失效 `agentId` 阻断、`LeaderMemory.note` 调整分支顺序、`enqueue` 感知同步失败；(41) `HostPluginManager` 加 per-plugin 启停串行锁与异常隔离、`appendEvent` 加 savepoint 事务、`listSessions` 转义 `LIKE` 通配符；(42) `memory-panel.tsx` 修复第 1 页 L0 重复渲染与搜索报错伪装为空。
- **跨项目/跨主机 Worker 协作（5 项）**：(43) 移除 `#agentNamed` 静默首命中改统一复用 `resolveAssignee`；(44) 跨项目 `create_subtask` 加最大委派深度 4 上限并校验 `base: "#N"` 归属目标项目；(45) `WorkerMessageGuard` 改全窗口同方向去重并补单目标入站限流与 16KB 长度上限；(46) `visibleToWorker` 补同项目 `!project.archived` 校验、`message_worker` 校验目标执行者存活且对等待 `ask_user` 的阻塞任务不自动唤醒；(47) `workerRuntime` 跨项目无默认 Leader 时返回 `proposer` 前校验机器一致。
- **Workspace / SSH RPC 聚合与中央标签（3 项）**：(48) `workspace-ops.ts` committed 分支补齐 `-c core.quotePath=false -c diff.noprefix=false -c diff.mnemonicPrefix=false`；(49) `center-changes-tab.tsx` 终端错误不拆单回退并加缓存后台静默 revalidate；(50) `center-file-tab.tsx` 冷缓存无 `rootPath` 时等待 `status` 就绪防草稿 scope 漂移。
- **子智能体只读中央标签页（4 项）**：(51) `sessions/index.ts` `childStepsRevision` 覆盖全段 seq 修复并行 tool 更新被吞；(52) `#childStreams` 加 64 条上限与 LRU 淘汰防泄漏；(53) `center-subagent-tab.tsx` 流式文本改稳定键防每帧重建 `<Markdown>`；(54) `native-children.ts` `tool_call_input`/`delta` 补 `maxTotalBytes` 预算校验并在 `task_ended` 清理 `rawToolInputs`。
- **`#241` Codex 侧栏标志（2 项）**：(55) `chat-list-rows.tsx` 平板 `!phone()` 分支补齐 `leaderMark`/`leaderText` 与手机端无障碍名称补充运行时信息；(56) `runtime-mark.tsx` `codexLeaderCaption` 优先基于 `agent.model`/`agent.thinkingLevel` 结构化拼装。
- （注：本轮共登记 12 条较重结构性坏味道至正文：`重复76–79`、`职责28–32`、`缝隙45–46`、`状态12`，清单当时 90 条。）

**收窄的（#216 任务消息元数据与收件箱事件分类重构，2026-12-22，1 条收窄保留）**：`缝隙17`（`@yuki/client-contracts/src/tasks.ts` 新增 `TASK_ROLES`/`TASK_COMMENT_KINDS`/`TaskMessageMeta`/`TaskMessageData` 及读写与分类助手 `taskMessageMeta`/`taskCommentKind`/`stripTaskActivityMessageData`/`executorProgressData`/`workerMessageData`/`leaderCommentData`/`reviewerCommentData`/`taskReportData`/`taskRunReplyData`；`host/tasks/store.ts` 移除裸 SQLite `json_remove`/`json_extract`，统一从单次关联查询投影对外 `activity()` 与内部 `inboxActivities()`；`host/tasks/inbox.ts` 改用编译期穷尽 `switch` 的 `isRoutineCommentKind`；同步迁移 `host/tasks/{chats,tools,conversation-tools,runner,conversation,index}.ts`、`host/conversations/{store,views}.ts` 及客户端 `pages/chat/{task-role,conversation-policy,insert-message,conversation-timeline,task-process}` 与 `services/chat-cache.ts`；`缝隙17` 收窄为剩余非任务会话键与少数 SQL `json_extract`）。

**#250 全仓复核与深度走查（2026-12-22，基线 `2bbd173c`）核销与更新的**：

- **整条删行（1 条）**：`职责23`（主线 `#220` `35fb8a3a`「去掉 Eta 残留」已彻底移除 `apps/host/src/tasks/` 9 个文件头的 `"Ported from eta…VENDORED.md"` 与手工 `Changed:` 分歧列表并删掉 `VENDORED.md`，Yuki 已切断与 eta 移植副本的手工同步关系；`tasks/index.ts` 与 `tasks/board.ts` 作为原生巨型模块并入新增的 `职责34` 统一跟踪）。
- **架构候选与待核实项归档**：第 8 节原 `#11`（`focus()`）已在 DEV-10 `死码3` 删除，移入第 8 节脚注；第 9 节中已被 DEV-10 / DEV-13 解决的 5 处待核实子句（`缝隙35` `isValidBranchRef`、`状态1` 升级交接写锁、`出错3` `startingHostIds`、`出错7` `RELAY_SCRIPT` 真实执行测试、`重复59` `admin.ts` 穷尽测试）核销移除，`followSession` 跨重连跳过 `resync` 确证升入正文 `状态14`。
- **既有条目收窄与现状修正（12 条）**：`重复47`（`services/host.ts` 已无中文内联文案，内联分支改指 `time-format.ts`/`reset-project-dialog.tsx`）· `重复66`（`features.ts` 扩至 13 方法 4 套探测语义）· `重复73`（`conversations/store.ts` 已由 `cdb3264b` 抽出 `LISTED_CHAT` 收敛 7 条 SQL，收窄为 `scope.ts` 表达力不足及 `store.ts:1503`/`ssh/hosts.ts:1054`/`product.ts`/`engine.ts` 残余手工分支）· `职责1`（`product.ts` 涨至 4111 行、92 个 op 并内联 ~500 行跨机 Git 探测编排）· `职责15`（`plan.tsx:627-652` 原硬编码英文已迁入 `uiText`）· `职责26`（`project-detail.tsx` 已在 `4be59188` 移除默认运行时，新增跨机 Git 仓库/检出与软删除）· `缝隙7`（`projects.ts` 新增 `#hasWorkInFlight` 跨查 7 表及 `convertToGit` 直写 `task`）· `缝隙28`（`navigation/` → `pages/` 从 1 处扩至 6 个文件）· `缝隙29`（`#252` Tone UI 迁移后 `components/index.ts` 纯转发致全客户端 129 个文件混用路径）· `缝隙43`（`4be59188` 移除业务逻辑后 DB `leader_agent_id` 列、兼容读取与 4 个文件的旧注释含 3 条孤儿 JSDoc 仍残留）· `缝隙46`（`#262` 删除 `relay-panel.tsx` 后消费者迁至 `remote-access.tsx` 与 `overview.ts`，另增 `agents.deleted`/`projects.deleted`）· `死码1`（修正 `providers` 为 0 action 调用但仍有 2 处 `config` section 读取，且 `onboarding` 仍读未实现的 `"personas"`；仅 `plugins` 为生产真零引用）。
- **新增登记（23 条）**：`重复80–84`（5 条）、`职责33–35`（3 条）、`缝隙47–52`（6 条）、`状态13–14`（2 条）、`出错14–19`（6 条）、`死码10`（1 条），第 8 节同步新增 3 个架构候选（`#2` `Projects` 统一目录与软删除事件门面、`#3` Relay 一等主机身份与纯 Wire 升级诊断、`#14` 客户端 `ui/` 单向分层与 MCP/Skills 共享库管控制器）。

**修了的（#247 统一自由聊天模型与策略收口，2026-12-22，1 条整条删行）**：`重复73`（新增迁移 `0059-unified-free-chats.sql` 在 `conversation` 表引入显式 `scope` 与 `workspace_directory_id`，在 `apps/host/src/conversations/scope.ts` 落地唯一策略中心 `describeConversation()`，彻底收口 `store.ts`/`engine.ts`/`product.ts`/`views.ts`/`title.ts`/`memory/product.ts`/`plugins/memory-log/store.ts`/`tasks/index.ts`/`tasks/task-workspace.ts`/`sessions/index.ts`/`channels/service.ts`/`ssh/hosts.ts` 的分散会话类型特判，删除 `nonWorkspaceSession()` 与跨聊 `busyElsewhere` 占锁）。

**修了的（#260 MCP 与 Skills 单列表跨运行时共享同步重构，2026-12-23，1 条整条删行）**：`重复71`（新增 `@yuki/runtimes/src/native-library.ts` 作为各运行时原生 MCP 配置文件与技能目录的单一来源，`apps/host/src/mcp/found.ts`、`apps/host/src/mcp/native-sync.ts`、`apps/host/src/skills/place.ts` 与 `apps/host/src/skills/native-sync.ts` 统一消费该真源）。

**修了的（#250 前四批集中整治，2026-12-23，基线 `dc7a65e6`，20 条整条删行 + 15 条收窄保留 + 3 个架构候选落地）**：

- **整条删行（20 条）**：`重复79`（`@yuki/reposcan/scan` 导出统一 `SKIPPED_PROJECT_DIRS`，`project-files.ts` 下沉至 `@yuki/reposcan/project-files` 共用）· `重复80`（`tasks/discovery.ts` 统一导出 `whyAgentIneligibleForProject`/`effectiveTaskMachineId`/`formatProjectMachineWhere` 供 `conversation-tools.ts` 与 `tasks/tools.ts` 共用，修复跨机 Git 项目 `list_agents`/`list_tasks`/Worker 消息头机器误判）· `重复81`（新增 `@yuki/reposcan/remote-git` 收口 `isValidBranchRef`/`nonInteractiveRemoteGitArgs`/`classifyRemoteGitFailure`/`sanitizeGitErrorDetail` 供 `reposcan`/`places`/`host/git-remotes` 共用，`listRemoteBranches` 移除遍历未绑定 SSH 主机越权探测并强制 25s 总预算）· `重复82`（新增 `host/mcp/jsonrpc-bridge.ts` 统一 64MiB 行上限、batch 全 ID 错误回复与 fetch 超时，收敛 `local-bridge.ts`/`local-shim.mjs`/`ssh/runtimes.ts`/`remote/mcp-shim.ts`）· `重复83`（抽取 `pages/settings/library-controller.ts` `createLibraryController` 收敛 MCP 与 Skills 库管/市场/发现代次守卫与错误回传，修复 `monoTitle` 反向与 `skill-list.tsx` 死弹窗）· `缝隙23` + `缝隙46`（`@yuki/client-contracts/state-targets` 落地 19 静态 + 5 动态目标 section 名录，主机 `publish<T extends KnownStateTarget>` 类型化，新增 TS AST 全仓扫描测试 `state-targets.test.ts`）· `缝隙47`（`Projects` 新增 `effectiveDirectoriesOf`/`effectivePrimaryOf`/`requireEffectivePrimary` 并扩展 `projectsOfDirectory`，统一打通跨机 Git 项目的 `TaskChats`、项目单聊、`HostSchedules`、`WorkspaceCleanup`、`Skills` 与 `addGitProject` 去重）· `缝隙49`（客户端 `upgrade-watch`/`mac-update` 接通 Wire `upgrade.status` 轮询、`lanDirectOrigins` 校验非回环与鉴权、`diagnose()`/`addressFrom` 识别 Relay 地址与 `ws(s)://`、引入 `hostIdentity` 隔离 `hostStorageKey`/草稿/发件箱并隐藏 `.relay.yuki.invalid`）· `缝隙50`（导出 `bridgeLocalMcpServers` 并在本机 `Sessions`、本地 `SessionBroker` 与远端 `daemon.ts` 非 Leader 会话统一桥接无凭据目录 MCP，`refusedOf` 本机/远端对称化）· `状态7`（移除 `TaskConversation.reported` 可变副本，统一由 `TaskRunStore.isReported` 单点派生并在 `TaskRunner.submit` 加 `store.transaction` 原子写）· `状态12`（客户端 `relay-transport` 接通 30 天 `needsRotation` + `e2ee-rotate-credential`，`App.tsx` 放开 Web 持久化与握手期 `pending` 凭据实时落盘）· `状态13`（`ConversationQueue.{maxSeq,clear,inputs}` 补 `throughSeq` 水位上限，`TaskRunner` 按 run 启动水位清理/认领输入、`stopPending` 等待 `settled(runId)` 后再回收排队消息）· `状态14`（`followSession` 的 `openedSessions` 改绑到当前 `Wire` 实例 `WeakMap<Wire, Set<string>>` 并追踪 `subscriptionWire()`，断线重连/升级重启自动重新 `resync`）· `出错14`（Host 与 Remote 定时任务 `createWorktree` 失败改 fail-closed 报错拒绝退回主检出裸跑、`stat(cwd)` 仅对 `ENOENT`/`ENOTDIR` 标记 `completed`、`tasks/archiver.ts` 损坏配置保守回退 `null`）· `出错15`（`RustAccelerationService.resolveForProject` 对按机 `'inherit'` 正确回落 `project.rustAcceleration`，`TaskRunner` 保留 `prepareGitRemoteBase` 真实鉴权/网络错误）· `出错16`（`RelayStore.installCredential` 补选 `grace_hash, grace_expires_at`、`revokeDevice` 写墓碑防复活并加过期行清理，Host 每小时定时器接入 `MutationDedup.sweep()`）· `出错17`（LayerFS 遍历校验全部 git remotes、`hashGitBlob` 加超时、新增 `pruneLayerProjects` 与孤儿 `.layerfs/task-*.json`/`ready: false` 回收，`apps/remote` 接入周期 `DepsTidy`）· `出错18`（`projects.add`/`createFresh` 与 `schedules.*` 标 `{ unordered: true }` 防慢 SSH 队头阻塞，`add-project-dialog` 批量导入保留已成功进度并传实 `phone`）· `出错19`（`ssh-hosts.test.tsx` 与 `usage-settings.test.tsx` 钉住确定性时钟消除午夜/半时区必红，`relay-e2e`/`task-output`/`relay-transport` 测试改 `vi.spyOn` + `vi.waitFor` + `finally` 关闭 socket）。
- **收窄保留（15 条）**：`重复9`（拆至 `ssh/shell-places.ts`）· `重复76`（`workspace-ops.ts` 已下沉 `@yuki/reposcan/workspace-ops`，剩 `host/tasks/workspace-git.ts` 非聚合兜底）· `重复84`（`settingSectionsOf` 穷尽 `switch`、回退、`LogsSettings` 门控、`relayStatusText` 与 `archive.tsx` 错误/日期格式化已修，剩单一区段表与懒订阅）· `职责1`（704 行跨机 Git 编排已拆至 `project-git-ops.ts`，`product.ts` 回落至 3878 行）· `职责24`（1304 行遥测面板拆至 `workspace-telemetry-panel.tsx`，`workspace-overview.tsx` 降至 1746 行）· `职责32`（迁至 `reposcan/workspace-ops.ts`）· `职责33`（修掉 `git()`/`sessions()` 两处缺陷并拆出 `config-hosts.ts` 451 行 + `shell-places.ts` 321 行，`ssh/hosts.ts` 降至 2341 行）· `职责35`（`workspace-diff-model.ts` 254 行拆出并切断跨视图 `.tsx` 导入）· `缝隙3`（`workspace-file`/`workspace-image`/`project-files`/`workspace-ops` 4 模块下沉 `@yuki/reposcan`，`machine-work`/`inspect-repository`/`task-workspace` 切离 `@yuki/remote`）· `缝隙15`（target/section 名录与 TS AST 守卫已落地，剩客户端 `section<T>` payload 类型绑定）· `缝隙43`（孤儿 JSDoc 已清）· `缝隙48`（归档/软删除对 `HostSchedules`/`Sessions`/`Skills`/`clearDeletedAgent` 联动与跨模块读过滤已补齐，仅剩远端在途 `schedule_run` 感知；另核实 `Projects.list` 保留已软删智能体的 `agent_home` 属 `#251` 历史单聊兜底契约，见 `failures.test.ts:622-633`）· `缝隙51`（动态 `memory_read` 与任务归档同步已修，剩 `conv:<id>` 键耦合）· `缝隙52`（`ui/select` 越层依赖、`design-value:` 白名单、`button-label.yml` 覆盖与 10 处硬编码英文已修，剩 `ui`↔`components` 文件环；`死码1` 中 `llm` 随之降为零消费）· `死码10`（宿主 5 个死中断方法与客户端 5 文件 `onCreateAgent` 死链已删，仅剩 3 个零页面引用 Tone UI 原语；`状态11` 中 `host.start` 清 `ahead` 一并修复）。

**修了的（#250 第二轮集中整治，2026-12-23，基线 `538f1631`，13 条整条删行 + 2 条收窄保留 + 1 个架构候选落地，并为 `#269` 已修的 `重复71` `NATIVE_MCP_SPECS` 补 `AGENT_RUNTIMES` 穷尽测试）**：

- **整条删行（13 条）**：`重复3`（`@yuki/runtimes/src/timed-cache.ts` 新增共享 `TimedCache` 统一 TTL + `fresh` 失效令牌 + inflight 并发合并，替换 `runtimes/src/offer.ts` 与 `host/src/ssh/runtimes.ts` 双份缓存）· `重复14`（删除零生产消费的 `packages/client-contracts/src/{plugins,plugin-fields,llm}.ts`，以 `mcp.ts` `McpTransport` 作为唯一 MCP 传输协议枚举）· `重复26`（`@yuki/runtimes/process` 导出统一受界子进程执行原语，收口 `remote/src/{run,login-env,rust-acceleration}.ts` 与 `host/src/{ssh/run,git}.ts` 的超时与进程组清理语义）· `重复57`（`@yuki/client-contracts/src/usage.ts` 抽出 `TokenCountFields`/`CacheTokenFields`/`TokenTotalField`/`CostField` 基接口组合全包 6 套 token 与费用计数器形状并补 `usage.test.ts`）· `重复74`（`host/src/tasks/locate-session.ts` 改为基于 `AGENT_RUNTIMES` 的编译期穷尽默认存储映射，并在实时探测验证到本地会话文件时自动升级 `storageKind` 为 `"local_file"`）· `重复77`（新增 `host/src/redact.ts` 统一正则/JSON 密钥脱敏器，收敛 `plugins/memory-log/redact.ts` 与 `sessions/native-children.ts`）· `职责5`（`remote/src/daemon/services.ts` `makeServices` 停止就地改写全局 `process.env`，改为显式向子进程与 `mcp-shim` 传递 `login.overlay`）· `缝隙2`（`@yuki/client-contracts/src/task-workspace.ts` 导出 `ComparisonSnapshotParts`/`formatComparisonSnapshot`/`parseComparisonSnapshot`，打通 `host/tasks/workspace-comparison.ts`、`reposcan/workspace-ops.ts` 与客户端 `pages/chat/workspace-annotation.ts`）· `缝隙15`（`@yuki/client-contracts/src/state-targets.ts` 补齐 `StaticStateSectionPayloads` 与 `DynamicStateSectionPayloads` 含 `#269` `mcp.unread`，端到端绑定主机 `publish` 与客户端 `host.section`/`host.list` payload 类型，落地架构候选 `#1`）· `缝隙30` + `缝隙40`（`host/src/memory/provider.ts` 统一 `AbortSignal` 取消参数、必填 `extract` 与 `WriteReceipt` 判别联合，消除 `LeaderMemory.flush` 双重特性检测；`memory/mastra.ts` 新增 `paginateLocalObservations` 实现 `page >= 2` 按行分页与 `hasMore`，同步更新 `docs/subsystems/memory.md`）· `缝隙38`（`host/src/tasks/workspace-git.ts` 新增 `gitFailed` 将脱敏后的 git 原始报错留在主机日志，Wire `Refusal` 仅返回安全可读句子）· `缝隙51`（`MemoryLogPlugin.conversationSessionId` 封装 `conv:<id>` 主键，`memory/product.ts` `executionMemorySession` 统一复用 `sessionMemoryScope`，移除 `tasks/index.ts` 硬编码键与重复群聊作用域判断）。
- **收窄保留（2 条）**：`缝隙4`、`死码1`（随 `plugins.ts`/`plugin-fields.ts` 与 `llm.ts` 彻底删除同步收窄）。

**定了不改的**：额度窗口名的脱敏过滤保持现状（现在实际读到的窗口不受影响）；附件上传时缺块仍然请对方重发。

**查过，报告说错了的**（不用再查）：

- 删掉的附件留在主机上。实测主机会收到 `unattach`。
- `draftFlags` / `hasWorkspaceDrafts` 没有调用方。后者有两个生产调用方。
- 图片查看器的按键绑定泄漏。nsh 自己会清理。
- 记忆里 `usage` 对象共享可变。Mastra 从不改它。
- 任务用量的默认价格目录是孤立的单例。三处调用都传了目录，到不了默认值。
- 「会话属于哪个聊天」两处优先级相反。在能造出来的记录上结果相同。
- recall 部分失败后通道一直被占。清理的路径在 `#scheduleHeld` 里，有用例和文档。
- 清上下文时数据损坏会清掉所有智能体。那个字段从引入起就是数组，没有写入方会写出坏的。
- 草稿的监听器被静默顶掉。注释写明只有一个监听器。
- 草稿「已确认」和「已丢弃」发同一个事件。收件箱一视同仁是写明的，只是字段的名字误导。
- 忘掉主机不清会话镜像。同一地址重新添加要接上原来的记录，直接删会让那台机器上已打开的对话一直离线。
- `services/inbox/view.ts` 的 `inboxSectionFolded` 只有一个调用方。`navigation/inbox-section.tsx` 和 `pages/chat/pending.tsx` 两层都在读它。
- `registerChannels` 调 `stop()` 会泄漏 wire 订阅。全仓只有 `product.ts` 一处调用，`host.stop()` 先调 `stop()` 停渠道、关端口后再经 `product.dispose()` 调 `channels.dispose()` 解绑订阅。
- `TaskModelUsage.runsWithoutData` 硬编码 `0` 是冻结未算。没有任何用量数据的 run 不上报 `provider` / `model`，不可能落进按模型分组的 `modelMap`，模型桶内的每次 run 都有用量行，无数据的总次数已在 `totals.runsWithoutData` 统计。
- （#178 复核新增）静默小时规则「跨端双份、仅靠注释同步」。主机侧没有这份规则：`inbox.snooze` 收客户端算好的时间戳，host 全仓（基线 133ead74 与当前 4859edca 都是）没有 22:00–06:00 回滚 09:00 的实现；客户端 inbox-trail.ts:20 注释自称 "The same quiet-hours rule as the host" 已失真，可顺手改注释。
- （#178 复核新增）RELAY_SCRIPT「无 loopback 校验、无 64MB 上限、无 5s 超时」。走查基线这三样就都在（#27 起：cursor-hooks.ts loopback :44、64MB :55、timeout 5000 :80）；该条剩下的（脚本本身零执行测试、替身少一个字段、常量无联系）经复核仍成立，条目已按此改写。
- （#178 复核新增）completed 定时器「无 teardown」。#47 起就是 `clearTimeout` + 触发即 `timers.delete`，基线与现在逐字相同。
- （#178 复核新增）subscription refresh()「重算全部机器×五源只为取一个视图」。基线（133ead74）起就是按传入 machineId 只问该机器的源；条目已从出错10 里删掉这半句。
- （#178 复核新增）`TASK_ARCHIVE_DAYS` 是死常量。host `tasks/archiver.ts:29-198` 与客户端 `pages/settings/archive.tsx` 都在用；死码2 已按剩下的 SERVICE_PROTOCOL / classifyCloneFailure 改写。

**没做的结构性改动**：`ASK_MS = 15_000` 三处各定义一份，`tasks/index.ts` 自己调 git 而不用共享的那份。两处的行为和别处并不逐项一致，收成一处之前要先把差异列出来，所以没有顺手改，留在清单里。

**2026-12-26 架构治理复核**（[A01–A22](../todo.md#八架构治理)）

- 删除 `重复4`、`缝隙3`、`缝隙16` 和候选 3。构建输入来自 esbuild 和注入清单，Remote 不再引用主机私有源码，主机不再改写调用方传入的工具与用量占位对象。
- 收窄 `职责1`、`职责2`、`职责4`、`职责34` 和 `缝隙6`。技能遍历、工作区 Git 兜底、历史错误映射等独立条目保留。原有行号仅用于定位历史版本。

### 2026-12-26 可读性复核

- 基线内已失效的四条记录为「重复64」「重复75」「职责15」「职责24」。任务拖拽与旧计划页已移除，工作区概览使用共享的任务状态和时间展示，旧的等轴测场景也已移除。
- 本轮移出「职责17」「状态9」「职责27」「职责28」「缝隙6」「状态8」。订阅状态按机器和来源归组，任务会话定位分步骤处理，记忆日志分离同步、检索、索引、缓存和只读查询，远端工作树和会话控制按共享类型分发，工作区统一处理请求失效。
- 保留部分收窄的问题，包括主机装配、会话职责、聊天参数、选择器计时器、设置页实时摘要、工作区差异与 Relay 的剩余职责。新登记「重复85」「重复86」，对应扫描发现的两组相同函数体。
