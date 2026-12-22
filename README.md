# Yuki

Yuki 让你在一个界面里管理本机和 SSH 主机上的编码任务。你和 Leader 讨论项目、拆分工作，Worker 在项目所在的机器上调用编码 CLI、改文件、跑测试。你可以随时打开任务看进度、补充要求、审阅差异。

**只在可信的账号和仓库里运行。** Leader 可以只读检查仓库和派工。Worker 默认能以执行账号的权限直接运行命令，通常不会逐条征求同意。独立工作树隔离文件改动，不能限制进程访问其他目录、凭据或网络。模型调用可能产生费用。

## 快速开始

先在一台机器上跑通网页端。准备 Git、Node.js 24 和 pnpm 12.21.0，自动下载构建工具还需 `curl` 和 `tar`。用启动 Yuki 的账号安装并登录 **Claude Code** 或 **Codex**，在终端确认 `claude --version` 或 `codex --version` 能运行。目前只有这两种运行方式支持 Leader 的工具限制。

已有源码就从仓库根目录执行最后三条命令。首次安装和构建通常需要联网，克隆需要仓库读取权限。

```sh
git clone https://github.com/zzy7517/Yuki.git
cd Yuki
pnpm install --frozen-lockfile
pnpm build:web
pnpm start
```

打开 <http://127.0.0.1:8788>，保持终端运行。用 Ctrl+C 停止主机。浏览器在另一台电脑上时，见[从其他设备访问](#从其他设备访问)。

### 完成第一个任务

1. **配置首页 Leader。** 在「配置 Leader」下点「选择运行配置」，选本机和已登录的运行方式，按需选模型和思考档，点「应用配置」。没找到 CLI 时，到「设置 → 运行方式」核对机器和探测结果，检查启动主机的环境能否找到它。
2. **添加项目。** 在「项目」里点「添加项目」，选「浏览目录」，选一个有提交的测试用 Git 仓库。也可以「从 URL 克隆」或「新建项目」。新建会执行 `git init` 并做一次空提交，需要先配置 Git 作者姓名和邮箱。
3. **在项目里派工。** 在桌面侧栏点项目名，发送下面这段话。项目默认跟随首页 Leader，首次发消息才创建项目主聊天。

   > 请派一个 Worker 在独立工作树里新建 hello-yuki.txt，写入 Hello Yuki，读回核对后用 finish_task 汇报。不要提交、推送或合并。

4. **确认草稿。** 检查执行者、目录和要求，工作区选「独立 Git 工作树」，状态选「立即执行」。确认后任务进入「待办」，满足依赖和机器连接条件后开始。选「积压」会留到以后再做。也可以从项目看板点「新建任务」，直接选执行者并创建。
5. **验收。** 打开任务卡片，在任务聊天里看执行记录和汇报，在[工作区](docs/workspace/README.md)查看文件和差异。需要修改就继续发消息，也可以在差异里按行批注。遇到提问，在任务或「收件箱」回答。看到「待验收」后核对结果，再把任务改成「已完成」。

示例文件留在任务目录里。**完成任务不会自动合并代码。** 想保留修改，先在任务目录提交并按自己的流程合入。试验结束后，可在「设置 → 工作区」检查和清理工作树，删除前确认没有要保留的文件。

### 启动和构建排错

- [package.json](package.json) 要求 Node.js ≥ 24，pnpm 安装时按 `devEngines.runtime` 准备 24.22.3。用 `pnpm exec node -v` 核对项目版本。这个设置不会替你安装 pnpm。
- [构建脚本](scripts/nsh.mjs)在 Linux x64 和 macOS x64、arm64 下载并校验 nsh 0.10.1，优先使用共享缓存（可设 `YUKI_NSH_CACHE_DIR`），兼容旧的 `.tools/`。其他平台可用 `NSH` 指定可运行的 nsh 路径。
- Linux 的预编译 nsh 需要 glibc 2.35。无法直接运行时脚本会尝试 Docker。若首次构建安装 web 组件时报只读错误，仓库外的工具缓存可能被只读挂载。安装依赖后，在仓库根目录运行 `export YUKI_NSH_CACHE_DIR="$PWD/node_modules/.yuki-nsh"`，再运行 `pnpm build:web`。在同一环境启动主机，便于以后更新。
- 网页输出到 `apps/client/dist/Yuki/`。主机已启动但网页打不开时，先核对构建结果和终端打印的地址。端口被占用可用 `pnpm start --port 0` 让系统分配。

## Leader 和 Worker

首页 Leader 有独立对话，可以跨项目查进度、协调工作。点项目名进入该项目的对话。展开项目能看到在办任务和历史对话。桌面右侧的「项目任务」也包括直接从看板创建的任务。与项目无关的问题，可以用「新建自由聊天」单独讨论。

