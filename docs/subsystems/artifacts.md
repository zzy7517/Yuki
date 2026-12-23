# 产物（Artifacts）

## 职责与边界

产物是 Yuki 中面向研发与协作交付物（`markdown`、`html`、`mermaid`、`svg`、`image`、`file`）的一等持久化系统。产物按不可变版本落盘在 Host 数据目录的 `artifacts/<id>/v<N>/<filename>`，由 SQLite 维护元数据与版本索引；SSH 远端机任务产物在发布时同步回收到 Host，确保 worktree / LayerFS 清理或任务归档后产物依然完好可读。

客户端入口全部受 `hello.ops` 中的 `artifacts.*` 门控（见 [客户端能力](client-capabilities.md)）。重型办公套件（PPT/Excel/白板）不在原生产物范围内，留待后续 MCP Apps（`io.modelcontextprotocol/ui`）协议扩展。完整演进方案见 [产物系统设计](../artifacts-design.md)。

## 事实来源

- **契约与纯函数**：[`packages/client-contracts/src/artifacts.ts`](../../packages/client-contracts/src/artifacts.ts)（视图、Wire 参数/返回、消息引用解析 `messageArtifactsOf` / `messageArtifactCitationsOf`、共用 `buildArtifactDiffView`）、[`tasks.ts`](../../packages/client-contracts/src/tasks.ts)（`TaskArtifactRef`、`artifactEntry`、`artifactData`）、[`composer-menu.ts`](../../packages/client-contracts/src/composer-menu.ts)（`@artifact` 菜单项）。
- **数据库与持久化**：[`apps/host/src/migrations/0063-artifacts.sql`](../../apps/host/src/migrations/0063-artifacts.sql)、[`apps/host/src/artifacts/index.ts`](../../apps/host/src/artifacts/index.ts)（`Artifacts` 存储、版本快照、乐观锁、同内容去重、KV `state.json`、`sweep`）。
- **Host Wire / HTTP / 工具**：[`apps/host/src/artifacts/wire.ts`](../../apps/host/src/artifacts/wire.ts)（18 个 `artifacts.*` 操作与 `artifacts` / `artifacts.<id>` 状态推送）、[`apps/host/src/artifacts/tools.ts`](../../apps/host/src/artifacts/tools.ts)（`write_artifact` / `read_artifact` / `list_artifacts`）、[`apps/host/src/artifacts/workspace-io.ts`](../../apps/host/src/artifacts/workspace-io.ts)、[`apps/host/src/http.ts`](../../apps/host/src/http.ts)（`GET/HEAD /artifacts/<id>/v<N>/<name>`）、[`apps/host/src/tasks/board.ts`](../../apps/host/src/tasks/board.ts)（`recordArtifact` 与 `detail.artifacts`）。
- **SSH 远端代理**：[`apps/remote/src/daemon/artifacts.ts`](../../apps/remote/src/daemon/artifacts.ts)（`artifact.pullChunk` / `artifact.writeWorkspace`）、[`apps/remote/src/protocol.ts`](../../apps/remote/src/protocol.ts)、[`apps/remote/src/daemon/daemon.ts`](../../apps/remote/src/daemon/daemon.ts)。
- **客户端（`nsh`）**：[`apps/client/src/services/artifacts.ts`](../../apps/client/src/services/artifacts.ts)（直连 HTTP / Relay 分片双通道读取与草稿守卫）、[`apps/client/src/pages/chat/artifact-card.tsx`](../../apps/client/src/pages/chat/artifact-card.tsx)、[`apps/client/src/pages/chat/center-artifact-tab.tsx`](../../apps/client/src/pages/chat/center-artifact-tab.tsx)、[`apps/client/src/pages/chat/artifact-annotation.ts`](../../apps/client/src/pages/chat/artifact-annotation.ts)、[`apps/client/src/pages/chat/widgets/artifact-webview.ts`](../../apps/client/src/pages/chat/widgets/artifact-webview.ts)、[`apps/client/src/pages/artifacts/artifacts.tsx`](../../apps/client/src/pages/artifacts/artifacts.tsx)。

