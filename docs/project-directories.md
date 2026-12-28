# 项目与工作目录：接口说明（给前端）

项目归属、目录选择和共享边界见 [ADR-0003](adr/0003-project-directories.md)。

> **项目单聊更新**（[ADR-0005](adr/0005-project-agent-chats.md)）。支持 `conversations.openProjectChat` 的主机上，Leader 和 Worker 单聊都使用项目的全部目录。多目录项目从统一工作空间启动，工作空间里的链接指向原目录。下文关于聊天单独选择目录的内容仅适用于旧话题。任务仍保留自己的工作目录和 worktree。

逻辑项目（`project`）和工作目录（`directory`）分开了。这一篇是**可以照着写页面**的那一份：数据关系、
迁移规则、类型与操作名、请求/响应示例、订阅刷新、错误码，以及旧字段哪些该换、哪些还在。

契约的源在 `packages/client-contracts/src/{product,tasks,operations,task-workspace}.ts`，本文与它一致；
不一致时以契约为准，并请顺手改这一篇。

---

[克隆项目](../packages/places/src/clone.ts)时，本机和 SSH 主机都先独占创建目标目录。已有同名目录就停止。克隆失败或取消时只移除空目录，非空目录可能保留部分克隆文件，避免误删同时写入的内容。

## 1. 数据关系

```
machine 1 ── n directory            （一台机器上的一个位置，自己的 id，UNIQUE(machine_id, path)）
project n ── n directory            （project_directory：有序，position 0 是主目录）
conversation n ── n directory       （conversation_directory：有序，第一条是成员会话的 cwd）
conversation n ── 1 project         （conversation.project_id，一个群聊只属于一个项目）
task n ── 1 project                 （task.project_id，任务只归属一个逻辑项目）
task n ── n directory               （task_workspace：任务实际工作的目录，有序，position 0 决定 cwd）
```

几条要记住的规则：

| 规则             | 说明                                                                                                                                            |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| 主目录           | 项目的第一个目录（`position 0`）。新群聊默认只从它启动；项目页直接建任务默认只用它。                                                            |
| 目录可共享       | 同一个目录（`directory.id`）可以被多个项目引用；项目之间互不影响（列表、统计、归档、解绑都是各自的）。                                          |
| 目录不等于项目   | 新项目的主目录 id 与项目 id **不同**。只有迁移过来的旧项目，主目录 id 恰好等于项目 id（见 §2 的兼容技巧）。                                     |
| 目录不扩容       | 改项目主目录/顺序**不会**改动已有会话的 cwd、已有任务的工作区。会话与任务记得自己当初选的那些目录。                                             |
| 有序、是子集     | 会话与任务的目录列表必须是所属项目目录列表的有序子集（可以少，不能多，不能重复）。                                                              |
| 同机             | 一个项目的所有目录在同一台机器上；一个会话/任务的所有目录也在同一台机器上（一次会话只有一个 cwd）。                                             |
| 空项目           | 项目可以暂时没有目录（`path: ""`、`primaryDirectoryId: null`）；此时建群聊/建任务给 `project_has_no_directory`，恢复方式就是再 `addDirectory`。 |
| 一个任务只计一次 | 统计按逻辑项目聚合：任务属于一个项目，即使它在项目的多个目录里工作。                                                                            |

历史任务的 `project_id` 可以为空。[项目列表统计](../apps/host/src/project-views.ts)只汇总有项目 ID 的任务。未归属项目的任务无论是否归档都保留原记录，不影响其他项目在首次连接时的显示。见[新连接回归测试](../apps/host/test/project-views.test.ts)。

---

### 项目和目录的操作约定

