# 产物（Artifacts）

## 职责与边界

产物是 Yuki 中面向研发与协作交付物（`markdown`、`html`、`mermaid`、`svg`、`image`、`file`）的一等持久化系统。产物按不可变版本落盘在 Host 数据目录的 `artifacts/<id>/v<N>/<filename>`，由 SQLite 维护元数据与版本索引；SSH 远端机任务产物在发布时同步回收到 Host，确保 worktree / LayerFS 清理或任务归档后产物依然完好可读。

客户端入口全部受 `hello.ops` 中的 `artifacts.*` 门控（见 [客户端能力](client-capabilities.md)）。HTML 可以是一份交互式目录包。八套模板与用户页面使用同一套离线资源和存储接口。`render_ui`、`show_widget` 的原有路径保持独立。用法与历史设计见[产物系统设计](../artifacts-design.md)。

## 事实来源

- **契约与纯函数**：[`packages/client-contracts/src/artifacts.ts`](../../packages/client-contracts/src/artifacts.ts)（视图、Wire 参数/返回含原子 `kvClear`、消息引用解析 `messageArtifactsOf` / `messageArtifactCitationsOf`、共用 `buildArtifactDiffView`）、[`tasks.ts`](../../packages/client-contracts/src/tasks.ts)（`TaskArtifactRef`、`artifactEntry`、`artifactData`）、[`composer-menu.ts`](../../packages/client-contracts/src/composer-menu.ts)（`@artifact` 菜单项）。
- **本机与远端共享文件安全 I/O**：[`packages/reposcan/src/workspace-artifact.ts`](../../packages/reposcan/src/workspace-artifact.ts)（`readWorkspaceArtifactLocal`、`pullWorkspaceArtifactChunk`、`writeWorkspaceArtifact`、`writeWorkspaceArtifactBytes`：统一强制 `validWorkspacePath`、逐段 `lstat` 与 `O_NOFOLLOW`、`stat({ bigint: true })` + `ctimeNs` 并发检测、Base64 长度预校验以及 `overwrite: false` 原子防覆盖）。
- **数据库与持久化**：[`apps/host/src/migrations/0063-artifacts.sql`](../../apps/host/src/migrations/0063-artifacts.sql)、[`native/server/domain_artifacts_store.blood`](../../native/server/domain_artifacts_store.blood) 与 [`native/server/domain_artifacts.blood`](../../native/server/domain_artifacts.blood)（同 ID 串行锁、版本快照、乐观锁、SHA-256 同内容去重、有界 `readText`、原子 `kvClear`/KV `state.json`、`sweep`；不完整 UTF-8 尾部字节裁剪、便携相对路径校验与包布局冲突检查同时覆盖于 [`native/core/artifact_layout.blood`](../../native/core/artifact_layout.blood)）。
- **Host Wire / HTTP / 工具**：[`native/server/domain_artifacts.blood`](../../native/server/domain_artifacts.blood) 与 [`domain_artifacts_p0.blood`](../../native/server/domain_artifacts_p0.blood) / [`domain_artifacts_p1.blood`](../../native/server/domain_artifacts_p1.blood)（`artifacts.*` 操作与 `artifacts` / `artifacts.<id>` 状态推送）、[`native/server/domain_artifacts_mcp.blood`](../../native/server/domain_artifacts_mcp.blood)（`write_artifact` / `read_artifact` / `list_artifacts` / `check_artifact` / `artifact_data`）、[`native/server/host_boot_http.blood`](../../native/server/host_boot_http.blood)（`GET/HEAD /artifacts/<id>/v<N>/<name>`）、[`native/server/domain_tasks.blood`](../../native/server/domain_tasks.blood)（`recordArtifact` 与 `detail.artifacts`）。
- **SSH 远端代理**：[`native/server/remote_daemon_workspace.blood`](../../native/server/remote_daemon_workspace.blood)（`artifact.pullChunk` / `artifact.writeWorkspace`）、[`packages/remote-protocol/src/index.ts`](../../packages/remote-protocol/src/index.ts)、[`native/server/remote_daemon.blood`](../../native/server/remote_daemon.blood)。
- **客户端（`nsh`）**：[`apps/client/src/services/artifacts.ts`](../../apps/client/src/services/artifacts.ts)（`useArtifactsList`、`countScopedArtifacts`、`hasLiveTarget`、`hasLiveArtifactsList`、`isArtifactDeleted`、`clearArtifactKv`、直连 HTTP / Relay 分片双通道读取、24 项有界图片 LRU 与草稿守卫）、[`apps/client/src/app/workspace.tsx`](../../apps/client/src/app/workspace.tsx)（全局常驻订阅 `"artifacts"`）、[`apps/client/src/pages/chat/artifact-card.tsx`](../../apps/client/src/pages/chat/artifact-card.tsx)、[`apps/client/src/pages/chat/center-artifact-tab.tsx`](../../apps/client/src/pages/chat/center-artifact-tab.tsx)、[`apps/client/src/pages/chat/artifact-viewer-state.ts`](../../apps/client/src/pages/chat/artifact-viewer-state.ts)、[`apps/client/src/pages/chat/artifact-renderers.tsx`](../../apps/client/src/pages/chat/artifact-renderers.tsx)、[`apps/client/src/pages/chat/artifact-annotation-box.tsx`](../../apps/client/src/pages/chat/artifact-annotation-box.tsx)、[`apps/client/src/pages/chat/artifact-annotation.ts`](../../apps/client/src/pages/chat/artifact-annotation.ts)、[`apps/client/src/pages/chat/widgets/artifact-webview.ts`](../../apps/client/src/pages/chat/widgets/artifact-webview.ts)、[`apps/client/src/pages/artifacts/artifact-row.tsx`](../../apps/client/src/pages/artifacts/artifact-row.tsx)、[`apps/client/src/pages/artifacts/artifacts.tsx`](../../apps/client/src/pages/artifacts/artifacts.tsx)。

