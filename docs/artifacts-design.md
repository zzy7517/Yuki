# Yuki 原生现代 Artifact 产物系统架构与交互设计方案（V1 + V2，含 V3 MCP Apps 预留）

> **状态**　首节记录本地交互页面实现，编号章节保留原设计提案（Task #305）\
> **上游调研**：Task #293 调研报告（`openartifactsai/open-artifacts` × 2026 高星开源 ADE × Setsuna/Yuki 代码基线）\
> **适用范围**：`apps/host`、`apps/remote`、`packages/client-contracts`、`apps/client`（`nsh` Web / macOS / Android）\
> **关联参考**：[子系统参考](subsystems/README.md)、[任务](subsystems/tasks.md)、[SSH 主机](subsystems/ssh-hosts.md)、[客户端能力](subsystems/client-capabilities.md)、[客户端设计文档](DESIGN.md)、[代码规范](code-standards.md)

---

## 当前实现 · 本地交互页面

本节与[子系统参考](subsystems/artifacts.md)说明现行接口。后文保留 Task #305 的历史设计、原型与路线图，尤其第 5 节的外部 MCP Apps 方案仍属预留。此次扩展参考 Magpie `a64573873`，沿用 Yuki 的单用户 Host、SQLite 版本索引、四角色权限、SSH 采集和双层 WebView。所有新入口只在 `hello.ops` 声明对应操作时显示。

### 发布一份可迭代的产物

调用 `write_artifact` 时，整页可用 `content` 或 `source_path`，也可用 `type` 选择离线模板。创建 HTML 包可直接在 `files` 中提供入口。以下是一次完整调用的参数。

```json
{
  "title": "项目清单",
  "kind": "html",
  "capabilities": ["db", "artifact", "assets"],
  "files": [
    {
      "path": "index.html",
      "content": "<h1>待办</h1><script src=\"main.ts\"></script>"
    },
    {
      "path": "main.ts",
      "content": "const total: number = 3; document.body.append(String(total));"
    }
  ]
}
```

以后可只传变动文件，每项使用 `content`、`content_base64` 或 `delete: true` 之一。省略的文件继承自基准版本。入口不能删除。路径须为包内相对路径，拒绝越界、保留前缀、链接穿越和大小写冲突。每版的 `files` 只列伴生文件，入口仍由 `filename` 等字段描述。旧产物无需搬迁。

对长文本可只发补丁。下例用上次读到的 ID 和版本替换一个标题及一处脚本。Host 按顺序做字面匹配，未找到或存在歧义时整组失败，多处替换须显式指定 `replace_all: true`。省略 `path` 指入口。每组最多 100 条，不能与其他内容输入混用。省略 `expected_version` 时，Host 将读取补丁基准时的版本作为提交条件。遇到 `version_conflict` 应重读后再改。

```json
{
  "artifact_id": "<id>",
  "expected_version": 1,
  "edits": [
    { "old_str": "<h1>待办</h1>", "new_str": "<h1>本周待办</h1>" },
    { "path": "main.ts", "old_str": "number = 3", "new_str": "number = 5" }
  ]
}
```

- `type` 支持 `docs`、`slides`、`motion`、`design`、`sheets`、`data`、`whiteboard`、`3d`。客户端「从模板新建」使用同一来源。模板可离线运行。
- 单个 `.jsx` 或 `.tsx` 入口自动生成 `index.html`，保留源文件。可导出默认组件或定义 `App`。包装器加载本机 React 18、ReactDOM、Twind 的 Tailwind 兼容样式、Lucide、字体与 ErrorBoundary。`.ts` 可直接作为脚本。相对导入只解析当前版本的文件，CSS 用样式表链接。在 WebView 中，带相对导入的外部 `<script type="module" src="main.js">` 或 `.mjs` 入口复用同一编译器。普通脚本和 `fetch` 保留原始内容。编译按内容哈希合并重复请求，同时最多两次编译，单脚本 2 MiB，输入合计 32 MiB，输出 8 MiB。
- 普通 HTML 用 `/artifacts/_libs/chart.js` 等路径，也可加载 `d3.js`、`mermaid.js`、`three.js`、`katex.js` 和 `katex.css`。完整清单在 [libs.ts](../apps/host/src/artifacts/libs.ts)。源码页签显示实际保存的文件，Agent 通过 `read_artifact({artifact_id, path})` 读取伴生文本。
- `write_artifact` 返回的 `verify` 诊断不阻断 HTML 发布。静态检查覆盖标签、JSON 脚本块、文件与附件引用、外链和未声明的能力。`check_artifact` 默认执行 `verify`。传 `action: "preview"` 可在临时只读沙盒中检查控制台错误、未捕获异常、请求失败、破图与横向溢出。`widths` 默认 390 和 1280，最多四个视口。`screenshot: true` 返回 PNG。运行需有本机 Chromium，校验过程不使用外网。

### 在页面中保存数据或发布版本

`window.yuki.theme`、`window.yuki.kv`、`window.yuki.sendPrompt` 和 `window.sendPrompt` 继续可用。可信点击可把提示放入草稿。新增的 `window.claude` 为冻结对象，`await window.claude.use(name)` 对未声明或未实现的能力返回 `null`。新建时按需声明，更新未指定时继承，传空数组撤销。Host 按已加载版本与当前版本的声明交集授权。页面不能借发布扩大权限。

```js
const db = await window.claude.use("db");
if (db) {
  const ref = db.doc("items/first");
  await ref.set({ title: "整理文档", done: false, priority: 2 });
  const pending = db
    .collection("items")
    .where("done", "==", false)
    .orderBy("priority", "desc")
    .limit(20);
  const stop = pending.onSnapshot((snapshot) => render(snapshot.docs));
  window.claude.hot.signal.addEventListener("abort", stop);
}
```

- `db` 实现 Firestore 风格的本地子集。路径按集合和文档交替，允许子集合。支持 `get`、`set`、`update`、`delete`、`add`、条件过滤、排序、`offset` 分页、`writeBatch().commit()` 和 `runTransaction(fn)`。每次提交推进修订号，乐观事务冲突会重试，回调应避免额外副作用。`onSnapshot` 以修订号订阅，发生写入立即唤醒，单次等待最多 4 秒。
- 每份产物使用独立的 `data.db`。每文档最多 256 KiB，合计 32 MiB 或 25000 份文档，每批最多 100 次写操作。查询默认取 100 条，最多 1000 条且结果正文合计不超过 2 MiB。Agent 的 `artifact_data` 用 `artifact_id`、`action` 和查询或写入字段，支持 `stats/get/list/query/set/update/delete/batch`。只有用户查看器提供文档库整库清空，需确认。数据与源码版本分离，恢复旧版不会回滚数据。
- `user` 提供本机所有者的最小身份。`comments.list()` 只读对应版本的本地批注。`assets.upload(blob)` 返回稳定路径 `/_blob/<id>`，动态显示可用 `await assets.url(item)`。页面上传 Blob 上限 2 MiB。较大的附件用 `write_artifact({artifact_id, assets: {action: "put", source_path}})`，也支持 `content` 或 `content_base64`。用 `list_artifacts({artifact_id})` 列表、`read_artifact({artifact_id, asset_id, offset})` 分片读取、`assets: {action: "delete", id}` 删除。附件写入不创建新源码版本。
- `artifact` 和 `self` 指向同一接口。`publish(html)` 发布整页，`publish({"main.ts": source})` 只改指定文件，`sync(fn)` 发布回调返回的内容。Host 将页面加载的版本用作乐观锁，过期页面不能覆盖 Agent 的修改。页面 RPC 请求包含编码开销，上限约 4 MiB。
- 切版前可用 `window.claude.hot.snapshot(() => state)` 提交有界 JSON。新页面用 `hot.data` 或 `hot.ready(fn)` 接收，旧订阅随 `hot.signal` 取消。自动恢复滚动、焦点和选区，跳过密码、隐藏、文件与自动填充控件。不自动复制表单值。快照超时则正常重载。
- 页面授权限上述范围。应用内视觉批注经用户确认发送。系统浏览器和 LAN 都仅能读取预览资源，页面没有本地数据、发布或会话接口。LAN 访客留言只在外壳内处理，物理隔离。具体授权、令牌、安装和撤销规则见[子系统参考](subsystems/artifacts.md)。

---

## 0. 设计目标、边界与架构总览

### 0.1 目标与产品定位

使 Agent（Worker / Leader）与用户在 Yuki 中生成的研发与协作交付物从「一次性聊天气泡内容」升级为**一等持久化对象（First-class Artifact）**：

1. **存得住**：普通文件多版本落盘在 Host 数据目录（`~/.yuki/artifacts/`），配 SQLite 元数据索引；SSH 远端机任务产物在发布时自动回收至 Host，worktree / LayerFS 清理或任务归档后产物依然完好可读。
2. **不刷屏**：遵循 Process vs Result 空间分离——对话流仅渲染精简 Artifact 卡片，正文、交互页、图表与源码在中心多 Tab 工作区（`CenterArtifactTab`）分屏/切页展示并保活。
3. **能迭代**：支持同一 Artifact 多版本演进（`v1 → v2 → ...`）、乐观锁防覆盖、原生 Split/Unified 版本 Diff，以及面向 Markdown 文档的划行批注回传 Agent 闭环。
4. **能复用**：支持项目/全局产物库检索、一键导出或写入当前项目仓库、在任意对话输入框通过 `@artifact` 引用已有产物。
5. **守边界**：不自研重型办公套件（PPT/Excel 公式引擎/无限白板/视频时间轴），不引入 React 重型编辑器到 `nsh` 客户端；重型交互应用在 V3 通过标准 **MCP Apps (`io.modelcontextprotocol/ui`)** 协议按需挂接外部 MCP Server（如 `open-artifacts`）。

### 0.2 三阶段能力矩阵

| 阶段   | 核心定位                   | 交付范围                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------ | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **V1** | **原生持久化与预览底座**   | SQLite 索引 + `~/.yuki/artifacts/` 多版本存储 + 点亮任务 `artifacts` 槽位与 `'artifact'` 活动流；SSH 远端产物同步回收；`write_artifact` / `read_artifact` / `list_artifacts` MCP 工具；对话流精简卡片 + `CenterArtifactTab`；支持 `markdown` / `html`（增强沙盒、解除 60KB 限制、保留 120ms 流式 DOM Patch）/ `mermaid`·`svg` / `image`·`file`；现有 `show_widget` / 长 Markdown 一键「保存为产物」；导出与 HTTP/Relay 双通道读取 |
| **V2** | **审阅闭环与有状态微应用** | Artifact 版本 `vA → vB` Diff（复用 `WorkspaceDiff`）；Markdown 文档划行批注回传 Agent（泛化 `workspace-annotation.ts`）；单产物隔离受控 KV 持久化（`window.yuki.kv` → `state.json`）；任务右栏产物清单 + 项目/全局产物库 + 一键写入仓库目录 + 输入框 `@artifact` 引用                                                                                                                                                             |
| **V3** | **开放生态扩展预留**       | `packages/machine-library/src/mcp/hub.ts` 与 `backend.ts` 兼容 **MCP Apps (`io.modelcontextprotocol/ui`)** 能力协商、`ui://` 资源代理与 `postMessage` JSON-RPC 沙盒宿主；按需挂接 `open-artifacts` 等外部重型工具；可选声明式原生卡片（A2UI 方向，面向手机端审批/配置）                                                                                                                                                           |

### 0.3 整体分层架构

```mermaid
flowchart TB
  subgraph Client["apps/client (nsh: Web / macOS / Android，无 React)"]
    Card["对话流 ArtifactCard / show_widget 另存"]
    Tab["CenterArtifactTab (Preview / Source / Diff)"]
    Review["ArtifactAnnotationBox (V2 划行批注)"]
    Lib["产物库视图 & @artifact 引用 (V2)"]
    SandboxedWV["增强双层沙盒 WebView (opaque origin + MessageChannel)"]
  end

  subgraph Wire["packages/client-contracts"]
    Ops["hello.ops: artifacts.* (能力门控)"]
    State["STATE_TARGET_SECTIONS: artifacts + tasks.*.task.artifacts"]
  end

  subgraph Host["apps/host (Node 24 单用户主机)"]
    Store["ArtifactStore (yuki.sqlite: artifact / artifact_version)"]
    FS["Disk Layout (~/.yuki/artifacts/<id>/v<N>/ + state.json)"]
    HTTP["HTTP /artifacts/... (nosniff + CSP: sandbox) & WS readChunk"]
    McpTools["Yuki 宿主工具: write_artifact / read_artifact / list_artifacts"]
    Hub["packages/machine-library/src/mcp/hub.ts (V3 MCP Apps 扩展)"]
    Board["TaskBoard (点亮 detail.artifacts 与 activity='artifact')"]
  end

  subgraph Remote["apps/remote (SSH 远端守护进程)"]
    Bridge["mcp.write 桥接 + SqliteMcpIdempotency 幂等"]
    Pull["artifact.pullChunk (O_NOFOLLOW + realpath 受控拉取)"]
    Push["link.putFile (只读缓存同步给远端 Agent)"]
  end

  Client <-->|"WS /ws + HTTP"| Wire
  Wire <--> Host
  McpTools --> Store
  McpTools --> FS
  McpTools --> Board
  Host <-->|"SSH 通道"| Remote
  HTTP --> FS
  SandboxedWV <-->|"postMessage + token 校验 (零 Access Token)"| Tab
```