- 添加已有目录时继续打开已有项目。需要独立的任务、群聊和统计时，在项目页点「+」并选择「创建空项目」，然后关联已有目录。同一仓库可以是两个独立项目的唯一目录。
- 链接的 Git worktree 沿用原来的检出去重规则，已识别主检出时复用它。临时任务工作树由任务管理，不自动加入项目目录。
- 在项目页关联、排序或设为主目录只改变后续默认选择。正在使用的目录不能解除关联，提示中列出使用它的会话和任务数量。解除关联不删除磁盘文件。
- 主机在探测路径后复查目录，在事务内确认项目关联，重复请求返回同一目录和最新列表。数据库仍按机器和路径去重，不引入额外的跨进程锁。
- 新群聊选一个项目，单聊可以跳过。多目录时按勾选顺序决定起始目录。从会话新建任务默认继承原顺序，可以缩小范围。子任务继承父任务的目录。

## 2. 迁移（`0036-project-directories.sql` 和 `0037-task-projects.sql`）

主线的 `0035` 已用于外部渠道会话。早期分支库若跑过 `0035-project-directories`，仅在 SQL 校验和相同的情况下跳过重复重建，并照常补齐其他迁移。

只新增迁移，不改历史 SQL；迁移**不问磁盘、不问网络**（不跑 git、不连 SSH），也没有删除任何
`task` / `conversation` / `message` / `session` / `attachment` 行。

| 旧数据                                         | 迁移后                                                                                                                                                                                                           |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 每个旧项目（一个目录）                         | 一个 `directory`，**id 与项目 id 相同**；该项目 `project_directory` 的第一行（`position 0`）就是它。于是旧的 `projectId` 仍然指向一个真实的东西。                                                                |
| 旧会话（`conversation_project` 里 position 0） | 归属 `conversation.project_id`（原本就是首项目）；它在 `conversation_project` 里的每个项目，改成该项目主目录的 id，按原顺序写入 `conversation_directory`；`conversation_project` 只留一行（position 0）。        |
| 会话选 A+B、任务只选 B                         | 会话归属 A、目录 `[A, B]`；任务归属 **A**，其工作目录仍是 **B**，cwd 与 worktree 路径、分支原样。A 的目录列表里加入 B 的主目录（排在它自己之后），这样会话/任务的选择仍是 A 的子集。B 仍然是独立项目，不被合并。 |
| 任务归属                                       | 优先来源项目会话，其次父任务，再次保留原项目。自由聊天只作为来源，任务仍归属实际代码项目。执行会话跟随任务的项目，工作目录不变。没有项目的任务（如历史上的备忘）仍然没有项目、没有工作区行。                     |
| `task_workspace`                               | 列 `project_id` → `directory_id`，值不变（同一个 id）；`task.worktree_path` / `worktree_branch` 不动，仍等于第一行的路径/分支。                                                                                  |
| `project` 表                                   | 去掉 `path` / `git` 和 `UNIQUE(machine_id, path)`，保留 `machine_id`、名称、描述、归档、`kind`、owner。                                                                                                          |
| 没有扩容                                       | 会话的目录列表原样保留；新会话默认只用主目录。                                                                                                                                                                   |
| 保留                                           | `agent_home`（`kind='agent_home'`、`owner_agent_id`）、已归档项目、已移除/离线的 SSH 主机及其项目、id、消息、附件、session、分支、worktree 路径。                                                                |

**歧义怎么处理**：只有上面一条——会话的“其他项目”和任务的“其他目录”都改写成目录 id，并把它们挂到
归属项目的目录列表尾部。所以“谁的目录”没有歧义，只是列表可以跨项目共享。

**离线可用**：迁移只读表、只改表，不需要联网、不需要重新扫描磁盘。

**重启不重复**：迁移名与 checksum 记在 `schema_migration`，第二次启动不会再跑；迁移内有
`PRAGMA foreign_key_check`，通过才提交。

**升级前的备份与恢复**（建议写进发版说明）：

1. 停掉主机；
2. 备份数据目录里的 SQLite 库（`<data dir>/yuki.db`，以及与它同目录的 `-wal` / `-shm`）和
   `<data dir>/worktrees/`（worktree 用的是 git 自己的目录，路径不变，但一起备份省心）；
3. 升级并启动，迁移自动执行一次，可用 `PRAGMA foreign_key_check` 复核；
4. 需要回滚：停主机，把备份的库文件放回原位（`worktrees/` 不用动，路径没变），再用旧版本启动。