- **默认配置**在「设置 → Leader」管理，也可以从输入框切换。自定义提示词用于首页和项目 Leader。任务有自己的要求，派工时把目标、限制和验收条件写清楚。
- **项目配置**可以在项目聊天或项目设置中单独指定。即使选了和首页一样的配置，点「应用配置」也会固定下来。选「跟随 Leader」恢复继承。切换保留主聊天记录，正在回复时先等它结束。
- **任务配置**默认沿用项目配置。派工时可指定其他运行方式、模型、思考档及已安装的技能。项目和任务的配置选择限定在项目所在机器。首页可以跨机器协调，派发到另一台机器时要指定那里的运行方式，或先为项目设置目标机器上可用的配置。
- **每个任务有独立的 Worker 会话**，同一配置可并行复用。换首页或项目配置不会改变已有任务。在任务聊天切换配置，下一轮沿用原任务、记录和工作目录。执行者可以派子任务。默认先出草稿，开启「设置 → 任务 → 直接创建任务」后可跳过确认并按状态开工。
- **汇报和回复不同。** Worker 用 `finish_task` 提交汇报，默认进入「待验收」，也可报「已阻塞」。普通回复留在任务里。项目 Leader 按需查阅汇报，不会自动被唤醒。用 `ask_user` 提问会暂停任务，回答后继续。详见[项目任务进度与汇报](docs/task-reports.md)。

[项目 Leader](docs/project-leader.md)记录了权限和交接规则。

**旧主机兼容**取决于主机公布的能力。没有 `agents.resolveRuntime` 等新接口时，客户端可能仍显示建智能体、为项目选人和按人单聊的入口。旧群聊、分叉和具名执行者的记录可以保留。新项目按上面的配置流程使用，无需预先创建一组智能体。

## 工作目录与任务隔离

一个项目可关联[同一台机器上的多个目录](docs/project-directories.md)。浏览父目录还能扫描并分别导入其中的仓库。项目聊天使用项目当前目录，多目录时统一工作空间里的链接指向原目录。通过链接写入会改动原文件。归档项目会保留文件、任务和聊天。

任务按自己的目录列表执行，从第一个目录启动。**创建前看清工作区选择**，尤其是普通目录和 Git 仓库混用时。

- 从看板新建顶层任务且未指定模式时，如果所选目录都是 Git 仓库，默认隔离。发现普通目录时整项任务默认在原目录执行。Leader 的任务草稿默认请求独立工作树，普通目录请改选「项目目录」。选择「项目目录」会直接修改原文件。
- 隔离模式为每个目录准备独立检出。通常从项目当前提交开分支 `yuki/task-<编号>`，重名时加项目标识。派工时也可指定分支、提交或另一项任务作为起点。原目录未提交的改动和被忽略的 `.env` 不会随检出带入。在非 Windows 机器上，Yuki 会根据支持的锁文件复用依赖缓存或尝试运行安装命令。安装失败不会阻止任务启动，缺的依赖仍需在任务目录补装。
- 没有 LayerFS 时用 Git worktree。未配置时，Linux 会探测可用的 LayerFS、文件系统和 FUSE 条件，满足条件时会自动使用 LayerFS，否则用 Git。macOS 默认用 Git。可在「设置 → 机器」的机器详情检查、启用或停用 LayerFS。安装需要另备匹配的包或在执行机装好工具，见[安装与停用](docs/layerfs-install.md)。
- 停用只影响这台机器上的新隔离任务。已有 LayerFS 任务必须用原引擎恢复，恢复失败会保留现场。它有独立的 Git 对象库和引用，提交不会自动出现在项目仓库。**快照包含任务中新写入的忽略文件，切勿写入凭据。** 卸载后可能仍保留快照，勿手动递归删除挂载目录。
- 完成、取消或归档会停止运行。自动清理默认检查已结束的任务和改动已合入且安静一天的工作树，保留未提交的改动和分支。部分可再生目录里的忽略文件可能被清除。详见[任务调度、恢复与清理](docs/subsystems/tasks.md)和[可选的 Rust 构建加速](docs/rust-acceleration.md)。

## 在 SSH 主机上执行