## 主要运行路径

1. **发布与版本迭代**：Agent 调用 `write_artifact`（正文、工作区文件、模板、文件清单或增量替换），或用户在聊天气泡 / `show_widget` 上点击「保存为产物」。Host 在同 ID 串行锁内在 `.staging/*.part/` 组装快照，核对大小与 `sha256`，原子 `rename` 到 `artifacts/<id>/v<N>/` 后在事务内提交 SQLite；绑定任务时通过 `TaskBoard.recordArtifact` 写入 `'artifact'` 时间线并广播任务刷新，同时将轻量 `MessageArtifactRef` 挂入 `message.data.artifacts`。
2. **本机直读与 SSH 远端采集/导出**：本机工作区文件经 `readWorkspaceArtifactLocal` 直接读取（零 Base64 分片往返）；[主机](../../native/server/domain_artifacts_p1.blood)通过 `artifact.pullChunk` 在 45 秒内读取 SSH 远端文件，逐块核对文件标识、偏移和总长。只有首块就不支持分片时才接受旧守护进程的完整栅格图片预览。拉取和导出都先校验 Base64，编码异常时保留原文件。向工作区导出走 `writeWorkspaceArtifactBytes` / `artifact.writeWorkspace`（默认 `overwrite: false`，冲突时经 `ConfirmDialog` 确认）。远端 Agent 读取图片/二进制产物时经 `link.putFile` 推送至 `~/.yuki-remote/artifacts-cache/<id>-v<N>-<name>`。
3. **预览、Diff 与批注**：客户端由 `Workspace` 统一常驻订阅 `"artifacts"`，`isArtifactDeleted` 与 `ArtifactViewer` 仅信任活跃订阅快照（`version > 0`），不将未订阅 `hello` 快照（`version === 0`）中的缺失误判为已删除；对话流展示 `ArtifactCard`（真删除或归档后实时降级静音态，撤销恢复后恢复可点击），点击在 `CenterArtifactTab` 打开（普通/Leader/任务聊天复用中心多 Tab 栏并保活；Pin/元数据推送不卸载已渲染视图）。`html` 走双层强沙盒 `<WebView incognito>` + `<iframe sandbox="allow-scripts allow-forms">`（无 `allow-same-origin`、零 Host Token、120ms 流式 DOM Patch、切版重建 WebView、桌面 3 / 手机 1 LRU 上限、V2 `window.yuki.kv` 代理至 `state.json` 且 KV 更新不改 `updated_at` / 不广播全表）；`svg` 走 `sandbox=""` 零脚本沙盒；版本对比通过 `artifacts.diff` 复用 `WorkspaceDiff`；Markdown / 源码 / Diff 支持划行或块级批注经 `conversations.send` 发回 Worker 或聊天智能体。
4. **检索与 `@artifact` 引用**：任务右栏（`workspace-panel.tsx`）、普通/项目聊天右栏（`conversation-panel.tsx`，全局 Leader 右栏按 `DESIGN.md §9` 仅保留「任务」「文件」）、项目详情页与三布局全局产物库（Sidebar / TabletRail / PhoneTabs）共用 `useArtifactsList` + `ArtifactRow`；任务与普通/项目聊天右栏的「产物」页签展示当前范围的实时产物数（无产物时不显示 `0`），右栏收起且已有产物时顶栏右栏开关给出克制的计数提示；输入框支持 `@artifact` / `@art` 自动补全，发送时由 Host 在回合简报与交接中注入产物摘要与图像。

