# Yuki

用 Yuki 管理本机和 SSH 主机上的编码任务。在首页和全局 Leader 拆分需求，让 Worker 在各自的项目里改代码、跑测试。打开任务就能查看执行记录、审阅差异，或把批注发回给 Worker。

[下载安装包](https://github.com/zzy7517/Yuki/releases) · [快速开始](#快速开始) · [手机配对](#手机扫码配对) · [SSH 远端执行](#在-ssh-主机上执行) · [开发与检查](#开发与检查)

![Yuki 桌面端主界面：左侧是任务和子智能体，中央是 Leader 对话，右侧是任务队列，底部显示订阅用量](docs/images/yuki-desktop.png)

## 快速开始

**只在可信的账号和仓库里运行。** Worker 默认以执行账号的权限运行命令，通常不会逐条征求同意。隔离工作区只能分开文件改动，进程仍可能访问其他目录、凭据和网络。模型调用可能产生费用。

先在本机准备 Git，安装并登录 Claude Code、Codex 或 Antigravity 中的一个。用启动 Yuki 的账号运行对应的 `claude --version`、`codex --version` 或 `agy --version`，确认能找到命令。

| 使用方式     | 如何启动                                                                                                |
| ------------ | ------------------------------------------------------------------------------------------------------- |
| macOS 桌面端 | 解压 macOS 通用 ZIP，打开 `Yuki.app`。应用内置 Node.js 和 Yuki 主机（Host），会自动连接或启动本机服务。 |
| 网页端       | 按下方步骤[从源码启动](#从源码启动)，用浏览器打开主机地址。                                             |
| Android 端   | 安装 `Yuki-<版本>-android.apk`。在电脑上启动主机后，用手机客户端[扫码配对](#手机扫码配对)。             |

### 从源码启动

准备 Node.js 24、pnpm 12.21.0、`curl` 和 `tar`。首次安装和构建需要联网。已有源码可从仓库根目录运行最后三条命令。

```sh
git clone https://github.com/zzy7517/Yuki.git
cd Yuki
pnpm install --frozen-lockfile
pnpm build:web
pnpm start
```

打开 <http://127.0.0.1:8788>。保持终端运行，按 Ctrl+C 停止主机。遇到问题可查阅[启动和构建排错](#启动和构建排错)。

### 手机扫码配对

1. 让手机和电脑连上同一 Wi-Fi。电脑端打开「设置 → 手机远程连接」，点击「开启并生成二维码」，启动本机加密中转。
2. 用 Yuki 手机端扫码，或复制配对链接并在手机端粘贴。要撤销授权，在电脑端的「已配对设备」里移除该设备。

跨网络连接可[自建中转服务](#手机跨网络连接)。

### 完成第一个任务

1. 在首页按引导选择本机和已登录的 Leader 运行方式。找不到 CLI 时，到「设置 → 运行方式」检查探测结果。
2. 在「项目」中点「添加项目」，通过「浏览目录」选一个已有提交的测试 Git 仓库。也可以从 URL 克隆，或选「新建项目」。新建时 Yuki 会执行 `git init` 并创建空提交，需先配置 Git 作者姓名和邮箱。
3. 回到首页，把下面的项目名换成刚添加的项目，发给全局 Leader。

   > 请在「我的项目」里派一个 Worker 新建 hello-yuki.txt，写入 Hello Yuki，读回核对后用 finish_task 汇报。不要提交、推送或合并。

4. 核对任务草稿中的执行者、目标目录和要求，选「立即执行」并确认。任务进入「待办」，等依赖满足、机器在线后开工。选「积压」可以留到以后再做。
5. 在侧栏打开任务，查看执行记录和汇报。遇到提问，在任务或「收件箱」里回复。任务进入「待验收」后，到右侧[工作区](docs/workspace/README.md)检查文件和差异。可以按行批注，也可以直接发消息要求修改。核对无误后把任务改为「已完成」。

示例文件留在任务工作区里。**完成任务不会自动合并代码。** 想保留改动，先在任务目录提交并按自己的流程合入。试验结束后，可在「设置 → 工作区」检查和清理工作树，删除前确认没有要保留的文件。

### 启动和构建排错

- [package.json](package.json) 要求 Node.js ≥ 24，pnpm 安装时按 `devEngines.runtime` 准备 24.22.3。用 `pnpm exec node -v` 核对版本，这个配置不会替你安装 pnpm。
- [构建脚本](scripts/nsh.mjs)在 Linux x64 和 macOS x64、arm64 自动下载并校验 nsh 0.10.1，优先复用共享缓存（可通过 `YUKI_NSH_CACHE_DIR` 指定），兼容旧的 `.tools/` 目录。其他平台可用 `NSH` 环境变量指定可运行的 nsh 路径。
- Linux 预编译 nsh 需要 glibc 2.35，系统版本较低时脚本会自动尝试 Docker。如果首次构建安装 web 组件报只读错误，请检查仓库外的工具缓存是否被只读挂载。可在仓库根目录运行 `export YUKI_NSH_CACHE_DIR="$PWD/node_modules/.yuki-nsh"` 后重跑 `pnpm build:web`，并在同一环境启动主机。
- 如果 Docker 无法挂载仅当前用户可访问的 FUSE 工作区，可在普通目录中构建，或用 `NSH` 指定与系统 glibc 兼容的可执行文件。
- 网页产物输出到 `apps/client/dist/Yuki/`。主机已启动但打不开网页时，先核对构建结果和终端打印的地址。端口被占用可用 `pnpm start --port 0` 让系统分配。

## Leader 和 Worker

所有项目共用一个全局 Leader。在「设置 → Leader」配置默认运行方式和全局指令。派工时选择执行者、模型和思考档，或选用「设置 → 自定义智能体」中保存的配置。也可以在项目看板点「新建任务」，直接指定 Worker。

| 角色              | 运行方式与限制                                                                                                                                                                                    |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 全局 Leader       | 支持 Claude Code、Codex 和 Antigravity。Leader 只接入 Yuki 自带的 `yuki` MCP 服务。Claude Code 通过启动参数限制工具，Codex 使用只读沙箱。Antigravity 缺少已验证的原生工具禁用机制，不能保证只读。 |
| Worker 与普通聊天 | 还可选 Cursor、Mistral Vibe（需要 `vibe-acp`）、OpenCode、Pi 和自定义 `acp.*` 等。可用项取决于执行机器。SSH 远端程序不含 Pi。Worker 所用的运行方式还需支持 Yuki 任务工具。                        |

每个任务有独立的 Worker 会话。更换全局 Leader 不会改变已有任务。Worker 可以跨项目、跨主机派子任务，给其他 Worker 留言，向父任务或全局 Leader 汇报进度。默认先生成草稿。开启「设置 → 任务 → 直接创建任务」后可以跳过确认。

- **查看进度** 侧栏「经典」视图按项目分组，「任务」视图跨项目展示父子任务。展开任务可查看下一级的原生子智能体。首页右栏按「待我处理」「运行中」「队列与挂起」分组。
- **处理提问和汇报** Worker 用 `ask_user` 提问时，任务暂停，收到回答后继续。用 `finish_task` 汇报后，任务进入「待验收」或「已阻塞」。普通回复留在任务时间线中。详见[任务汇报](docs/task-reports.md)。
- **单独讨论** 从侧栏顶端打开「自由聊天」，点「＋」新建聊天。可以选择项目，也可以在任务工作区另开聊天。每个聊天有独立上下文，发送首条消息后才会保存。详见[聊天与协作](docs/project-leader.md)。

## 工作目录与任务隔离

一个项目可以关联[同一台机器上的多个目录](docs/project-directories.md)。项目聊天直接使用原目录。新建任务时，主机根据所选目录决定在哪里写文件，不能手动切换。

- **全部是 Git 仓库**时，每个目录各建一个隔离工作区。任务分支通常叫 `yuki/task-<编号>`。原目录未提交的改动和被忽略的 `.env` 不会随检出带入。
- **只要有一个非 Git 目录**，整项任务就在原目录执行，包括同时选中的 Git 仓库。修改会直接写入原文件。

首次创建隔离工作区时，Yuki 默认先拉取项目默认分支的远端更新。离线时若有缓存的远端跟踪引用，可以从该引用开始。派工时也可指定分支、提交或上游任务作为起点。在非 Windows 机器上，Yuki 会按支持的锁文件复用依赖缓存或尝试安装依赖。安装失败不阻止任务启动。

Linux 执行机满足条件时使用 LayerFS，否则使用 Git worktree。macOS 默认使用 Git worktree。在「设置 → Beta」可按机器管理 [LayerFS](docs/layerfs-install.md) 和 [Rust 构建加速](docs/rust-acceleration.md)。停用 LayerFS 只影响新任务，已有任务仍用原引擎恢复和清理。

**LayerFS 快照会保留任务中新写入的忽略文件，请勿在任务目录写入凭据。** LayerFS 使用独立的 Git 对象库和引用，提交不会自动写回项目仓库。卸载后快照可能仍保留，不要手动递归删除挂载目录。自动清理会保留未提交改动和未合入的分支，详见[任务调度与清理](docs/subsystems/tasks.md)。

## 审阅改动与保存产物

在聊天或任务右侧的[工作区](docs/workspace/README.md)浏览文件、比较分支、查看关联 PR，或在差异中选行批注。顶栏「＋」可以打开本机或 SSH 终端。

| 操作                                                  | 用法                                                                                                                      |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| 在浏览器里验证                                        | Worker 和普通聊天可通过 `yuki-browser` 操作内嵌浏览器。打开浏览器标签页可查看页面，切换本机或在线 SSH 机器。              |
| 保存[产物（Artifacts）](docs/subsystems/artifacts.md) | 在侧栏「产物」中查看文档、图表、HTML 页面和文件，比较版本或添加批注。SSH 任务发布产物时会传回主机，清理工作树后仍可查看。 |
| 在聊天里交互                                          | Generative UI 插件用 `show_widget` 在消息中展示交互图表和组件。需要留存时，可将组件保存为产物。                           |

在「设置 → 插件」启用[只读审查插件](docs/adr/0011-host-plugin-platform-and-review-suite.md)后，可用 `/review` 独立审查任务改动、用 `/explain` 解读差异或选中的代码、用 `/triage` 找出可能重复或已被覆盖的任务。

## 在 SSH 主机上执行

1. 在远端账号下准备 Git 和已登录的编码 CLI。Yuki 优先使用远端已有的 Node.js 24 或更高版本。如果缺少 Node.js，只有安装了 `tar` 且 glibc ≥ 2.28 的 Linux x64 或 arm64 机器支持[自动部署 Node.js](apps/host/src/ssh/node-runtime.ts)。
2. 在「设置 → 机器」添加 SSH 主机，或从 `~/.ssh/config` 导入。测试连接后点「连接」。Yuki 通过系统 `ssh` 把[远端守护进程](apps/remote/)部署到 `~/.yuki-remote/`。
3. 在机器详情确认远端程序就绪。添加项目时选择这台机器和远端目录。Worker 在远端运行，工作树默认放在 `~/.yuki-remote/worktrees/`。机器离线时，新任务排队等待重连。

**断开连接不会停止远端任务。** 要终止任务，请在任务页停止，或在机器详情结束对应会话。网络中断后主机会尝试自动重连，从远端日志恢复输出。手动断开的连接需重新打开。详见 [SSH 连接与恢复](docs/subsystems/ssh-hosts.md)。

Yuki 调用系统 SSH 时默认接受首次见到的主机密钥，写入数据目录的 `ssh/known_hosts`，同时读取用户原有的已知主机记录。注意自己配置的 `StrictHostKeyChecking`，密钥变化时先核实指纹。密码或密钥口令按需在页面询问，不落盘保存。远端进程会重新探测登录 shell 导出的密钥和代理变量。只导入可信配置，`ProxyCommand` 和 `Match exec` 可在主机本地执行命令。

## 工具、记忆和用量

### 记忆

「设置 → 记忆」里的[长期记忆和历史日志索引](docs/subsystems/memory.md)默认都关闭，可以单独使用，也可以同时开启。

- **长期记忆**从用户消息中整理个人偏好和项目决定。选择 Mastra 时，结果保存在主机的 `leader-memory.db`，整理会调用所选的 Claude Code 或 Codex，可能消耗模型额度。选择 EverOS Cloud 时，符合条件的用户消息和检索内容会发送到云端。
- **历史日志索引**用于查找过去的消息、工具调用和任务活动。`yuki.memory-log` 插件把索引保存在主机的 `memory-log.db`，无需额外模型或 API 密钥。Worker 只能检索所在项目的记录。

### 工具与定时任务

在「设置 → MCP 服务器」或「设置 → 技能」选择本机或在线 SSH 机器，管理该机器上的配置。会话启动时读取 MCP 清单，导入配置不会改写 CLI 原文件。技能会链接或复制到对应运行方式读取的目录。Yuki 也支持[外部私聊渠道](docs/channels/README.md)。

在侧栏「定时任务」中选择项目，填写五字段 Cron 表达式和 IANA 时区。每次运行都会开启独立会话，结果送到「收件箱」。同步到 SSH 机器的[定时任务](docs/subsystems/schedules.md)由远端守护进程触发，本机休眠或断连期间仍可运行。

### 订阅用量和费用

底栏显示本机和在线 SSH 机器上可读取的订阅配额与重置时间，支持 Antigravity、Cursor、Codex、Claude Code 和 Mistral Vibe。

在「设置 → 用量」查看各模型的 Token 用量和费用，刷新 models.dev 价格或设置自定义单价。费用优先采用供应商返回的金额。只有部分用量能计价时，金额后会显示 `+`。

## 从其他设备访问

### 手机跨网络连接

在服务器运行 `pnpm start:relay` 启动[中转服务](apps/relay/)，默认监听 `0.0.0.0:8799`，数据目录为 `~/.yuki-relay`。在电脑端「设置 → 手机远程连接」填写中转地址，或用 `pnpm start --relay <url>` 启动主机。连接成功后点「生成配对二维码」，用手机扫码。

如果中转服务设置了 `--join-secret`，主机启动时需用 `--relay-join-secret` 提供相同的密钥。

### 在另一台电脑打开网页

在浏览器所在的电脑运行下面的命令，把 `user@host` 换成运行 Yuki 主机的 SSH 账号和地址。保持连接，打开 <http://127.0.0.1:8788>。

```sh
ssh -N -L 127.0.0.1:8788:127.0.0.1:8788 user@host
```

在可信局域网中也可以用 `pnpm start --host 0.0.0.0` 监听全部 IPv4 网卡。主机会自动启用令牌验证。首次访问请打开终端打印的带令牌链接，之后浏览器通过 HttpOnly Cookie 访问。脚本请求使用 `Authorization: Bearer <令牌>`，健康检查 `/up` 无需令牌。

## 安全须知

- 默认仅监听回环地址 `127.0.0.1`，无令牌要求。在共享机器上可用 `--token-file <文件>` 强制启用验证。自动生成的令牌默认保存在数据目录的 `access-token`（权限 `0600`）。持有令牌即可派发任务、查看 SSH 配置或添加带命令的 MCP 与代理，切勿泄露令牌、带令牌链接或含令牌日志。
- 令牌不加密 HTTP 流量，主机本身也不发送 CSP。跨不可信网络请使用加密中转、SSH 隧道，或配置 TLS 与 CSP 的反向代理。主机校验 WebSocket 来源，反向代理改写来源时只用 `--allow-origin` 放行可信页面来源。
- 主机默认在 `~/.yuki/` 保存明文 SQLite 数据库 `yuki.sqlite`、产物、附件与 SSH 状态，本机任务工作树默认在 `~/.yuki/worktrees/`。请妥善保护数据目录、备份与远端账号。执行 `pnpm start --help` 查看全部启动参数（包括 `--port`、`--host`、`--data-dir`、`--worktrees-dir`、`--web-dir`、`--checkout`、`--relay` 等，路径建议使用绝对路径）。

## 更新

「设置 → 更新」作用于**当前连接的主机**，操作前先核对主机地址并保存编辑中的工作。通过 `pnpm start` 监督进程启动的主机支持页面内「更新并重启主机」，前提是检出位于有上游分支的干净工作区、无未推送提交且 Git 可非交互拉取。用 `pnpm dev` 或 `pnpm --filter @yuki/host serve` 启动时不支持页面更新。若主机读不出数据目录里的 `upgrade-status.json`，页面会提示暂时无法更新，确认没有更新在进行后删掉该文件再重新检查。

更新时主机等待本机工作结束，快进到上游，按锁文件安装依赖并重建网页与远端程序（指定了 `--web-dir` 时需自行重建网页）。监督进程会先备份数据库再重启验证，失败时自动尝试回滚。交接给监督进程后无法取消。更新后可核对「上次更新」与运行提交，必要时在已登录浏览器查看 `/version` 与 `/upgrade/status`。

### 从 Setsuna 迁移

先停机，按说明[备份数据库及 WAL 文件](docs/project-leader.md#21-老库怎么变成新样子)，用 `node scripts/migrate-to-yuki.mjs --dry-run` 预览，确认无误后去掉 `--dry-run` 执行。脚本不会合并同名目录，全新安装无需迁移。

## 客户端与已知限制

主机按单用户设计。客户端会根据[所连主机提供的能力](docs/subsystems/client-capabilities.md)显示功能和设置项。

- **网页端**由主机直接托管，桌面和手机浏览器都可以访问。聊天和任务单条最多携带 10 个附件，每个上限 20 MiB。支持图片的运行方式每轮最多接收前 4 张受支持的图片。SSH 任务会将附件同步到远端。
- **macOS 桌面端**内置 Node.js 24.22.3。文件名以 `-universal-adhoc.zip` 结尾的是临时签名试用包，未经 Apple 公证，可能被 macOS 拦截，升级需手动下载。仅更新主机不会替换应用。带更新源的正式包可选「更新应用和主机」，详见[打包、签名和更新流程](docs/mac-updates.md)。
- **Android 安装包** `Yuki-<版本>-android.apk` 只包含客户端。推送正式版本标签时，[发布工作流](.github/workflows/android-release.yml)调用[构建脚本](scripts/android-release.mjs)打包并上传到 GitHub Release。手机和平板原生端暂不支持保存消息附件。
- **iOS、Windows 和 Linux** 共用 [nsh 客户端](apps/client/)。仓库有对应的平台配置，本文未验证这些平台的原生打包与安装。Windows 主机不支持保持 SSH 主连接。

## 开发与检查

仓库使用 pnpm workspace。[apps/](apps/) 下的 `client` 是多端客户端，`host` 提供主机服务与监督进程，`remote` 在 SSH 机器上运行，`relay` 负责中转连接。[packages/](packages/) 包含运行时、仓库操作、浏览器引擎和通信协议等共享代码。

主机在同一端口提供网页与 `/ws`。本地开发时在仓库根目录开两个终端分别启动主机与客户端。

```sh
pnpm dev --allow-origin http://127.0.0.1:3000
pnpm dev:client
```

启动后打开 <http://127.0.0.1:3000/?host=http://127.0.0.1:8788>。macOS 上可用 `pnpm --filter @yuki/client dev:native` 启动原生开发端，通过 `YUKI_HOST_ORIGIN` 指定连接的主机。正式 Mac 包由 [scripts/mac-release.mjs](scripts/mac-release.mjs) 构建。更多开发约定见[开发说明](docs/development.md)和[子系统设计参考](docs/subsystems/README.md)。

`pnpm run check` 依次运行全部类型检查、`pnpm format:check`、`pnpm lint:client`、`pnpm test` 与 `pnpm test:client`。`pnpm lint`（oxlint）与状态机检查（`pnpm tla` / `pnpm tla:ts`）单独运行。真实 SSH 与内核挂载测试需要独立实验环境。

## 许可与致谢

Yuki 使用 [Apache-2.0](LICENSE) 许可，第三方代码与资源保留各自的许可。

- Yuki borrows code from [eta](https://github.com/0xfe-project/eta) ([MIT](scripts/vendor/eta-LICENSE)), [Orca](https://github.com/stablyai/orca) ([MIT](scripts/vendor/orca-LICENSE)) and [Paseo](https://github.com/getpaseo/paseo) ([Apache-2.0](packages/client-contracts/src/places/LICENSE)).
- 感谢 [oar](https://github.com/botiverse/oar) 提供会话运行支持、[nsh](https://github.com/longbridge/nsh) 提供多端客户端框架，以及 [Multica](https://github.com/multica-ai/multica) 和 [Magpie](https://github.com/yetone/magpie) 提供设计灵感。
- [Tone UI](https://github.com/realchendahuang/tonenote)（© 2026 ToneNote Contributors）、[角色模板](https://github.com/unicodef1wn/grokbot-field-notes)（© 2026 unicodef1wn）和[价格数据](https://models.dev)（© 2025 models.dev）适用相同的 [MIT 许可条款](scripts/vendor/eta-LICENSE#L5-L21)。
- 内嵌字体 Inter、Instrument Sans 与 IBM Plex Mono 使用 SIL OFL 1.1。运行方式图标来自 Orca，商标归各自所有者所有。