---

## 3. 类型与操作名

### 3.1 视图（`@yuki/client-contracts`）

```ts
/** 项目的一个目录。 */
interface ProjectDirectoryView {
  id: string; // 目录自己的 id；不是项目 id
  machineId: string;
  path: string; // 绝对路径，每台机器唯一
  display: string; // 给人看的写法（~ 之类）
  name: string; // 路径最后一段，项目名独立设置
  git: boolean | null; // 在 git 工作树里；null 是还没问过
  position: number; // 0 是主目录
  createdAt: number;
  updatedAt: number;
}

interface ProjectView {
  id: string;
  machineId: string;
  path: string; // = 主目录的 path；没有目录时 ""
  display: string;
  name: string;
  kind: "project" | "agent_home";
  ownerAgentId: string | null;
  archived: boolean;
  git?: boolean; // = 主目录的 git
  description?: string;
  tasks?: { total: number; done: number }; // 按逻辑项目聚合，一个任务只算一次
  lastActivityAt?: number;
  directories?: ProjectDirectoryView[]; // 新增：按项目的顺序，第一条是主目录
  primaryDirectoryId?: string | null; // 新增：主目录 id；没有目录时 null
  createdAt: number;
  updatedAt: number;
}

interface ConversationSummary {
  projectId: string; // 归属项目（一个）
  projectIds?: string[]; // 旧字段：现在恒为 [projectId]
  directoryIds?: string[]; // 新增：这个会话工作的目录，有序，第一条是 cwd
  /* … 其余字段不变 */
}

interface BoardTaskView {
  projectId: string | null; // 归属项目
  projectIds?: string[]; // 旧字段：现在恒为 [projectId]
  directoryIds?: string[]; // 新增：这个任务工作的目录
  /* … */
}

interface BoardTaskDetail extends BoardTaskView {
  workspace: { mode; base; path; branch }; // 第一份，保持旧语义
  workspaces?: {
    projectId: string; // = task.projectId（保留旧字段）
    directoryId?: string; // 新增：这一份是哪个目录
    mode: "worktree" | "local";
    base: string | null;
    path: string | null;
    branch: string | null;
  }[];
}
```

### 3.2 操作名（`operations.ts`）

| 操作                                    | 作用                                                                       |
| --------------------------------------- | -------------------------------------------------------------------------- |
| `projects.create`                       | 从已有目录快速建项目（原有路径，保留）。                                   |
| `projects.add` / `projects.createFresh` | 原有：加一个已有目录 / 造一个新仓库再加。                                  |
| `projects.createEmpty`                  | 按名称和机器创建独立项目，可以稍后关联任意已有目录。                       |
| `projects.update`                       | 改名、描述、归档（原有）。                                                 |
| `projects.delete`                       | 对已归档的普通/Git 项目进行逻辑删除（`deleted_at`），支持单条与批量。      |
| `projects.addDirectory`                 | **新增**：把一个目录加进项目的列表（末尾），别的项目已在用就是共享。       |
| `projects.removeDirectory`              | 从项目解除关联。使用中的目录会被拒绝，保留会话和任务原有的工作目录。       |
| `projects.reorderDirectories`           | **新增**：给出完整的新顺序，第一项成为主目录。                             |
| `projects.setPrimaryDirectory`          | **新增**：把某一个目录提到最前。                                           |
| `projects.files`                        | 原有，新增可选 `directoryId`（默认主目录）。                               |
| `conversations.create`                  | 原有，新增可选 `directoryIds`（对话的目录子集）。                          |
| `tasks.create`                          | 原有，新增可选 `directoryIds`（任务的目录子集，须是会话/项目目录的子集）。 |

### 3.3 请求/响应