[客户端下载](../../apps/client/src/services/downloads.ts)在中转连接上逐块读取附件和产物，核对标识、文件信息、偏移和解码后的字节总数。提前结束、超量、重复偏移或元信息改变都会中断下载。用户取消无需等待下一块返回，失败时不会交付部分内容。见[传输回归](../../apps/client/test/wire-download.test.ts)。

## 交互页面的契约与信任边界

[0074](../../apps/host/src/migrations/0074-interactive-artifacts.sql) 为 `artifact_version` 增加 `files`、`capabilities`。默认空数组让旧版本继续按原文件名读取。曾运行预览版 `0073-interactive-artifacts` 的主机按[完整旧名和 SQL 摘要](../../native/server/host_db_migrations.blood)识别已执行的迁移，仍会补上主线的 Leader 游标。入口、伴生清单、授权声明一起参与版本比较。未改的伴生文件优先硬链接，失败时拷贝。修改只写新目录，恢复旧版本也走同一发布路径。

| 数据                         | 持有者与寿命                                       | 访问路径                                                                                                                                                                                                                         |
| ---------------------------- | -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `v<N>/`                      | 入口与最多 255 个伴生文件，整包 64 MiB，每版不可变 | `artifacts.readSource` 读原文，`artifacts.resource` 按版本分片读渲染字节，支持 Relay                                                                                                                                             |
| `assets/` + `artifact_asset` | 同一产物跨版本共享，最多 1000 件、合计 1 GiB       | [格式与 SVG 校验](../../native/server/domain_artifacts_svg.blood)校验类型、文件头、UTF-8 与大小，仅保留安全图形和内部引用。删除后所有版本的引用失效                                                                              |
| `state.json` 和 `data.db`    | 同一产物跨版本共享，各产物独立                     | `window.yuki.kv` 与 [存储模块](../../native/server/domain_artifacts_store.blood)。查看器用 `artifacts.data`、`artifacts.kv*` 编辑或确认清空。`artifacts.storage` 返回逻辑字节数，硬链接文件按各版本累加                          |
| `artifact_comment`           | 本地用户批注，按产物与版本隔离                     | [批注与操作](../../native/server/domain_artifacts_p0.blood) 与 `artifacts.comments`。HTML 预览开启批注后，点击元素或拖动至少 12 px 取得选择器、摘录与相对坐标。批注框明确发送后才回传当前会话或任务 Worker，锚点按不可信数据处理 |
| `visitors.json`              | LAN 访客留言，按邀请与版本隔离                     | 仅对应邀请的浏览器外壳可读写。没有进入本地批注、页面 API、工具结果、任务时间线或 Agent 上下文的路径                                                                                                                              |

