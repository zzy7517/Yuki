# 架构和代码质量清单

2026-12-28 更新。[首次盘点](https://github.com/zzy7517/Yuki/blob/23a8f3bcffe93e9df2a66e030b658c1db06fb9ba/docs/code-smells.md)的 41 项沿用原编号，已修 **8** 项，处理中 **28** 项，待核实 **5** 项。第 8 节的 5 个架构候选与前文重叠，不重复计数。

**已修**表示原问题已经处理，并有代码或测试依据。**处理中**包括只完成一部分的改动。**待核实**表示需要实测确定问题及其范围。缺陷按行为记录在[复盘索引](../postmortem/README.md)，一次修复可能涉及多项清单。

## 1. 验证进度

[PR #424](https://github.com/zzy7517/Yuki/pull/424) 已合入 `23a8f3bc`。[合并前](https://github.com/zzy7517/Yuki/actions/runs/52139654643)与[主线](https://github.com/zzy7517/Yuki/actions/runs/52140208609)的 Commit gate 均通过。合并前的主机与包测试通过 2,933 项，跳过 18 项，客户端通过 2,383 项。增量检查覆盖 1,972 个文件，新增告警为零。

| 全仓检查                                  | 本次开始 | 提交首批 PR 时 | 合入 `23a8f3bc` |
| ----------------------------------------- | -------- | -------------- | --------------- |
| `pnpm lint` 的 type-aware oxlint 告警     | 59,552   | 24,532         | 18,935          |
| `pnpm readability --details` 的可读性告警 | 261      | 247            | 216             |

[可读性扫描](../scripts/readability.mjs)按指标独立统计，一个函数可能同时触发多项。合入时扫描 1,361 份源文件，50 个长文件、142 个长函数、14 处过多分支、2 处深层嵌套、8 个参数过多的函数，没有达到阈值的相同函数体。各项阈值见[开发说明](development.md#可读性检查)。

### 另行复现的运行问题

- 当前主机通过 `agents.runtimes` 提供模型。模板画廊仍读取 `providers.config`，在有可用模型时仍无法导入。旧链接 `/onboard` 还会读取已退役的人格卡。
- 同址换账号时，旧图片可能从以地址和文件编号为键的缓存中被读出。切换时还需回收临时 URL。
- 中继在握手期间停止服务，客户端会收到凭据失效提示。需要区分停服与凭据被撤销。

## 2. 同一条规则写了几份

| 编号   | 状态   | 入口                                                                                               | 修复依据或验收方法                                                                                                                 |
| ------ | ------ | -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| 重复9  | 待核实 | [host/ssh/shell-places.ts](../apps/host/src/ssh/shell-places.ts)                                   | 对同一组目录检查 SSH shell 与本机的解析、列表和遍历，覆盖软链接、隐藏目录、越界路径。                                              |
| 重复17 | 待核实 | [client-contracts/composer-menu.ts](../packages/client-contracts/src/composer-menu.ts)             | 输入菜单按文本排序，路径按目录层级评分。用[路径匹配测试](../packages/client-contracts/test/places.test.ts)对照同一查询的预期结果。 |
| 重复43 | 处理中 | [client/components/editor/selected-text.ts](../apps/client/src/components/editor/selected-text.ts) | 共用复制逻辑后，检查选区和源文展示对附件、引用与代码的遍历。                                                                       |
| 重复47 | 处理中 | [client/services/time-format.ts](../apps/client/src/services/time-format.ts)                       | 统一日期格式的语言来源，检查切换语言后时间和单位能否同时更新。                                                                     |
| 重复66 | 处理中 | [client/services/features.ts](../apps/client/src/services/features.ts)                             | 按实际操作名验证首次连接、动态撤回能力和重连期间的入口。                                                                           |
| 重复76 | 待核实 | [host/tasks/workspace-git.ts](../apps/host/src/tasks/workspace-git.ts)                             | 对照旧守护进程、聚合接口与本机的新文件读取，检查二进制和大小上限。                                                                 |
| 重复84 | 处理中 | [client/pages/settings/overview.ts](../apps/client/src/pages/settings/overview.ts)                 | 记录设置摘要页与单个面板各自请求的目标，比较首屏探测次数和卸载后的订阅。                                                           |

## 3. 一个模块管了太多事

| 编号   | 状态   | 入口                                                                                             | 修复依据或验收方法                                                                                                                                  |
| ------ | ------ | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| 职责6  | 处理中 | [client-contracts/context-usage.ts](../packages/client-contracts/src/context-usage.ts)           | 把展示函数移到消费端，确保主机与客户端仍使用同一份业务数据。                                                                                        |
| 职责7  | 处理中 | [reposcan/layerfs/workspace.ts](../packages/reposcan/src/layerfs/workspace.ts)                   | 工作区已通过 LayerCli 调用工具。继续核对安装、清理和依赖失败时的资源回收。                                                                          |
| 职责9  | 已修   | [host-core/pipe/wire-service.ts](../packages/host-core/src/pipe/wire-service.ts)                 | 业务 Wire 隐藏注册表与连接状态，传输另用 WireTransport。见[管道测试](../apps/host/test/pipe.test.ts)。                                              |
| 职责10 | 已修   | [client-transport/index.ts](../packages/client-transport/src/index.ts)                           | 连接状态机独立为 client-transport，帧留在 client-wire-proto。见[断线测试](../packages/client-transport/test/wire.test.ts)。                         |
| 职责11 | 处理中 | [client/pages/chat/conversation.tsx](../apps/client/src/pages/chat/conversation.tsx)             | 区分普通聊天、任务和全局 Leader 的回调，清除从未激活的控制分支。                                                                                    |
| 职责14 | 已修   | [runtimes/cursor-cli.ts](../packages/runtimes/src/cursor-cli.ts)                                 | 已分离运行目录、钩子、模型与探测。见[目录归属](../postmortem/087-cursor-home-ownership.md)和[过期探测](../postmortem/088-cursor-model-refresh.md)。 |
| 职责16 | 处理中 | [client/app/workspace.tsx](../apps/client/src/app/workspace.tsx)                                 | 分开窗口装配、路由、命令与按键优先级，验证手机返回和桌面 Escape。                                                                                   |
| 职责18 | 处理中 | [client/services/attention.tsx](../apps/client/src/services/attention.tsx)                       | 校验已读标记、标题、角标及通知的生效范围，切机后不得延续前一连接的状态。                                                                            |
| 职责20 | 处理中 | [client/components/editor/systems.ts](../apps/client/src/components/editor/systems.ts)           | 逐编辑器绑定插件句柄，验证两个编辑器同时工作及先后销毁。                                                                                            |
| 职责21 | 处理中 | [client/components/editor/markdown.ts](../apps/client/src/components/editor/markdown.ts)         | 用长文和多处转义例子测量重新解析次数，保持 Markdown 往返一致。                                                                                      |
| 职责22 | 处理中 | [client/components/editor/view-source.ts](../apps/client/src/components/editor/view-source.ts)   | 对照解析结果验证代码块、附件占位与列表混排，不在视图里另立一套语法。                                                                                |
| 职责25 | 处理中 | [client/pages/chat/center-changes-tab.tsx](../apps/client/src/pages/chat/center-changes-tab.tsx) | 统一差异视图的请求失效与展开状态，防止过期结果覆盖新目标。                                                                                          |
| 职责26 | 处理中 | [client/pages/projects/projects.tsx](../apps/client/src/pages/projects/projects.tsx)             | 项目克隆和目录步骤已独立，继续拆分列表、详情、批量操作与弹窗。                                                                                      |
| 职责31 | 处理中 | [relay/server.ts](../apps/relay/src/server.ts)                                                   | 组合控制连接与待配对数据连接的关闭路径。先验证停服时不会误报凭据失效。                                                                              |
| 职责32 | 处理中 | [reposcan/workspace-ops.ts](../packages/reposcan/src/workspace-ops.ts)                           | 已拆出 Git 输出、比较和新文件读取，补查批量差异失败及快照切换。                                                                                     |
| 职责33 | 处理中 | [host/ssh/hosts.ts](../apps/host/src/ssh/hosts.ts)                                               | 分开 SSH 机器记录、连接、能力和文件访问，保留旧进程及未读输出。                                                                                     |
| 职责34 | 处理中 | [host/projects.ts](../apps/host/src/projects.ts)                                                 | 已拆任务记录与执行。继续分离项目统计、目录绑定和看板状态变更。                                                                                      |
| 职责35 | 已修   | [client/pages/chat/message.tsx](../apps/client/src/pages/chat/message.tsx)                       | 消息组件按[运行状态](../apps/client/src/pages/chat/message/state.ts)、气泡和操作拆分，侧栏单独组织导航行与工作树。                                  |

## 4. 层和层之间的约定

| 编号   | 状态   | 入口                                                                                                     | 修复依据或验收方法                                                                                                                                          |
| ------ | ------ | -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 缝隙4  | 处理中 | [client-contracts/operations.ts](../packages/client-contracts/src/operations.ts)                         | 已统一操作目录，继续查找绕过目录读取旧状态的调用。能力以[当前握手](adr/0012-client-protocol.md)为准。                                                       |
| 缝隙10 | 已修   | [client/services/problem-text.ts](../apps/client/src/services/problem-text.ts)                           | 工作树错误随来源传递，客户端能区分主机详情和通用提示。见[复盘 085](../postmortem/085-worktree-failure-source.md)。                                          |
| 缝隙12 | 待核实 | [host/project-rules.ts](../apps/host/src/project-rules.ts)                                               | 比较本机、SSH 与技能路径标识，分别覆盖区分和不区分大小写的文件系统。                                                                                        |
| 缝隙20 | 处理中 | [client/pages/chat/workspace-state.ts](../apps/client/src/pages/chat/workspace-state.ts)                 | 核实批注权限是否绑定当前任务、会话、参与者与连接，分别测试数据延迟和撤权。                                                                                  |
| 缝隙22 | 处理中 | [client/components/editor/plugins/mention.tsx](../apps/client/src/components/editor/plugins/mention.tsx) | 收窄提及菜单与底层编辑器之间的按键和坐标接口，验证输入法组合输入。                                                                                          |
| 缝隙29 | 处理中 | [client/components/index.ts](../apps/client/src/components/index.ts)                                     | 控件已从 ui 导入，核实调色板与动效的唯一实现及剩余转发。                                                                                                    |
| 缝隙36 | 处理中 | [host/conversations/store.ts](../apps/host/src/conversations/store.ts)                                   | 区分数据库空值、未提供字段与显式清空，在记录转换处统一解释。                                                                                                |
| 缝隙37 | 已修   | [host/tasks/workspace-git.ts](../apps/host/src/tasks/workspace-git.ts)                                   | 缺身份诊断由[共享 Git 解析器](../packages/reposcan/src/git.ts)判断。[回归](../packages/reposcan/test/git-identity.test.ts)覆盖真实 Git 与多种报错。         |
| 缝隙43 | 处理中 | [host/projects.ts](../apps/host/src/projects.ts)                                                         | 去掉项目旧 Leader 读取和新记录冗余写入，保留旧库迁移与历史聊天。                                                                                            |
| 缝隙44 | 已修   | [host/layerfs-chat.ts](../apps/host/src/layerfs-chat.ts)                                                 | 临时安装会话按所属机器、会话及当前核验清理。见[失效核验](../postmortem/084-layerfs-install-chat.md)和[返回路径](../postmortem/090-install-chat-return.md)。 |
| 缝隙45 | 处理中 | [host/plugins/memory-log/host-sync.ts](../apps/host/src/plugins/memory-log/host-sync.ts)                 | 已修正[记忆补扫范围](../postmortem/093-memory-log-conversation-scope.md)，核对历史表、修订转换和续读游标。                                                  |
| 缝隙48 | 已修   | [host/schedules/remote.ts](../apps/host/src/schedules/remote.ts)                                         | 离线不执行相关归档、暂停和删除。重连后核实，见[决策](adr/0013-remote-schedule-changes.md)与[复盘 081](../postmortem/081-ssh-schedule-offline-deletion.md)。 |

## 5. 同一个事实存了几份

| 编号   | 状态   | 入口                                                                   | 修复依据或验收方法                                                                                            |
| ------ | ------ | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| 状态2  | 处理中 | [host/ssh/remote.ts](../apps/host/src/ssh/remote.ts)                   | 已防止[旧回放覆盖会话](../postmortem/083-stale-ssh-session-replay.md)，继续核对已见序号、回放位置和重接缺口。 |
| 状态11 | 处理中 | [client/services/pictures.ts](../apps/client/src/services/pictures.ts) | 检查同地址换账号、卸载和重连后的图片、文档缓存与通知归属。                                                    |

## 6. 出错、清理和数据正确性

| 编号   | 状态   | 入口                                                                                 | 修复依据或验收方法                                                    |
| ------ | ------ | ------------------------------------------------------------------------------------ | --------------------------------------------------------------------- |
| 出错10 | 待核实 | [host/tasks/workspace-comparison.ts](../apps/host/src/tasks/workspace-comparison.ts) | 测量连续展开多个文件所需的 Git 请求，校验切换分支后不会复用陈旧快照。 |

## 7. 兼容契约与待确认的死代码

| 编号  | 状态   | 入口                                                                   | 修复依据或验收方法                                                               |
| ----- | ------ | ---------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| 死码1 | 处理中 | [client-contracts/index.ts](../packages/client-contracts/src/index.ts) | 移除已退役的 Captain、模型来源和例行任务操作，保留历史消息、用量记录和用户迁移。 |

## 8. 架构候选（5 个）

| 原编号 | 下一步                                                               | 对应条目       |
| ------ | -------------------------------------------------------------------- | -------------- |
| 4      | 区分当前支持的操作和旧主机兼容契约，核对客户端读取者。               | 缝隙4、死码1   |
| 5      | 区分共享的数据形状、展示函数和连接状态机。                           | 职责6、职责10  |
| 6      | 请求失效已有统一入口，下一步按差异视图和批注的调用者缩小工作区接口。 | 职责25、缝隙20 |
| 8      | 先测量目录摘要订阅成本，再判断哪些面板可以延迟订阅。                 | 重复84         |
| 10     | 核对主题与动效等高频入口，减少纯转发出口。                           | 缝隙29         |

## 9. 还要再核实的

- 核对连接首次同步失败时聊天地址的有效期。用不同窗口同时更改任务状态，检查乐观显示和实际回显。
- 对照支持的协议版本，核对 `ThinRuntime` 未提供的运行时信息、旧客户端功能入口和桌面更新地址格式。
- 在隔离的两端环境验证远端定时计划执行期间的删除限制、并发部署时的临时文件归属以及旧守护进程的兼容行为。
- 平台相关的依赖安装、清理与文件系统大小写规则需在对应平台验证。