```ts
// projects.createEmpty
{ name: string; machineId?: string }
→ { project: ProjectView }

// projects.addDirectory
{ projectId: string; path: string; machineId?: string }
→ { project: ProjectView; directory: ProjectDirectoryView; existed: boolean }
//   existed 表示“这个项目之前就在这个目录工作”，不是“目录已存在”。

// projects.removeDirectory
{ projectId: string; directoryId: string }
→ { project: ProjectView }

// projects.reorderDirectories
{ projectId: string; directoryIds: string[] }   // 必须列出它的全部目录，否则 directories_incomplete
→ { project: ProjectView }

// projects.setPrimaryDirectory
{ projectId: string; directoryId: string }
→ { project: ProjectView }

// conversations.create（新增字段）
{ projectId?: string; directoryIds?: string[]; agentIds?: string[]; name?: string; stewardId?: string | null }
→ { conversation: ConversationSummary }        // conversation.directoryIds 有序，第一条是 cwd

// tasks.create（新增字段）
{ projectId?: string; conversationId?: string; directoryIds?: string[]; tasks: NewTaskInput[]; … }
→ { tasks: BoardTaskDetail[] }
```

### 3.4 前端要跑通的那条链

「从已有仓库建项目 → 再关联一个仓库 → 建群聊 → 只选第二个仓库建任务」：

```ts
// 0) 两个仓库都已经在机器上（~/app、~/oar）
// 1) 从已有目录建项目：主目录是 app
const { project } = await call("projects", "create", {
  path: "/Users/ada/app",
});
// project.primaryDirectoryId === project.directories[0].id（新项目里两者 id 不同）
const appDirectoryId = project.primaryDirectoryId!;

// 2) 再关联一个仓库（可以是别的项目在用的那个目录：共享，不复制）
const { directory: oar } = await call("projects", "addDirectory", {
  projectId: project.id,
  path: "/Users/ada/oar",
});
// directory.position === 1

// 3) 建群聊：默认主目录启动，也可以显式选有序子集
const { conversation } = await call("conversations", "create", {
  projectId: project.id,
  directoryIds: [appDirectoryId, oar.id], // 省略就是 [appDirectoryId]
  agentIds: [ada.id],
});

// 4) 从群聊建任务，只选第二个仓库
const { tasks } = await call("tasks", "create", {
  conversationId: conversation.id,
  directoryIds: [oar.id],
  tasks: [{ title: "只改 OAR 的这部分", assignee: ada.id }],
});
// tasks[0].projectId === project.id        （归属仍是那个项目，统计只计一次）
// tasks[0].projectIds === [project.id]     （旧字段，供旧页面）
// tasks[0].directoryIds === [oar.id]       （它只在这个目录工作）
// tasks[0].workspaces[0].directoryId === oar.id
// tasks[0].workspace.path 在该目录的 worktree（如 <data dir>/worktrees/task-1）
```

项目页直接建任务（不经群聊）同理：`tasks.create` 给 `projectId`，不给 `directoryIds` 时用主目录；
给出时必须是项目工作目录的有序子集。

---

## 4. 订阅与刷新

| 目标                           | 变化时                                                                                                                                                                  |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `projects`（列表，eager）      | 任何项目/目录改动（`projects.*`）立即推送；任务变化（新建、移动状态、归档……）会**节流**推送，因为项目的 `tasks` 计数和 `lastActivityAt` 来自任务表。页面照常读 `list`。 |
| `conversations`（列表，eager） | 会话的 `directoryIds`、`projectId` 在这一份里；建会话、改会话都会推。                                                                                                   |
| `conversations.<id>`           | `info` 里有 `projectId` / `projectIds` / `directoryIds`；会话自己的目录变了就推。                                                                                       |
| `tasks.<id>`                   | `directoryIds`（视图）与 `workspaces`（详情）在任务的工作区变化时推。                                                                                                   |

要点：**目录的增删排序只影响项目本身**，不会推送/改变已有会话与任务的目标内容（它们各自的目录不变），
所以页面不需要在收到 `projects` 更新后重建会话/任务状态。

能力判断：`client.state().ops` 是 `"target.action"` 的列表。含 `projects.addDirectory` 就是支持目录的新主机；
老主机的 `ProjectView` 没有 `directories` / `primaryDirectoryId`、会话没有 `directoryIds`，按“只有一个目录 = `path`”读。