- **创建与校验**。产物库经 `artifacts.createFromTemplate` 创建[模板](../../native/server/assets/artifacts-templates)。Agent 使用同一模板源。`write_artifact` 在 HTML 发布后返回非阻塞诊断，`check_artifact` 可复查或启动一次[无头验收](../../native/server/domain_artifacts_preview.blood)。验收复用 `@yuki/browser-engine`，临时目录、一次性回环地址和 CDP 请求限制随检查回收。后台直接检查带 CSP sandbox 的只读文档，使请求拦截、错误记录与布局采样落在同一浏览器目标。只允许首次导航和该预览的只读资源，不带页面写入权限。
- **离线资源**。[离线库资产](../../native/server/assets/artifacts-libs) 与 [`domain_artifacts_svg.blood`](../../native/server/domain_artifacts_svg.blood) 提供清单内的库、字体与模板。Host 的 `/artifacts/_libs/<name>` 与 `/artifacts/_blob/<id>` 继承已有 HTTP 访问控制。WebView 由[资源适配器](../../apps/client/src/pages/chat/widgets/artifact-resources.ts) 把相对路径、`/_blob/` 与库路径解析成 Blob URL，页面无需访问 Host。旧 Host 缺少 `resource` 时沿用原 CDN 白名单。
- **页面运行时**。客户端从 `artifacts.runtime` 取得[运行时](../../native/server/domain_artifacts_preview.blood)和授权。原生侧绑定当前渲染的 ID 与版本，`artifacts.page` 在 Host 重新核对当前版与加载版授权交集。历史版本可读其授权的本地批注，更新数据或发布须匹配最新版。新客户端也为 `window.yuki.kv` 写入绑定加载版本，主机在发布锁内核对。旧客户端和受信任的存储管理入口兼容无版本参数的操作。页面不能指定其他产物、作者、权限或任意 Wire 操作。重载时仅经本实例的 MessageChannel 交接有界状态，切版后更换随机令牌。
- **外部预览**。[预览服务](../../native/server/domain_artifacts_preview.blood)与 Host 服务分离，外壳使用 nonce CSP、禁止引用来源泄露，ShellToken 留在外壳。内页只有按版本生成的只读 PageToken，能力请求返回 `null`。本机连接可在系统浏览器打开，回环地址支持 PWA 安装。首次打开后在 `artifacts/.browser.json` 保存本机端口和授权。若重启遇到端口占用，轮换授权并需重新安装。Service Worker 不缓存正文或令牌，使用时需启动 Host。
- **局域网**。仅用户明确开启 `artifacts.lan` 时绑定私网 IPv4。校验来源地址、Host、代理头、留言 Origin 和版本。链接为明文 HTTP，仅适用于可信网络，持有链接者可见最新版本及该邀请的留言。停止、软删除或重启使邀请失效，最后一个分享关闭时释放端口。

## 约束

