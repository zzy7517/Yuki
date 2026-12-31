# UI-ADR-0002 聊天复用展示组件，Yuki 管理阅读位置、折叠和编辑状态

- 状态　Proposed
- 日期　2026-12-31
- 相关　[组件接入](0001-component-library.md) · [任务与普通聊天](../0002-task-conversations.md) · [组件对照表](../../design/shadcn-nsh.md)

## 阅读位置

[时间线](../../../apps/client/src/pages/chat/conversation-timeline.tsx)继续用 NSH 的 `List`，由 Yuki 选择定位策略。

| 用户正在做什么 | 列表如何响应                                       |
| -------------- | -------------------------------------------------- |
| 点按消息       | 暂停自动定位，避免手指下的内容移动                 |
| 向上翻阅旧消息 | 顶部载入历史时保持原文位置，新回复不把读者拉到底部 |
| 停留在底部     | 跟随新内容，视口变化时重新判断位置                 |

## 折叠与编辑

[实时步骤](../../../apps/client/src/pages/chat/reasoning-panel.tsx)和[完成记录](../../../apps/client/src/pages/chat/message/turn-segment.tsx)用受控的 Trace 展示。执行记录与思考正文各自折叠，展开前者不自动显示后者。[输入框](../../../apps/client/src/components/editor/editor.tsx)复用 RichEditor，沿用现有编辑会话处理输入法、撤销、提及和斜杠命令。

## 验证

- [时间线测试](../../../apps/client/test/timeline-follow.test.tsx)覆盖阅读位置。改动滚动逻辑时，复测切换聊天、顶部加载历史、[发送后贴底](../../../postmortem/001-chat-send-scroll-follow-regression.md)和[视口变化](../../../postmortem/059-stick-to-bottom-pre-scroll-and-viewport-expand.md)。
- 改动执行记录或编辑组件时，验证[桌面和手机独立展开思考](../../../apps/client/test/live-reply.test.tsx)、[流式 Markdown](../../../apps/client/test/streaming-markdown-fast-path.test.tsx)和输入法组合期间的编辑与发送。