---

## 5. 错误码

| code                            | 什么时候                                                                       | 页面怎么说                         |
| ------------------------------- | ------------------------------------------------------------------------------ | ---------------------------------- |
| `unknown_project`               | 项目 id/名字不存在                                                             | 项目没了，刷新列表                 |
| `unknown_directory`             | 目录 id 不存在（被删/旧值）                                                    | 那个目录没了，重新选               |
| `directory_not_in_project`      | 目录存在，但不是这个项目的                                                     | “这个目录不属于该项目”             |
| `directory_in_use`              | 解绑的目录还有会话或任务在用（`params.conversations` / `params.tasks`）        | 提示数量，保留关联                 |
| `directories_incomplete`        | `reorderDirectories` 没列全（`params.missing`）                                | 内部错误式提示，重发完整列表       |
| `directory_other_machine`       | 目录在另一台机器（项目的目录必须同机）                                         | “只能加这台机器上的目录”           |
| `directory_not_in_conversation` | 任务的目录不在它的会话目录里（`params.conversationId`、`params.directoryId`）  | “这个会话不在那个目录工作”         |
| `project_has_no_directory`      | 项目还没有目录却要建群聊/建任务                                                | “先给项目加一个目录”               |
| `project_other_machine`         | 旧客户端把两个不同机器的项目塞进一个群聊（`params.projectId`）                 | 升级提示：一个群聊只能在一台机器上 |
| `agent_other_machine`           | 执行者不在项目的机器上（原有）                                                 | 选这台机器上的智能体               |
| `project_not_archived`          | 尝试逻辑删除未归档的项目                                                       | “请先归档该项目再删除”             |
| `project_in_use`                | 尝试逻辑删除仍有在途运行工作（聊天回复/任务运行/待答问题/协作/定时运行）的项目 | “等待完成或停止后再删除”           |

---

## 6. 旧客户端与旧字段

**该换掉的**

| 旧用法                                                | 换成                                                                                     |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `project.path` / `project.git` 当成“项目本身”         | `project.directories` / `project.primaryDirectoryId`；`path`、`git` 只是主目录的快捷值。 |
| 把 `projectId` 直接当目录（传给“只改这个仓库”的地方） | 传 `directoryIds`；`projects.files` 用 `directoryId`。                                   |
| 一个群聊挂多个项目 `projectIds`                       | `conversations.create({ projectId, directoryIds })`：项目一个，目录若干。                |
| 任务在多个项目工作 `projectIds`                       | `tasks.create({ directoryIds })`：项目一个，目录若干；读 `workspaces[].directoryId`。    |

**仍然兼容（不要急着删）**

- `ConversationSummary.projectIds` / `ConversationInfo.projectIds` / `BoardTaskView.projectIds`：
  现在恒为一个元素 `[projectId]`，给旧页面读。
- `BoardTaskDetail.workspace`：仍是第一份工作区（第一行的 mode/base/path/branch）。
- `ProjectView.path` / `git` / `display` / `machineId`：主目录的（没有目录时是 `""` / `false`）。
- 旧请求：`conversations.create` 与 `tasks.create` 收到 `projectId` / `projectIds` 时，每个项目按它自己的
  **主目录** 解释，并按顺序全部保留（不静默丢第二个）。如果第二个项目在当前主机的另一台机器上，返回
  `project_other_machine`，而不是悄悄改成一台机器。旧客户端只用单项目的流程，行为与以前一致。
- 旧库迁移生成的目录 id 可能与项目 id 相同。旧工作区请求给出归属项目时打开原来保存的第一个目录。新请求通过 `directoryId` 明确指定目录。

**版本化接口**：本轮没有新建 `v2` 命名空间，只加了字段与新操作名（上面 §3.2）。判断能力用 `ops` 与字段是否存在。

---

## 7. 已核对的其他调用方

- 项目描述、技能（`skills.addToProject` 等）、工作区文件（`projects.files`）、
  worktree 清理：都按**路径**工作，路径取自目录（`directory.path`），没有跟着改语义。