---

## 1. 竞品源码级对照摘要与取舍决策

结合 Task #293 对开源仓库与规范的实证拆解，以下提炼出对 Yuki **可直接落地**的设计细节及**明确规避**的陷阱：

| 参考来源                                                                               | 源码/协议关键实现细节                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Yuki 的落地借鉴                                                                                                                                                                                                                                                                                                                   | 明确不照搬的部分                                                                                                                                    |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| **AionUi** (`iOfficeAI/AionUi`)                                                        | 1. Scoped 工作目录 + 事件驱动文件追踪；<br>2. SQLite 存轻量会话/产物索引，普通文件落盘保证本机可读；<br>3. 分屏多 Tab Preview Panel 原生支持 10+ 格式与独立状态保活；<br>4. 多 Agent 并发修改时通过目录锁/任务板避免覆盖竞态。                                                                                                                                                                                                                                                                                                                                      | 采用「普通文件多版本落盘 + SQLite 索引」双层范式；利用 Yuki 已有 `CenterTabBody` `display` 保活机制承载多格式预览；以版本号乐观锁 + 主机串行写事务防多 Agent 覆写。                                                                                                                                                               | 不引入重型 `OfficeCLI`（Word/Excel/PPT XML 操控链路），聚焦研发与协作核心交付物。                                                                   |
| **OpenCode** (`anomalyco/opencode`, 原 `sst/opencode`)                                 | 1. 隐藏本地 Git 对象库（`snapshot/index.ts`，`git write-tree`）按步骤记录快照并支撑按轮次（Per-Turn）Diff 审阅；<br>2. **已知工程坑**：早期评审面板绑定启动目录导致 worktree 偏移；rebase/pull 易污染会话 Diff；`snapshot.diffFull()` 将整份 `before`/`after` 序列化进 JSON 导致恢复会话内存飙升。                                                                                                                                                                                                                                                                  | 1. 产物版本快照显式记录 `source_commit`/`run_id`，与 worktree 生命周期解耦；<br>2. **绝不把大产物正文或全量 Diff 塞进聊天消息 JSON（`MessageView`）**，列表与消息块仅存轻量引用，正文与 Diff 按需通过操作/流式接口拉取。                                                                                                          | 不再另建一套隐藏 Git 对象库存储 Artifact（Yuki 任务本身已有 Git worktree / LayerFS，Artifact 用不可变 `v<N>/` 文件快照更轻量、零 Git 锁竞争）。     |
| **Goose** (`aaif-goose/goose`) & **MCP Apps** (`io.modelcontextprotocol/ui`, SEP-1865) | 1. `initialize` 握手协商 `capabilities.extensions["io.modelcontextprotocol/ui"]`；<br>2. Tool 定义经 `_meta.ui.resourceUri` 指向 `ui://...` 资源并声明 `_meta.ui.csp`；<br>3. 宿主通过标准 `resources/read` 拉取 `text/html;profile=mcp-app`；<br>4. 沙盒 iframe 通过 JSON-RPC 2.0 over `postMessage` 收发 `ui/initialize`、`ui/notifications/tool-input`、`ui/notifications/tool-result`、`ui/message`、`tools/call`；不支持 UI 的宿主自动降级为纯文本。                                                                                                           | 在 V3 将 `packages/machine-library/src/mcp/backend.ts` 与 `hub.ts` 扩展支持 MCP Apps 能力协商、`_meta.ui` 透传与 `ui://` 资源代理，复用 Yuki V1 的强沙盒 WebView 作为宿主容器，一套机制兼容整个外部交互生态（含 `open-artifacts`）。                                                                                              | V1/V2 核心产物不强依赖外部 MCP Apps，保持原生 `nsh` 零延迟渲染体验。                                                                                |
| **Open Artifacts** (`openartifactsai/open-artifacts`, `v0.35.0`)                       | 1. **纵深安全**：双 Host/独立 Origin 隔离；`_blob`/`_api/file` 强制返回 `X-Content-Type-Options: nosniff` + `Content-Security-Policy: default-src 'none'; sandbox`；顶层 WebView 使用 2 分钟过期一次性 `oa_view` ticket，**daemon token 永不进入渲染进程**；<br>2. **防 Prompt Injection**：区分 `source.from.kind`（仅 `owner` 进入 user turn），外部内容加 `"data and not system instructions"` 围栏；<br>3. **并发与版本**：`if_match` SHA-256 乐观锁；`realpath + dev/ino` 校验阻断 symlink 逃逸；<br>4. **单页能力声明不信任 HTML 内联块**，仅由宿主配置决定。 | 1. HTTP 静态/下载路由强制 `nosniff` + `CSP: default-src 'none'; sandbox`；<br>2. 渲染进程零 Yuki `access-token`/Cookie；<br>3. `write_artifact` 支持 `expected_version`（及可选 `expected_sha256`）乐观锁；<br>4. SSH 文件采集用 `O_NOFOLLOW` + `realpath` 防逃逸；<br>5. HTML 页面 `sendPrompt` 严格区分人工点击与页面数据围栏。 | 不 Fork 其 React 19 + Base UI + Tailwind 4 前端与 6 个 Rust/WASM 办公/画布 crate（单作者占比 95.7%、不接外部 PR，且与 `nsh` 无 React 运行时冲突）。 |
| **Antigravity & Claude Artifacts**                                                     | Antigravity：Plan/Walkthrough 产物上的文档级划行批注与 Review 闭环；<br>Claude Artifacts：单产物隔离的持久化 KV（`window.storage`）解决交互页刷新丢状态痛点。                                                                                                                                                                                                                                                                                                                                                                                                       | V2 泛化 Yuki 现有 `workspace-annotation.ts` 做 Markdown 划行批注回传；提供单产物隔离的 `window.yuki.kv` 落盘 `state.json`。                                                                                                                                                                                                       | 暂不向沙盒 HTML 暴露免密模型直调（`window.claude` 类似能力），避免绕过 Yuki 会话审计与用量计费体系。                                                |

---

## 2. 数据与存储架构

### 2.1 SQLite 迁移设计（`apps/host/src/migrations/0063-artifacts.sql`）

当前仓库最新迁移为 [`0062-library-sync-applied.sql`](../apps/host/src/migrations/0062-library-sync-applied.sql)。新增迁移 `0063-artifacts.sql` 建立两张核心表，遵循 Yuki 全库规范（时间均为 epoch 毫秒、软删除/归属外键 `ON DELETE SET NULL` 避免删项目误丢历史交付物、`CHECK` 约束枚举）：

```sql
-- Artifact 产物主表：一份可持续演进的交付物（稳定 ID，跨版本聚合）
CREATE TABLE artifact (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  -- 产物渲染分类：决定客户端首选渲染器与工具行为
  kind TEXT NOT NULL CHECK (
    kind IN ('markdown', 'html', 'mermaid', 'svg', 'image', 'file')
  ),
  -- 最新版本号（从 1 开始单调递增，与 artifact_version.version 一致）
  current_version INTEGER NOT NULL DEFAULT 1 CHECK (current_version >= 1),
  -- 归属关系（均可为 NULL，删除会话/任务/项目时保留产物本身，转为全局可见）
  project_id TEXT REFERENCES project (id) ON DELETE SET NULL,
  task_id TEXT REFERENCES task (id) ON DELETE SET NULL,
  conversation_id TEXT REFERENCES conversation (id) ON DELETE SET NULL,
  -- 首次产出的消息 ID（用于对话流卡片回溯，不做强外键以防消息裁剪影响产物）
  origin_message_id TEXT,
  -- 创建者（与 task_activity.actor 一致；不建 agent 外键，删除智能体后记录保留）
  created_by_kind TEXT NOT NULL CHECK (created_by_kind IN ('user', 'agent', 'system')),
  created_by_agent TEXT,
  -- 来源信息（用于溯源与 V2 导出回写默认路径建议）
  source_machine_id TEXT,
  -- V2 产物库组织与持久化状态配额统计
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  kv_bytes INTEGER NOT NULL DEFAULT 0 CHECK (kv_bytes >= 0),
  archived_at INTEGER,
  deleted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX artifact_updated ON artifact (updated_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX artifact_task ON artifact (task_id, updated_at DESC) WHERE task_id IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX artifact_project ON artifact (project_id, updated_at DESC) WHERE project_id IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX artifact_conversation ON artifact (conversation_id, updated_at DESC) WHERE conversation_id IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX artifact_kind ON artifact (kind, updated_at DESC) WHERE deleted_at IS NULL;

-- Artifact 不可变版本快照表：每次发布写入一行，永不覆写旧版本字节
CREATE TABLE artifact_version (
  artifact_id TEXT NOT NULL REFERENCES artifact (id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version >= 1),
  -- 清洗后的展示与落盘文件名（复用 storedName 规则，如 architecture-plan.md）
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size INTEGER NOT NULL CHECK (size >= 0),
  sha256 TEXT NOT NULL,
  -- 版本变更说明（如 "根据批注补充 SSH 断线回收流程"）
  summary TEXT NOT NULL DEFAULT '',
  -- 产生该版本的上下文溯源
  created_by_kind TEXT NOT NULL CHECK (created_by_kind IN ('user', 'agent', 'system')),
  created_by_agent TEXT,
  conversation_id TEXT REFERENCES conversation (id) ON DELETE SET NULL,
  message_id TEXT,
  run_id TEXT,
  -- 若由磁盘/工作区文件采集生成，记录相对路径与采集时 commit（只作溯源，运行期不依赖原路径）
  source_path TEXT,
  source_commit TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (artifact_id, version)
);

CREATE INDEX artifact_version_created ON artifact_version (artifact_id, created_at DESC);
```

### 2.2 点亮任务系统既有预留槽位（零破坏向后兼容）

Yuki 现有任务系统已为 Artifact 预留了三个精确接口，本方案直接接通，同时显式规避现有内部实现陷阱：

1. **数据库时间线事件与 `TaskBoard` 写/广播接缝**：[`apps/host/src/migrations/0002-tasks.sql`](../apps/host/src/migrations/0002-tasks.sql) 中 `task_activity.kind` 已包含 `'artifact'`，且 [`packages/client-contracts/src/tasks.ts`](../packages/client-contracts/src/tasks.ts) 注释明确约定：
   > `'artifact'` has `artifactId`, `title` and `version`.

   每次向绑定了 `task_id` 的 Artifact 写入新版本时，**不得**由 `ArtifactStore` 直接绕过 `TaskBoard` 写 `task_activity`（[`apps/host/src/tasks/board.ts`](../apps/host/src/tasks/board.ts) 的 `#write`/`#commit`/`#tellOf` 为私有且禁止跨模块嵌套事务，且直接插表会跳过 [`TaskStore.record()`](../apps/host/src/tasks/store.ts) 更新 `task.updated_at` 与 `#revive()` 自动解归档）。正确做法是：
   - 在 `TaskBoard` 新增公共方法 `board.recordArtifact(taskId, actor, entry, runId?)`，内部通过 `#commit` 调 `TaskStore.record(taskId, "artifact", actor, { runId, data })`，确保在事务提交后统一广播 `tasks`、`tasks.<id>`、`#readersOf` 与执行会话；
   - **关键防坑（`#joinedActivities` 覆写陷阱）**：[`apps/host/src/tasks/store.ts`](../apps/host/src/tasks/store.ts) 中的 `TaskStore.#joinedActivities()` 在 `task_activity.message_id` 非空时会用 `stripTaskActivityMessageData(message.data)` 覆盖 `view.data`。因此 `'artifact'` 活动行**必须保持 `task_activity.message_id = NULL`**（同时将 `#joinedActivities` 的 `message_data` 替换收窄至 `kind === 'comment'`），防止 `artifactId` / `title` / `version` 从任务时间线消失；
   - `data` 载荷（同时在 [`packages/client-contracts/src/tasks.ts`](../packages/client-contracts/src/tasks.ts) 新增配套 `artifactEntry()` / `artifactData()` 编解码助手）：
     ```json
     {
       "artifactId": "art_01J...",
       "title": "Artifact 系统架构设计方案",
       "version": 2,
       "kind": "markdown",
       "summary": "补充 SSH 断线恢复与 V3 MCP Apps 协议"
     }
     ```
     （保留 `artifactId`、`title`、`version` 三个必选字段，新增 `kind`、`summary` 为可选扩展字段，完全兼容旧版时间线读取器。）

