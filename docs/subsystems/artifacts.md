# 产物（Artifacts）

## 职责与边界

产物是 Yuki 中面向研发与协作交付物（`markdown`、`html`、`mermaid`、`svg`、`image`、`file`）的一等持久化系统。产物按不可变版本落盘在 Host 数据目录的 `artifacts/<id>/v<N>/<filename>`，由 SQLite 维护元数据与版本索引；SSH 远端机任务产物在发布时同步回收到 Host，确保 worktree / LayerFS 清理或任务归档后产物依然完好可读。

客户端入口全部受 `hello.ops` 中的 `artifacts.*` 门控（见 [客户端能力](client-capabilities.md)）。重型办公套件（PPT/Excel/白板）不在原生产物范围内，留待后续 MCP Apps（`io.modelcontextprotocol/ui`）协议扩展。完整演进方案见 [产物系统设计](../artifacts-design.md)。

## 事实来源

- **契约与纯函数**：[`packages/client-contracts/src/artifacts.ts`](../../packages/client-contracts/src/artifacts.ts)（视图、Wire 参数/返回含原子 `kvClear`、消息引用解析 `messageArtifactsOf` / `messageArtifactCitationsOf`、共用 `buildArtifactDiffView`）、[`tasks.ts`](../../packages/client-contracts/src/tasks.ts)（`TaskArtifactRef`、`artifactEntry`、`artifactData`）、[`composer-menu.ts`](../../packages/client-contracts/src/composer-menu.ts)（`@artifact` 菜单项）。
- **本机与远端共享文件安全 I/O**：[`packages/reposcan/src/workspace-artifact.ts`](../../packages/reposcan/src/workspace-artifact.ts)（`readWorkspaceArtifactLocal`、`pullWorkspaceArtifactChunk`、`writeWorkspaceArtifact`、`writeWorkspaceArtifactBytes`：统一强制 `validWorkspacePath`、逐段 `lstat` 与 `O_NOFOLLOW`、`stat({ bigint: true })` + `ctimeNs` 并发检测、Base64 长度预校验以及 `overwrite: false` 原子防覆盖）。
- **数据库与持久化**：[`apps/host/src/migrations/0063-artifacts.sql`](../../apps/host/src/migrations/0063-artifacts.sql)、[`apps/host/src/artifacts/index.ts`](../../apps/host/src/artifacts/index.ts)（`Artifacts` 同 ID 串行锁、版本快照、乐观锁、SHA-256 同内容去重、有界 `readText`、原子 `kvClear`/KV `state.json`、`sweep`）。
- **Host Wire / HTTP / 工具**：[`apps/host/src/artifacts/wire.ts`](../../apps/host/src/artifacts/wire.ts)（19 个 `artifacts.*` 操作与 `artifacts` / `artifacts.<id>` 状态推送）、[`apps/host/src/artifacts/tools.ts`](../../apps/host/src/artifacts/tools.ts)（`sessionArtifactTools`：`write_artifact` / `read_artifact` / `list_artifacts`）、[`apps/host/src/artifacts/workspace-io.ts`](../../apps/host/src/artifacts/workspace-io.ts)、[`apps/host/src/http.ts`](../../apps/host/src/http.ts)（`GET/HEAD /artifacts/<id>/v<N>/<name>`）、[`apps/host/src/tasks/board.ts`](../../apps/host/src/tasks/board.ts)（`recordArtifact` 与 `detail.artifacts`）。
- **SSH 远端代理**：[`apps/remote/src/daemon/artifacts.ts`](../../apps/remote/src/daemon/artifacts.ts)（薄封装 `artifact.pullChunk` / `artifact.writeWorkspace`）、[`apps/remote/src/protocol.ts`](../../apps/remote/src/protocol.ts)、[`apps/remote/src/daemon/daemon.ts`](../../apps/remote/src/daemon/daemon.ts)。
- **客户端（`nsh`）**：[`apps/client/src/services/artifacts.ts`](../../apps/client/src/services/artifacts.ts)（`useArtifactsList`、`countScopedArtifacts`、`hasLiveTarget`、`hasLiveArtifactsList`、`isArtifactDeleted`、`clearArtifactKv`、直连 HTTP / Relay 分片双通道读取、24 项有界图片 LRU 与草稿守卫）、[`apps/client/src/app/workspace.tsx`](../../apps/client/src/app/workspace.tsx)（全局常驻订阅 `"artifacts"`）、[`apps/client/src/pages/chat/artifact-card.tsx`](../../apps/client/src/pages/chat/artifact-card.tsx)、[`apps/client/src/pages/chat/center-artifact-tab.tsx`](../../apps/client/src/pages/chat/center-artifact-tab.tsx)、[`apps/client/src/pages/chat/artifact-viewer-state.ts`](../../apps/client/src/pages/chat/artifact-viewer-state.ts)、[`apps/client/src/pages/chat/artifact-renderers.tsx`](../../apps/client/src/pages/chat/artifact-renderers.tsx)、[`apps/client/src/pages/chat/artifact-annotation-box.tsx`](../../apps/client/src/pages/chat/artifact-annotation-box.tsx)、[`apps/client/src/pages/chat/artifact-annotation.ts`](../../apps/client/src/pages/chat/artifact-annotation.ts)、[`apps/client/src/pages/chat/widgets/artifact-webview.ts`](../../apps/client/src/pages/chat/widgets/artifact-webview.ts)、[`apps/client/src/pages/artifacts/artifact-row.tsx`](../../apps/client/src/pages/artifacts/artifact-row.tsx)、[`apps/client/src/pages/artifacts/artifacts.tsx`](../../apps/client/src/pages/artifacts/artifacts.tsx)。