- 任务的第一份工作区通常使用 `<worktrees>/task-N`，后续目录使用 `task-N-<目录 id 前 8 位>`。新任务遇到其他主机已使用的 Git 工作树或 LayerFS 快照时也尝试带目录标记的路径。两个路径都被占用时停止创建。重开已卸载的快照时，即使原目录已释放，也会找回备用路径上的工作。
  已登记的工作树沿用原路径，包含迁移前的 `<worktrees>/<项目 id>/task-N`。[Git 分支名](subsystems/tasks.md#任务分支)可独立修改。
- 侧栏/收件箱/统计：按 `task.project_id` 聚合，一个任务只算一次。

---

## 8. 本地项目与可跨 Host 使用的 Git 项目（`0056-git-projects.sql`）

同一台 Yuki 主机下的本机（`primary`）与多台 SSH 执行机共用数据库，项目现分为两种形态：

- **本地项目（`project_mode = 'local'`）**绑定单一 `machine_id` 与该机上的 `project_directory`。[迁移 0067](../apps/host/src/migrations/0067-directory-default-branch.sql) 在项目和目录的关联上保存可空的 `default_branch`。旧项目初始为空，共用目录的项目各自设置，解绑会移除该项目的设置。
- **Git 项目（`project_mode = 'git'`）**：`project.machine_id = NULL`，在 `project_repo` 保存脱敏后的远端仓库定义（`remote_url`、`canonical_key`、`default_branch`，由 [`sanitizeGitRemote`](../packages/client-contracts/src/places/github.ts) 拒绝含密码/令牌、`file://` 与外部 helper）；在 `project_repo_checkout` 按 `(project_id, repo_id, machine_id)` 绑定每台机器的本地检出目录（复用 `directory` 表）；在 `project_machine_config` 保存按机默认执行者、Rust 加速和最近使用时间。

[项目入口](../apps/host/src/projects.ts)把查询、目录绑定和仓库变更交给不同模块。[项目目录](../apps/host/src/project-directories.ts)维护顺序与主目录，[项目查询](../apps/host/src/project-catalog.ts)读取本机和各 SSH 机器的记录，[仓库管理](../apps/host/src/project-repositories.ts)负责绑定检出和项目转换。[项目视图](../apps/host/src/project-views.ts)汇总列表与详情。

- **项目默认分支**由[项目设置](../apps/host/src/project-git-ops.ts)管理。本地项目通过 `projects.setDirectoryDefaultBranch({ projectId, directoryId, defaultBranch })` 设置已关联的 Git 目录，客户端从 `ProjectDirectoryView.defaultBranch` 读取分支名。Git 项目仍用 `projects.updateRepo` 按仓库设置。传 `null` 清除，未配置时由 Git 自动选择。保存只检查分支名格式，不执行检出或写入远端。新建 Git 项目不会把当前检出的临时分支自动保存为项目默认值。需要在多台机器上共享仓库设置时，可[原地转换](../apps/host/src/project-repositories.ts)。转换在同一事务内将每个目录的显式设置移到对应仓库，清空旧关联上的值，保留原有任务。目录探测结果独立保存。探测期间如果目录列表发生变化，需要重新转换。验证见[项目隔离](../apps/host/test/projects.test.ts)和[项目转换](../apps/host/test/git-projects.test.ts)。
- **创建与迁移**：`projects.createGit` 可在不绑定任何机器时创建 Git 项目；`projects.add({ asGit: true })` 可从已有带远端的 Git 目录直接创建并绑定；`projects.convertToGit` 支持将既有本地 Git 项目原地转为 Git 项目，保留原项目 ID、任务、聊天与本机目录。迁移 `0056-git-projects.sql` 离线执行，既有项目全部保持 `local`。
- **发现、校验与浅克隆**：首次在某机器使用时，先经 `projects.discoverCheckouts` 只读检索同源目录（按 `canonical_key` 跨 HTTPS/SSH 匹配），再经 `projects.bindCheckout` 校验 Git 根与远端一致性；需要克隆时经用户确认调用 `places.clone({ branch, shallow: true })`（[`packages/places/src/clone.ts`](../packages/places/src/clone.ts) 传 `--depth 1 --single-branch`），完成后自动绑定。
- **派工与工作树基线**：`tasks.create` / `board.make` 校验目标机器与执行者同机且已绑定检出（缺失时返回 `machine_checkout_missing`），并将执行机记录在 `task.machine_id`。任务首次创建隔离工作树前，[`prepareGitRemoteBase`](../apps/host/src/git-remotes.ts) 对目标机主检出执行只读 `git fetch`（不碰工作区），默认从该机绑定的 `<远端名>/<默认分支>` 建工作树；跨机依赖分支未推送时明确拒绝而不静默回退；浅克隆仓库在 [`cleanup.ts`](../packages/reposcan/src/cleanup.ts) 的历史合并证明中保守保留分支。
- **远端分支只读查询**：`projects.listRemoteBranches` 通过 [`listMachineRemoteBranches`](../apps/host/src/git-remotes.ts) 执行带 `-c protocol.ext.allow=never` 与 `--` 分隔的只读 `git ls-remote --symref -- <target> HEAD refs/heads/*`（不改工作区）。默认优先使用已绑定该仓库且在线的机器/目录（按最近使用时间排序，本机与 SSH 远端守护进程均复用 `Machine.git`），失败时按需在同机回退 HTTPS/SSH 协议并尝试项目关联机器、本机及其他在线 SSH 机器；超时、认证失败、仓库未找到、网络不可达或已绑定机器离线均返回分类错误码（`remote_branch_timeout` / `remote_branch_auth` / `remote_branch_not_found` / `remote_branch_unreachable` / `remote_branch_bound_offline` / `machine_offline`）。
- **能力门禁与兼容**：新增操作 `projects.createGit`、`addRepo`、`updateRepo`、`removeRepo`、`listRemoteBranches`、`discoverCheckouts`、`bindCheckout`、`unbindCheckout`、`setMachineConfig`、`convertToGit`；旧主机不声明时客户端保持原有本地项目界面（不声明 `projects.listRemoteBranches` 时「配置默认分支」回退为纯手动输入）。

---

## 9. 已归档项目的逻辑删除（`0058-project-soft-delete.sql`）

为 `project` 表增加 `deleted_at INTEGER` 列，支持通过 `projects.delete`（单条 `projectId` 或批量 `projectIds`）对已归档的普通本地项目和跨机 Git 项目进行逻辑删除：

- **前置校验**：仅允许逻辑删除 `archived = 1` 的普通/Git 项目；拒绝未归档项目（`project_not_archived`）、智能体主目录（`not_your_home`）以及仍存在在途运行工作（聊天回复、任务运行、待答问题、智能体协作请求或正在运行的定时任务，`project_in_use`）的项目。批量删除在事务内全量校验并原子写入。
- [在途工作查询](../apps/host/src/work-in-flight.ts)按对象区分删除条件。项目和智能体都检查待答问题与协作请求。运行账号检查绑定智能体仍在执行的消息、任务和计划，账号的默认配置和具名智能体引用另行检查。见[删除保护测试](../apps/host/test/work-in-flight.test.ts)。
- **数据与文件边界**：仅写入 `project.deleted_at`，不物理删表记录、不触碰磁盘目录/Git 仓库/worktree。`Projects.get`、`Projects.list`、`list_projects`、侧栏和选择器自动过滤 `deleted_at IS NULL`；删除后重新添加同路径目录或同 Git 仓库时复用既有 `directory` 并创建新项目，不触发唯一键冲突。
- **历史展示**：主机在 `projects` 目标上同时发布 `deleted: DeletedProjectView[]`，客户端经 `host.projectDisplay` / `host.deletedProjects` 为历史任务、归档聊天、消息草稿与定时任务保留项目名称展示，且不崩溃。`memory-log` 同步将已软删除项目的会话和任务标为隐藏与删除。