2. **任务详情视图（`BoardTaskDetail.artifacts`）**：
   - [`packages/client-contracts/src/tasks.ts`](../packages/client-contracts/src/tasks.ts) 中 `TaskArtifactRef` 当前为内部接口 `{ artifactId: string; title: string; version: number }`，改为 `export interface TaskArtifactRef` 并增加可选字段：
     ```ts
     export interface TaskArtifactRef {
       artifactId: string;
       title: string;
       version: number;
       kind?: ArtifactKind;
       filename?: string;
       size?: number;
       updatedAt?: number;
     }
     ```
   - [`apps/host/src/tasks/board.ts`](../apps/host/src/tasks/board.ts) 的 `TaskBoard.#detailOf` 将硬编码的 `artifacts: []` 改为通过注入的 `artifacts.ofTask(task.id)` 查询该任务下所有未删除 Artifact 的最新版本投影；借助上述 `board.recordArtifact()` 广播，打开中的任务页与父任务页可实时刷新。

3. **对话消息轻量引用（规避 `HostToolResult` 与 `replyOf()` 裁剪问题）**：
   - 借鉴 OpenCode 内存峰值教训，不在 `message.data` 中重复存储完整产物正文；
   - **实证代码约束**：`@botiverse/oar/mcp` 的 `HostToolResult` 仅支持 `string | { content; isError? }`（无 `details` 侧带字段）；[`apps/host/src/conversations/reply.ts`](../apps/host/src/conversations/reply.ts) 的 `replyOf()` 会将持久化工具 `details` 裁剪为仅留 `{ exitCode }` 并把 `input` 截断（`MAX_VALUE = 600`、`MAX_INPUT = 8_000`）；[`apps/host/src/conversations/views.ts`](../apps/host/src/conversations/views.ts) 的 `foldTaskProcess()` 目前仅对 `name === "show_widget"` 保留 `details`。
   - **解决方案**：在 Host 执行 `write_artifact` 成功后，由 Host 直接把轻量引用 `{ artifactId, title, kind, version, filename, size, summary }`（约 200B）挂入当前回复消息的 `message.data.artifacts` 数组（并在 `replyOf()` / `foldTaskProcess()` 中无损保留 `data.artifacts` 字段），不依赖 MCP 工具侧带 `details`，从而保证普通对话和任务消息分页（`TASK_PAGE_BYTES = 2MB`）既不丢卡片信息也不膨胀。

### 2.3 `~/.yuki/artifacts/` 版本化磁盘布局

参照 [`apps/host/src/attachments.ts`](../apps/host/src/attachments.ts) 的「SQLite 为目录真相 + 不可变文件原子落盘」范式，磁盘布局如下：

```text
<dataDir>/artifacts/                          # 默认 ~/.yuki/artifacts/；测试必用临时目录
├── .staging/                                 # 临时组装/拉取目录（<op-id>.part，失败自动删，sweep 兜底清理）
└── <artifact-id>/                            # 单个 Artifact 的专属隔离目录（ID 校验 /^[A-Za-z0-9_-]{1,64}$/）
    ├── meta.json                             # 冗余只读自描述快照（title/kind/currentVersion/versions），方便人工排查或备份
    ├── state.json                            # [V2] 单产物隔离 KV 持久化文件（仅 html 产物按需创建，上限 256 KB）
    ├── v1/
    │   └── <stored-name>                     # 不可变版本 1 字节（如 design-spec.md / dashboard.html / shot.png）
    └── v2/
        └── <stored-name>                     # 不可变版本 2 字节（支持改名，永不覆写 v1）
```

**核心存储不变量与实现细节**：

- **文件名清洗**：直接复用 `attachments.ts` 的 `storedName(name)`（去除控制字符与路径分隔符、防前导点隐藏、长名从 stem 截断保留扩展名）。
- **原子落盘与顺序**：
  1. 先写 `<dataDir>/artifacts/.staging/<tmp-id>.part`，单遍计算 `byteLength` 与 `sha256`；
  2. `mkdir(<artifact-id>/v<N>, { recursive: true })` 后执行 `rename(part, targetPath)`；
  3. 在同一 `Store.transaction` 内检查 `expected_version` / `expected_sha256` 乐观锁并写入 `artifact` + `artifact_version` +（若有 `task_id`）`task_activity`；
  4. 事务回滚时立刻删除刚 `rename` 的 `v<N>` 目录；事务提交后异步更新只读 `meta.json`（失败仅记日志不影响权威 SQLite 状态）。
- **版本内容去重与体积上限**：
  - 文本类产物（`markdown` / `html` / `mermaid` / `svg`）：单版本默认上限 **2 MiB**（对比原 `show_widget` 60 KB 提升 33 倍，覆盖复杂架构文档与单文件交互应用）；
  - 图片/普通文件产物（`image` / `file`）：单版本默认上限 **20 MiB**（与 [`packages/client-contracts/src/product.ts`](../packages/client-contracts/src/product.ts) 中 `MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024` 严格对齐；单产物保留版本数默认软提示阈值 50，不强制静默删旧版）；
  - 若新版本字节 `sha256` 与上一版本完全相同且文件名/标题未变化：`write_artifact` 直接幂等返回当前版本并说明「内容无变化，未生成空版本」，避免 Agent 重试制造大量重复快照。
- **不使用跨平台 Symlink 指向 `latest`**：Windows 普通权限与部分挂载盘不支持 symlink，运行期统一由 SQLite `current_version` 寻址，不依赖 `latest` 软链。
- **读失败语义（对齐 `code-standards.md`）**：
  - 区分 `ENOENT` / `ENOTDIR`（`not_found`，404）与权限/I/O 错误（`unreadable`，500），绝不将磁盘读失败伪装成「产物为空或已删除」。
- **孤儿清扫（`sweep`）**：复用 `attachments.ts` 思路——定时/启动清扫 `.staging/` 超过 24 小时的残留 `.part` 文件，以及 `deleted_at` 超过保留期（如 7 天，支持用户撤销删除）的物理目录；未删除但无行引用的孤儿目录仅在超过宽限期后清理。

### 2.4 SSH 远端机任务产物的回收与持久化策略

Yuki 中大量任务运行在 SSH 远端机的 Git worktree 或 LayerFS 挂载点内（见 [`docs/subsystems/ssh-hosts.md`](subsystems/ssh-hosts.md) 与 [`docs/subsystems/tasks.md`](subsystems/tasks.md)），而 [`apps/host/src/tasks/cleanup.ts`](../apps/host/src/tasks/cleanup.ts) 会在任务完成/闲置后自动回收 worktree。因此，**核心原则是：Artifact 的权威持久化存储永远在 Host，永不把远端 worktree 当作产物唯一副本**。

#### 路径 A：内联文本发布（`write_artifact` 传入 `content`）

```text
SSH 远端 Agent ──(MCP tools/call)──▶ apps/remote (mcp.write + 25s hold 窗口)
                                          │ SSH 隧道
                                          ▼
                                     Host mcp bridge
                                     (SqliteMcpIdempotency 按 (bridgeId, jsonRpcId) 去重)
                                          │
                                          ▼
                                     ArtifactStore.write() ──▶ ~/.yuki/artifacts/<id>/v<N>/
```

- **天然持久化**：由于 Yuki 的任务宿主工具（`tools.ts`）本身就在 Host 侧执行，远端 Agent 调用 `write_artifact(content=...)` 经既有 MCP 桥接回 Host，直接落盘 Host 磁盘。
- **断线幂等**：直接复用 [`apps/host/src/mcp/idempotency.ts`](../apps/host/src/mcp/idempotency.ts)（迁移 `0060`），即便 Host 短暂重启触发重连重放，同一 `(bridgeId, jsonRpcId)` 不会生成重复的 `v2` / `v3`。

#### 路径 B：远端文件采集发布（`write_artifact` 传入 `source_path`）

当远端 Agent 在 worktree 中生成了截图（`.png`）、浏览器验证图、大 SVG、编译出的 HTML 报告或 `.csv`/`.pdf` 时，不要求模型把几 MB 二进制 Base64 塞进 LLM 上下文，而是传 `source_path`（相对于工作区根目录，或任务工作区内路径）：

1. **远端安全校验与分片拉取（新增 `apps/remote` RPC：`artifact.pullChunk`）**：
   - 在 `apps/remote` 三处协同注册：[`packages/remote-protocol/src/index.ts`](../packages/remote-protocol/src/index.ts)（`Methods` 类型定义）、[`apps/remote/src/daemon/daemon.ts`](../apps/remote/src/daemon/daemon.ts)（`handling` 分发注册，自动反映到 `hello.capabilities = Object.keys(handling)`）与 [`apps/remote/src/daemon/services.ts`](../apps/remote/src/daemon/services.ts)（实现 `artifact.pullChunk({ root, path, offset, limit, expectedStat? })`）；
   - **路径防逃逸**（借鉴 `packages/reposcan/src/workspace-file.ts` 与 `open-artifacts`）：
     - 复用 `validWorkspacePath` 检查（或当允许任务临时输出目录时先做 `realpath` 前缀白名单校验，严禁越界读 `/etc/passwd` 或 `~/.ssh/`）；
     - 逐段 `lstat` 拒绝符号链接，打开文件携带 `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`；
     - 校验 `stat.isFile()` 与体积上限（≤ 20 MiB），返回 `{ bytesBase64, totalSize, eof, dev, ino, mtimeMs, size }`；
     - 多片拉取期间携带 `expectedStat (dev, ino, size, mtimeMs)`，若拉取中途文件被并发改写则立即中止并返回 `file_changed` 拒绝，防止撕裂文件入库。
2. **Host 同步落盘与校验**：
   - Host 在 `write_artifact` handler 返回成功之前，循环拉完所有分片写入 `.staging/<id>.part`（单次拉取总超时 **45s**，低于 [`apps/host/src/mcp/jsonrpc-bridge.ts`](../apps/host/src/mcp/jsonrpc-bridge.ts) 中 `DEFAULT_BRIDGE_FETCH_TIMEOUT_MS = 60_000`，为桥接帧编解码与 SQLite 提交留足 15s 余量），边写边算 `sha256`，完成后原子 `rename` 到 `~/.yuki/artifacts/<id>/v<N>/<name>` 并提交 SQLite 事务；
   - 只有 Host 落盘且事务提交成功后，才向 Agent 返回成功响应；
   - 若拉取期间 SSH 断线或文件不可读：清理 `.staging` 临时文件，返回明确错误（`machine_offline` / `file_changed` / `too_large` / `unreadable`），**绝不创建「空壳产物记录」**。
3. **Worktree / LayerFS 清理零丢失与旧 Daemon 降级边界**：
   - 因为所有发布成功的产物均已固化在 Host `~/.yuki/artifacts/`，[`apps/host/src/tasks/cleanup.ts`](../apps/host/src/tasks/cleanup.ts) 正常清理本机或远端 worktree / LayerFS 时完全不会丢失产物；
   - 若远端守护进程为旧版（`hello.capabilities` 未声明 `artifact.pullChunk`）：
     - 对 `image` 且格式为 `png`/`jpeg`/`webp`/`gif`（≤ `WORKSPACE_IMAGE_BYTES = 2 MiB` 且 ≤ `8192×8192` / `16 MP`），可安全回落至现有 `places.serve`（`workspaceFile` 的 `op.image = true`）；
     - 注意 `workspaceFile` 的文本预览（`decode()`）会剥离 BOM/`\r` 并在 8000 行 / 2000 字符截断，属于有损预览，**不可**作为无损文本采集回落；因此旧 daemon 遇到非兼容图片或任意文本/二进制 `source_path` 采集时，返回明确提示「请重连升级远端守护进程，或对文本产物改用 `content` 参数直接提交」。

#### 路径 C：跨机消费与反向投放（远端 Agent 读取产物）

当另一台 SSH 机器上的 Worker 调用 `read_artifact` 或收到含 `@artifact` 引用的消息时：

