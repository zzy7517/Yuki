# Yuki

Yuki 在一个界面里调度本机和 SSH 主机上的多运行时编码任务。你和全局 Leader 拆解需求、追踪跨项目进度，Worker 在项目所在的机器上调用编码 CLI、改代码、跑测试、操作内嵌浏览器并交付产物，你可以随时打开任务查看执行过程、审阅差异并按行批注。

![Yuki 桌面端主界面：左侧为收件箱与任务二级树，中央为全局 Leader 对话，右侧为待我处理与运行中任务面板，底部为多主机订阅用量栏](docs/images/yuki-desktop.png)

**只在可信的账号和仓库里运行。** 全局 Leader 只接入主机的调度工具，不直接执行 Shell 或改文件。Worker 默认以执行账号的权限运行命令，通常不会逐条征求同意。隔离工作区只隔离文件改动，不能限制进程访问其他目录、凭据或网络。模型调用可能产生费用。

| 能力                                                  | 速览                                                                            |
| ----------------------------------------------------- | ------------------------------------------------------------------------------- |
| [全局 Leader 与任务树](#全局-leaderworker-与任务协作) | 单全局 Leader 统筹派工，独立 Worker 会话与跨主机子任务                          |
| [多运行时接入](#全局-leaderworker-与任务协作)         | Claude Code、Codex、Antigravity、Cursor、Vibe、OpenCode、Pi 与 `acp.*`          |
| [隔离工作区与 SSH](#工作区隔离审查与工具生态)         | Git worktree / LayerFS 自动隔离，[SSH 远端守护进程](#在-ssh-主机上执行)本地执行 |
| [审查、浏览器与产物](#审查内嵌浏览器产物与插件)       | 文件与分支差异、按行批注、交互终端、内嵌浏览器、持久化产物与 Generative UI      |
| [记忆、插件与定时任务](#记忆mcp-技能与用量)           | 双层记忆体系，`/review`、`/explain`、`/triage` 只读插件与 Cron 定时任务         |
| [桌面直连与手机配对](#从其他设备访问与手机配对)       | macOS 正式包内置主机自启，局域网或 Relay 扫码配对，底栏汇总订阅配额             |

## 快速开始

可以先在一台机器上跑通网页端。准备 Git、Node.js 24 和 pnpm 12.21.0，自动下载客户端构建工具还需要 `curl` 和 `tar`。用启动 Yuki 的账号安装并登录至少一个支持全局 Leader 的编码 CLI（**Claude Code**、**Codex** 或 **Antigravity**），在终端确认 `claude --version`、`codex --version` 或 `agy --version` 可以运行。

已有源码就从仓库根目录执行最后三条命令。首次安装和构建通常需要联网，克隆需要仓库读取权限。

```sh
git clone https://github.com/zzy7517/Yuki.git
cd Yuki
pnpm install --frozen-lockfile
pnpm build:web
pnpm start
```

打开 <http://127.0.0.1:8788>，保持终端运行，用 Ctrl+C 停止主机。桌面端正式包或从手机、其他电脑访问，见[从其他设备访问与手机配对](#从其他设备访问与手机配对)和[客户端与已知限制](#客户端与已知限制)。

### 完成第一个任务

1. **配置全局 Leader**：在首页按引导选择本机和已登录的 Leader 运行方式（Claude Code、Codex 或 Antigravity），按需选择模型和思考档。之后可以在底栏右侧点设置图标，到「设置 → Leader」调整默认配置和通用提示词。没找到 CLI 时，到「设置 → 运行方式」核对机器和探测结果。
2. **添加项目**：在左侧「项目」里点「添加项目」，选「浏览目录」选择一个已有提交的测试 Git 仓库，也可以「从 URL 克隆」或「新建项目」。新建会执行 `git init` 并做一次空提交，需先配置 Git 作者姓名和邮箱。
3. **让 Leader 派工**：回到首页全局 Leader 对话，发送下面这段话（把项目名替换成刚添加的项目）：

   > 请在 `你的项目名` 派一个 Worker 新建 hello-yuki.txt，写入 Hello Yuki，读回核对后用 finish_task 汇报。不要提交、推送或合并。

   也可以在项目页或看板直接点「新建任务」，或在侧栏点「＋」开启自由聊天。

4. **确认草稿**：核对执行者、目标项目和要求，状态选「立即执行」（选「积压」则留待以后）。目标目录全为 Git 仓库时，主机自动分配隔离工作区。确认后任务进入「待办」，满足依赖和机器在线条件后自动开工。
5. **验收**：在侧栏或右侧「待我处理」队列打开任务，在聊天时间线查看执行过程与汇报，在右侧[工作区](docs/workspace/README.md)检查文件与差异。需要修改可以直接继续发消息，或在差异里按行批注。遇到提问在任务或「收件箱」回复。看到「待验收」核对无误后改为「已完成」。

示例文件留在任务工作区里。**完成任务不会自动合并代码。** 想保留改动，先在任务目录提交并按自己的流程合入。试验结束后，可在「设置 → 工作区」检查和清理工作树，删除前确认没有要保留的文件。

### 启动和构建排错

- [package.json](package.json) 要求 Node.js ≥ 24，pnpm 安装时按 `devEngines.runtime` 准备 24.22.3。用 `pnpm exec node -v` 核对版本，这个配置不会替你安装 pnpm。
- [构建脚本](scripts/nsh.mjs)在 Linux x64 和 macOS x64、arm64 自动下载并校验 nsh 0.10.1，优先复用共享缓存（可通过 `YUKI_NSH_CACHE_DIR` 指定），兼容旧的 `.tools/` 目录。其他平台可用 `NSH` 环境变量指定可运行的 nsh 路径。
- Linux 预编译 nsh 需要 glibc 2.35，系统版本较低时脚本会自动尝试 Docker。如果首次构建安装 web 组件报只读错误，多半是仓库外的工具缓存被只读挂载，可在仓库根目录运行 `export YUKI_NSH_CACHE_DIR="$PWD/node_modules/.yuki-nsh"` 后重跑 `pnpm build:web`，并在同一环境启动主机。
- 网页产物输出到 `apps/client/dist/Yuki/`。主机已启动但打不开网页时，先核对构建结果和终端打印的地址。端口被占用可用 `pnpm start --port 0` 让系统分配。

## 全局 Leader、Worker 与任务协作

Yuki 采用单个全局 Leader 加独立任务 Worker 的协作模型。侧栏支持在「经典」视图（按项目折叠）和「任务」视图（按父子任务与子智能体二级树展开跨项目工作）之间切换，右侧任务总览支持按 `#编号` 直达任务，并归类「待我处理」「运行中」「队列与挂起」与今日完成数。

- **全局 Leader**：拥有独立的长期对话，负责跨项目查看进度、统筹派工与咨询委派，只接入主机 `yuki` 调度工具，不直接调用 Shell 或修改仓库文件。目前 **Claude Code**、**Codex** 和 **Antigravity** 支持作为全局 Leader，其中 Claude Code 和 Codex 通过启动参数与只读沙箱强制限制工具，Antigravity 通过 `YUKI_LEADER=1` 标记、无凭据 `stdio` MCP 桥接和系统提示词约束。其余运行方式（如 Mistral Vibe）仍可用于 Worker 和普通聊天。
- **统一自由聊天与自定义智能体**：项目本身只维护名称、目录与所在机器，不再绑定独立的项目 Leader 或默认运行配置。无项目自由聊天、项目自由聊天与任务工作区自由聊天统一采用独立上下文，新建后先驻留草稿，发出首条消息才落库，并支持安全分叉。在「设置 → 自定义智能体」可维护带专属提示词和头像的具名智能体；普通聊天与任务聊天都支持在输入框直接切换运行方式、模型和思考档。
- **独立 Worker 会话与跨主机协同**：每个任务有独立的 Worker 执行会话，同一运行配置可并行复用，修改全局 Leader 不会影响已有任务。Worker 支持派发跨项目、跨 SSH 主机的子任务（`create_subtask` / `draft_task`），通过 `message_worker` 以非打断方式向在办 Worker 传话（主机侧带频控与防乒乓循环护栏），并通过 `report_to_leader` / `ask_leader` 向父任务或全局 Leader 主动汇报和询问。开启「设置 → 任务 → 直接创建任务」后可跳过草稿确认直接开工。
- **汇报与提问区分**：Worker 用 `finish_task` 提交汇报后任务进入「待验收」，也可以上报「已阻塞」；普通回复留在任务时间线里，不自动唤醒 Leader。调用 `ask_user` 提问会暂停当前任务并进入「收件箱」，回答后继续。详见[项目任务进度与汇报](docs/task-reports.md)与[项目聊天与智能体协作](docs/project-leader.md)。

## 工作区隔离、审查与工具生态

一个项目可以关联[同一台机器上的多个目录](docs/project-directories.md)，浏览父目录时还能扫描并批量导入其中的 Git 仓库。归档项目会保留文件、任务和聊天记录。

### 任务工作区隔离

新建任务和确认草稿时，工作区模式由主机按目标目录探测结果统一决定，不支持在创建时手动降级。

- 目标目录全为 Git 仓库时固定使用隔离工作区，包含任意非 Git 目录或混合目录时整项任务在原目录执行，修改会直接写入原文件。
- 首次新建隔离工作区时，默认从项目默认分支的最新远端基准切出分支 `yuki/task-<编号>`（先执行非交互单分支 `git fetch --quiet`，不改动项目主目录的 `HEAD`、分支指针或脏文件；离线时安全回退到本地缓存远端引用）。派工时也可指定分支、提交或上游任务作为起点。原目录未提交的改动和被忽略的 `.env` 不会带入。在非 Windows 机器上，Yuki 会按锁文件复用依赖缓存或尝试安装依赖，安装失败不阻止任务启动。
- Linux 普通用户环境会自动探测本机或 SSH 执行机的 LayerFS、文件系统（ext4 / XFS / Btrfs）与 FUSE 条件，满足条件时使用 LayerFS，否则回落到 Git worktree；macOS 默认使用 Git worktree。可在「设置 → Beta」按机器检查、启用或停用 LayerFS 与[可选的 Rust 构建加速](docs/rust-acceleration.md)，详见[LayerFS 安装与停用](docs/layerfs-install.md)。
- 停用 LayerFS 只影响该机器上后续新建的任务，已有 LayerFS 任务仍用原引擎恢复与清理。LayerFS 拥有独立的 Git 对象库和引用，提交不会自动写回项目仓库。**LayerFS 快照包含任务中新写入的忽略文件，切勿在任务目录写入凭据。** 卸载后快照可能仍保留，不要手动递归删除挂载目录。
- 完成、取消或归档会停止运行。自动清理默认检查已结束、改动已合入且静置一天的工作树，保留未提交改动和未合入分支。详见[任务调度、恢复与清理](docs/subsystems/tasks.md)。

### 审查、内嵌浏览器、产物与插件

- **工作区文件、差异与终端**：在聊天和任务右栏可以浏览编辑文件、查看图片、与远端默认分支比对领先/落后提交数、执行安全分支同步（快进 / 变基 / 合并，遇冲突自动回滚）、查看分支关联的 PR 状态，并在差异中按行批注发回 Worker。顶栏「＋」可直接打开本机登录 Shell 或 SSH 交互终端，详见[工作区说明](docs/workspace/README.md)。
- **内嵌浏览器**：主机内置 `yuki-browser` MCP 服务，供 Worker 和普通聊天调用（全局 Leader 禁止接入），在聊天中央以交互式标签页渲染页面，支持托管无头 Chromium 或挂载本机回环 Chrome（`--remote-debugging-port`），顶栏可切换本机与在线 SSH 远端浏览器节点。
- **持久化产物与 Generative UI**：支持 `markdown`、`html`、`mermaid`、`svg`、`image` 与 `file` 等版本化[产物](docs/subsystems/artifacts.md)，落盘在主机数据目录的 `artifacts/` 下，SSH 任务产出的产物会在发布时同步回主机，不随工作树清理丢失。支持版本对比、划行批注、沙盒 HTML 预览、侧栏全局「产物」库与输入框 `@artifact` 引用。内置 `yuki.generative-ui` 插件提供 `show_widget` 行内交互图表与组件，也可一键保存为持久化产物。
- **内置宿主插件**：在「设置 → 插件」可独立启停内置只读插件（见 [ADR-0011](docs/adr/0011-host-plugin-platform-and-review-suite.md)），并通过界面按钮、`Cmd/Ctrl+K` 命令面板或斜杠命令触发：
  - `yuki.code-review`（`/review`）：在独立只读会话中按项目规范做异构二视角代码审查，行间建议卡勾选后经 HEAD 与 Diff 校验交由 Worker 修复，并提供「收尾动作」。
  - `yuki.diff-explain`（`/explain`）：将大 Diff 按逻辑层分组导读，支持文件已阅进度与选行局部解释。
  - `yuki.triage`（`/triage`）：只读扫描看板与分支状态，标出重复、已被覆盖或基线漂移的候选任务，绝不自动关闭或删除。
- **定时任务**：在侧栏「定时任务」按 5 字段 Cron 和 IANA 时区配置周期任务，到期自动在指定项目目录（本地或独立 worktree）开启独立会话执行，结果送入「收件箱」。SSH 机器上的定时任务由远端守护进程独立驻留触发，本机休眠或断连也不受影响，详见[定时任务](docs/subsystems/schedules.md)。

## 在 SSH 主机上执行

1. 在「设置 → 机器」手动添加 SSH 主机，或从 `~/.ssh/config` 导入。测试连接后点「连接」，在机器详情确认远端程序就绪再派发任务。
2. 在远端账号下准备 Git 和已登录的编码 CLI。Yuki 通过系统 `ssh` 把[远端守护进程](apps/remote/)部署到 `~/.yuki-remote/`，优先使用远端 Node.js 24+；缺少时仅为带 `tar` 且 glibc ≥ 2.28 的 Linux x64 / arm64 下载、校验并传送[固定版本的 Node.js](apps/host/src/ssh/node-runtime.ts)。
3. 添加项目时选择该机器即可浏览远端目录。Worker、文件读取、差异比较、依赖缓存、工作树（默认 `~/.yuki-remote/worktrees/`）、定时任务和远端浏览器节点都在目标机器本地执行。机器离线时新运行自动排队，不会回退到本机。

**断开连接不会停止远端任务。** 要终止任务请在任务页停止，或在机器详情结束对应会话。网络中断时主机会尝试自动重连，利用远端磁盘分段日志回放续接流式输出，并对短暂断连期间的 MCP 工具调用做有界等待与幂等去重；主机重启会恢复此前保持的连接，手动断开的连接需重新打开。详见 [SSH 连接与恢复](docs/subsystems/ssh-hosts.md)。

Yuki 调用系统 SSH 时默认接受首次见到的主机密钥，写入数据目录的 `ssh/known_hosts`，同时读取用户原有的已知主机记录。注意自己配置的 `StrictHostKeyChecking`，密钥变化时先核实指纹。密码或密钥口令按需在页面询问，不落盘保存。远端进程会重新探测登录 shell 导出的密钥和代理变量。只导入可信配置，`ProxyCommand` 和 `Match exec` 可在主机本地执行命令。

## 记忆、MCP 技能与用量

- **双层记忆体系**：在「设置 → 记忆」可独立并行开启两套机制（默认均关闭），详见[长期记忆与历史日志](docs/subsystems/memory.md)。
  - **长期记忆（偏好与决定）**：在 `Mastra · 本地存储`（复用所选 Claude Code 或 Codex 配置做后台整理，结果存放在数据目录 `leader-memory.db`）和 `EverOS Cloud` 之间二选一。开启前确认数据范围，整理仅处理符合条件的用户文字，不发送附件、工具输出或助手回复。
  - **历史日志索引（SQLite）**：由宿主插件 `yuki.memory-log` 驱动，无需整理模型或 API 密钥即可开启，将消息、工具日志与任务活动同步到独立 `memory-log.db`（L2 FTS5 原始日志、L1 会话目录与 L0 热缓存），并向会话挂载范围隔离的只读检索 MCP 工具。
- **MCP 服务器与技能**：在「设置 → MCP 服务器」或「设置 → 技能」按本机或在线 SSH 机器独立管理，同机配置以统一列表跨运行时共享。MCP 清单在会话启动时读取，导入配置不会改写 CLI 原文件；技能会链接或复制到对应运行方式读取的目录。不能接入主机任务 MCP 工具的运行方式无法执行任务，SSH 远端构建不含 Pi，Mistral Vibe 需要 `vibe-acp`。另支持配置[外部私聊渠道](docs/channels/README.md)。
- **底部订阅用量栏与费用统计**：客户端底栏实时轮播本机和在线 SSH 主机上 Antigravity、Cursor、Codex、Claude Code 与 Mistral Vibe 的订阅配额与重置窗口。在「设置 → 用量」可查看各模型 Token 与费用统计、刷新 models.dev 价格或设置自定义单价，自带离线价格快照，供应商实报优先，部分有价时金额带 `+`。

## 从其他设备访问与手机配对

- **手机扫码直连（推荐）**：在电脑端的「设置 → 手机远程连接」点击「开启并生成二维码」，即可在同一 Wi-Fi 下自动启动本机内置加密中转并生成端到端加密配对二维码（`yuki://pair?v=2...`），手机客户端直接扫码或粘贴链接即可配对连接，并可随时在设备列表撤销授权。若需跨公网连接，可在服务器或局域网主机运行 `pnpm start:relay` 启动独立[中转服务](apps/relay/)（默认监听 `0.0.0.0:8799`，数据目录 `~/.yuki-relay`，可选 `--join-secret`），再在主机启动参数传入 `--relay <url>` 或在「设置 → 手机远程连接」填写中转地址。
- **SSH 端口转发（推荐跨电脑访问网页端）**：在浏览器所在的电脑运行下面命令，把 `user@host` 换成运行 Yuki 主机的地址，再打开 <http://127.0.0.1:8788>：

  ```sh
  ssh -N -L 127.0.0.1:8788:127.0.0.1:8788 user@host
  ```

- **局域网直接监听**：在可信网络可用 `pnpm start --host 0.0.0.0` 监听全部 IPv4 网卡。主机自动启用令牌门禁，浏览器首次打开终端打印的带令牌链接后通过 HttpOnly Cookie 访问，脚本请求使用 `Authorization: Bearer <令牌>`，健康检查 `/up` 无需令牌。

## 安全须知

- 默认仅监听回环地址 `127.0.0.1`，无令牌要求。在共享机器上可用 `--token-file <文件>` 强制启用验证。自动生成的令牌默认保存在数据目录的 `access-token`（权限 `0600`）。持有令牌即可派发任务、查看 SSH 配置或添加带命令的 MCP 与代理，切勿泄露令牌、带令牌链接或含令牌日志。
- 令牌不加密 HTTP 流量，主机本身也不发送 CSP。跨不可信网络请使用加密中转、SSH 隧道，或配置 TLS 与 CSP 的反向代理。主机校验 WebSocket 来源，反向代理改写来源时只用 `--allow-origin` 放行可信页面来源。
- 主机默认在 `~/.yuki/` 保存明文 SQLite 数据库 `yuki.sqlite`、产物、附件与 SSH 状态，本机任务工作树默认在 `~/.yuki/worktrees/`。请妥善保护数据目录、备份与远端账号。执行 `pnpm start --help` 查看全部启动参数（包括 `--port`、`--host`、`--data-dir`、`--worktrees-dir`、`--web-dir`、`--checkout`、`--relay` 等，路径建议使用绝对路径）。

## 更新与迁移

「设置 → 更新」作用于**当前连接的主机**，操作前先核对主机地址并保存编辑中的工作。通过 `pnpm start` 监督进程启动的主机支持页面内「更新并重启主机」，前提是检出位于有上游分支的干净工作区、无未推送提交且 Git 可非交互拉取。用 `pnpm dev` 或 `pnpm --filter @yuki/host serve` 启动时不支持页面更新。若主机读不出数据目录里的 `upgrade-status.json`，页面会提示暂时无法更新，确认没有更新在进行后删掉该文件再重新检查。

更新时主机等待本机工作结束，快进到上游，按锁文件安装依赖并重建网页与远端程序（指定了 `--web-dir` 时需自行重建网页）。监督进程会先备份数据库再重启验证，失败时自动尝试回滚；交接给监督进程后无法取消。更新后可核对「上次更新」与运行提交，必要时在已登录浏览器查看 `/version` 与 `/upgrade/status`。

从旧版 Setsuna 迁移时先停机，按说明[备份数据库及 WAL 文件](docs/project-leader.md#21-老库怎么变成新样子)，用 `node scripts/migrate-to-yuki.mjs --dry-run` 预览，确认无误后去掉 `--dry-run` 执行。脚本不会合并同名目录，全新安装无需迁移。

## 客户端与已知限制

- **网页端**：由主机直接托管，桌面和手机浏览器均可打开。主机按单用户设计。普通聊天和任务可携带附件，单条最多 10 个、每个上限 20 MiB；支持图片的运行方式每轮最多接收前 4 张受支持的图片；SSH 任务会将附件同步到远端。
- **macOS 桌面端**：遵循独立的[打包、签名和更新流程](docs/mac-updates.md)。正式包 `Yuki-<版本>-universal.zip` 内置 Node 24.22.3 和 Yuki 主机，首次打开即自动复用或拉起本机 `127.0.0.1:8788` 服务。仅更新主机不会替换应用本身；带更新源的发行版可选「更新应用和主机」（要求目标提交与主机上游或当前运行提交一致），普通构建默认不带更新源。
- **Android 端**：由 [Android 发布工作流](.github/workflows/android-release.yml)与 [scripts/android-release.mjs](scripts/android-release.mjs) 在推送 `vX.Y.Z` 标签时构建自签名 `Yuki-<版本>-android.apk` 并附到 GitHub Release。Android 包仅含客户端（不内置 Node 与主机），安装后扫码或填写地址连接已有主机；目前尚未完成真机全量安装回归，手机和平板原生端暂不支持保存消息附件。
- **其他原生平台**：iOS、Windows 和 Linux 共用 [nsh 客户端](apps/client/)，仓库保留了对应平台配置，但本文未验证这些平台的原生打包与安装。Windows 主机不支持保持 SSH 主连接。客户端可见的功能与设置项以所连主机声明的能力为准。

## 开发与检查

仓库采用 pnpm workspace，主要目录划分如下：

- `apps/`：`client`（nsh 多端客户端）、`host`（主机服务与监督进程）、`remote`（SSH 远端守护进程）、`relay`（零信任 WebSocket 中转服务）。
- `packages/`：`runtimes`、`reposcan`、`places`、`browser-engine`、`client-contracts`、`client-wire-proto`、`relay-contract`。

主机在同一端口提供网页与 `/ws`。本地开发时在仓库根目录开两个终端分别启动后端与客户端，然后打开 <http://127.0.0.1:3000/?host=http://127.0.0.1:8788>：

```sh
pnpm dev --allow-origin http://127.0.0.1:3000
pnpm dev:client
```

macOS 上可用 `pnpm --filter @yuki/client dev:native` 启动原生开发端，通过 `YUKI_HOST_ORIGIN` 指定连接的主机。正式 Mac 包由 [scripts/mac-release.mjs](scripts/mac-release.mjs) 构建。更多开发约定见[开发说明](docs/development.md)和[子系统设计参考](docs/subsystems/README.md)。

`pnpm run check` 依次运行全部类型检查、`pnpm format:check`、`pnpm lint:client`、`pnpm test` 与 `pnpm test:client`；`pnpm lint`（oxlint）与状态机检查（`pnpm tla` / `pnpm tla:ts`）单独运行。真实 SSH 与内核挂载测试需要独立实验环境。

## 许可与致谢

Yuki 使用 [Apache-2.0](LICENSE) 许可，第三方代码与资源保留各自的许可。

- Yuki borrows code from [eta](https://github.com/0xfe-project/eta) ([MIT](scripts/vendor/eta-LICENSE)), [Orca](https://github.com/stablyai/orca) ([MIT](scripts/vendor/orca-LICENSE)) and [Paseo](https://github.com/getpaseo/paseo) ([Apache-2.0](packages/client-contracts/src/places/LICENSE)).
- 感谢 [oar](https://github.com/botiverse/oar) 提供会话运行支持、[nsh](https://github.com/longbridge/nsh) 提供多端客户端框架，以及 [Multica](https://github.com/multica-ai/multica) 和 [Magpie](https://github.com/yetone/magpie) 提供设计灵感。
- [Tone UI](https://github.com/realchendahuang/tonenote)（© 2026 ToneNote Contributors）、[角色模板](https://github.com/unicodef1wn/grokbot-field-notes)（© 2026 unicodef1wn）和[价格数据](https://models.dev)（© 2025 models.dev）适用相同的 [MIT 许可条款](scripts/vendor/eta-LICENSE#L5-L21)。
- 内嵌字体 Inter、Instrument Sans 与 IBM Plex Mono 使用 SIL OFL 1.1。运行方式图标来自 Orca，商标归各自所有者所有。
