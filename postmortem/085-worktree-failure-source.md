# 085 工作树错误在 SSH 和任务消息之间丢了来源

2026-12-27 · 工作树创建和执行会话

## 发生了什么

工作树创建失败时，任务活动和会话消息只有文本。客户端难以区分可展示的说明和底层异常。SSH 运行错误可能把远端诊断当成可展示的说明传回来。

## 根因

[守护进程](../apps/remote/src/daemon/worktree-rpc.ts)把工作树失败和其他运行异常都用同一个错误码传输。[任务执行器](../apps/host/src/tasks/runner.ts)直接采用拒绝中的文本，结束事件也无法告诉会话哪些文本适合展示。

## 修复

仅本机 `WorktreeFailure` 和远端标记为 `worktree_failed` 的拒绝提供可展示说明。任务活动、新建失败消息和正在结束的回复都保留 `failureSource: "worktree"`。Git 原始输出留在主机日志和 SSH 详情中，旧守护进程未分类的错误使用通用说明。[会话](../apps/client/src/pages/chat/reply-failure.ts)只对带来源的任务失败使用主机说明，避免项目名中的括号或数字触发通用错误过滤。

## 记住什么

传递错误时保留来源，逐段检查哪些字段能到达用户。[本机回归](../apps/host/test/task-runs.test.ts)验证活动和最终消息，[模拟 SSH 测试](../apps/host/test/ssh-agents-worktrees.test.ts)覆盖守护进程的明确标记和历史未分类错误。[界面测试](../apps/client/test/chat-task-navigation.test.tsx)用同一段文字验证有无来源时的展示差异。