- **文本类产物**（`markdown` / `html` / `mermaid` / `svg`）：Host 直接按分页/范围在工具文本结果中返回，零文件传输开销；
- **图片/二进制产物**（`image` / `file`）或显式请求 `materialize: true`：复用 [`apps/host/src/product.ts`](../apps/host/src/product.ts) 中 `Attachments` 的 `link.putFile` 机制，将 `~/.yuki/artifacts/<id>/v<N>/<name>` 推送至远端 `"$HOME"/.yuki-remote/artifacts-cache/<id>-v<N>-<name>`（[`apps/host/src/ssh/connection.ts`](../apps/host/src/ssh/connection.ts) 中 `putFile` 按字节数跳过重复传输；由于产物版本号路径严格不可变，同一路径绝不会改写字节，故按大小跳过是完全安全的），并返回远端只读路径；若为图片且运行时支持视觉输入（`capabilities.images`），同步走 `InputImage` 管道传入模型。

---

## 3. Agent 协议与工具设计

### 3.1 工具总览与挂载位置

遵循 Yuki 的宿主工具架构：

- **实现模块**：新增 `apps/host/src/artifacts/index.ts`（核心服务 `Artifacts`）、`apps/host/src/artifacts/store.ts`（SQLite 行操作）、`apps/host/src/artifacts/tools.ts`（共用 `HostTool` 定义），挂载到：
  - 任务执行工具集 [`apps/host/src/tasks/tools.ts`](../apps/host/src/tasks/tools.ts)（`runTools` 挂载全套，`reviewTools` 挂载只读工具 + 可选独立评审报告）；
  - 聊天/Leader 工具集 [`apps/host/src/tasks/conversation-tools.ts`](../apps/host/src/tasks/conversation-tools.ts)（Leader 与自由聊天智能体）。
- 原设计的三个工具负责发布、读取和列举。交互页面另有 `check_artifact` 与 `artifact_data`，以 [Host 工具定义](../apps/host/src/artifacts/tools.ts) 为准。

### 3.2 MCP 工具 Schema 详细定义

#### 1) `write_artifact`（创建新产物或发布新版本）

```json
{
  "name": "write_artifact",
  "description": "Create a persistent artifact or publish a new version of an existing one. Use for deliverables meant to outlive the chat scroll: plans, research reports, walkthroughs, interactive HTML pages, Mermaid/SVG diagrams, screenshots, or exportable files. Pass `artifact_id` to iterate an existing artifact instead of creating duplicates.",
  "inputSchema": {
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "artifact_id": {
        "type": "string",
        "description": "Existing artifact ID to publish a new version for. Omit to create a new artifact."
      },
      "expected_version": {
        "type": "integer",
        "minimum": 1,
        "description": "Optional optimistic-lock version check when updating an existing artifact. Fails with version_conflict if current version differs."
      },
      "title": {
        "type": "string",
        "description": "Human-readable title shown on cards and tabs (required when creating; optional when iterating to rename)."
      },
      "kind": {
        "type": "string",
        "enum": ["markdown", "html", "mermaid", "svg", "image", "file"],
        "description": "Artifact rendering kind (required when creating; immutable across versions except mermaid<->svg/markdown not allowed)."
      },
      "filename": {
        "type": "string",
        "description": "Optional filename with extension (e.g. 'architecture-plan.md', 'latency-dashboard.html'). Derived from title + kind when omitted."
      },
      "content": {
        "type": "string",
        "description": "Full UTF-8 text content for markdown, html, mermaid, svg, or text files. Mutually exclusive with `source_path`."
      },
      "source_path": {
        "type": "string",
        "description": "Relative path inside the current workspace (or task worktree) to ingest into the host artifact store. Required for binary/image files and recommended for large files. Mutually exclusive with `content`."
      },
      "summary": {
        "type": "string",
        "description": "Short changelog note for this version (e.g. 'Initial proposal', 'Address line 42 review comments')."
      }
    }
  }
}
```

**版本迭代与校验语义**：

- 整页正文选用 `content` 或 `source_path`。`kind === "image"` 使用 `source_path`。模板、目录包、补丁与附件见首节。
- 首次创建时自动绑定调用上下文的 `project_id`、`task_id`、`conversation_id`、`message_id`、`run_id`、`source_machine_id`、`created_by_agent`。
- 迭代更新时：
  - 若提供 `expected_version` 且与库中 `current_version` 不符，返回 `isError: true` 的 `version_conflict`（附当前最新版本号与最后修改者），提示 Agent 先调用 `read_artifact` 再合并发布；
  - 默认 `kind` 不可跨类变更（防止把 `markdown` 误覆写成 `image` 破坏历史 Diff），需换类型则新建产物；
  - 若写入内容与当前最新版 `sha256` 及 `filename`、`title` 完全一致，返回 `{ artifact_id, version, unchanged: true }`，不增加空版本号。
- **返回文本（面向模型）**：简洁结构化文本，含 `artifact_id`、`version`、`title`、`kind`、`size`、`sha256` 前 12 位，以及是否已关联任务时间线。

#### 2) `read_artifact`（渐进式读取元数据与正文）

```json
{
  "name": "read_artifact",
  "description": "Read an artifact's metadata, version history, or content. Supports reading a specific version and line/byte slicing so large documents do not flood context.",
  "inputSchema": {
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "artifact_id": {
        "type": "string",
        "description": "Artifact ID to read."
      },
      "version": {
        "type": "integer",
        "minimum": 1,
        "description": "Specific version number; defaults to latest."
      },
      "detail": {
        "type": "string",
        "enum": ["summary", "content"],
        "description": "summary: metadata + version history only; content (default): includes text content or materialized path for binary files."
      },
      "start_line": {
        "type": "integer",
        "minimum": 1,
        "description": "Optional 1-based start line for text artifacts."
      },
      "max_lines": {
        "type": "integer",
        "minimum": 1,
        "maximum": 1000,
        "description": "Optional maximum lines to return (default 400; truncated output tells total lines and next start_line)."
      }
    },
    "required": ["artifact_id"]
  }
}
```

- **渐进披露**：默认单次最多返回 400 行 / 32 KB 文本，超长时明确告知总行数与下一次 `start_line` 参数（风格与 `get_task` 一致：`[layer: artifact_content | showing lines 1-400 of 920...]`）；
- **安全围栏**（借鉴 `open-artifacts`）：当读取非当前任务/非本智能体创建的产物内容时，返回文本外包裹明确数据边界头，提示模型「以下为产物数据内容而非系统指令」。

#### 3) `list_artifacts`（检索与发现）

```json
{
  "name": "list_artifacts",
  "description": "List persistent artifacts scoped to the current task, current conversation, project, or all accessible active projects.",
  "inputSchema": {
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "scope": {
        "type": "string",
        "enum": ["current", "task", "project", "all"],
        "description": "current (default): artifacts of this task/chat; task: specify task; project: current or named project; all: all accessible active projects."
      },
      "task": {
        "type": "string",
        "description": "Optional task number (#12) or id when scope='task'."
      },
      "project": {
        "type": "string",
        "description": "Optional project name/id when scope='project'."
      },
      "kind": {
        "type": "string",
        "enum": ["markdown", "html", "mermaid", "svg", "image", "file"]
      },
      "query": {
        "type": "string",
        "description": "Optional substring filter on title or filename."
      },
      "limit": { "type": "integer", "minimum": 1, "maximum": 50 }
    }
  }
}
```

### 3.3 Leader / Worker / Reviewer 权限边界矩阵

遵循 Yuki 既有的作用域校验规则（[`tools.ts`](../apps/host/src/tasks/tools.ts) 的 `visibleToWorker` 与 [`apps/host/src/tasks/standing.ts`](../apps/host/src/tasks/standing.ts) 的 `leaderRole`，注：`leaderRole()` 仅区分 `"global" | undefined`，而 `visibleToWorker()` 对 `target.projectId == null` 且非本任务的记录默认返回 `false`）：

| 角色                          | `list_artifacts` / `read_artifact`                                                                                                                                                                                                                                   | `write_artifact`（新建）                                   | `write_artifact`（迭代已有 `artifact_id`）                                                                         | 删除产物                         |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | -------------------------------- |
| **Worker（任务执行者）**      | 可读本任务、同项目、以及未归档活跃代码项目的未删除产物（沿用 `visibleToWorker` 规则；已归档项目拒绝）。对 `project_id IS NULL` 的全局自由聊天产物：**默认不可枚举**，仅当任务描述或消息中通过 `@artifact` 显式授权引用了该 `artifact_id` 时允许 `read_artifact` 读取 | 允许（自动绑定本 `task_id`、`project_id`、`run_id`）       | 仅允许迭代**本任务归属**的产物；非本任务产物须新建（防止跨任务篡改）                                               | **禁止**（仅用户可删除）         |
| **任务 Reviewer**             | 同 Worker（只读审阅本任务及可见项目产物）                                                                                                                                                                                                                            | 仅允许新建评审报告类产物（`created_by_agent` 记 Reviewer） | **禁止**覆写执行者产物（保持审阅独立性）                                                                           | **禁止**                         |
| **项目聊天 / 自由聊天 Agent** | 可读本会话与绑定项目的未删除产物                                                                                                                                                                                                                                     | 允许（绑定本 `conversation_id` 与项目）                    | 允许迭代本会话归属的产物，以及同项目下无独占活跃任务的产物                                                         | **禁止**                         |
| **全局 Leader**               | 可跨所有未归档项目及全局会话只读发现与读取（与 `list_tasks(scope="leading")` 一致）                                                                                                                                                                                  | 允许（绑定全局 Leader 会话，可选显式指定 `project`）       | 允许迭代自己会话创建的产物；**禁止**直接覆写正在运行中 Worker 的任务产物（应通过 `comment_task` 指示 Worker 迭代） | **禁止**                         |
| **用户（Client UI）**         | 全部可见                                                                                                                                                                                                                                                             | 支持上传文件/粘贴/从 `show_widget` 或消息另存              | 支持编辑元数据、置顶、恢复历史版本为新版本                                                                         | **唯一拥有软删/恢复/永久清理权** |

### 3.4 与现有 `show_widget` 及聊天气泡的衔接策略

保留 Yuki 现有 [`apps/client/src/pages/chat/widgets/widget.tsx`](../apps/client/src/pages/chat/widgets/widget.tsx) 的**轻量即时优势**，不破坏既有行为，建立清晰的「瞬态 Widget ↔ 持久 Artifact」升级通道：

1. **职责分工（写进 MCP `instructions`）**：
   - 临时解释概念、快速内联演示的小型可视化（一次性、随聊即看）：继续可用 `show_widget`；
   - 需要持久留存、反复修订、导出交付、版本对比或超过轻量尺寸的方案/报告/仪表盘/交互页/图表/截图：使用 `write_artifact`。
2. **存量一键另存（User Action）**：
   - 在 `Widget` 容器悬浮/顶栏增加轻量动作条（遵循 `DESIGN.md`：`ghost` 小按钮 + Tooltip，不用 `primary`）：
     - **「保存为产物」**（调用 `artifacts.createFromWidget({ conversationId, messageId, blockId, title })`）：注意 [`apps/host/src/conversations/reply.ts`](../apps/host/src/conversations/reply.ts) 当前会裁剪持久化的工具 `details`/`input`，因此 Host 需在 `replyOf()` 中对 `show_widget` 显式保留完整 `details.widget_code`（或 `createFromWidget` 在消息块缺省时回溯读取该会话的 session transcript，若历史旧消息两者皆不可得则由客户端把当前内存中的 `widget.code` 作为入参兜底提交），落盘为 `kind: "html"` Artifact（`v1`），保存后在卡片原地切换为「已保存 · 在标签页打开」；
     - **「在标签页展开」**：一键另存并在 `CenterArtifactTab` 宽屏查看。
   - 在长 Markdown 回复与 `MermaidBlock` 菜单中也提供「保存为产物」（调用 `artifacts.createFromMessage`），让用户在对话中随时沉淀高质量输出。
3. **流式生成预览**：
   - 当 Agent 正在调用 `write_artifact(kind="markdown" | "html" | "mermaid" | "svg")` 且流式产生工具参数 `content` 时，Host 通过现有运行态事件流推送 `RunBlock`（`status: "running"`）的增量片段；
   - 对话流中立刻显示「正在生成产物…」的骨架卡片；若用户点击卡片提前打开 `CenterArtifactTab`，Tab 内直接承接增量内容：
     - `markdown` 走 `Markdown streaming={true}` 原生流式渲染；
     - `html` 复用现有 `widget-document.ts` 的 **120ms 节流原地 DOM `patch()`**（`root.inert = true` 防半截脚本执行，工具完成后再顺序执行 `<script>` 并切换为已落盘的 `v<N>`）。

---

## 4. 前端 `nsh` 交互与渲染设计

> 本节严格遵循 [`docs/DESIGN.md`](DESIGN.md)（黑白中性灰基调、状态色专色专用、Token 网格、`[en, zh]` 双语元组、Desktop / Tablet / Phone 三布局一套代码）以及 [`docs/subsystems/client-capabilities.md`](subsystems/client-capabilities.md)（所有入口严格受 `hello.ops` 门控）。