1. 在「设置 → 机器」手动添加 SSH 主机，或从 `~/.ssh/config` 导入。测试连接后点「连接」，在详情里查看远端程序状态。即使能浏览目录，也要等远端程序就绪才能执行任务。
2. 在远端账号下准备 Git 和已登录的编码 CLI。Yuki 通过系统 `ssh` 把[远端程序](apps/remote/)部署到 `~/.yuki-remote/`，用 Unix socket 通信。优先使用远端 Node.js 24 以上。缺少时仅为有 tar 且 glibc ≥ 2.28 的 Linux x64、arm64 下载、校验并传送[固定版本的 Node.js](apps/host/src/ssh/node-runtime.ts)。
3. 添加项目时选那台机器，浏览远端目录。Worker、文件操作和工作树都在远端，默认工作树目录为 `~/.yuki-remote/worktrees/`。机器离线时新运行排队，不会改到本机执行。

**断开连接不会停止远端任务。** 要停任务请在任务里停止，或在机器详情结束对应会话。网络意外中断时，主机会尝试重连并接收后续记录。主机重启时会恢复此前保持的连接，手动断开的连接需重新打开。失联期间调用主机工具可能失败。参见 [SSH 连接与恢复](docs/subsystems/ssh-hosts.md)。

Yuki 调用系统 SSH 时默认接受首次见到的主机密钥，写入数据目录的 `ssh/known_hosts`，同时读取用户的已知主机记录。注意自己配置的 `StrictHostKeyChecking`。密钥变化时先核实指纹。密码或密钥口令按需询问，Yuki 不保存答案。远端进程可继承登录 shell 导出的密钥和代理变量。只导入可信配置，`ProxyCommand` 和 `Match exec` 可在主机本地执行命令。

## 工具、记忆和用量

- 在「设置 → MCP 服务器」或「设置 → 技能」先选本机或在线 SSH 主机，再为运行方式启用。各机器独立管理。MCP 清单在会话启动时读取，导入配置不会改写 CLI 原文件。技能会链接或复制到运行方式读取的目录，同机使用该目录的会话都可能读到。任务中点名技能不会自动安装或授权。
- 首页和项目 Leader 只接入主机提供的 `yuki` 工具，可查文件、差异和任务，不能直接用 Shell 或编辑工具。限制无法落实时会拒绝启动。Worker 可用的工具取决于运行方式，不能接入任务 MCP 工具的运行方式无法执行任务。SSH 远端构建不提供 Pi。Mistral Vibe 需要 `vibe-acp`。
- [长期记忆](docs/subsystems/memory.md)默认关闭。开启前检查服务和数据范围，用户文字可能交给所选服务处理。另有[外部私聊渠道](docs/channels/README.md)。
- 「设置 → 用量」可看模型用量、刷新 models.dev 价格或设置自定义单价。自带离线价格快照，供应商实报优先，部分有价时金额带 `+`。历史估算会随价格变化。

## 从其他设备访问

推荐通过 SSH 转发。在浏览器所在的电脑上运行下列命令，把 `user@host` 换成运行 Yuki 主机的登录地址，再打开 <http://127.0.0.1:8788>。

```sh
ssh -N -L 127.0.0.1:8788:127.0.0.1:8788 user@host
```

也可在可信网络用 `pnpm start --host 0.0.0.0` 监听所有 IPv4 网卡。主机启用令牌门禁，浏览器首次打开终端打印的带令牌链接后用 HttpOnly Cookie 访问。脚本用 `Authorization: Bearer <令牌>`。健康检查 `/up` 无需令牌。

## 安全须知

- 默认仅监听回环地址，无令牌要求。共享机器上可用 `--token-file <文件>` 强制验证。自动生成的令牌默认在数据目录的 `access-token`，权限为 0600。持有者可派发任务、查看 SSH 配置和添加带命令的代理。不要分享令牌、链接或含令牌的日志。
- 令牌不能加密 HTTP 流量。主机本身不发送 CSP。跨不可信网络请用隧道或配置 TLS 和 CSP 的反向代理。主机会校验 WebSocket 来源，代理改变来源时仅用 `--allow-origin` 放行可信的页面来源。
- 主机默认在 `~/.yuki/` 保存明文 SQLite 数据库 `yuki.sqlite`、附件和 SSH 状态。本机任务工作树默认放在 `~/.yuki/worktrees/`。保护好数据目录、备份和远端账号。用 `pnpm start --help` 查看参数，包括 `--data-dir`、`--worktrees-dir`、`--web-dir` 和 `--checkout`。建议使用绝对路径。

## 更新

「设置 → 更新」作用于**当前连接的主机**。先核对地址并保存工作。通过 `pnpm start` 启动的监督进程支持「更新并重启主机」。检出需在有上游的分支上，工作区干净、没有未推送的提交，Git 能非交互拉取。用 `pnpm dev` 或 `pnpm --filter @yuki/host serve` 启动时不能在页面更新。主机读不出更新状态文件（数据目录里的 `upgrade-status.json`）时，页面写明暂时不能更新；确认没有更新在进行后，删掉这个文件再检查一次。

