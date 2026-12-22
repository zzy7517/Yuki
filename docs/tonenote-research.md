# Tone UI 前端设计规范如何适配 Yuki 的 nsh 客户端

已采用的规则见 [客户端设计文档](DESIGN.md) 第 9、10、12、15 节。本文前半部分记录组件落点和核查方式，后半部分保留最初调研时的取舍。

## 组件对照

通过 GitHub 核对 [ToneNote 的组件目录](https://github.com/realchendahuang/tonenote/tree/95cdb924accd12f6c476fc4a340bee9fd6238240/registry/systems/brands/tone/modules/ui)（**Tone UI v1.3.0**，`95cdb924`，相对此前 `ab53e32b` 基线推进 61 个 commits），该版本包含 **116** 个 `modules/ui/*.tsx` 原子组件（新增 `audio-player`、`locale-switcher`、`qr-code`、`signature-pad`、`tour`、`transfer`，另独立拆出 `citation-chip`）以及 85 个独立套件/区块组件。下表记录 Yuki 客户端已落地对齐的组件与本次 v1.3 全量收敛结果。

### 已用到的业务组件

| Tone 参考                                                                     | 在 Yuki 中的落点                                                                     | 可观察的行为                                                                                           |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| [Descriptions](https://tonenote.chendahuang.com/r/tone/api/descriptions.md)   | [只读详情](../apps/client/src/ui/descriptions.tsx) 用于 SSH 主机、任务草稿、审批参数 | 宽屏左侧标签对齐，手机给长路径整行空间。内容可选中                                                     |
| [Approval Card](https://tonenote.chendahuang.com/r/tone/api/approval-card.md) | [提议卡和审批页](../apps/client/src/pages/chat/approvals.tsx)                        | 卡片与手机页展示相同参数，提交时锁住另一个动作。沿用主机提供的审批状态，未引入额外授权方式             |
| [Tool Trace](https://tonenote.chendahuang.com/r/tone/api/tool-trace.md)       | [工具步骤](../apps/client/src/pages/chat/run/tool-trace-step.tsx)                    | 同一工具在实时过程和执行记录里使用同一名称。实时步骤有输入、输出或详情时可展开，执行记录还可以查看图片 |
| [Code Block](https://tonenote.chendahuang.com/r/tone/api/code-block.md)       | [只读片段](../apps/client/src/ui/code-block.tsx) 用于主机日志和命令说明              | 日志先显示最后八行，展开可读全文。折叠时复制也保留全部原文和行尾                                       |
| [KPI Card](https://tonenote.chendahuang.com/r/tone/api/kpi-card.md)           | [指标卡](../apps/client/src/ui/kpi-card.tsx) 用于用量页四个指标                      | 比较值保留参照区间，窄屏可以换行。缺失值与零值由业务层区分                                             |
| [Meter](https://tonenote.chendahuang.com/r/tone/api/meter.md)                 | [比例条](../apps/client/src/ui/meter.tsx) 用于按智能体、服务商比较用量               | 同组共用最大值，零保持空白，正值保留可见宽度。精确数值写在旁边                                         |

### 会话与工作区

聊天和任务会话都使用 `Conversation`。输入框的状态行和详情共用[会话订阅](../apps/client/src/pages/chat/session-details.ts)，用量、计划和子智能体跟随当前智能体切换。

| Tone 参考                                                                                      | nsh 实现                                                                                                                   | 核查方式                                                                                                                                                                    |
| ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Tool Call Card](https://tonenote.chendahuang.com/r/tone/docs/tool-call-card.md)               | [工具卡](../apps/client/src/pages/chat/run/tool-trace-step.tsx)和[结果](../apps/client/src/pages/chat/run/tool-result.tsx) | [结构化结果](../apps/client/test/process-step.test.tsx)验证表格和外链，[命令与复制](../apps/client/test/tool-input.test.tsx)验证退出码、原文和 JSON。审批沿用已有的提议卡。 |
| [Context Tray](https://tonenote.chendahuang.com/r/tone/docs/context-tray.md)                   | [用量](../apps/client/src/pages/chat/token-meter.tsx)和[上下文来源](../apps/client/src/pages/chat/context-tray.tsx)        | [会话测试](../apps/client/test/composer-tone.test.tsx)覆盖手动查询、按运行时分类筛选和来源不可用。运行时只提供读取接口，按需加载的内容不计入已用量。                        |
| [Settings Workspace](https://tonenote.chendahuang.com/r/tone/docs/settings-workspace-block.md) | [设置导航](../apps/client/src/pages/settings/navigation.tsx)和[工作区](../apps/client/src/pages/settings/settings.tsx)     | [设置测试](../apps/client/test/settings-page.test.tsx)验证分组、选中项和窗口缩放。各项沿用自己的保存方式。                                                                  |
| [Diff Viewer](https://tonenote.chendahuang.com/r/tone/docs/diff-viewer.md)                     | [差异](../apps/client/src/pages/chat/workspace-diff.tsx)和[文件切换](../apps/client/src/pages/chat/workspace-opened.tsx)   | [工作区测试](../apps/client/test/task-workspace.test.tsx)覆盖折叠、改动定位、视图切换和编辑。审阅磁盘上的改动时保留显式保存。                                               |

### 其他七组组件

沿用 nsh 的编辑器、列表、拖动与数据订阅。下表中的组件名对应 Tone 的交互规范，链接指向实现和回归用例。

| Tone 参考                                                                         | 在 Yuki 中的落点                                                                                                                                                                                       | 行为和边界                                                                                         |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| [Filter Bar](https://tonenote.chendahuang.com/r/tone/api/filter-bar.md)           | [筛选条](../apps/client/src/ui/filter-bar.tsx) 用于[任务](../apps/client/test/tasks-project-filter.test.tsx)和[用量](../apps/client/test/usage-settings.test.tsx)                                      | 条件可以逐项移除，多项可一起清除。任务保留搜索词，用量保留统计区间                                 |
| [Prompt Composer](https://tonenote.chendahuang.com/r/tone/api/prompt-composer.md) | [输入操作和附件摘要](../apps/client/src/pages/chat/prompt-composer.tsx) · [输入用例](../apps/client/test/composer.test.tsx)                                                                            | 群聊可用 @ 唤起提及。显示附件数、上传和失败状态，沿用编辑器的重试、移除与输入法保护                |
| [Reasoning Panel](https://tonenote.chendahuang.com/r/tone/api/reasoning-panel.md) | [过程面板](../apps/client/src/pages/chat/reasoning-panel.tsx)和[运行详情](../apps/client/src/pages/chat/run/member-run.tsx) · [计时用例](../apps/client/test/run-timing.test.ts)                       | 面板显示步骤与失败数，保留停止和立即发送。详情按主机提供的起止时间显示经过时长，并行调用不重复计时 |
| [Data Table](https://tonenote.chendahuang.com/r/tone/api/data-table.md)           | [数据筛选、排序、工具栏](../apps/client/src/ui/data-table.tsx) 用于[主机](../apps/client/test/ssh-hosts.test.tsx)和[项目](../apps/client/test/projects-list.test.tsx)                                  | 多个词可分别命中不同字段。主机可恢复原顺序。项目保留已有排序、批量操作和多种视图                   |
| [Master Detail](https://tonenote.chendahuang.com/r/tone/api/master-detail.md)     | [详情导航](../apps/client/src/ui/master-detail.tsx)用于[工作区清理记录](../apps/client/src/pages/settings/workspace-history.tsx)，[项目页](../apps/client/src/pages/projects/projects.tsx)保留列表状态 | 清理记录按时间顺序切换相邻项。项目详情返回时恢复搜索、筛选、分组、排序与视图，清空批量勾选         |
| [Kanban Board](https://tonenote.chendahuang.com/r/tone/api/kanban-board.md)       | [任务看板](../apps/client/src/pages/tasks/workspace-board.tsx) · [看板用例](../apps/client/test/tasks-project-filter.test.tsx)                                                                         | 一次分列，列头带数量并可独立折叠。切换视图保留折叠状态，拖入时展开目标列。移动仍受任务规则约束     |
| [Timeline](https://tonenote.chendahuang.com/r/tone/api/timeline.md)               | [时间线条目](../apps/client/src/ui/timeline.tsx)用于[工作区清理记录](../apps/client/src/pages/settings/workspace-history.tsx) · [历史用例](../apps/client/test/workspaces.test.tsx)                    | 按时间查看清理耗时、删除数、保留数和失败数。详情保留每项结果与失败原因，浏览不会触发清理           |

### 基础原语与视觉层对齐（Tone UI v1.3.0 · Pure Neutral + 可选 Tone Sand · 90/9/1 · 去糖果盒）

| Tone 参考                                            | 在 Yuki 中的落点                                                                                                                                                                                        | 行为和边界                                                                                                                                                                                                                                                                                                                |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pure Neutral 色阶、可选 Sand、WCAG 1.4.11 边框与字体 | [主题色阶与字体](../apps/client/src/components/theme.ts)、[内置色板](../apps/client/src/components/palettes.ts)、[阴影与圆角](../apps/client/src/components/tokens.ts)                                  | 默认亮/暗切至 Tone v1.3 Pure Architectural Neutral，保留 `sand` 可选主题；圆角升级为 `6/10/16/22/999`；自托管字体切至 Inter Variable + Instrument Sans + IBM Plex Mono；WCAG AA/AAA 与 3:1 控件边框由 [palettes.test.tsx](../apps/client/test/palettes.test.tsx) 与 [font.test.ts](../apps/client/test/font.test.ts) 锁定 |
| Banner / Callout / Alert（TONE-024）                 | [横幅](../apps/client/src/ui/banner.tsx)、[提示块](../apps/client/src/ui/callout.tsx)、[去糖果盒守卫](../apps/client/lint/ast-grep/rules/tone-no-pastel-fill.yml)                                       | 全仓清除糖果色 `*Fill` 状态盒与左竖条，统一为中性 `surface` + 发丝线（危险红边）+ 线性图标；由 `tone-no-pastel-fill` 静态守卫拦截回潮                                                                                                                                                                                     |
| FloatingBar / Progress / Kbd / ThinkingShimmer       | [浮动批量栏](../apps/client/src/ui/floating-bar.tsx)、[胶囊进度条](../apps/client/src/ui/progress.tsx)、[快捷键](../apps/client/src/ui/kbd.tsx)、[思考微光](../apps/client/src/ui/thinking-shimmer.tsx) | 统一项目/资源库批量操作栏与下载/克隆进度条；补充 `Kbd`（含 `plain` 变体）与推理/工具步骤运行微光，回归由 [tone-v13-primitives.test.tsx](../apps/client/test/tone-v13-primitives.test.tsx) 覆盖                                                                                                                            |
| StatusDot（Lock 6） / Tabs & Segmented（Lock 4）     | [线性状态标](../apps/client/src/components/status-dot.tsx)、[零轨道页签与分段](../apps/client/src/ui/tabs.tsx)                                                                                          | `StatusDot` 升级为 `1.5px` 线性语义 SVG（消除传统实心状态点）；`Tabs`/`Segmented` 去掉下划线与灰底轨道改为悬浮胶囊                                                                                                                                                                                                        |
| SearchField / FormField / 消除历史转发层             | [搜索框](../apps/client/src/ui/search-field.tsx)、[确认框](../apps/client/src/ui/dialogs.tsx)、[防回潮守卫](../apps/client/lint/ast-grep/rules/tone-no-legacy-imports.yml)                              | 全仓 13 处搜索框收口 `SearchField`，高频配置表单补齐 `FormField` + `createFieldValidation`；删除 10 个旧转发包装文件并由 `tone-no-legacy-imports` 锁死                                                                                                                                                                    |

## 已在 nsh 里落地的规则

这次覆盖客户端的共享组件和使用它们的页面。保留 Yuki 的主题和字体，视觉细节沿用 [客户端设计文档](DESIGN.md)。下表列出直接可复查的行为，后文保留调研时的问题和备选方案。

| 操作                                            | 预期结果                                 | 回归用例                                                                                                  |
| ----------------------------------------------- | ---------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| 修改 SSH 主机和端口，或提交空的仓库地址、项目名 | 首次失焦或提交才显示错误，修正后立即清除 | [SSH](../apps/client/test/ssh-hosts.test.tsx)、[添加项目](../apps/client/test/add-project-steps.test.tsx) |
| 在命令面板里用中文输入法选字                    | 方向键和回车留给输入法                   | [命令面板](../apps/client/test/command-palette.test.tsx)                                                  |
| 回复持续输出时向上滚动一小段                    | 停止跟随，主动回到底部后恢复             | [聊天时间线](../apps/client/test/timeline-follow.test.tsx)                                                |
| 保存过程中重复按按钮                            | 只提交一次，加载时按钮保持原宽           | [忙碌状态](../apps/client/test/button-busy-and-copy.test.tsx)                                             |
| 用触屏按紧凑按钮                                | 使用控件高度确定额外热区，保留布局尺寸   | [触屏和菜单](../apps/client/test/menu-presentation.test.tsx)                                              |

在仓库根目录运行 `pnpm check` 检查类型和样式规范，运行 `node scripts/nsh.mjs test` 检查交互。新增的 [样式规则](../apps/client/lint/ast-grep/rules/interaction-style.yml) 检查强制全大写、全属性过渡和额外背景滤镜。

### 如何读 Tone 的回执

在 `apps/client` 运行以下命令可以复查覆盖范围。

```sh
node ~/.agents/skills/tone-ui/scripts/tone.mjs audit src/ App.tsx --align --receipt --json
```

首轮审计覆盖 450 个文件，其中 279 个归为界面文件。修改后 MUST 从 6 降到 0，仍有 249 个文件未被识别为已迁移。第二轮接入业务组件后覆盖 455 个文件，其中 284 个为界面文件，MUST 仍为 0，253 个文件未被识别为已迁移。第三轮覆盖 461 个文件，其中 290 个为界面文件，MUST 和 SHOULD 均为 0，259 个文件未被识别为已迁移，得分 17/100。同步主分支移除旧插件、定时任务和模型服务等页面的变更后，审计覆盖 413 个文件，其中 249 个为界面文件，MUST 和 SHOULD 均为 0，220 个文件未被识别为已迁移，得分 17/100。Tone 检查 Web 组件、CSS 和 DOM 标记。Yuki 用 nsh 组件和主题接口，未接入 `.tone-app`、Tone 样式表或字体包。该回执为 FAIL，无法据此确认明暗模式的实际效果。

## 先读哪几份规范

- 上游 [DESIGN.md](https://github.com/realchendahuang/tonenote/blob/ab53e32b0b7f7c818d05b0ff52fe83e9e0833479/registry/systems/brands/tone/DESIGN.md) 是现行规范。重点读 [§3 交互与无障碍](https://github.com/realchendahuang/tonenote/blob/ab53e32b0b7f7c818d05b0ff52fe83e9e0833479/registry/systems/brands/tone/DESIGN.md#L136-L149)、[§4 场景决策](https://github.com/realchendahuang/tonenote/blob/ab53e32b0b7f7c818d05b0ff52fe83e9e0833479/registry/systems/brands/tone/DESIGN.md#L153-L158) 和 [§7 组件设计](https://github.com/realchendahuang/tonenote/blob/ab53e32b0b7f7c818d05b0ff52fe83e9e0833479/registry/systems/brands/tone/DESIGN.md#L200-L211)。[早期中文总纲的首段](https://github.com/realchendahuang/tonenote/blob/ab53e32b0b7f7c818d05b0ff52fe83e9e0833479/docs/05-brand-design-system-spec.md#L1-L10)明确将自己标为历史蓝图。
- [官网专题目录](https://github.com/realchendahuang/tonenote/blob/ab53e32b0b7f7c818d05b0ff52fe83e9e0833479/apps/web/src/components/system/system-topics.ts#L683-L878)列出了表单、通知、加载、浮层、搜索、设置、撤销与 AI 等专题。先看规范，再用专题里的交互示例核对细节。[上游 SKILL.md](https://github.com/realchendahuang/tonenote/blob/ab53e32b0b7f7c818d05b0ff52fe83e9e0833479/registry/systems/brands/tone/SKILL.md) 面向使用 Tone UI 的编码助手，安装和审计命令有 Web 技术栈假设。
- Yuki 已有 [产品前提](DESIGN.md#L56)、[三种布局](DESIGN.md#L293)、[交互约定](DESIGN.md#L315)和[文案规范](DESIGN.md#L388)。两套规范发生冲突时，以下建议以 Yuki 的使用场景为准。

调研版本为 Tone UI [ab53e32](https://github.com/realchendahuang/tonenote/commit/ab53e32b0b7f7c818d05b0ff52fe83e9e0833479)、Yuki `c59a6ad` 和 [nsh 0.9.0](../scripts/nsh.mjs#L29)。判断来自文档、实现和已有测试代码，未启动应用。下文的试验均为建议，尤其要在真实触屏和键盘上复验焦点、滚动与点击区域。

## 建议先试的三个细节

### 先让人填完，改对后立刻清错

[Tone UI §4](https://github.com/realchendahuang/tonenote/blob/ab53e32b0b7f7c818d05b0ff52fe83e9e0833479/registry/systems/brands/tone/DESIGN.md#L155-L158)把字段是否合法和什么时候展示错误分开。初次填写时等离开字段或尝试提交，已经提示过错误后，每次修改都复查。[表单示例](https://github.com/realchendahuang/tonenote/blob/ab53e32b0b7f7c818d05b0ff52fe83e9e0833479/apps/web/src/components/system/group-patterns-core.tsx#L719-L802)还给出了交互样例。

Yuki 的 [SSH 主机表单](../apps/client/src/pages/settings/ssh/ssh-host-form.tsx#L528-L582)是个好试点。端口直接使用 `!portOk()` 决定错误态，主机地址为空则要等 `failure()` 有值。同一张表单里，清空端口准备重填会立即报错，清空地址的反馈时机却不同。

建议继续用实时有效性决定能否保存，另用“该字段已失焦或尝试过提交”决定是否展示错误。[Field 和 FormField](../apps/client/src/ui/input.tsx#L80-L194)已经有失焦回调和错误展示能力。控件保留原实例，避免切换错误提示时打断输入。

| 用户正在做什么       | 预期反馈                                 |
| -------------------- | ---------------------------------------- |
| 清空端口准备输入新值 | 暂不显示错误，保存暂不可用               |
| 留空离开端口         | 在字段旁说明有效范围                     |
| 改成 2222            | 立即清除提示，保留光标                   |
| 保存失败             | 保留已填内容，在相应字段或表单内解释原因 |

验收时还应覆盖中英文输入法，以及直接按回车。若保存按钮不可点，失焦仍应告诉用户原因。上游还有[错误切换时保持焦点和已输入内容的测试](https://github.com/realchendahuang/tonenote/blob/ab53e32b0b7f7c818d05b0ff52fe83e9e0833479/apps/web/src/__tests__/tone-interactions.test.tsx#L83-L137)。

### 流式回复时，区分“离底部近”和“还想跟着看”

[Tone UI 的 AI 交互规范](https://github.com/realchendahuang/tonenote/blob/ab53e32b0b7f7c818d05b0ff52fe83e9e0833479/registry/systems/brands/tone/DESIGN.md#L148)要求用户上翻时暂停自动滚动。[ChatThread](https://github.com/realchendahuang/tonenote/blob/ab53e32b0b7f7c818d05b0ff52fe83e9e0833479/registry/systems/brands/tone/modules/ai.tsx#L2888-L2957)结合滚轮方向、触摸移动和滚动位置判断。Yuki 的[时间线](../apps/client/src/pages/chat/conversation-timeline.tsx#L48-L54)把距离底部 64 点以内当作跟随区，按下或按键后[暂缓 150 毫秒](../apps/client/src/pages/chat/conversation-timeline.tsx#L123-L140)，再交给 [nsh List](../apps/client/src/pages/chat/conversation-timeline.tsx#L335-L371) 保持位置。

建议在[现有时间线用例](../apps/client/test/timeline-follow.test.tsx)里补一个小幅上翻场景。读者只往上翻 20 点，等待超过 150 毫秒，回复继续增长三次。检查同一段文字是否留在原处，主动回到底部后是否恢复跟随。若当前实现已满足，就保留。若未满足，再单独记录主动上翻意图。保留原有已读判定，避免一次滚动调整改变未读数。

### 同一控件同时处于几种状态时，明确谁优先

[Tone UI §3](https://github.com/realchendahuang/tonenote/blob/ab53e32b0b7f7c818d05b0ff52fe83e9e0833479/registry/systems/brands/tone/DESIGN.md#L144-L145)明确了禁用、加载、错误、按下、键盘焦点、选中、悬停、默认这八种状态的优先级。对 Yuki 更实用的是按控件列出冲突场景，不要求每个控件都实现八种状态。

| 状态组合                     | 建议验收结果                             | 现有依据                                                                                                           |
| ---------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| 保存中又点击                 | 不重复提交，按钮宽度不变，键盘仍能定位   | [已有按钮测试](../apps/client/test/button-busy-and-copy.test.tsx#L5-L32)                                           |
| 保存中鼠标经过               | 不给出仍可点击的反馈，保留必要的焦点提示 | [createPressable](../apps/client/src/ui/behaviors/pressable.ts) 的点击检查了忙碌状态，悬停逻辑只检查禁用，值得核对 |
| 菜单选中 A，鼠标移到 B       | A 保留勾选，B 显示悬停，两种含义同时可读 | [Yuki 交互约定](DESIGN.md#L325-L334)                                                                               |
| 输入法选字，同时打开提及菜单 | 回车先完成选字，不发消息也不误选成员     | [已有输入法测试](../apps/client/test/composer.test.tsx#L34-L48)                                                    |

## 可直接沿用的设计和需要调整的部分

| 主题           | Tone UI 的做法                                                                                                                                                                                                         | 在 Yuki 中的取舍                                                                                                                                                                                                                     |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 页面切换       | [导航固定，同级切换不平移，进入下级才表达方向，高频筛选即时完成](https://github.com/realchendahuang/tonenote/blob/ab53e32b0b7f7c818d05b0ff52fe83e9e0833479/registry/systems/brands/tone/DESIGN.md#L143)                | [工作区](../apps/client/src/app/workspace.tsx#L186-L209)已经区分桌面内容切换和手机推进。建议检查切聊天、改筛选时侧栏位置和输入焦点是否稳定，沿用现有时长。                                                                           |
| 信息密度       | [紧凑、默认、宽松按页面选择](https://github.com/realchendahuang/tonenote/blob/ab53e32b0b7f7c818d05b0ff52fe83e9e0833479/registry/systems/brands/tone/DESIGN.md#L123-L127)                                               | Yuki 的 [compact 和 regular](../apps/client/src/components/tokens.ts#L199-L245) 按区域选择，适合同屏有侧栏、正文和面板的工作台。保留[紧凑区打开的弹窗恢复常规密度](../apps/client/test/density.test.tsx#L40-L49)，触屏热区独立处理。 |
| 加载反馈       | [短操作保持按钮宽度，首次加载用匹配内容的骨架，可量化进度给进度条](https://github.com/realchendahuang/tonenote/blob/ab53e32b0b7f7c818d05b0ff52fe83e9e0833479/registry/systems/brands/tone/DESIGN.md#L155-L157)         | 沿用 [shownWhile](../apps/client/src/components/pending.ts) 和 [Yuki 的等待分档](DESIGN.md#L345-L355)。任务还在执行时只展示已知阶段，无法测量就不展示百分比。                                                                        |
| 通知分级       | [专题按影响范围区分行内、页顶、短提示与收件箱](https://github.com/realchendahuang/tonenote/blob/ab53e32b0b7f7c818d05b0ff52fe83e9e0833479/apps/web/src/components/system/group-patterns-core.tsx#L1048-L1075)           | 地址格式错误留在字段旁，单台主机离线留在相关页面，复制完成短暂提示，等待用户决定的问题保留在收件箱。                                                                                                                                 |
| 撤销与确认     | [可恢复操作提供撤销，单项不可逆操作默认聚焦取消，影响整个工作区时加强确认](https://github.com/realchendahuang/tonenote/blob/ab53e32b0b7f7c818d05b0ff52fe83e9e0833479/registry/systems/brands/tone/DESIGN.md#L155-L158) | 保留 Yuki 的归档撤销。[ConfirmDialog](../apps/client/src/ui/dialogs.tsx#L70-L128) 已把取消放在手机控件树前面，同时反向排列。再用外接键盘验证刚打开就按回车不会误确认，关闭后焦点回到触发处。                                         |
| 工具过程与审阅 | [工具调用可以展开核对，重要改动先给范围和差异](https://github.com/realchendahuang/tonenote/blob/ab53e32b0b7f7c818d05b0ff52fe83e9e0833479/registry/systems/brands/tone/DESIGN.md#L148)                                  | 复用[工具步骤](../apps/client/src/pages/chat/process-step.tsx)和[已有差异视图](../apps/client/src/pages/chat/workspace-diff.tsx)。收起时保留动作、对象和结果。失败原因应能直接找到，展开长输出时保持读者位置。                       |
| 组件复用       | [行为、控件、业务组合、页面四层，限制同类控件的变体](https://github.com/realchendahuang/tonenote/blob/ab53e32b0b7f7c818d05b0ff52fe83e9e0833479/registry/systems/brands/tone/DESIGN.md#L200-L211)                       | 现有 [behaviors](../apps/client/src/ui/behaviors/index.ts)、[ui](../apps/client/src/ui/index.ts)、业务页面和工作区已有相近分工。优先补已有组件的默认行为，避免每个设置页各写一套字段校验和弹窗。                                     |

## 对 nsh 的适配边界

交互规范可以写成输入动作和可观察结果。React 的渲染接口、DOM 属性、浏览器焦点控制和 CSS 选择器需要换成 nsh 对应能力。桌面键盘、手机触摸、平板外接指针要分开检查。例如 [Yuki 的菜单](../apps/client/src/ui/menu.tsx)已经按输入设备处理热区和悬停，不能仅按窗口宽度推断用户有没有鼠标。

建议把试点验证通过的规则补进 [Yuki §12](DESIGN.md#L315)，并为每条附一个现成组件和一条回归场景。静态规则继续用[已有的检查脚本](../apps/client/scripts/check-design-values.ts)，焦点、选字、阅读位置和连续点击交给 nsh 交互测试。无需引入第二套 UI 框架。