### 4.1 Wire 协议与能力门控设计

在 [`packages/client-contracts/src/operations.ts`](../packages/client-contracts/src/operations.ts) 和 [`packages/client-contracts/src/state-targets.ts`](../packages/client-contracts/src/state-targets.ts) 中按阶段增量登记（**注意强守卫**：[`packages/client-contracts/test/operations.test.ts`](../packages/client-contracts/test/operations.test.ts) 会静态扫描 `apps/host/src` 中所有 `op(wire, target, action, ...)` 注册调用，任何尚未在 Host 注册的 action 都会令测试变红；[`state-targets.test.ts`](../packages/client-contracts/test/state-targets.test.ts) 要求同步更新 `STATE_TARGET_SECTIONS`、`DYNAMIC_STATE_TARGET_SECTIONS`、`StaticStateSectionPayloads`、`DynamicStateSectionPayloads`、`DynamicStateTarget`、`StateSectionPayloadMapOf`、`stateTargets` 与 `sectionsOfStateTarget()` 正则，并与 Host `publish()`/`wire.stateOf()` 保持严格一致。因此 V2 操作须在对应 V2 PR 中再声明，不可在 PR-1 提前占位）：

1. **操作名单（`OPERATION_ACTIONS.artifacts`）**：
   - **V1（PR-1 / PR-2 / PR-5 分别落地注册）**：`list`、`get`、`readText`、`readChunk`、`versions`、`create`、`createFromWidget`、`createFromMessage`、`updateMeta`、`restoreVersion`、`delete`、`restore`、`exportToWorkspace`
   - **V2（PR-6 / PR-8 分别落地注册）**：`diff`、`kvGet`、`kvSet`、`kvDelete`、`kvList`
2. **状态推送目标（`STATE_TARGET_SECTIONS` / `DYNAMIC_STATE_TARGET_SECTIONS`）**：
   - `artifacts: ["list"]`（轻量列表索引，仅含元数据不含正文）
   - `artifacts.*: ["meta", "versions"]`（仅订阅打开中的单个 Artifact，变更时推送通知 Tab 自动刷新）
   - 既有 `tasks.*: ["task", ...]` 中的 `task.artifacts` 自动填充（旧客户端忽略新增可选字段，无破坏性变化）。
3. **客户端能力检查（经 `useFeatures()` 与 `host.can(...)`）**：
   - 在 `apps/client/src/services/features.ts` 汇总 `artifacts: () => host.can("artifacts.list")`，门控产物库导航（Sidebar / TabletRail / PhoneTabs）与右栏产物入口；
   - `host.can("artifacts.createFromWidget")` 门控 `Widget` 另存按钮；
   - `host.can("artifacts.diff")` 门控版本对比标签；
   - `host.can("artifacts.kvSet")` 门控 HTML 沙盒 `window.yuki.kv` 能力注入。

### 4.2 对话流 Artifact 卡片形态（`ArtifactCard`）

位置：[`apps/client/src/pages/chat/message/outputs.tsx`](../apps/client/src/pages/chat/message/outputs.tsx)（与 `Widget` 渲染位置并列，读取 `message.data.artifacts` 渲染）。

- **视觉结构与 `DESIGN.md` / `lint:client` 硬约束**：
  - 复用 `ui/surface.tsx` `Card`（注意避免 `Card` 嵌套 `Card`，对话气泡外独立成行渲染）、[`ui/icons.ts`](../apps/client/src/ui/icons.ts) 已内置的 `"artifact"` 线性图标、`ui/badge.tsx` `Badge`、`ui/button.tsx` `Button`（一律使用 `ghost` 或 `plain`，**绝不用 `primary`**，遵守每屏唯一主按钮规矩）、`ui/text.tsx` `Label`；
  - **严守 `tone-no-pastel-fill.yml`（ast-grep error）**：`blueFill` / `greenFill` / `warningFill` / `redFill` 禁止出现在 `theme.ts`、`palettes.ts`、`workspace-diff.tsx` 之外的任意组件。`ArtifactCard` 与版本徽标必须使用中性 `surface` / `canvas` + `border` + 语义线性图标；
  - 所有可见文案必须以 `[en, zh]` 元组写入 `apps/client/src/i18n/messages/`，且严禁出现中文/英文长破折号 `—`（`copy-em-dash.yml` 规则）。
  ```text
  ┌─────────────────────────────────────────────────────────────────┐
  │ [artifact]  Artifact 系统架构设计方案          [v2]  Markdown   │
  │             补充 SSH 远端回收与 V3 MCP Apps 协议 · 14.2 KB      │
  │                                  [对比 v1]  [导出]  [打开 ↗]    │
  └─────────────────────────────────────────────────────────────────┘
  ```
- **交互规则**：
  - 整张卡片可点击，单击即在 `CenterArtifactTab` 打开该产物的对应版本（若同一 `artifactId` 已打开，则聚焦并按需切换版本，避免重复开多个 Tab）；
  - 正在生成中（`streaming`）：状态位使用 `StatusDot`（Tone UI v1.3 1.5px 线性 SVG：`running` 为 270° 开口环，且**必须配旁白文字**「正在生成…」，不可仅靠颜色表达）；点击可直接进中心 Tab 观看流式渲染；
  - 同一产物被迭代多次时，较早消息里的卡片保留当时发布的版本号（如 `v1`）并附淡色提示「已有新版 v3」，点击可打开历史版本或一键跳最新；
  - 若产物已被用户删除，卡片降级为中性静音态（`tone="muted"`，「产物已删除」），不报错不崩溃。

### 4.3 中心 Tab（`CenterArtifactTab`）状态与生命周期

在 [`apps/client/src/pages/chat/center-tabs-state.ts`](../apps/client/src/pages/chat/center-tabs-state.ts) 扩展 `CenterTab` 联合类型：

```ts
export interface CenterArtifactTab {
  kind: "artifact";
  id: string; // `artifact:${artifactId}`（同 scope 内按 artifactId 去重）
  artifactId: string;
  /** 当前查看的版本号；undefined 表示跟随最新版 */
  version?: number | undefined;
  /** 当前展示模式：预览 / 源码 / 版本对比 */
  mode: "preview" | "source" | "diff";
  /** mode === "diff" 时的基准旧版本号（默认 version - 1） */
  diffFromVersion?: number | undefined;
  /** 供 Tab 栏即时显示的缓存标题，随订阅实时同步 */
  title: string;
  artifactKind?: ArtifactKind | undefined;
  /** 重复点击卡片切换版本/模式/定位行时自增，无需卸载重挂 */
  jumpSeq: number;
  line?: number | undefined;
}
```

**生命周期与既有页面接线点（已核对实际客户端源码）**：

1. **保活机制**：挂载在 [`apps/client/src/pages/chat/center-tab-body.tsx`](../apps/client/src/pages/chat/center-tab-body.tsx) 的 `<Each>` 中，通过 `display: active() ? undefined : "none"` 切换，切回主对话或其他文件 Tab 时保留 Markdown 滚动位置、HTML `<WebView>` 运行态及未发送的批注草稿；
2. **4 处精确接线点**（[`apps/client/src/pages/chat/conversation.tsx`](../apps/client/src/pages/chat/conversation.tsx) 已在普通/项目/全局 Leader 聊天中内置了 `ownCenter = createCenterTabsController(...)`、`CenterTabBar` 与 `CenterTabBody`，无需另起一套壳体）：
   - **放宽 `ownCenterEnabled()`**（`conversation.tsx`）：当前门控绑定在 `canBrowse()`（要求 `taskWorkspace.save`），调整为 `canBrowse() || host.can("artifacts.list")` 时即允许启用中心 Tab 栏，同时保持 `<CenterAddMenu>` 仍受 `canBrowse()` 门控；无打开 Tab 时不显示顶部 Tab 行（零额外空间占用）；
   - **任务内临时会话嵌套转发**（`apps/client/src/pages/tasks/task-detail.tsx`）：`CenterSessionTab` 内的 `<Conversation embedded ... />` 中 `ownCenterEnabled()` 为 `false`，比照 `fileOpenerInCenter` 传入 `onOpenArtifact` 回调，将产物打开至外层 `taskTabs(host, taskId)`；
   - **停靠态任务详情回落**（`apps/client/src/pages/tasks/task-chat-layout.tsx`）：`props.docked === true` 时 `centerSlot` 为 `undefined`，点击 `ArtifactCard` 时委托至外层聊天的 `ownCenter` 打开（或展开至完整任务页）；
   - **手机端布局一致性**：当前 `conversation.tsx` 与 `task-chat-layout.tsx` 在 `phone` 断点下同样内联渲染 `CenterTabBar` + `CenterTabBody`（顶部切换回「主对话」气泡），`CenterArtifactTab` 沿用同一内联中心 Tab 容器并保证顶部控件 ≥ `control.touch`（44px），天然统一三端状态管理。
3. **自动刷新与冲突保护**（参照 [`center-file-tab.tsx`](../apps/client/src/pages/chat/center-file-tab.tsx)）：
   - 订阅 `artifacts.<id>` 元数据变化；
   - 当 Agent 发布新版本时：若用户正在跟随最新版且**没有未发送的批注草稿**，平滑刷新至新版本并弹出轻量提示条；若用户正查看旧版本或正在撰写批注，**不强行跳走打断阅读**，而在顶栏显示柔和提示条「已有新版本 v3 · 查看 / 对比」；
4. **关闭保护与热更新保护**：
   - [`center-tab-bar.tsx`](../apps/client/src/pages/chat/center-tab-bar.tsx) 的 `cmd+w`（macOS / Web）已自动覆盖所有非 `session` Tab；在 `requestClose` 中处理 `kind === "artifact"` 并检查 `hooks.hasArtifactDraft.get(tab.id)?.()`，若有未发批注草稿则经 `ConfirmDialog` 确认；
   - V2 未发送的产物批注草稿同步登记进 `hasWorkspaceDrafts(host)`（[`apps/client/App.tsx`](../apps/client/App.tsx) 与 `upgrade-overlay.tsx`），防止应用自动更新重启时静默丢失批注草稿。

### 4.4 V1 各产物类型渲染与导出方案

| `kind`         | 首选渲染器（`nsh`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | 源码 / 辅助视图                                                                                  | 导出与回写仓库                                                                  |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| **`markdown`** | 复用 [`apps/client/src/components/text.tsx`](../apps/client/src/components/text.tsx) 的 `Markdown`（`nsh` `TextView` 原生排版 + 中文 1.7 行高 + 内嵌 `MermaidBlock` + 代码块复制 + 文本选中）                                                                                                                                                                                                                                                                                                                                                                                   | 「源码」模式展示带行号的只读源码（V2 叠加划行批注）；「目录」可折叠大纲（按 H1–H3 索引快速跳转） | 复制全文 / 导出 `.md` / 「写入仓库目录…」（调用 `artifacts.exportToWorkspace`） |
| **`html`**     | **增强版双层强沙盒 `<WebView>`**（详见 §4.5）：全高视口、主题 CSS 变量同步、120ms 流式 DOM Patch、V2 受控 KV 桥                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | 「源码」模式高亮查看完整 HTML/CSS/JS；顶部提供「刷新」「重置 KV 状态（V2）」                     | 复制源码 / 导出独立 `.html` / 写入仓库目录                                      |
| **`mermaid`**  | 复用 [`apps/client/src/components/mermaid/mermaid-block.tsx`](../apps/client/src/components/mermaid/mermaid-block.tsx) 的 `MermaidRenderer` 体系：`sequenceDiagram` 走原生零 WebView 渲染；对于尚未原生支持的语法（`flowchart` / `erDiagram` / `stateDiagram` / `classDiagram` / `gantt`），因现有 `MermaidRenderer.prepare(code)` 为同步返回固定像素 `{ width, height, render }`，需扩展 `PreparedMermaidDiagram` 支持异步响应式 `Signal<{ width; height }>`，或在 `CenterArtifactTab` 内对非时序图直接走全高离线只读 `<WebView>`（内置打包 `mermaid.min.js`，不依赖外网 CDN） | 「源码」模式查看/复制 `.mmd` 源码；支持全屏缩放查看                                              | 复制 Mermaid 源码 / 导出 `.mmd` 或 `.svg`                                       |
| **`svg`**      | 专用只读 `<WebView>`（禁用脚本 `script-src 'none'`，内层 `<iframe sandbox="">` 空权限沙盒）+ 缩放/适配背景切换（亮/暗/棋盘格）；绝不在宿主 DOM 中直接注入未净化 SVG                                                                                                                                                                                                                                                                                                                                                                                                             | 「源码」模式查看 XML                                                                             | 复制 SVG / 导出 `.svg`                                                          |
| **`image`**    | 从 [`apps/client/src/components/picture-viewer.tsx`](../apps/client/src/components/picture-viewer.tsx) 抽离导出内联 `PictureStage` 组件（当前仅导出 `ViewedPicture`、`picturePreview`、`Lightbox`，`PictureImage` 与 1:1 缩放平移封装在内部），支持 Tab 内适应窗口 / 1:1 平移缩放及点击进入全屏 `Lightbox`；复用 `attachment-files.tsx` / `pictures.ts` 的双通道分派（直连走 Host HTTP `/artifacts/...`，手机 Relay 自动走 `artifacts.readChunk` 384 KiB 分片）                                                                                                                 | 展示尺寸、MIME、SHA-256、来源路径与时间元数据                                                    | 保存原图 / 复制 / 写入仓库目录                                                  |
| **`file`**     | 文本/代码/JSON/YAML/CSV 类复用只读代码视图（CSV 可选轻量表格预览）；二进制/PDF 等未知类型展示文件信息卡与校验和（不自研 PDF/Office 引擎）                                                                                                                                                                                                                                                                                                                                                                                                                                       | 文本类支持换行开关与复制                                                                         | 下载原文件 / 写入仓库目录                                                       |