## 主要运行路径

1. **发布与版本迭代**：Agent 调用 `write_artifact`（内联 `content` 或工作区 `source_path`），或用户在聊天气泡 / `show_widget` 上点击「保存为产物」。Host 在同 ID 串行锁内写 `.staging/*.part` 算大小与 `sha256`，原子 `rename` 到 `artifacts/<id>/v<N>/<filename>` 后在事务内提交 SQLite；绑定任务时通过 `TaskBoard.recordArtifact` 写入 `'artifact'` 时间线并广播任务刷新，同时将轻量 `MessageArtifactRef` 挂入 `message.data.artifacts`。
2. **本机直读与 SSH 远端采集/导出**：本机工作区文件经 `readWorkspaceArtifactLocal` 直接读取（零 Base64 分片往返）；SSH 远端通过 `artifact.pullChunk`（45s 总超时）分片拉回 Host 落盘，旧 daemon 仅对兼容栅格图片回落 `places.serve`。向工作区导出走 `writeWorkspaceArtifactBytes` / `artifact.writeWorkspace`（默认 `overwrite: false`，冲突时经 `ConfirmDialog` 确认）。远端 Agent 读取图片/二进制产物时经 `link.putFile` 推送至 `~/.yuki-remote/artifacts-cache/<id>-v<N>-<name>`。
3. **预览、Diff 与批注**：客户端由 `Workspace` 统一常驻订阅 `"artifacts"`，`isArtifactDeleted` 与 `ArtifactViewer` 仅信任活跃订阅快照（`version > 0`），不将未订阅 `hello` 快照（`version === 0`）中的缺失误判为已删除；对话流展示 `ArtifactCard`（真删除或归档后实时降级静音态，撤销恢复后恢复可点击），点击在 `CenterArtifactTab` 打开（普通/Leader/任务聊天复用中心多 Tab 栏并保活；Pin/元数据推送不卸载已渲染视图）。`html` 走双层强沙盒 `<WebView incognito>` + `<iframe sandbox="allow-scripts allow-forms">`（无 `allow-same-origin`、零 Host Token、120ms 流式 DOM Patch、切版重建 WebView、桌面 3 / 手机 1 LRU 上限、V2 `window.yuki.kv` 代理至 `state.json` 且 KV 更新不改 `updated_at` / 不广播全表）；`svg` 走 `sandbox=""` 零脚本沙盒；版本对比通过 `artifacts.diff` 复用 `WorkspaceDiff`；Markdown / 源码 / Diff 支持划行或块级批注经 `conversations.send` 发回 Worker 或聊天智能体。
4. **检索与 `@artifact` 引用**：任务右栏（`workspace-panel.tsx`）、普通/项目聊天右栏（`conversation-panel.tsx`，全局 Leader 右栏按 `DESIGN.md §9` 仅保留「任务」「文件」）、项目详情页与三布局全局产物库（Sidebar / TabletRail / PhoneTabs）共用 `useArtifactsList` + `ArtifactRow`；任务与普通/项目聊天右栏的「产物」页签展示当前范围的实时产物数（无产物时不显示 `0`），右栏收起且已有产物时顶栏右栏开关给出克制的计数提示；输入框支持 `@artifact` / `@art` 自动补全，发送时由 Host 在回合简报与交接中注入产物摘要与图像。

