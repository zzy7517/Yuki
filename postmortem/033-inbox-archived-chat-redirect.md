# 033: 点击左侧收件箱草稿或旧对话条目时误跳到无关的临时聊天

2026-12-26 · #457

## 发生了什么

用户点击左侧边栏收件箱中的待确认草稿（如历史已归档对话或任务执行会话中产生的 `draft` 条目），页面没有停留在目标草稿或任务上，而是立刻跳进 `conversations.list` 里排在最前的无关临时/自由聊天；已删除归档对话的草稿也长期残留在收件箱和项目概览计数中。

## 根因

1. `apps/client/src/app/workspace.tsx` 的会话兜底 `effect` 用 `!all.some((item) => item.id === conversation())` 判断当前会话是否存在。但 `archivedConversations` 只在展开归档时才订阅，导致所有已归档对话、定时任务归档会话或任务执行会话都不在 `all` 中，点击后立刻被重定向到 `all.find(...)`（首个未归档自由聊天）；此前仅针对 `mainConversationId` 打过特例补丁。
2. `apps/client/src/services/inbox-trail.ts` 的 `openInboxRow` 忽略了 `item.draftTaskId`，将任务执行会话内的草稿当普通对话打开；同时 `DesktopSidebar` 与 `Pending` 将收件箱点击接到裸 `open` 而非 `openConversationTarget`，未把任务工作区自由聊天路由回任务中央标签栏。
3. `apps/host/src/conversations/targets.ts` 在 `deleteArchived` 隐藏旧对话后未归档对应的 `draft`/`schedule`/`report` 收件箱条目，`TaskInbox.scanDrafts` 与 `Tasks.overview` 也未过滤已软删除对话（`deleted_at IS NOT NULL`）。

## 修复

- 客户端 `workspace.tsx` 不再因会话不在 `conversations.list` 而劫持当前聊天，仅在宿主确认 `conversations.<id>` 缺失且不在前台查看该聊天时清理，前台缺失则由 `ConversationTimeline` 展示明确提示并隐藏输入框；`openInboxRow` 优先按 `draftTaskId` 打开所属任务并定位草稿；侧栏与收件箱页统一改用 `openConversationTarget` / 主标签定位。
- 主机 `TaskInbox` 新增 `archiveForConversations` 并在 `deleteArchived` 与启动 `scanDrafts` 时清理已软删除对话的孤儿条目；`inbox-wire.ts` 对已归档未删除对话保留 `actorAgentId` 与 `draftTaskId`。
- 新增客户端单测（`inbox-trail.test.ts`、`inbox-navigation.test.tsx`）与主机集成测试（`inbox-live.test.ts`）覆盖已归档草稿、任务执行草稿、任务工作区自由聊天、已删除对话提示及重启一致性。

## 记住什么

- `conversations.list` 只包含未归档非任务对话，绝不能把「不在列表里」等同于「会话已被删除」；是否缺失只能以宿主 `missing["conversations.<id>"]` 为准。
- 发现同类守卫漏洞时要从不变量根治，不要只给单个特例（如 `mainConversationId`）加白名单。
- 软删除会保留底层 `message` 行，凡是引用 `conversation_id` 的派生表（收件箱、概览计数、启动扫描）都必须在删除回调与启动对账时同步排除 `deleted_at IS NOT NULL`。
