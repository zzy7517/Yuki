# 代码坏味道清单

2026-12-27 复核主机和客户端，现存 **41 条**，其中重复 7、职责 18、缝隙 12、状态 2、出错 1、死码 1。另有 5 个架构候选。

每行链接到当前源码入口，按函数或字段名定位。编号沿用 #156、#178、#250 历次走查的编号。影响和成本是维护估计，单项表示只估了影响。尚待验证的运行时行为列在第 9 节。

## 1. 最值得先做的

1. **明确离线时的删除策略。** 当前主机只保护已核实且仍在线的远端运行。断线期间的未知状态见缝隙 48。
2. **缩小客户端接口。** 核对普通聊天和插件回调的使用场景，见职责 11。

### 可读性基线

[扫描脚本](../scripts/readability.mjs) 对提交与工作区使用同一套规则。下表按指标独立统计，同一函数可能同时出现在多行。可用 `pnpm readability --details` 定位。具体口径见[开发说明](development.md#可读性检查)。

| 指标                       | `e66f0444` | `99c20f2f` | `359e4c6e` | 本轮 |
| -------------------------- | ---------- | ---------- | ---------- | ---- |
| 扫描的 TypeScript 文件     | 1058       | 1064       | 1077       | 1119 |
| 文件至少 1000 行           | 74         | 74         | 74         | 71   |
| 函数跨度至少 300 行        | 154        | 154        | 154        | 148  |
| 分支至少 40 个             | 22         | 22         | 22         | 21   |
| 控制流嵌套至少 6 层        | 7          | 7          | 7          | 6    |
| 形参至少 7 个              | 16         | 16         | 16         | 14   |
| 达到扫描阈值的相同函数体组 | 2          | 0          | 0          | 0    |

## 2. 同一条规则写了几份

| 编号   | 源码入口                                                                                           | 现状与影响                                                                                                                                    | 影响 / 成本 |
| ------ | -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| 重复9  | [host/ssh/shell-places.ts](../apps/host/src/ssh/shell-places.ts)                                   | `resolveShellPlace`、`listShellPlace` 与 `walkShellPlace` 在远端用 shell 实现目录规则，需与 places 和 reposcan 的本地实现对照。               | 中/大       |
| 重复17 | [client-contracts/composer-menu.ts](../packages/client-contracts/src/composer-menu.ts)             | `fuzzyScore` 与 `places/match.ts` 的路径匹配分开打分。若预期排序不同，需要把差异写进例子。                                                    | 中/中       |
| 重复43 | [client/components/editor/selected-text.ts](../apps/client/src/components/editor/selected-text.ts) | 选区取文与 `view-source.ts` 分别遍历文档节点。新增节点要核对复制、选区和展示路径。                                                            | 中/中       |
| 重复47 | [client/services/time-format.ts](../apps/client/src/services/time-format.ts)                       | 时间显示中的语言判断和 `i18n` 目录、`localizedText` 内联文案并存，文案检查难以覆盖所有分支。                                                  | 中/小-中    |
| 重复66 | [client/services/features.ts](../apps/client/src/services/features.ts)                             | `useFeatures` 混用精确操作名、前缀匹配与首次连接前的不同默认值。补入口时容易选错未连接状态。                                                  | 中低/中     |
| 重复76 | [host/tasks/workspace-git.ts](../apps/host/src/tasks/workspace-git.ts)                             | 旧版 SSH 仍通过 Git 命令读取新文件，本机和聚合路径直接读取文件。需要继续核对二进制判断和上限。                                                | 中/中       |
| 重复84 | [client/pages/settings/overview.ts](../apps/client/src/pages/settings/overview.ts)                 | 区段描述已统一可见性、提示和订阅目标。面板选择仍在 `settings.tsx`，实时目录摘要仍会订阅可用区段并创建运行时列表。按需加载前应先验证摘要需求。 | 中低/小-中  |

## 3. 一个模块管了太多事

| 编号   | 源码入口                                                                                         | 现状与影响                                                                                                                        | 影响 / 成本 |
| ------ | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| 职责6  | [client-contracts/context-usage.ts](../packages/client-contracts/src/context-usage.ts)           | 契约包除数据类型外还提供 `displayContext`、`displaySpend`、`composer-draft.fileSize` 和 `tool-shape.summarizeArgs` 等展示规则。   | 中/中       |
| 职责7  | [reposcan/layerfs/workspace.ts](../packages/reposcan/src/layerfs/workspace.ts)                   | 工作区直接启动子进程。安装、清理与依赖处理也各自调用系统工具，无法只替换一处进程入口来测试失败分支。                              | 中/中-大    |
| 职责9  | [host-core/pipe/wire-service.ts](../packages/host-core/src/pipe/wire-service.ts)                 | `Wire` 同时提供操作注册和传输能力，还公开 `registry`、`state`。普通业务模块可以接触到连接内部状态。                               | 中          |
| 职责10 | [client-contracts/wire.ts](../packages/client-contracts/src/wire.ts)                             | 客户端的连接状态机仍与共享数据形状在同一个包内发布，协议变更和客户端重连行为共用一个发布边界。                                    | 中          |
| 职责11 | [client/pages/chat/conversation.tsx](../apps/client/src/pages/chat/conversation.tsx)             | 普通聊天仍有较多可选回调，需核对哪些回调只用于特定场景。                                                                          | 中          |
| 职责14 | [runtimes/cursor-cli.ts](../packages/runtimes/src/cursor-cli.ts)                                 | Cursor 的环境目录、MCP 写入、模型解析和会话启动同处一文件，修改命令行兼容规则需要翻阅多段无关逻辑。                               | 中/中       |
| 职责16 | [client/app/workspace.tsx](../apps/client/src/app/workspace.tsx)                                 | 工作区入口同时组合窗口、返回键和 Escape、任务和设置路由、命令面板与通知。快捷键优先级依赖装配顺序。                               | 中/高       |
| 职责18 | [client/services/attention.tsx](../apps/client/src/services/attention.tsx)                       | 标题、角标、已读基线和通知共用响应逻辑。手工生成的 `stamp` 决定哪些字段变动会触发提醒。                                           | 低中/中     |
| 职责20 | [client/components/editor/systems.ts](../apps/client/src/components/editor/systems.ts)           | 文本系统在模块级创建插件实例，部分插件如 `plugins/quote.ts` 又在 `setup` 中保存编辑器句柄。共用实例前要核对每个插件的生命周期。   | 中/中       |
| 职责21 | [client/components/editor/markdown.ts](../apps/client/src/components/editor/markdown.ts)         | `fewerEscapes` 通过反复回读整篇文档校验转义，尝试上限为 120 次。长文性能取决于候选转义数量。                                      | 中/高       |
| 职责22 | [client/components/editor/view-source.ts](../apps/client/src/components/editor/view-source.ts)   | `markdownSource` 处理占位符和块结构时另行推断 Markdown 语法。解析器升级时需要对照代码块与附件混排。                               | 中低/高     |
| 职责25 | [client/pages/chat/center-changes-tab.tsx](../apps/client/src/pages/chat/center-changes-tab.tsx) | 差异行构建已提取到 `workspace-change-rows.ts`。加载并发、展开状态与视图同步仍分布在标签页和 `workspace-state.ts`。                | 中/中-高    |
| 职责26 | [client/pages/projects/projects.tsx](../apps/client/src/pages/projects/projects.tsx)             | 项目筛选、批量操作和多端视图同处一个页面。详情页 `project-detail.tsx` 又同时管理目录、仓库、配置与归档弹窗。                      | 中/高       |
| 职责31 | [relay/server.ts](../apps/relay/src/server.ts)                                                   | 待配对连接的释放已交给 `pending-attaches.ts`。服务端仍兼管控制与数据连接，主机侧 `relay/bridge.ts` 同时维护配对、重连和数据通道。 | 中/中-高    |
| 职责32 | [reposcan/workspace-ops.ts](../packages/reposcan/src/workspace-ops.ts)                           | Git 输出解析、分支比较和工作区操作仍在同一文件，`workspaceDiffBatch` 同时处理多种差异来源和异常。                                 | 中/中-高    |
| 职责33 | [host/ssh/hosts.ts](../apps/host/src/ssh/hosts.ts)                                               | `SshHosts` 仍一起管理机器记录、SSH 连接、资源状态和文件访问。配置导入与 shell 目录访问已经独立。                                  | 中/大       |
| 职责34 | [host/projects.ts](../apps/host/src/projects.ts)                                                 | 在途检查已集中。项目仍兼管目录绑定和统计，任务板仍编排创建、依赖与状态流转。                                                      | 中/大       |
| 职责35 | [client/pages/chat/message.tsx](../apps/client/src/pages/chat/message.tsx)                       | 任务回报文本已复用契约。消息组件仍同时处理流式状态、排版和会话订阅，`navigation/chat-list.tsx` 仍编排分组、拖拽和菜单。           | 中高/高     |

## 4. 层和层之间的约定

| 编号   | 源码入口                                                                                                 | 现状与影响                                                                                                                                | 影响 / 成本 |
| ------ | -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| 缝隙4  | [client-contracts/operations.ts](../packages/client-contracts/src/operations.ts)                         | `OPERATION_ACTIONS` 以外仍定义 `PROVIDER_ACTIONS` 等兼容操作。只检查主目录无法判断这些操作在当前主机是否可用。                            | 中/中       |
| 缝隙10 | [client/services/problem-text.ts](../apps/client/src/services/problem-text.ts)                           | `readable` 通过文本形状决定是否采用主机错误原文。reposcan 的 `WorktreeFailure` 文案变化可能让具体原因变成通用提示。                       | 中/小-中    |
| 缝隙12 | [host/projects.ts](../apps/host/src/projects.ts)                                                         | 本机路径的 `compareKey`、SSH 的 `remoteKey` 与技能目录 `skills/place.ts` 对大小写有不同处理。需要按文件系统区分预期差异与错误。           | 中/中       |
| 缝隙20 | [client/pages/chat/workspace-state.ts](../apps/client/src/pages/chat/workspace-state.ts)                 | `annotationAccess` 手动拼接任务、会话、成员和连接状态，授权读取仍依赖多个区段的到达次序。                                                 | 中          |
| 缝隙22 | [client/components/editor/plugins/mention.tsx](../apps/client/src/components/editor/plugins/mention.tsx) | 编辑器提及菜单直接依赖 `keyCount`、`lastKey` 和 `coordsAtPos` 的结果形状。底层插件改变事件约定时需要同步更新。                            | 中/中高     |
| 缝隙29 | [client/components/index.ts](../apps/client/src/components/index.ts)                                     | 基础控件已归入 ui。主题、设计值和动效仍通过 components 提供部分相同导出，调用者有多个导入入口。                                           | 中低/小-中  |
| 缝隙36 | [host/conversations/store.ts](../apps/host/src/conversations/store.ts)                                   | `ConversationRecord` 同时用可选属性与可空字段表示缺省。读取时需要区分数据库空值、字段不存在和传输省略。                                   | 低/中       |
| 缝隙37 | [host/tasks/workspace-git.ts](../apps/host/src/tasks/workspace-git.ts)                                   | 作者信息缺失仍依赖 `NO_AUTHOR`，需要核对不同 Git 版本的错误格式。                                                                         | 中/中       |
| 缝隙43 | [host/projects.ts](../apps/host/src/projects.ts)                                                         | 创建项目仍写兼容列 `leader_agent_id`、`follows_home`。客户端 `conversation-state.ts` 仍读取 `leaderAgentId`，清理前需确定旧主机兼容范围。 | 低/小       |
| 缝隙44 | [host/layerfs-chat.ts](../apps/host/src/layerfs-chat.ts)                                                 | 安装临时会话保存在 `layerfs.installChats` 设置中，删除与失效检查需手工跟踪会话生命周期。                                                  | 中低/中     |
| 缝隙45 | [host/plugins/memory-log/host-sync.ts](../apps/host/src/plugins/memory-log/host-sync.ts)                 | 主库 SQL 已集中到同步模块。它仍直接解析业务表字段、归档与修订规则，迁移要连同旧主库读取和游标补查一起验证。                               | 高/中-高    |
| 缝隙48 | [host/schedules/remote.ts](../apps/host/src/schedules/remote.ts)                                         | SSH 离线时执行状态未知，旧守护进程也可能只通知完成。是否进一步限制断线期间的删除，仍需产品决定。                                          | 中/小-中    |

## 5. 同一个事实存了几份

| 编号   | 源码入口                                                               | 现状与影响                                                                                                                     | 影响 / 成本 |
| ------ | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ----------- |
| 状态2  | [host/ssh/remote.ts](../apps/host/src/ssh/remote.ts)                   | `#seen` 保存高水位，`session.lastSeq` 可因缺口回退，`adopt` 又从高水位初始化。梳理调用者时要区分本地已见和服务端可重放的位置。 | 低/中       |
| 状态11 | [client/services/pictures.ts](../apps/client/src/services/pictures.ts) | 图片 `entries`、编辑器 `view-source.ts` 的 `kinds` 与通知队列都有模块级状态。要逐个检查切机、页面卸载和缓存清理的归属。        | 中/中       |

## 6. 出错、清理和数据正确性

| 编号   | 源码入口                                                                             | 现状与影响                                                                                                               | 影响 / 成本 |
| ------ | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ | ----------- |
| 出错10 | [host/tasks/workspace-comparison.ts](../apps/host/src/tasks/workspace-comparison.ts) | `committedDiff` 每次先解析比较范围再获取原始条目和单文件差异。多文件连续展开时的重复开销需要实测，优化不能跳过快照校验。 | 低          |

## 7. 兼容契约与待确认的死代码

| 编号  | 源码入口                                                               | 现状与影响                                                                                                       | 影响 / 成本 |
| ----- | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ----------- |
| 死码1 | [client-contracts/index.ts](../packages/client-contracts/src/index.ts) | 仍导出 `captain`、`providers`、`routines` 等兼容契约。客户端仍有读取者，删除前应查实际支持的主机版本和操作目录。 | 中/小       |

## 8. 架构候选（5 个）

| 原编号 | 下一步                                                               | 对应条目       |
| ------ | -------------------------------------------------------------------- | -------------- |
| 4      | 区分当前支持的操作和旧主机兼容契约，核对客户端读取者。               | 缝隙4、死码1   |
| 5      | 区分共享的数据形状、展示函数和连接状态机。                           | 职责6、职责10  |
| 6      | 请求失效已有统一入口，下一步按差异视图和批注的调用者缩小工作区接口。 | 职责25、缝隙20 |
| 8      | 先测量目录摘要订阅成本，再判断哪些面板可以延迟订阅。                 | 重复84         |
| 10     | 核对主题与动效等高频入口，减少纯转发出口。                           | 缝隙29         |

## 9. 还要再核实的

- 连接首次同步失败时，核对 `followSession` 的重试时点和聊天地址的有效期。用不同窗口同时更改任务状态，检查乐观显示和实际回显。
- 对照支持的协议版本，核对 `ThinRuntime` 未提供的运行时信息、旧客户端功能入口和桌面更新地址格式。
- 在隔离的两端环境验证远端定时计划执行期间的删除限制、并发部署时的临时文件归属以及旧守护进程的兼容行为。
- 平台相关的依赖安装、清理与文件系统大小写规则需在对应平台验证。