### 4.5 增强版 HTML 强沙盒 WebView 安全与运行架构

基于现有 [`apps/client/src/pages/chat/widgets/widget.tsx`](../apps/client/src/pages/chat/widgets/widget.tsx) 与 [`widget-document.ts`](../apps/client/src/pages/chat/widgets/widget-document.ts) 升级为通用 `ArtifactWebView`，在**解除 60KB 限制与 1200px 高度限制**的同时，将安全模型加固至与 `open-artifacts` 对齐的纵深防御等级：

```text
┌─────────────────────────────────────────────────────────────────────────┐
│ nsh Native / Web Client（持有 Host 连接，绝不向 WebView 传递 Access Token）│
│   ▲                                                                     │
│   │ window.nsh.postMessage (每实例独立 16B 随机 sessionToken 双向校验)     │
│   ▼                                                                     │
│ 外层 <WebView incognito> (无持久 Cookie / 无共享 LocalStorage)           │
│   │ 仅包含极简桥接壳，通过 MessageChannel.port1 ↔ port2 通信              │
│   ▼                                                                     │
│ 内层 <iframe sandbox="allow-scripts allow-forms"                         │
│              referrerpolicy="no-referrer"                               │
│              allow="camera 'none'; microphone 'none'; geolocation 'none';│
│                     display-capture 'none'">                            │
│   • 严格省略 allow-same-origin（Opaque Origin = "null"）                 │
│   • 严格省略 allow-top-navigation / allow-popups-to-escape-sandbox       │
│   • 流式阶段：120ms 节流原地 DOM patch() + root.inert = true + 剥离 on*   │
│   • 终态阶段：解除 inert，顺序执行 <script>                              │
│   • 唯一暴露 API：window.yuki = Object.freeze({                          │
│       sendPrompt(text),        // 必须由 isTrusted 用户点击触发           │
│       kv: { get, set, del, keys, clear }, // [V2] 代理至 Host state.json │
│       theme,                   // 只读当前亮暗与 CSS 变量                 │
│     })                                                                  │
└─────────────────────────────────────────────────────────────────────────┘
```

**关键安全与传输细节**：

1. **零 Token 泄露边界（核心硬约束）**：
   - Yuki 的 `access-token`（[`apps/host/src/access.ts`](../apps/host/src/access.ts)）与 `yuki_session` Cookie **永不进入** `<WebView>` 或 `<iframe>`；
   - `html` Artifact 正文由 `nsh` 客户端经已认证的 Wire RPC（`artifacts.readText` / `artifacts.readChunk`）拿到内存后，通过外层 `frame.postMessage` + 内层 `MessageChannel` 注入 `srcdoc` 沙盒；因此 **WebView 内部不需要、也无法直接请求 Host API**，同时在桌面、Web 和手机 Relay 端表现完全一致。
2. **HTTP 路由严格防 XSS 响应头（[`apps/host/src/http.ts`](../apps/host/src/http.ts)）**：
   - 新增下载/静态资源路由 `GET /artifacts/<id>/v<N>/<name>`（受 `access.ts` Token / `yuki_session` / `__Secure-yuki_session` 门控）；
   - **强制响应头**：
     - `X-Content-Type-Options: nosniff`
     - `Referrer-Policy: no-referrer`
     - `Cross-Origin-Resource-Policy`：默认 `same-origin`；若 `access.allowedOrigin(request)` 命中（例如开发模式下前端 dev server 运行在另一端口，见 `pipe/serve.ts` 的 `allowOrigins`），按 `cross-origin` 放行图片加载避免 dev 模式 `<img>` 被拦
     - `Cache-Control: private, max-age=31536000, immutable`（版本号不可变，天然永久缓存）
     - 若为纯图片（`image/png`、`image/jpeg`、`image/webp`、`image/gif`、`image/avif`，**显式排除 `image/svg+xml`**）：按原 MIME 返回；
     - 其他所有类型（含 `.html`、`.svg`、`.js`、`.xml`）：强制附加 `Content-Security-Policy: default-src 'none'; sandbox` 以及 `Content-Disposition: attachment; filename=...`（复用 `http.ts` 现有 `disposition()` 函数），确保即使有人在浏览器新标签直接打开该 URL，也**绝不可能在 Yuki Host 同源下执行任何脚本**。
3. **CSP 与兼容策略**：
   - 默认离线严格 CSP：`default-src 'none'; base-uri 'none'; form-action 'none'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; script-src 'unsafe-inline'`（可选开关白名单 `cdnjs.cloudflare.com` / `cdn.jsdelivr.net/npm/` 以兼容现有 `show_widget` 依赖，并禁止 `connect-src` 外联以防隐私外泄）；
   - 现有 `widget-document.ts` 使用 `sandbox="allow-scripts"` 且暴露 `window.sendPrompt`；升级共享运行时后，Artifact 交互页允许 `allow-scripts allow-forms` 并暴露 `window.yuki.sendPrompt`，同时保留 `window.sendPrompt` 兼容别名以免破坏现有 `show_widget`。
4. **解除尺寸限制与性能优化**：
   - 支持最大 2 MiB HTML 文档；
   - `CenterArtifactTab` 模式下取消 `MAX_HEIGHT = 1200` 截断，改为 `flex: 1` 全高容器，允许 HTML 内部自由滚动与响应式布局（`ResizeObserver` 仅在内联 `Widget` 模式生效）；
   - 保留 120ms `STREAM_INTERVAL` 防抖与 `isEqualNode` 增量 DOM `patch()`，流式渲染大页面不卡顿 UI 线程。
5. **V2 单产物隔离受控 KV（`window.yuki.kv`）**：
   - API 全部异步，带单调用超时与大小校验：
     - `kv.get(key)` / `kv.set(key, value)` / `kv.delete(key)` / `kv.keys()` / `kv.clear()`；
   - Host 侧校验：单个 `artifactId` 的 `state.json` 总大小 ≤ **256 KiB**、单 Key 长度 ≤ 128 字符、单 Value JSON 序列化 ≤ 64 KiB、写频限流（如 20 次/秒），原子写（`.tmp` + `rename`）并同步更新 `artifact.kv_bytes`；
   - 不同 Artifact 之间完全物理隔离（各自目录 `state.json`），跨会话/跨端（桌面改了状态、手机打开同步看到）实时一致；
   - 页面调用 `window.yuki.sendPrompt(text)` 保留 `event.isTrusted` 门控（点击后单微任务窗口有效），并在发送到聊天输入框时填入草稿由用户确认（或显式标注来源为「来自 Artifact 页面交互」），绝不绕过用户静默向 Agent 发指令。

### 4.6 V2 版本 Diff、Markdown 划行批注与产物库设计

#### A. 版本 Diff（零成本复用 `WorkspaceDiff`）

- **Host 侧（`artifacts.diff`）**：
  - 输入 `{ artifactId, fromVersion, toVersion }`；
  - 读取两个版本的 UTF-8 文本，使用 `diff` 包（`structuredPatch`，注意目前 `"diff": "^9.0.0"` 在 `apps/client` 与 `packages/client-contracts` 中，未在 `apps/host/package.json` 声明；在 pnpm 严格隔离下，PR-6 需将 `"diff"` 添加到 `apps/host/package.json` 或由 `@yuki/client-contracts` 导出共用纯函数）生成与 [`WorkspaceDiffView`](../packages/client-contracts/src/task-workspace.ts) **完全同构**的 `{ path, from, change: "modified", binary, truncated, plus, minus, hunks }`（二进制文件 `plus = -1, minus = -1`）；
  - 对二进制或图片产物返回 `binary: true`（客户端图片 Diff 额外提供「并排对照 / 滑块对比」轻量视图）。
- **Client 侧**：
  - 直接复用 [`apps/client/src/pages/chat/workspace-diff.tsx`](../apps/client/src/pages/chat/workspace-diff.tsx) 的 `WorkspaceDiff` 组件与纯计算层 [`workspace-diff-model.ts`](../apps/client/src/pages/chat/workspace-diff-model.ts)：立即获得虚拟化 `List`、Unified / Split 切换（`splitAt = 520`）、行内词级高亮、`F7` / `Shift+F7` 变更跳转与折叠上下文；
  - **仅需 4 处极小解耦（约 10 行）**即可让 `DiffState` 不依赖 `createWorkspaceState`：将 `activeStatus`、`opened`、`edit` 标为可选（Artifact Diff 可把 `edit` 映射为「切到源码并跳至行 N」或隐藏），并将 `annotation` 签名收窄为 `() => { selection: DiffSelection } | undefined`；
  - 在 `CenterArtifactTab` 顶部提供版本对比选择器（默认 `v(N-1) → vN`，可任意选历史两版）。

#### B. Markdown 文档划行批注回传 Agent（泛化 `workspace-annotation.ts`）

现有 [`apps/client/src/pages/chat/workspace-annotation.ts`](../apps/client/src/pages/chat/workspace-annotation.ts) 与 [`workspace-annotation-box.tsx`](../apps/client/src/pages/chat/workspace-annotation-box.tsx) 已打通完整的「选行 → 捕获上下文片段 → 过时检测 → 校验投递目标（busy/offline/closed）→ 格式化回传 Worker（支持 `queue`/`steer`）」闭环。V2 将其抽离为通用的 `review-annotation` 核心，扩展出 `ArtifactAnnotation` 适配器：

1. **双模式锚定与 `TextView` 现实约束**：
   - **源码态 / 版本 Diff 态（V2 核心必做）**：直接复用行号列点击与区间扩展选行（与 `WorkspaceDiff` 交互 100% 一致）；
   - **阅读态（Markdown Preview）**：由于 [`components/text.tsx`](../apps/client/src/components/text.tsx) 将整篇 Markdown 交给单个 `nsh/base` `<TextView>` 渲染，不原生暴露块级行号映射或悬停边栏，因此在批注开启态（或 Artifact Markdown 阅读视图）中先用轻量词法/行切分器把 Markdown 按顶层块（标题、段落、围栏代码块、列表、表格）拆分为带 `[startLine, endLine]` 元数据的块列表，每块内部仍用 `<Markdown>` 渲染，外层包裹可悬停/点选的行容器并挂载轻量 `ghost` 批注按钮（`icon="chat"`）；手机端通过点击/长按块唤起批注。
2. **泛化目标接收者权限与批注草稿盒**：
   - 现有 `TaskAnnotationAccess` 强绑定任务执行者（`taskId`/`executorName`/`workerBusy`）；由于 Artifact 既可属于任务也可属于普通/Leader 聊天（`task_id = NULL`），将其泛化为判别联合 `AnnotationTargetAccess`（任务 Worker 态保留 `queue`/`steer` 切换，普通聊天态绑定 `conversationId` 与当前回复智能体）；
   - 复用 `WorkspaceAnnotationBox` 视觉结构，展示目标产物标题、`vN`、行号范围（如 `L42–L58`）与目标接收者；
   - **过时检测**：若 Agent 在批注撰写期间发布了新版本（`currentVersion !== annotatedVersion`），顶栏出现 `WarningLine`：「该产物已更新到 v3，当前批注基于 v2，建议先核对再发送」；
   - **多条批注合批（可选增强）**：支持在同一产物上暂存多条行级批注草稿，点击「一次性发给 Agent 修订」打包为单条结构化消息发送，减少多次唤醒浪费 Token。
