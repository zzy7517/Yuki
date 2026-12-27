# 062: 聊天页底部提问卡正文超长时撑满并溢出视口导致选项与输入框被裁切

2026-12-27 · Task #466

## 发生了什么

任务执行者通过 `ask_user` 附带较长 Markdown 方案说明（`why` / `context`）向用户提问时，聊天页底部的提问卡将上方聊天流完全挤没并向下溢出视口，导致底部选项按钮、「不回答」及下方输入框被窗口底边裁切、无法完整查看或操作；同时说明正文以裸纯文本显示 `###` / `**` / `` ` `` 标记。

## 根因

- `apps/client/src/pages/chat/conversation.tsx` 渲染 `questions().standalone` 的容器设置 `flexShrink: 0` 且没有任何 `maxHeight` 上限，也没有对齐阅读列左右边距；`apps/client/src/pages/chat/pending.tsx` 桌面收件箱底部提问区同样缺少高度约束。
- `QuestionFrame`（`apps/client/src/pages/chat/question-card.tsx`）未声明 `flexShrink: 1, minHeight: 0`，且 `QuestionCard`（`apps/client/src/pages/chat/approvals.tsx`）直接用裸 `<Label>` 平铺 `prompt` 与 `context`，没有将正文放进独立 `SmoothScroll` 并将头部和选项栏固定为 `flexShrink: 0`。
- `Choice` 在无 `showHint` 时写死单行 `height: control.md` 且未设 `maxWidth: "100%"`，长选项在窄屏与手机端也会横向溢出。

## 修复

- 为聊天页 `conversation-questions` 与桌面收件箱底部提问区统一设置 `maxHeight: questionStripMaxHeight`（`55%`）与 `flexShrink: 1, minHeight: 0`（并补齐与输入框一致的左右边距），确保上方聊天流与下方输入框永不被挤没或裁切。
- 将停靠态「固定头部 + `SmoothScroll` 可滚正文 + 固定底部操作栏」三段式布局统一收拢进 `QuestionFrame`，`QuestionCard` 与 `AskCard` 共享单一实现；短问题维持紧凑高度且不画多余分隔线，`Choice` 统一改为可折行的 `minHeight: control.md` + `maxWidth: "100%"`。
- 复用紧凑 `<Markdown dense heading={{ variant: "small", ... }} />` 渲染 `context`（置于 `<Selectable>` 之外避免吞掉选字事件），消除裸 Markdown 符号并减少无效撑高。
- 回归测试：`apps/client/test/task-question.test.tsx` 覆盖桌面、矮窗、平板、手机四档视口下的超长 Markdown 选项提问、矮窗自由文本提问与短问题紧凑高度。

## 记住什么

1. 任何停靠在聊天流与输入框之间的辅助卡片（提问卡、提案卡、面板条）都必须有显式 `maxHeight` 与 `flexShrink: 1, minHeight: 0`，且内部采用「固定头 + 可滚正文 + 固定操作栏」三段式弹性布局。
2. 凡承载 agent 自由说明文本的区域，应优先复用客户端既有紧凑 `<Markdown>` 并遵守 `Selectable` 不可包裹 `<Markdown>` 的约束，不要直接裸塞进 `<Label>`。
