# Yuki 使用 shadcn-nsh 的范围

接入约定见 [UI-ADR-0001](../adr/ui/0001-component-library.md)。

[客户端锁文件](../../apps/client/nsh.lock)固定 [v0.33.0](https://github.com/aningdev/shadcn-nsh/tree/v0.33.0)。下面按包的导入路径列出这一版本的能力。一个模块能提供多个控件，一个 Yuki 界面也会组合多个模块。直接导入数量不能换算成页面覆盖率。

## 聊天与工作区

[上游聊天示例](https://github.com/aningdev/shadcn-nsh/blob/v0.33.0/apps/showcase/routes/apps/chat.tsx)把气泡、操作、步骤和输入框组合成一个对话。Yuki 的主机协议、消息模型和发送逻辑不随控件替换而改变。

| 场景                                                                                                                                                                                                   | 采用的模块                 | Yuki 保留的行为                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------- | -------------------------------------------------------------------------------------------------- |
| [用户消息](../../apps/client/src/pages/chat/message/user.tsx)与[回复操作](../../apps/client/src/pages/chat/message/actions.tsx)                                                                        | `bubble`、`message`        | 按整行测量手机和桌面气泡的宽度，保留插话、发送失败重试、悬停和键盘焦点                             |
| [上下文分隔](../../apps/client/src/pages/chat/system-notice.tsx)                                                                                                                                       | `marker`                   | 用系统事件决定内容，区分上下文清空与子智能体轮次                                                   |
| [实时步骤](../../apps/client/src/pages/chat/reasoning-panel.tsx)、[完成记录](../../apps/client/src/pages/chat/message/turn-segment.tsx)与[单条思考](../../apps/client/src/pages/chat/process-step.tsx) | `trace`                    | 外层展开不自动展示思考内容。展开状态按记录保存，停止和立即发送独立于折叠按钮                       |
| [输入](../../apps/client/src/components/editor/editor.tsx)和[正文](../../apps/client/src/components/editor/text-system.tsx)                                                                            | `rich-editor`、`text-view` | 复用编辑会话和插件，保留组字、提及、斜杠命令、粘贴和撤销。流式正文直接显示，收尾后再处理文件链接   |
| [行内附件](../../apps/client/src/components/editor/chip.tsx)和[代码片段](../../apps/client/src/ui/code-block.tsx)                                                                                      | `attachment`、`code-block` | 上传、移除和重试仍关联草稿。长日志可只展示末尾，复制时取完整内容。正文中的代码围栏仍由文本插件处理 |
| [工作区文件](../../apps/client/src/pages/chat/workspace-code.tsx)和[中央终端](../../apps/client/src/pages/chat/center-terminal-tab.tsx)                                                                | `editor`、`terminal`       | 保留光标和跳转位置、只读状态、终端回放去重和重连。终端使用 `ghost`，由外层提供背景                 |

[时间线](../../apps/client/src/pages/chat/conversation-timeline.tsx)继续使用 NSH 的 `List`。加载历史时需要独立控制阅读位置，详见 [UI-ADR-0002](../adr/ui/0002-chat-state.md)。

## 通用控件

通过 [ui/](../../apps/client/src/ui/index.ts) 适配 `badge`、`button`、`card`、`checkbox`、`field`、`input-group`、`kbd`、`progress`、`select`、`separator`、`spinner`、`switch`、`tabs`。具体适用范围见[设计规范](../DESIGN.md)。例如设置页用 Field 关联标签和开关，等待主机确认的开关继续使用受控交互。

## 图片与生成式消息

- [聊天图片卡片](../../apps/client/src/components/picture-cards.tsx)用 `attachment` 展示加载、完成和失败状态。[单图产物](../../apps/client/src/pages/chat/artifact-renderers.tsx)加载完成后使用 `image-viewer` 全屏查看。精确 1:1 和适应窗口切换在内联预览中，多图前后翻阅仍使用[多图查看器](../../apps/client/src/components/picture-viewer.tsx)。
- [生成式消息](../../apps/client/src/plugins/generative-ui/openui-renderer.tsx)使用 `collapsible`、`stat` 和 `table` 展示可折叠区块、指标及表格。Yuki 保存展开状态，折叠时不重新请求内容。
- [差异卡片](../../apps/client/src/plugins/generative-ui/diff-view.tsx)通过 `diff-view` 显示内联补丁和主机返回的差异。新旧文件行号分别映射到补丁内的行，保留无对应行的批注。统计采用主机数据。[工作区差异](../../apps/client/src/pages/chat/workspace-diff.tsx)仍支持逐行批注、评审和滚动恢复。

## 各场景的接入范围

| 场景                                                                                                                                                                                                            | 已接入                                                                                    | 仍由 Yuki 控制                                                                                      |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| [表单](../../apps/client/src/ui/input.tsx)与[选择控件](../../apps/client/src/ui/selection-controls.tsx)                                                                                                         | `input`、`radio-group` 提供输入框与单选组                                                 | 中文组字时抑制提交，单选卡片按方向键只移动焦点，确认后才切换。密钥字段始终遮蔽                      |
| [分段选择和页签](../../apps/client/src/ui/tabs.tsx)                                                                                                                                                             | 批注发送方式、SVG 背景、定时任务隔离和浏览器模式使用 `segmented-control`                  | 导航仍提供 tab 语义。原生玻璃轨道、侧栏与带计数或关闭按钮的页签保留专用交互                         |
| [命令面板](../../apps/client/src/components/command-palette.tsx)                                                                                                                                                | `command` 绘制结果行和无匹配提示                                                          | 分组标题保留本地化大小写，焦点留在输入框，搜索和快捷键仍走原路径                                    |
| [菜单与底部抽屉](../../apps/client/src/ui/menu-frame.tsx)                                                                                                                                                       | `menu` 的普通菜单项与分隔线、`sheet` 的底部面板。自由聊天、主机选择和添加项目共用同一面板 | 菜单定位、带选中标记的行、子菜单返回、滚动高度和安全区                                              |
| [桌面表单弹窗](../../apps/client/src/ui/dialog.tsx)与[手机表单](../../apps/client/src/ui/dialogs.tsx)                                                                                                           | `dialog` 提供桌面单字段表单的容器、标题和关闭入口                                         | 忙碌时禁止关闭，Escape 只关闭最上层。手机表单、玻璃确认框和全屏窗口沿用现有容器                     |
| [浮层](../../apps/client/src/pages/chat/conversation-outline.tsx)与[提示](../../apps/client/src/ui/tooltip.tsx)                                                                                                 | `popover` 提供聊天轮次预览及浏览器选项面板，`tooltip` 提供普通文字气泡                    | 业务锚点、玻璃材质和复杂提示内容                                                                    |
| [头像](../../apps/client/src/components/agent-face.tsx)与[链接](../../apps/client/src/pages/chat/run/tool-result.tsx)                                                                                           | `avatar` 绘制自定义图片与图案，`link` 展示工具结果、任务和设置跳转                        | 运行时图标、字符头像、动态头像和链接打开方式                                                        |
| [文件树](../../apps/client/src/pages/chat/workspace-list.tsx)、[表格工具栏](../../apps/client/src/ui/data-table.tsx)与[列表](../../apps/client/src/ui/list-row.tsx)                                             | `tree` 的桌面文件夹行、`toolbar` 的筛选排序栏、`item` 的列表行及正文                      | 虚拟列表、展开状态、文件操作、数据排序和[分栏宽度](../../apps/client/src/components/split-pane.tsx) |
| [空态](../../apps/client/src/ui/empty.tsx)、[骨架屏](../../apps/client/src/components/loading-skeleton.tsx)、[提示条](../../apps/client/src/components/toast.tsx)与[警告](../../apps/client/src/ui/callout.tsx) | `empty`、`skeleton`、`toast`、`alert`                                                     | 加载前延迟、最短显示时间、撤销操作、弹窗层级与通知队列。普通说明保持静默                            |
| [快捷键设置](../../apps/client/src/pages/settings/shortcuts.tsx)与[滚动条](../../apps/client/src/components/scrollbar.ts)                                                                                       | `shortcut-input` 录入按键，`scrollbar` 提供滚动条主题和滑块动效                           | 快捷键冲突检查、保存与恢复，滚动条颜色、尺寸与显示时机                                              |

## 其他可用模块

下表列出该版本已公开、当前未直接导入的模块。评估时先核对行为，避免同一页面出现两套焦点、滚动或路由状态。

| 领域         | 包内模块                                                                                                                                                     | 复用前需要核对                                 |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------- |
| 消息与内容   | `message-scroller`、`emoji-picker`、`carousel`                                                                                                               | 历史锚点、表情输入与多图切换                   |
| 菜单与弹层   | `menubar`、`context-menu`、`hover-card`、`alert-dialog`                                                                                                      | 关闭后焦点归还、Escape、手机返回手势、玻璃材质 |
| 检索与选择   | `combobox`、`listbox`、`toggle`、`button-group`                                                                                                              | 输入法组字时不抢回车，保留键盘导航与无障碍角色 |
| 输入         | `number-input`、`password-input`、`otp-input`、`file-input`、`label`、`slider`、`rating`、`calendar`、`date-picker`、`time-field`、`color-picker`            | 受控值、校验、语言、时区及平台权限             |
| 工作区与数据 | `data-table`、`pagination`、`plot`                                                                                                                           | 大列表回收、选择复制、排序与图表单位           |
| 导航和布局   | `adaptive-nav`、`nav-columns`、`nav-drawer`、`nav-stack`、`nav-tabs`、`dock-area`、`split-view`、`resizable`、`title-bar`、`breadcrumb`、`collapsing-header` | 会话恢复、多栏宽度和平台窗口按钮               |
| 列表和反馈   | `accordion`、`pressable`、`swipe-actions`、`refresh-indicator`、`status`                                                                                     | 长按与点击互斥、减少动效、状态播报及空态操作   |

[源码分发清单](https://github.com/aningdev/shadcn-nsh/blob/v0.33.0/registry.json)还列出 `system-switch`、`system-segmented-control` 和 `system-date-time-picker`。它们需要移动端的 `nsh-system-controls`，不在当前 [TSX 包的导出清单](https://github.com/aningdev/shadcn-nsh/blob/v0.33.0/nsh.json)中。