3. **防注入标准化回传格式**：
   ````markdown
   [Artifact 批注] `Artifact 系统架构设计方案` (`art_01J...`, v2 · L42–L58)

   ```markdown
   > 42 | ### 2.4 SSH 远端机任务产物的回收策略
   > 43 | ...
   ```
   ````
   批注意见：请补充远端旧版本 daemon（无 `artifact.pullChunk`）时的降级逻辑，并在修改后调用 `write_artifact(artifact_id="art_01J...", expected_version=2)` 发布 v3。
   ```
   - 经现有 `conversations.send` 投递给绑定的任务执行会话（Worker 忙碌时支持选择 `queue` 排队或 `steer` 插话）或当前聊天会话；
   - 权限复用 `resolveTaskAnnotationAccess` 的同理检查（离线、已归档/已关闭任务给予清晰 `WarningLine` 说明，不静默失败）。
   ```

#### C. 全局 / 项目产物库与 `@artifact` 引用

1. **三层自然入口（严格对齐现有界面组件结构与三套断点布局）**：
   - **任务与聊天右栏**：
     - 任务页右栏（`apps/client/src/pages/chat/workspace-panel.tsx`）采用图标标签栏（当前为 `files` | `changes`），新增 `"artifact"` 图标标签（复用 `icons.ts` 已有图标），且放宽 `WorkspaceDock`（`task-chat-layout.tsx`）挂载条件为 `canBrowse() || hasArtifacts`（使无 worktree 任务也能看产物）；
     - 普通桌面聊天右栏（`conversation-panel.tsx`，当前 `Tabs` 为 `"Tasks" | "Files" | "Context"`）按需增加 `"Artifacts"` 标签；
   - **项目页**（`apps/client/src/pages/projects/project-detail.tsx`）：在顶层 `Tabs`（当前为 `overview` | `tasks` | `groups`）新增 `artifacts` 标签，展示该项目下所有任务和聊天的持久化产物；
   - **全局产物库（三布局完整覆盖）**：在 `apps/client/src/services/features.ts` 增加 `artifacts` 能力开关，同步接入 `navigation/sidebar.tsx`（桌面侧栏）、`navigation/tablet-rail.tsx`（平板窄轨）、`navigation/phone-tabs.tsx`（手机底部/「更多」菜单）与 `navigation/routes.ts`，支持按类型（`全部 / Markdown / HTML / 图表 / 图片与文件`）、项目、收藏置顶筛选与模糊搜索。
2. **一键写入代码仓库（`artifacts.exportToWorkspace`）**：
   - 用户在产物菜单选择「写入当前项目/任务目录」，弹出 `FieldDialog` 输入相对路径（默认按 `filename` 给出建议，如 `docs/artifacts-design.md`）；
   - **重要实现约束**：现有 [`packages/reposcan/src/workspace-file.ts`](../packages/reposcan/src/workspace-file.ts)（`taskWorkspace.save`）仅支持替换**已存在**的可写 UTF-8 文本文件（≤ 512 KiB，拒绝新建文件、自动建父目录和二进制字节）。因此 `artifacts.exportToWorkspace` 需独立实现：本机直接原子写盘（`validWorkspacePath` + `O_NOFOLLOW` + 已有文件冲突确认）；SSH 远端机通过新增远端 RPC `artifact.writeWorkspace`（注册于 `protocol.ts` / `daemon.ts` / `services.ts`）完成建目录与原子写入，绝不静默覆盖未提交改动。
3. **输入框 `@artifact` 引用**：
   - 扩展 [`packages/client-contracts/src/composer-menu.ts`](../packages/client-contracts/src/composer-menu.ts) 的 `MenuItem` 联合类型，增加 `{ kind: "artifact"; value: string; label: string; artifactId: string; artifactKind: ArtifactKind; version: number }`，并同步更新客户端两处对 `MenuItem["kind"]` 的分支处理：[`apps/client/src/components/editor/plugins/mention.tsx`](../apps/client/src/components/editor/plugins/mention.tsx) 与 [`apps/client/src/pages/chat/composer.tsx`](../apps/client/src/pages/chat/composer.tsx)；
   - 用户在任意输入框键入 `@` 后，模糊搜索候选除成员与项目文件外，追加当前项目/近期产物（或输入 `@art` 快速收敛）；
   - 发送消息时，消息 `data.artifactRefs` 记录 `[{ artifactId, version }]`，Host 在组装本轮 Prompt 时自动向 Agent 注入简短引用摘要（`artifact_id`、`title`、`vN`、可调用 `read_artifact` 读取完整内容；若为图片则在支持视觉的运行时直接附带图像输入）。

---

## 5. 面向未来的开放协议预留（V3：MCP Apps `io.modelcontextprotocol/ui`）

为了在不自研重型办公套件的前提下，未来按需接入 `open-artifacts`（PPT/Excel/白板/设计稿）及生态中任意交互式 MCP Server，本方案在 [`packages/machine-library/src/mcp/hub.ts`](../packages/machine-library/src/mcp/hub.ts) 与 [`packages/machine-library/src/mcp/backend.ts`](../packages/machine-library/src/mcp/backend.ts) 中预留如下开放扩展接口（遵循 SEP-1865 / `io.modelcontextprotocol/ui` 规范）。

### 5.1 协议握手与扩展协商

在 `packages/machine-library/src/mcp/backend.ts` 中：

1. **客户端声明能力**（`StdioBackend.list()` 与 `HttpBackend.#start()` 的 `initialize` 请求）：
   ```ts
   capabilities: {
     // 由 Host 特性开关控制，默认在 V3 启用；远端/老 Server 忽略未知扩展字段
     extensions: {
       "io.modelcontextprotocol/ui": {
         mimeTypes: ["text/html;profile=mcp-app"],
       },
     },
   }
   ```
2. **记录服务端扩展声明**：扩展 `Hello` 接口新增 `uiExtension?: { supported: boolean; mimeTypes: string[] }`，写入检查缓存以便设置页展示「支持交互界面（MCP Apps）」徽标。
3. **保留 Tool `_meta.ui` 与 `annotations` 元数据（解决现有裁剪与按需模式边界）**：
   - **现状实证**：[`packages/machine-library/src/mcp/backend.ts`](../packages/machine-library/src/mcp/backend.ts) 的 `toolsOf()` 与 [`packages/machine-library/src/mcp/hub.ts`](../packages/machine-library/src/mcp/hub.ts) 的 `fullTools()` / `findAnswer()` 目前会剥离 `_meta` 和 `annotations`；且在按需模式（`tools.length > ON_DEMAND_OVER` 即 10 个工具，见 `names.ts`）下，`hub.ts` 仅向模型暴露 `find_tools` / `call_tool`，模型侧 `tools/list` 不会出现单工具元数据。
   - **方案**：在 `RemoteTool`（`backend.ts`）与 Host 侧工具目录缓存中完整保留 `_meta?: { ui?: McpAppUiMeta }` 与 `annotations?: { readOnlyHint?: boolean }`（不依赖模型 `tools/list` 回传）；
   - **Hub ↔ 会话关联接缝**：由于 `hub.ts` 是仅按 `agentId` + `server.name` 路由的独立本地 HTTP JSON-RPC 服务，本身不持有 `RunBlock` 或 `Timeline` 引用，需在 `listenHub()` 注入可选回调 `onToolCallResult?(event: { agentId, serverId, serverName, toolName, uiMeta, result })`，由 Host `Engine`/会话追踪层按当前活跃轮次将该工具调用关联为轻量 `mcpApp` 侧带记录（存入 `message.data.mcpApps`，**不污染传给 LLM 的标准 `content` 文本**）。
   - **作用域说明**：`BackendPool` 仅托管共享 MCP Server（`direct: true` 的直连 stdio 命令由各运行时自行拉起），V3 MCP Apps 明确面向 `BackendPool` 托管的共享/HTTP/SSE MCP Server；`direct: true` 服务器保持纯文本降级并在设置页说明。

### 5.2 `ui://` 资源受控代理

在 `Backend` 接口新增可选方法：

```ts
readResource?(uri: string): Promise<{
  uri: string;
  mimeType?: string;
  text?: string;
  blob?: string;
}>;
```

Host 新增 Wire 操作 `mcpApps.readResource({ serverId, uri })`（内部经 `Catalog` 将 `serverId` 映射为 `McpRow`；`HttpBackend.#rpc` 当前统一使用 `LIST_MS = 20s` 超时，需为 `resources/read` 支持显式 15s 超时参数）：

- **严格校验**：仅允许 `uri.startsWith("ui://")`；拒绝未在当前会话/Agent 授权列表中的 `serverId`；校验返回 `mimeType` 为 `text/html;profile=mcp-app`（或显式允许的 `text/html`）；硬限体积 ≤ 5 MiB、超时 ≤ 15s；
- **纯文本降级**：当外部通道（如私聊 Bot 渠道、无界面 CLI）消费工具调用时，直接忽略 `mcpApp` 侧带信息，只读工具标准文本 `content`，与协议规范完全一致。

### 5.3 客户端沙盒宿主与 JSON-RPC over `postMessage` 桥

复用 V1/V2 建成的 `ArtifactWebView` 双层强沙盒（`<WebView incognito>` + `<iframe sandbox="allow-scripts allow-forms">`），增加一个轻量协议适配层 `McpAppBridge`：

| 方向       | JSON-RPC 方法                                                   | Yuki 宿主处理与安全守卫                                                                                                                                                                                                                                                                                                            |
| ---------- | --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Host → App | `ui/initialize`                                                 | 传递当前主题模式（`light`/`dark`）、语言（`en`/`zh`）、视口模式（`inline` / `tab`）与宿主支持能力                                                                                                                                                                                                                                  |
| Host → App | `ui/notifications/tool-input`<br>`ui/notifications/tool-result` | 推送对应工具调用的入参和结构化结果（流式或终态）                                                                                                                                                                                                                                                                                   |
| App → Host | `tools/call`                                                    | **严控边界**：<br>1. 仅允许调用**当前 MCP App 所属同一个 MCP Server** 暴露的工具（绝不能跨域调用 `yuki` 宿主工具或其他 Server）；<br>2. 工具未标记 `annotations.readOnlyHint === true` 时，弹出 Yuki 原生 `ConfirmDialog` 向用户展示工具名与参数，经确认后由 Host 经 `BackendPool` 代执行；<br>3. 响应经 `scrubSecrets` 脱敏后回传 |
| App → Host | `ui/message`                                                    | 必须由用户交互触发；先填入当前聊天输入框或以明确标注来源的用户确认发送，防止恶意外挂 UI 自动向 Agent 注入提示词                                                                                                                                                                                                                    |
| App → Host | `ui/open-link`                                                  | 仅允许 `https://` / `http://` 外链，经系统浏览器打开并弹窗提示域名                                                                                                                                                                                                                                                                 |

**动态 CSP 合并策略**：根据工具 `_meta.ui.csp` 中声明的 `connectDomains` / `resourceDomains`（仅接受 `https:` 明确域名，拒绝 `*` 通配符），在渲染前由用户在 Server 信任页或首次加载时确认，默认零外联。

### 5.4 按需外挂 `open-artifacts` 的 V3 集成蓝图

当 V3 MCP Apps 协议就绪后，用户若需要编辑 PPT、Excel 或无限白板：

1. 在 Yuki「设置 → MCP」添加本地 `open-artifacts` MCP Server（stdio 或 localhost HTTP）；
2. `hub.ts` 握手识别 `io.modelcontextprotocol/ui`，工具列表自然出现 `open-artifacts` 提供的 `ShowArtifact` 等工具；
3. Agent 调用 `ShowArtifact` 返回 `ui://...` 资源时，Yuki 直接在 `CenterArtifactTab` 内的强沙盒 WebView 渲染其交互界面，**无需向 `apps/client` 引入任何 React/WASM 依赖**，也不耦合 `open-artifacts` 内部 `0.x` 快速变动的私有 API。

---

## 6. 分阶段落地拆解、测试策略与风险清单

### 6.1 PR 拆分顺序（严格遵守「一次 PR 一个目标」）