主机等待本机工作结束，快进到上游，按锁文件安装依赖并重建网页和远端程序。指定了 `--web-dir` 时需自行重建网页。监督进程备份数据库、重启并验证，失败时尝试回滚。交接给监督进程后不能取消。检查「上次更新」及运行提交，必要时在已登录的浏览器查看 `/version` 和 `/upgrade/status`。磁盘检出可能先于运行进程更新。

从旧版 Setsuna 迁移时先停机，[备份数据库及 WAL 文件](docs/project-leader.md#21-老库怎么变成新样子)。用 `node scripts/migrate-to-yuki.mjs --dry-run` 预览，确认后去掉 `--dry-run` 执行。脚本不会合并同名目录。新安装无需迁移。

## 客户端与已知限制

- **网页**由主机直接提供，电脑和手机浏览器都可打开。主机按单用户设计。普通聊天和任务可带附件，单条最多 10 个、每个 20 MiB。支持图片的运行方式每轮最多接收前 4 张受支持的图片。SSH 任务会将附件传到远端。
- **macOS** 有独立[打包、签名和更新流程](docs/mac-updates.md)。若维护者已发布，从指定下载仓库的 Releases 获取 `Yuki-<版本>-universal.zip`。正式包带着 Node 24 和 Yuki 主机，打开应用即可在本机运行。仅更新主机不会替换应用。带更新源的发行版可选「更新应用和主机」，目标提交须与主机上游最新提交或正在运行的提交一致。普通构建默认没有更新源。
- **Android** 由 [Android 发布工作流](.github/workflows/android-release.yml) 与 `scripts/android-release.mjs` 在推送 `vX.Y.Z` 标签时构建自签名 `Yuki-<版本>-android.apk` 并附加到 GitHub Release。Android 包仅包含客户端（不内嵌 Node 和主机），安装后需连接已运行的 Yuki 主机；目前未在真机上做完整安装回归验证，手机和平板原生端暂不能保存消息附件。
- **其他原生端**共用 [nsh 客户端](apps/client/)。iOS、Windows 和 Linux 有图标等平台配置，本文未验证这些平台的原生打包和安装。Windows 主机不支持保持 SSH 主连接。运行方式和设置入口以所连主机提供的能力为准。

## 开发与检查

[主机](apps/host/)在同一端口提供网页和 `/ws`。开发时在仓库根目录开两个终端，各执行一条命令，再打开 <http://127.0.0.1:3000/?host=http://127.0.0.1:8788>。

```sh
pnpm dev --allow-origin http://127.0.0.1:3000
pnpm dev:client
```

Mac 上用 `pnpm --filter @yuki/client dev:native` 开发，可用 `YUKI_HOST_ORIGIN` 指定开发版连接的主机。正式 Mac 包由 `scripts/mac-release.mjs` 打出，里面带着 Node 和主机。更多见[开发说明](docs/development.md)和[子系统设计参考](docs/subsystems/README.md)。

`pnpm run check` 依次运行类型检查、`pnpm format:check`、`pnpm lint:client`、`pnpm test` 和 `pnpm test:client`。`pnpm lint` 单独运行。真实 SSH 和挂载测试需要另备实验环境。

## 许可与致谢

Yuki 使用 [Apache-2.0](LICENSE)。第三方代码与资源保留各自的许可。

- Yuki borrows code from [eta](https://github.com/0xfe-project/eta) ([MIT](scripts/vendor/eta-LICENSE)), [Orca](https://github.com/stablyai/orca) ([MIT](scripts/vendor/orca-LICENSE)) and [Paseo](https://github.com/getpaseo/paseo) ([Apache-2.0](packages/client-contracts/src/places/LICENSE)).
- 感谢 [oar](https://github.com/botiverse/oar) 提供会话运行支持、[nsh](https://github.com/longbridge/nsh) 提供客户端框架，以及 [Multica](https://github.com/multica-ai/multica) 和 [Magpie](https://github.com/yetone/magpie) 提供设计灵感。
- [Tone UI](https://github.com/realchendahuang/tonenote)（© 2026 ToneNote Contributors）、[角色模板](https://github.com/unicodef1wn/grokbot-field-notes)（© 2026 unicodef1wn）和[价格数据](https://models.dev)（© 2025 models.dev）适用相同的 [MIT 许可条款](scripts/vendor/eta-LICENSE#L5-L21)。
- 字体 [Geist](apps/client/assets/Geist-OFL.txt) 和 [JetBrains Mono](apps/client/assets/JetBrainsMono-OFL.txt) 使用 SIL OFL 1.1。运行方式图标来自 Orca，商标归各自所有者所有。
