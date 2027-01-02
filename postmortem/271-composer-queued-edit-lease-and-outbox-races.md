# 271: 排队消息编辑期间卸载丢失原草稿并泄漏服务端锁，切换主机后发件箱继续退避重试

2027-01-02 · 本地排查

## 发生了什么

用户在聊天页编辑一条待发排队消息（queued message）时，若切走页面卸载组件、快速连续点击编辑两条排队消息，或在保存请求在途时按取消编辑新草稿，会出现原草稿（`stashedDoc`）被排队正文覆盖永久丢失、服务端 `editQueuedLock` 租约泄漏至超时、编辑器被旧 RPC 劫持回前一条消息或被迟到的保存回调覆写新草稿；同时发件箱在发送失败进入重试退避期间切换主机后，仍继续等待退避甚至误标发送失败，已提前结算的 `LANDED_FOR_MS` 定时器也会持续泄漏。

## 根因

1. [composer-outbox-controller.ts](../apps/client/src/pages/chat/composer-outbox-controller.ts) 未注册 unmount `cleanup()` 来恢复 `stashedDoc` 并释放 `editQueuedLock`；`startEditQueued()` 缺少单调锁代际令牌与卸载栅栏，并发点击 A/B 乱序落盘；`saveQueuedEdit()` 在 `await` 后仅检查 `disposed`，取消编辑后迟到的保存响应仍覆写新草稿且 `cancelQueuedEdit()` 未复位 `savingQueuedEdit`。
2. [composer-draft.ts](../apps/client/src/pages/chat/composer-draft.ts) 的 `drainOutbox()` 在 `catch` 分支与退避等待前后未校验 `hostIdentity !== origin`，主机切换后继续等待并污染状态；`LANDED_FOR_MS` 的 `setTimeout` 未登记取消句柄，在提前 `settle()` 或草稿淘汰后仍会触发。

## 修复

- 在 [composer-outbox-controller.ts](../apps/client/src/pages/chat/composer-outbox-controller.ts) 引入 `disposed`、单调 `editLockSeq`、`unlockQueuedLease()` 与 unmount `cleanup()`（恢复暂存草稿并释放服务端锁）；所有跨 `await` 写回（`startEditQueued`、`saveQueuedEdit`、`handleRetracted`、`runSlashReset`）统一复核 `disposed`、`editLockSeq`、实时 `editingQueued` 会话与 `hostIdentity`，并在 `cancelQueuedEdit()` 中复位 `savingQueuedEdit`。
- 在 [composer-draft.ts](../apps/client/src/pages/chat/composer-draft.ts) 的 `drainOutbox()` `catch`/退避边界加入主机身份栅栏，并通过 `landedTimers` 追踪并在提前 `settle()`/淘汰时清理所有 `LANDED_FOR_MS` 定时器。
- 在 [composer-outbox-races.test.tsx](../apps/client/test/composer-outbox-races.test.tsx) 覆盖 5 类卸载、并发抢锁、取消后迟到保存与切主机退避回归测试。

## 记住什么

- 持有服务端租约（lock/lease）或暂存用户草稿的 UI 控制器，必须在同一作用域登记 unmount 释放与草稿恢复，不依赖正常关闭按钮。
- 任何编辑/保存/重试异步流程在 `await` 返回后都必须重新校验单调代际号、当前会话对象与当前 `hostIdentity`，取消操作必须立即递增代际并复位加载态。