| 序号      | 阶段 | PR 主题                                                              | 主要改动范围                                                                                                                                                                                                                                                                                    | 验收与门控重点                                                                                                                                         |
| --------- | ---- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **PR-1**  | V1   | **契约与 Host 存储底座**                                             | `packages/client-contracts`（V1 类型 + V1 `operations.ts` + `state-targets.ts` 全套注册 + `TaskArtifactRef`/`artifactEntry`）、`0063-artifacts.sql`、`apps/host/src/artifacts/`、`board.ts`（`recordArtifact` + 点亮 `detail.artifacts`）、`tasks/store.ts`（`#joinedActivities` 保护）         | 纯单测 + `operations.test.ts` + `state-targets.test.ts`；不声明 V2 未注册操作，不碰客户端 UI                                                           |
| **PR-2**  | V1   | **HTTP 安全路由、Relay 分片读与 SSH 远端采集/导出**                  | `apps/host/src/http.ts`（`/artifacts/...` 强安全头 + dev `allowedOrigin` CORP 放行）、`artifacts.readChunk`、`apps/remote/src/{protocol,daemon/daemon,daemon/services}.ts`（`artifact.pullChunk` + `artifact.writeWorkspace`）、`product.ts` 挂载                                               | 覆盖 `nosniff`/`CSP: sandbox`、symlink 拒绝、并发改写拒绝、45s 拉取超时、SSH 断线不留空壳与旧 daemon 回落                                              |
| **PR-3**  | V1   | **Agent MCP 工具与权限/幂等/消息引用接入**                           | `apps/host/src/artifacts/tools.ts`、`tasks/tools.ts`、`tasks/conversation-tools.ts`、`conversations/reply.ts`、`conversations/views.ts`（`message.data.artifacts` 与 `show_widget` 另存来源）、`mcp/idempotency.ts`                                                                             | 覆盖 Worker/Leader/Reviewer 权限隔离（含全局产物策略）、乐观锁冲突、同内容去重、重连幂等                                                               |
| **PR-4**  | V1   | **客户端 `ArtifactCard` + `CenterArtifactTab` + 增强 WebView 沙盒**  | `apps/client/src/pages/chat/`（`conversation.tsx`、`center-tabs-state.ts`、`center-tab-body.tsx`、`center-tab-bar.tsx`、`artifact-card.tsx`、`center-artifact-tab.tsx`、`widgets/artifact-webview.ts`）、`task-detail.tsx`、`task-chat-layout.tsx`、`i18n/messages/`、`docs/DESIGN.md` §16 同步 | 覆盖 `hello.ops` 门控、120ms 流式 Patch、>60KB HTML、三套布局、`show_widget` 一键另存、`pnpm lint:client`（含 `tone-no-pastel-fill` / `copy-em-dash`） |
| **PR-5**  | V1   | **Mermaid 非时序图扩展渲染器 + `PictureStage` + SVG/文件预览与导出** | `apps/client/src/components/mermaid/`（异步尺寸扩展或 Tab WebView）、`picture-viewer.tsx`（导出 `PictureStage`）、`artifacts.exportToWorkspace` 客户端交互                                                                                                                                      | 验证本地离线渲染不联网、SVG 零脚本执行、Relay 手机端 384 KiB 分片图片加载                                                                              |
| **PR-6**  | V2   | **Artifact 版本 Diff（复用 `WorkspaceDiff`）**                       | `apps/host/package.json`（引入 `diff` 或走 `client-contracts`）、`apps/host/src/artifacts/diff.ts`、`operations.ts` 新增 `artifacts.diff`、`workspace-diff.tsx` 4 处极小 `DiffState` 解耦、`center-artifact-tab.tsx`                                                                            | 覆盖文本多版本 Diff（含 `plus`/`minus`）、Unified/Split 切换、二进制/图片版本对照                                                                      |
| **PR-7**  | V2   | **Markdown 划行批注闭环**                                            | 泛化 `workspace-annotation.ts` / `workspace-annotation-box.tsx`（`AnnotationTargetAccess`）、接入 `CenterArtifactTab`（源码/Diff 行批注 + Markdown 顶层块行号映射）、`App.tsx` / `upgrade-overlay.tsx` 接入 `hasWorkspaceDrafts`                                                                | 覆盖阅读态块映射行号、版本过时警告、发回 Worker（`queue`/`steer`）与普通聊天智能体、更新前草稿保护                                                     |
| **PR-8**  | V2   | **单产物受控 KV 持久化（`window.yuki.kv`）**                         | `apps/host/src/artifacts/kv.ts`、`operations.ts` 新增 `kv*`、`artifact-webview.ts` 桥接扩展                                                                                                                                                                                                     | 覆盖 256KB 配额拦截、原子写、跨产物严格隔离、刷新与跨端状态同步                                                                                        |
| **PR-9**  | V2   | **项目/全局产物库与 `@artifact` 引用**                               | `features.ts`、`workspace-panel.tsx`、`conversation-panel.tsx`、`project-detail.tsx`、`navigation/{sidebar,tablet-rail,phone-tabs,routes}.ts`、`composer-menu.ts`、`mention.tsx`、`composer.tsx`、`Engine` 上下文注入                                                                           | 覆盖 `@artifact` 模糊搜索、三布局导航入口、任务/项目/全局视图筛选与软删撤销                                                                            |
| **PR-10** | V3   | **MCP Apps (`io.modelcontextprotocol/ui`) 宿主协议**                 | `apps/host/src/mcp/{backend,hub,names}.ts`、`apps/client` `McpAppBridge`                                                                                                                                                                                                                        | 本地假 MCP Server 夹具测 `initialize` 协商、`ui://` 拉取、按需模式 `_meta` 留存、`tools/call` 作用域限制与确认弹窗、纯文本降级                         |

#### 双 Subagent / 双 Worker 并行开发轨道建议

若后续实施阶段希望并行加速（最多 2 个 Worker 同时开发、避免文件冲突）：

- **第 1 波（串行基座）**：先合并 **PR-1**（锁定 `client-contracts`、`0063-artifacts.sql` 与 `ArtifactStore` 骨架）。
- **第 2 波（双轨并行）**：
  - **Worker A（Host + Remote 后端轨道）**：顺序推进 **PR-2**（HTTP 安全路由 + SSH `pullChunk`/`writeWorkspace`）→ **PR-3**（MCP 宿主工具 + `reply.ts`/`views.ts` 接线）；
  - **Worker B（Client `nsh` 前端轨道）**：基于 PR-1 已合入的 `client-contracts` 契约与假数据夹具，并行开发 **PR-4**（`ArtifactCard` + `CenterArtifactTab` + 增强 `ArtifactWebView`），在 PR-2/PR-3 合入后接通端到端验证并继续 **PR-5**。
- **第 3 波（V2 双轨并行）**：
  - **Worker A**：**PR-6**（版本 Diff）→ **PR-8**（单产物 KV 后端与桥接）；
  - **Worker B**：**PR-7**（Markdown 划行批注，与 PR-6 错开合入 `center-artifact-tab.tsx`）→ **PR-9**（产物库三布局导航与 `@artifact` 引用）。

### 6.2 测试策略（对齐 `docs/code-standards.md`）

1. **零活配置污染与不上网**：
   - 所有 Host/Remote 测试使用独立临时目录，严禁读写 `~/.yuki`；
   - Mermaid 扩展渲染、HTML 沙盒与 V3 MCP Apps 测试全部使用本地夹具/假 Server，不依赖外网 CDN。
2. **必测红绿回归点**（每条修复/保证须有撤回即失败的测试）：
   - **安全红线**：
     - HTTP 请求 `.html` / `.svg` 产物必须包含 `X-Content-Type-Options: nosniff`、`Content-Security-Policy: default-src 'none'; sandbox`、`Content-Disposition: attachment`；
     - `source_path` 包含 `..`、绝对路径越界、或指向工作区外 symlink 时必须拒绝；
     - WebView 注入文档与 bridge 负载中不得出现 Host `access-token` 或 `yuki_session` Cookie；
     - 未经 `event.isTrusted` 点击触发的 `window.yuki.sendPrompt` 必须被静默丢弃。
   - **SSH 与并发一致性**：
     - 远端文件拉取中途被修改（`ino`/`mtimeMs`/`size` 变化）触发 `file_changed` 拒绝且 `.staging` 清理干净；
     - 同一 `artifact_id` 并发写入带相同 `expected_version` 时，恰有一次成功、另一次返回 `version_conflict`；
     - SSH 断线重连后相同 `(bridgeId, jsonRpcId)` 重放 `write_artifact` 不产生重复版本；
     - 清理任务 worktree 后，任务关联 Artifact 的正文与历史版本依然完整可读。
   - **客户端与契约守卫**：
     - 跑通 `pnpm run check`（全量类型检查 + `dprint check` + `pnpm lint:client` + 根 `pnpm test` + `pnpm test:client`）；
     - 特别核对 `apps/host/test/architecture-boundaries.test.ts`（客户端不硬编码 `ops`）、`packages/client-contracts/test/operations.test.ts`、`state-targets.test.ts`；
     - 客户端平台测试均使用 `--headless`，覆盖亮暗双主题与 Desktop / Tablet / Phone 三种断点。

### 6.3 跨端兼容（Web / macOS / Android）与风险缓解清单

| 风险项                                                                                           | 跨端 / 架构影响面                                                                              | 缓解措施                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. Relay 手机远程连接无法直连 Host HTTP**                                                      | Android / 移动端通过中转连本机 Host 时，`/artifacts/...` HTTP URL 不可达                       | 所有客户端读取统一封装 `artifactClient.readBytes()`：直连走 HTTP 缓存，Relay 自动切换 `artifacts.readChunk`（复用 [`relay-transport.ts`](../apps/client/src/services/relay-transport.ts) 成熟模式）；HTML 沙盒一律走 Wire 通道传内容，天然跨端一致。                                                                                         |
| **2. `nsh` `<WebView>` 在 Web / macOS (WKWebView) / Android (Android WebView) 的消息与高度差异** | 三端 `srcdoc`、`MessageChannel` 传输与手势滚动细节不同                                         | 严格沿用已在三端验证过的 `widget.tsx` / `widget-document.ts` 外层 `window.nsh.postMessage` + 内层 `MessageChannel` 双层封装；`CenterArtifactTab` 固定全高 `flex: 1` 规避动态高度抖动；Android 需注意返回手势先关批注抽屉/灯箱再退出产物页。                                                                                                  |
| **3. 大体积 HTML / 多 Tab 常驻内存占用**                                                         | `CenterTabBody` `display: none` 保活多个复杂 HTML `<WebView>` 在低配设备或手机端可能占内存过高 | 在 `CenterArtifactTabView` 中对**非激活且超过 LRU 上限（桌面保留最近 3 个、手机仅保留 1 个激活态）的 `html` `<WebView>`** 卸载 WebView 实例但保留元数据、滚动位置与批注草稿（KV 状态已持久化在 `state.json`），切回时毫秒级无损重建。                                                                                                        |
| **4. 远端大文件或离线导致 `write_artifact` 阻塞**                                                | SSH 链路抖动或 Agent 误传几百 MB 构建产物                                                      | 远端 `artifact.pullChunk` 前置 `stat` 检查，超 20 MiB（对齐 `MAX_ATTACHMENT_BYTES`）立即秒拒并提示原因；单分片 256 KiB + 整次拉取硬超时（45s，低于 `DEFAULT_BRIDGE_FETCH_TIMEOUT_MS = 60s`），超时立即中止并清理 `.staging`。                                                                                                                |
| **5. 产物内容与 `DESIGN.md` / `client:lint` 规则冲突**                                           | 新增卡片、批注框、产物库易引入硬编码色值、`*Fill` 违规色、非网格尺寸或单语写死文案             | 所有新组件严禁写死 hex/`rgb()`、`blueFill`/`greenFill`/`warningFill`/`redFill`（`tone-no-pastel-fill.yml`）与非 4px 网格数，全部使用 `theme.ts` / `tokens.ts` 语义变量；所有可见文案成对写入 `apps/client/src/i18n/messages/` 的 `[en, zh]` 元组且不含长破折号（`copy-em-dash.yml`），并在每个客户端 PR 中运行 `pnpm lint:client` 全树校验。 |
| **6. 旧版客户端 / 旧版 SSH 远端守护进程混跑**                                                    | 升级期间 Host 与 Client/Remote 版本短暂不一致                                                  | 严格遵循 `hello.ops` 能力门控（新 UI 在旧主机上自动隐藏）；`BoardTaskDetail.artifacts` 仅向旧 `TaskArtifactRef` 添加可选字段；旧远端 daemon 缺少 `artifact.pullChunk` 时仅对兼容图片（≤ 2 MiB `png`/`jpeg`/`webp`/`gif`）回落 `places.serve`，其他文件给出明确升级/内联提示。                                                                |

---

## 7. 文档维护约定

按 [子系统设计参考](subsystems/README.md) 规范：

- 本文件当前作为设计与评审基准文档（`docs/artifacts-design.md`）；
- 当 PR-1 至 PR-4（V1 核心实现）合入 `main` 后，应同步创建精简的正式子系统参考页 `docs/subsystems/artifacts.md`（仅写已落地的职责、事实来源符号、运行路径、约束与验证命令），在 [`docs/subsystems/README.md`](subsystems/README.md) 总表中登记链接，并同步更新 [`docs/DESIGN.md`](DESIGN.md) §16 中关于「已移除旧版产物」的历史说明。
