# 060: 卡片折叠偏好与浏览器配置名在首次读取完成前写入覆盖旧记录

2026-12-27 · PR #410（TLA-ts V18、V19）

## 发生了什么

设备本地存储中已有旧的卡片折叠选择（如 `{"A":1}`）或已保存的浏览器配置名（如 `["Work"]`）时，如果在首次异步读取完成前打开新卡片（`setCardOpen`）或记住新浏览器配置名（`rememberBrowserProfile`，包括冷启动直接打开具名页签），界面当下仍显示合并后的两项，但磁盘已被只含新项的快照覆盖，重新加载后旧记录丢失。

## 根因

- `apps/client/src/pages/chat/card-folds.ts` 的 `setCardOpen` 在 `readStored` 尚未返回时立即调用 `Storage.setItem`，把仅有本次修改的 `persisted` 写入存储；随后 `readStored` 返回时只在内存合并，不再把合并结果写回。
- `apps/client/src/pages/chat/browser-profiles.ts` 的 `rememberBrowserProfile` 同样在首次读取未完成时直接覆盖 `Storage.setItem`，且在冷启动时甚至未触发 `hydrateBrowserProfiles()`；另外读取失败或损坏 JSON 被当成空列表处理。

## 修复

- 在 `card-folds.ts` 与 `browser-profiles.ts` 引入显式水合状态（`idle | loading | ready | failed`）、脏标记与串行写入队列 `writeTail`：首次读取完成前的所有修改先即时更新内存信号并标记 `dirty`，等首次读取合并完毕后再统一串行落盘。
- `rememberBrowserProfile` 调用前先触发 `hydrateBrowserProfiles`，确保冷启动具名页签路径也先读再合并写。
- 读取抛错或 JSON 结构损坏时停在 `failed`，不以不完整的内存增量覆盖磁盘未知内容。
- 回归测试：`apps/client/test/chat-preferences-hydration.test.ts` 通过阻塞 `Storage.getItem` 复现两类竞态、冷启动先写路径及读/解析失败保护，并验证重载后新旧记录均完整保留。

## 记住什么

1. 任何对持久化集合执行「读-合并-写」的客户端偏好模块，必须禁止在首次水合完成前发出 `Storage.setItem`，并串行化后续写入。
2. 测偏好持久化竞态时，必须拦截并延迟首次 `Storage.getItem`，并在重载新实例后断言磁盘内容，不能只检查当前内存信号。
