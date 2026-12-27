# ADR-0011 顶层宿主插件底座、统一声明式触发器与只读代码审查插件边界

- 日期　2026-12-24
- 状态　Accepted（已移除内置 `yuki.diff-explain` 与 `yuki.triage` 插件）
- 相关　[ADR-0010 宿主插件与三层记忆](0010-memory-log-plugin.md) · [客户端能力](../subsystems/client-capabilities.md) · [工作区](../workspace/README.md) · [任务](../subsystems/tasks.md)

## 背景

[ADR-0010](0010-memory-log-plugin.md) 引入了轻量宿主插件骨架 `HostPluginManager` 并落地 `yuki.memory-log`，随后新增了 `yuki.generative-ui`。为了在不引入前端动态 JS 插件加载器、不破坏 `hello.ops` 能力门控与静态编译客户端的前提下承载代码审查等扩展能力，需要把宿主插件底座演进为统一的顶层扩展层。

## 已决定

1. **顶层宿主插件骨架与受控能力（`apps/host/src/plugins/`）**：
   - `HostPluginManager` 由 `apps/host/src/product.ts` 顶层托管，在 `HostPluginContext` 上以显式能力声明门控 `wire:ops`（`registerWireOp`）、`ui:actions`（`registerAction`）、`events:read`（`onDomainEvent`）、`workspace:read`（`readWorkspace`，统一经 `TaskWorkspace` 只读本机与 SSH 工作区）与 `review:session`（`reviewSession`，经 `Sessions.oneshot(..., { conversationId: null, restricted: true })` 跑独立只读审查会话）。
   - 停用插件时按注册逆序自动回收全部 disposers（动态 wire ops、声明式动作、事件监听器与独立 SQLite 连接），不影响其他插件或主会话状态。
2. **一份声明式 `PluginAction` 驱动三端触发入口**：
   - 插件通过 `registerAction` 注册一次动作定义（含 `slots`、`slash`、`palette`、`compact`、`scopes`），经 `plugins` 状态目标的 `actions` 节实时推送给客户端；客户端严格按 `hello.ops` 中的 `plugins.invokeAction` / `plugins.runSlash` 门控渲染：
     - 指定槽位按钮与窄屏/手机端快捷胶囊（`apps/client/src/plugins/slot.tsx` 的 `<PluginActionSlot>`）；
     - `Cmd/Ctrl+K` 命令面板项（`apps/client/src/app/workspace.tsx`）；
     - 宿主拦截 Slash 命令（如 `/review`）：由 `apps/host/src/conversations/slash.ts`、`Engine.send` 与 `apps/client/src/pages/chat/composer.tsx` 共同拦截，在任务聊天等声明作用域内触发且绝不透传给 Worker CLI。
   - 不引入新配置 DSL，直接复用仓库既有的 `AGENTS.md`、`docs/code-standards.md`、`LESSONS.md`。
3. **只读研发插件与核心契约边界**：
   - **`yuki.code-review`**（`apps/host/src/plugins/code-review/`）：按需触发独立异构只读二视角审查，无需订阅任务事件，不污染主 Worker 上下文；按 `(taskId, directoryId, baseRef, headSha)` 持久化结构化 Findings 到独立 SQLite（`plugins/code-review.db`）；行间建议卡勾选后统一复用带 HEAD/Diff 一致性校验的 `conversations.send` 通道交由 Worker 修复，Finishing Touches 同样仅发受控消息。
   - **Priority 与 Next Action 核心契约解耦**：基础的 Priority（人工置顶 `pinned` + 下游阻塞数 `downstreamBlockCount`）与 Next Action（`deriveTaskNextAction`）直接落入核心任务与收件箱契约。
   - 原先随同引入的 `yuki.diff-explain` 与 `yuki.triage` 内置插件已移除；宿主启动自动忽略存量数据库里残留的 `plugins.enabled.*` 开关记录与旧插件文件，客户端在连接旧主机时也忽略这两项退役插件及其动作。