## 主要运行路径

1. **发布与版本迭代**：Agent 调用 `write_artifact`（内联 `content` 或工作区 `source_path`），或用户在聊天气泡/`show_widget` 上点击「保存为产物」。Host 先写 `.staging/*.part` 算大小与 `sha256`，原子 `rename` 到 `artifacts/<id>/v<N>/<filename>` 后在事务内提交 SQLite；绑定任务时通过 `TaskBoard.recordArtifact` 写入 `'artifact'` 时间线并广播任务刷新，同时将轻量 `MessageArtifactRef` 挂入 `message.data.artifacts`。
2. **SSH 远端采集与导出**：远端任务的 `source_path` 通过 `artifact.pullChunk`（45s 总超时、`validWorkspacePath`、`O_NOFOLLOW`、`expectedStat` 并发修改检测）分片拉回 Host 落盘；旧 daemon 仅对兼容栅格图片回落 `places.serve`。向远端工作区导出走 `artifact.writeWorkspace`。远端 Agent 读取图片/二进制产物时经 `link.putFile` 推送至 `~/.yuki-remote/artifacts-cache/<id>-v<N>-<name>`。
3. **预览、Diff 与批注**：客户端在对话流展示 `ArtifactCard`，点击在 `CenterArtifactTab` 打开（普通/Leader/任务聊天复用中心多 Tab 栏并保活）。`html` 走双层强沙盒 `<WebView incognito>` + `<iframe sandbox="allow-scripts allow-forms">`（无 `allow-same-origin`、零 Host Token、120ms 流式 DOM Patch、V2 `window.yuki.kv` 代理至 `state.json`）；`svg` 走 `sandbox=""` 零脚本沙盒；版本对比通过 `artifacts.diff` 复用 `WorkspaceDiff`；Markdown / 源码 / Diff 支持划行或块级批注经 `conversations.send` 发回 Worker 或聊天智能体。
4. **检索与 `@artifact` 引用**：任务右栏、聊天右栏、项目详情页与三布局全局产物库（Sidebar / TabletRail / PhoneTabs）按 `artifacts.list` 展示并支持搜索、筛选、置顶、软删撤销与导出到仓库；输入框支持 `@artifact` 自动补全，发送时由 Host 在回合简报中注入产物摘要与图像。

## 约束

- 文本产物上限 2 MiB，二进制/图片上限 20 MiB（对齐 `MAX_ATTACHMENT_BYTES`）；单产物 KV 上限 256 KiB、单 key 128 字符、单值 64 KiB。
- HTTP `/artifacts/<id>/v<N>/<name>` 必须返回 `X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer` 与 `Cross-Origin-Resource-Policy`（dev `allowedOrigin` 放行 `cross-origin`，其余 `same-origin`）；除栅格图片（不含 `image/svg+xml`）外强制附带 `Content-Security-Policy: default-src 'none'; sandbox` 与 `Content-Disposition: attachment`。
- 渲染进程与 WebView 绝不持有 Yuki `access-token` 或会话 Cookie；`window.yuki.sendPrompt` / `window.sendPrompt` 仅接受 `event.isTrusted` 用户点击触发。
- Agent 默认不可删除产物，仅允许新建或按权限边界发布新版本；读取他人/跨任务产物时加防注入数据围栏。
- `TaskStore.#joinedActivities()` 仅对 `kind === 'comment'` 使用关联消息数据替换，确保 `'artifact'` 活动行的 `data` 完整保留。

## 现有验证命令

- 契约与后端：`pnpm exec vitest run apps/host/test/artifacts.test.ts apps/remote/test/artifacts.test.ts packages/client-contracts/test/operations.test.ts packages/client-contracts/test/state-targets.test.ts`
- 客户端：`pnpm typecheck:client && pnpm lint:client && pnpm test:client test/artifacts.test.tsx`
- 全量提交门：`pnpm run check`