- 新建或改名的 HTML 入口与伴生文件共用 Blood 的便携路径检查。显式文件名经 `storedName` 清洗后仍不合法时，发布返回 `bad_path`，不占用版本号。仅从标题派生的名称不合法时保留标题，入口改用 `index.html`。沿用旧版入口和恢复旧版仍保留原名。见[原生测试](../../native/server/w3c4_artifacts_tests.blood)。
- 标题属于产物元数据。[`domain_artifacts.blood`](../../native/server/domain_artifacts.blood) 发布正文时，只有显式传入非空标题才改名，否则提交时保留 SQLite 的当前标题。恢复版本使用历史版本的内容与文件名，保留当前标题。即使在读写版本文件期间通过 `artifacts.updateMeta` 改名，新版本也沿用改后的名称。[模板工具](../../native/server/domain_artifacts_mcp.blood)只在新建时填入默认标题，更新时保留调用者省略标题的意图。验证见[原生测试](../../native/server/w3c4_artifacts_tests.blood)。
- 文本产物上限 2 MiB，二进制/图片上限 20 MiB（对齐 `MAX_ATTACHMENT_BYTES`）；单产物 KV 上限 256 KiB、单 key 128 字符、单值 64 KiB，清空走原子 `artifacts.kvClear`。
- HTTP `/artifacts/<id>/v<N>/<name>` 必须核对 `<name>` 与版本文件名一致（不匹配返回 404），`HEAD` 仅 `stat` 不读正文；返回 `X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer` 与 `Cross-Origin-Resource-Policy`（dev `allowedOrigin` 放行 `cross-origin`，其余 `same-origin`）；仅 `kind === "image"` 的纯栅格图片（不含 `image/svg+xml`）允许内联，其余类型强制 `Content-Type: application/octet-stream`、`Content-Security-Policy: default-src 'none'; sandbox` 与 `Content-Disposition: attachment`。
- 渲染进程与 WebView 绝不持有 Yuki `access-token` 或会话 Cookie；`window.yuki.sendPrompt` / `window.sendPrompt` 仅接受 `event.isTrusted` 用户点击触发。
- Agent 默认不可删除产物；`list_artifacts` 在 SQLite `WHERE` 层下推权限范围（全局 Leader 对无项目私聊产物仅可见本会话与显式引用）；`read_artifact` 按所读版本的 `versionMeta.createdBy` 判定跨作者并加防注入数据围栏。
- `sweep()` 对每条过期软删记录加同 ID 写锁并在 `DELETE ... WHERE id = ? AND deleted_at IS NOT NULL AND deleted_at < ?` 返回 `changes > 0` 后才删磁盘目录，杜绝误删刚恢复的产物。
- `TaskStore.#joinedActivities()` 仅对 `kind === 'comment'` 使用关联消息数据替换，确保 `'artifact'` 活动行的 `data` 完整保留。

- Agent 的检查、附件、伴生文件和文档库复用四角色范围检查。Worker 限本任务，Reviewer 的迭代还限本人所建，普通聊天受会话、项目与任务状态限制，全局 Leader 只能迭代本会话的非任务产物。页面授权不扩大 Agent 权限。

## 原生服务端迁移边界

[原生引擎](../../native/server/extensions_engine.blood)在隔离库中用同一事务发布正文和伴生文件元数据。追加文件会生成新版本，后续正文更新继承清单。它仅有 Unicode 简单小写比较，尚缺 Host 的 NFC 规范化与完整小写转换。现有 Broker 未提供产物操作，产品库和版本目录仍由 Host 独占写入。生产发布使用 `@yuki/native` 的 Blood Wasm 校验。隔离表不用于升级产品库。

## 现有验证命令

- 原生快照与产物回归：`node scripts/native.mjs server:test`（覆盖 `native/server/w3c4_artifacts_tests.blood` 与 `T13`）
- 契约与后端：`pnpm exec vitest run apps/host/test/project-leader-migration.test.ts packages/client-contracts/test/operations.test.ts packages/client-contracts/test/state-targets.test.ts apps/host/test/architecture-boundaries.test.ts`
- 客户端：`pnpm typecheck:client && pnpm lint:client && pnpm test:client test/artifacts.test.tsx && pnpm test:client test/artifact-runtime.test.tsx && pnpm test:client test/artifact-annotation.test.ts && pnpm test:client test/leader-panel.test.tsx && pnpm test:client test/i18n-messages.test.ts`
- 断网 Chromium（本机已安装 Chromium，可用 `CHROMIUM` 指定路径）运行 `pnpm --filter @yuki/host exec node --import tsx --test ../client/test/artifact-webview-browser.cjs ../client/test/artifact-annotation-browser.cjs`
- 全量提交门：`pnpm run check`（PR 由 GitHub Actions `Commit gate` 执行）