## 约束

- 标题属于产物元数据。[`Artifacts.write`](../../apps/host/src/artifacts/index.ts) 发布正文时，只有显式传入非空标题才改名，否则提交时保留 SQLite 的当前标题。[`restoreVersion`](../../apps/host/src/artifacts/index.ts) 使用历史版本的内容与文件名，保留当前标题。即使在读写版本文件期间通过 `artifacts.updateMeta` 改名，新版本也沿用改后的名称。验证见[并发改名测试](../../apps/host/test/artifacts.test.ts)。
- 文本产物上限 2 MiB，二进制/图片上限 20 MiB（对齐 `MAX_ATTACHMENT_BYTES`）；单产物 KV 上限 256 KiB、单 key 128 字符、单值 64 KiB，清空走原子 `artifacts.kvClear`。
- HTTP `/artifacts/<id>/v<N>/<name>` 必须核对 `<name>` 与版本文件名一致（不匹配返回 404），`HEAD` 仅 `stat` 不读正文；返回 `X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer` 与 `Cross-Origin-Resource-Policy`（dev `allowedOrigin` 放行 `cross-origin`，其余 `same-origin`）；仅 `kind === "image"` 的纯栅格图片（不含 `image/svg+xml`）允许内联，其余类型强制 `Content-Type: application/octet-stream`、`Content-Security-Policy: default-src 'none'; sandbox` 与 `Content-Disposition: attachment`。
- 渲染进程与 WebView 绝不持有 Yuki `access-token` 或会话 Cookie；`window.yuki.sendPrompt` / `window.sendPrompt` 仅接受 `event.isTrusted` 用户点击触发。
- Agent 默认不可删除产物；`list_artifacts` 在 SQLite `WHERE` 层下推权限范围（全局 Leader 对无项目私聊产物仅可见本会话与显式引用）；`read_artifact` 按所读版本的 `versionMeta.createdBy` 判定跨作者并加防注入数据围栏。
- `sweep()` 对每条过期软删记录加同 ID 写锁并在 `DELETE ... WHERE id = ? AND deleted_at IS NOT NULL AND deleted_at < ?` 返回 `changes > 0` 后才删磁盘目录，杜绝误删刚恢复的产物。
- `TaskStore.#joinedActivities()` 仅对 `kind === 'comment'` 使用关联消息数据替换，确保 `'artifact'` 活动行的 `data` 完整保留。

## 现有验证命令

- 契约与后端：`pnpm exec vitest run apps/host/test/artifacts.test.ts apps/remote/test/artifacts.test.ts packages/client-contracts/test/operations.test.ts packages/client-contracts/test/state-targets.test.ts apps/host/test/architecture-boundaries.test.ts`
- 客户端：`pnpm typecheck:client && pnpm lint:client && pnpm test:client test/artifacts.test.tsx && pnpm test:client test/leader-panel.test.tsx && pnpm test:client test/i18n-messages.test.ts`
- 全量提交门：`pnpm run check`（PR 由 GitHub Actions `Commit gate` 执行）
