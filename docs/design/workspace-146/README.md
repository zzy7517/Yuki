# 从项目找到 Leader，再查看任务

在 Linux Chromium 里用 nsh Web 运行工作区。改前取自 `d4013945`。两边使用同一份本地主机样例，基于 [leader-workspace](../../../apps/client/test/fixtures/leader-workspace.tsx) 补入长项目名、执行会话和不同运行结果。界面时间随截图变化。点击缩略图可查看原图。

| 场景                             | 改前                                                                                           | 改后                                                                                                |
| -------------------------------- | ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| 桌面工作区，展开项目，1440 × 900 | [![改前项目行](before/work-1440-light.png)](before/work-1440-light.png)                        | [![改后分行显示项目名和 Leader](after/work-1440-light.png)](after/work-1440-light.png)              |
| 暗色工作区，1440 × 900           | [![改前告警](before/work-1440-dark.png)](before/work-1440-dark.png)                            | [![改后失败、阻塞和待验收](after/work-1440-dark.png)](after/work-1440-dark.png)                     |
| 项目聊天，360 × 820              | [![改前姓名被截断](before/chat-360-dark.png)](before/chat-360-dark.png)                        | [![改后显示 Ada 和协作双方](after/chat-360-dark.png)](after/chat-360-dark.png)                      |
| 首次发送前，360 × 820            | [![改前空聊天](before/empty-360-light.png)](before/empty-360-light.png)                        | [![改后空草稿的发送按钮变淡](after/empty-360-light.png)](after/empty-360-light.png)                 |
| 从看板切到列表，1440 × 900       | [![改前第 481 项误报运行时长](before/taskslist-1440-dark.png)](before/taskslist-1440-dark.png) | [![改后第 481 项显示失败](after/taskslist-1440-dark.png)](after/taskslist-1440-dark.png)            |
| 手机任务列表，360 × 820          | [![改前未读提示压在分组上](before/tasks-360-light.png)](before/tasks-360-light.png)            | [![改后第一组让出提示位置](after/tasks-360-light.png)](after/tasks-360-light.png)                   |
| 从侧栏打开任务，1440 × 900       | [![改前任务详情](before/detail-1440-light.png)](before/detail-1440-light.png)                  | [![改后任务选中、输入框聚焦](after/detail-1440-light.png)](after/detail-1440-light.png)             |
| 手机任务详情，320 × 820          | [![改前未读提示遮挡状态](before/tasksdetail-320-light.png)](before/tasksdetail-320-light.png)  | [![改后状态与工作区操作独立可见](after/tasksdetail-320-light.png)](after/tasksdetail-320-light.png) |
| 悬停在设置当前项，1024 × 900     | [![改前悬停覆盖选中背景](before/settings-1024-light.png)](before/settings-1024-light.png)      | [![改后保留选中背景和字重](after/settings-1024-light.png)](after/settings-1024-light.png)           |

## 对照依据

- [Tone UI 入口](https://tonenote.chendahuang.com/r/tone/start.md)与[对齐指南](https://tonenote.chendahuang.com/r/tone/guides/align.md)要求优先呈现当前工作，按明暗和宽窄复核。这里保留 Yuki 的 nsh、主题和字号。
- 参照 [Sidebar Nav](https://tonenote.chendahuang.com/r/tone/api/sidebar-nav.md) 区分分组、当前项和悬停项。单 Leader 主机的桌面项目行从 36 增到 48，换来直接核对各项目 Leader 的空间。窄侧栏仍会截断长名称，悬停可查全名和目录。
- 参照 [Data Table](https://tonenote.chendahuang.com/r/tone/api/data-table.md) 用文字和形状表达状态。任务是否在进行中列、最近一轮是否仍在运行是两个问题。任务列表和卡片复用同一个执行结果组件。
- 参照 [Chat Thread](https://tonenote.chendahuang.com/r/tone/api/chat-thread.md) 保留阅读位置和输入法优先级。未读提示出现时，任务页多占一行，聊天仍可滚动。保留现有空态的收件人和工作目录说明。
