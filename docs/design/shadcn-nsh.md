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

## 部分接入和保留现有实现的例子

下表按实际使用场景区分。一个弹窗可以复用库里的按钮，同时由 Yuki 管理弹窗本身。

| 场景                                                                                                                                                                                                     | 现状                                                                           | 对应模块                               |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | -------------------------------------- |
| [表单](../../apps/client/src/ui/input.tsx)和[选择控件](../../apps/client/src/ui/selection-controls.tsx)                                                                                                  | 标签、说明、错误提示和复选框已接入。普通输入仍用 NSH Input，单选组由 Yuki 管理 | `input`、`radio-group`                 |
| [页签](../../apps/client/src/ui/tabs.tsx)、[搜索](../../apps/client/src/ui/search-field.tsx)和[选择器](../../apps/client/src/ui/select.tsx)                                                              | 标准用法已接入。侧栏、带计数或关闭按钮的页签、自定义搜索与玻璃弹层仍有独立实现 | `tabs`、`input-group`、`select`        |
| [命令面板](../../apps/client/src/components/command-palette.tsx)、[菜单](../../apps/client/src/ui/menu.tsx)、[对话框](../../apps/client/src/ui/dialog.tsx)和[浮层](../../apps/client/src/ui/popover.tsx) | 继续使用 Yuki 的键盘导航、焦点和弹层管理                                       | `command`、`menu`、`dialog`、`popover` |
| [头像](../../apps/client/src/components/agent-face.tsx)和[图片预览](../../apps/client/src/components/picture-viewer.tsx)                                                                                 | 继续使用现有头像与图片查看器                                                   | `avatar`、`image-viewer`               |
| [文件树](../../apps/client/src/pages/chat/workspace-tree.ts)、[差异视图](../../apps/client/src/pages/chat/workspace-diff.tsx)和[分栏](../../apps/client/src/components/split-pane.tsx)                   | 文件编辑器与终端已接入，周边工作区仍由 Yuki 管理                               | `tree`、`diff-view`、`split-view`      |
| [空态](../../apps/client/src/ui/empty.tsx)、[骨架屏](../../apps/client/src/components/loading-skeleton.tsx)和[临时提示](../../apps/client/src/components/toast.tsx)                                      | 继续使用现有组件，包括可撤销操作                                               | `empty`、`skeleton`、`toast`           |

## 其他可用模块

下表列出该版本已公开、当前未直接导入的模块。评估时先核对行为，避免同一页面出现两套焦点、滚动或路由状态。

| 领域         | 包内模块                                                                                                                                                                | 复用前需要核对                                   |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| 消息与内容   | `message-scroller`、`avatar`、`image-viewer`、`emoji-picker`、`link`、`carousel`                                                                                        | 历史锚点、头像来源、图片读取权限与链接打开方式   |
| 菜单与弹层   | `menu`、`menubar`、`context-menu`、`popover`、`hover-card`、`tooltip`、`dialog`、`alert-dialog`、`sheet`、`toast`                                                       | 关闭后焦点归还、Escape、手机返回手势、玻璃材质   |
| 检索与选择   | `command`、`combobox`、`listbox`、`radio-group`、`segmented-control`、`toggle`、`button-group`、`shortcut-input`                                                        | 输入法组字时不抢回车，保留键盘导航与无障碍角色   |
| 输入         | `input`、`number-input`、`password-input`、`otp-input`、`file-input`、`label`、`slider`、`rating`、`calendar`、`date-picker`、`time-field`、`color-picker`              | 受控值、校验、语言、时区及平台权限               |
| 工作区与数据 | `tree`、`diff-view`、`table`、`data-table`、`pagination`、`plot`、`stat`                                                                                                | 大列表回收、差异行批注、选择复制、排序与图表单位 |
| 导航和布局   | `adaptive-nav`、`nav-columns`、`nav-drawer`、`nav-stack`、`nav-tabs`、`dock-area`、`split-view`、`resizable`、`title-bar`、`toolbar`、`breadcrumb`、`collapsing-header` | 会话恢复、多栏宽度和平台窗口按钮                 |
| 列表和反馈   | `accordion`、`collapsible`、`item`、`pressable`、`swipe-actions`、`scrollbar`、`refresh-indicator`、`skeleton`、`empty`、`alert`、`status`                              | 长按与点击互斥、减少动效、状态播报及空态操作     |

[源码分发清单](https://github.com/aningdev/shadcn-nsh/blob/v0.33.0/registry.json)还列出 `system-switch`、`system-segmented-control` 和 `system-date-time-picker`。它们需要移动端的 `nsh-system-controls`，不在当前 [TSX 包的导出清单](https://github.com/aningdev/shadcn-nsh/blob/v0.33.0/nsh.json)中。
