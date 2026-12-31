# SSH 主机

## 职责与边界

一台 SSH 主机是用户登记的另一台机器。主机用系统的 `ssh` 连上去，把原生的 `yuki-server` 放到那台机器的 `~/.yuki-remote/`，启动 `yuki-server remote-daemon` 并经 `yuki-server remote-daemon --stdio-bridge` 通信，让目录、仓库、克隆、worktree 和会话在那边回答。本机不替那台机器读文件，也不在本机跑它的编码 CLI。旧版 TypeScript/Node 两文件远端程序（`apps/remote`、`scripts/remote.mjs`、`.TwoFileJs`）已退场。

不在这一页里的：任务规则本身（[任务](tasks.md)）、会话如何折事件（[会话引擎](sessions.md)）。

[帧协议](../../packages/remote-protocol/src/frames.mjs)由主机、守护程序、中继与本机 Broker 的 MCP 代理共用。[Blood](../../native/frame/frame.blood) 读写 13 字节大端帧头，检查 4 MiB 正文上限和分包完整性。Node 保存正文并按批交付，只有已经缓存完整下一帧才暂停读取，半帧继续接收。见[边界测试](../../packages/remote-protocol/test/frames.test.ts)、[协议测试](../../packages/remote-protocol/test/protocol.test.ts)与[原生 stdio 桥测试](../../apps/host/test/blood-remote-stdio-bridge.test.ts)。

## 事实来源

- 登记、连接状态、重连和「这台机器有什么」：`SshHosts`（`apps/host/src/ssh/hosts.ts`，`~/.ssh/config` 解析与无守护进程 shell 目录回退位于同目录 `config-hosts.ts`、`shell-places.ts`；OpenSSH 配置词法/指令/`Include`/`Host` 块/`ssh -G` 纯解析以及重连退避、就绪时钟与状态阶段判定由 [Blood](../../native/core/ssh.blood) 实现，`config.ts` 保留文件/环境/glob I/O，`connection-policy.ts` 保留定时默认值与可暂停时钟容器）。
- 留着的主连接和一次 `ssh` 子进程：`apps/host/src/ssh/run.ts`。
- [部署器](../../apps/host/src/ssh/deploy.ts)选择版本并接入守护进程。[上传脚本](../../apps/host/src/ssh/transfer.ts)负责暂存、核验和发布文件。
- [ThinRuntime](../../apps/host/src/ssh/thin-runtime.ts)向会话提供运行时接口。[RemoteRuntimes](../../apps/host/src/ssh/runtimes.ts)管理机器当前连接和运行时清单，[McpBridge](../../apps/host/src/ssh/mcp-bridge.ts)转发本机工具调用。
- 远端进程：`apps/remote/src/daemon/daemon.ts`，git 与 worktree 用 `@yuki/reposcan`（`apps/remote/src/daemon/services.ts` 里的 `gitEnv`）。

## RPC 契约与分派

[共享协议包](../../packages/remote-protocol/src/index.ts)定义协议版本、13 字节帧头、能力名称、参数与响应。主机和守护进程都直接引用 `@yuki/remote-protocol`。旧入口 `@yuki/remote/protocol` 继续透传同一份导出。新增调度绑定通过 `hello.capabilities` 协商，保持主协议版本 1。

[运行时错误](../../packages/remote-protocol/src/runtime-errors.ts)在独立入口配对编码和解码，转发帧的程序无需加载 OAR。主机只在必要字段有效时恢复对应的运行时错误。缺少会话 ID 等异常报文保留错误消息，避免误触发会话恢复。见[协议回放测试](../../apps/host/test/ssh-replay.test.ts)。

[目录操作](../../apps/host/src/places.ts)按机器实际返回的操作区分路径、目录项、搜索结果、仓库和克隆进度。[结果校验](../../apps/host/src/place-result.ts)允许附加字段，拒绝缺少必要字段或类型不符的结果。无守护进程的 shell 目录回退也遵循同一约定，见[目录测试](../../apps/host/test/places.test.ts)和 [SSH 联测](../../apps/host/test/ssh.test.ts)。

[守护进程入口](../../apps/remote/src/daemon/daemon.ts)组装[机器服务](../../apps/remote/src/daemon/daemon-services.ts)和[资源监控](../../apps/remote/src/daemon/daemon-monitor.ts)。[请求分派](../../apps/remote/src/daemon/daemon-rpc.ts)从实际方法名生成能力列表。[连接管理](../../apps/remote/src/daemon/daemon-listener.ts)拒绝未知方法，断开时释放这条连接的计划保护和目录扫描。[记录发送](../../apps/remote/src/daemon/session-delivery.ts)按客户端确认进度处理回放和控制答复。[RPC 适配器](../../apps/remote/src/daemon/rpc.ts)按方法检查参数和返回类型，具体处理器仍校验来自连接的数据。

- [会话请求](../../apps/remote/src/daemon/session-rpc.ts)处理接回、控制、重复操作、缺口和成员查询。开启、接回和控制的响应仍须等对应记录发送后才能写出。
- [机器请求](../../apps/remote/src/daemon/machine-rpc.ts)处理机器资源和运行时操作。
- [调度请求](../../apps/remote/src/daemon/schedule-rpc.ts)按连接校验计划归属，独立调度器负责持久化和触发。

[进程启动](../../apps/remote/src/daemon/daemon-instance.ts)在核对 PID 和监听地址前获取独立的进程锁。锁文件位于 PID 文件旁，名称附加 `.startup`，由 SQLite 提供互斥，不存业务数据。监听成功后才清理遗留日志并释放启动锁。已有进程或并发启动都不能清理在用日志。[进程生命周期](../../apps/remote/src/daemon/daemon-lifecycle.ts)负责空闲检查、停机、信号处理与退出清理。见[复盘 094](../../postmortem/094-daemon-startup-ownership.md)。

[会话启动](../../apps/remote/src/daemon/session-start.ts)在首次异步等待前预留主机会话标识。[启动配置](../../apps/remote/src/daemon/session-options.ts)解析账号、工具桥接和环境变量，账号隔离失败时不允许改用默认账号。打开的进程由启动方持有，初始记录与订阅就绪后才交给[会话生命周期](../../apps/remote/src/daemon/session-lifecycle.ts)。每个会话的磁盘日志目录独立分配。见[复盘 095](../../postmortem/095-daemon-session-publication.md)。

仅部署两个 CJS 文件时，[CLI 会话](../../apps/remote/src/daemon/cli-session.ts)在远端托管 Claude 和受限 Codex。启动沿用已经隔离的账号环境和筛选后的 MCP 配置。连接断开不销毁 CLI。恢复 Claude 的排队输入时，按命令标识区分后台通知与真正的输入开始。见[复盘 197](../../postmortem/197-ssh-cli-session.md)。

[远端打包脚本](../../scripts/remote.mjs)用 esbuild 分别解析 Node 的 `import.meta.dirname` 和 Bun 的 `import.meta.dir`，两者都指向部署后程序所在的目录。[构建回归](../../scripts/mac-desktop-host.test.mjs)实际执行临时构建入口，[守护进程测试](../../apps/remote/test/daemon.test.ts)再从独立目录启动正式产物。更换打包脚本会使源码检出的构建缓存失效，不改变运行中的旧守护进程的能力协商。

## 主要运行路径

1. 用户点连接。`SshHosts` 起一条没有命令的 `ssh -N` 主连接（`run.ts`）。要口令时经 askpass 问到页面上，答案不落盘。
2. 连上之后 `deploy.ts` 按阶段把远端程序放到 `~/.yuki-remote/versions/`，核对哈希，再脱离这条 SSH 会话启动守护进程。源码检出运行时由这份检出构建远端程序（`scripts/remote.mjs`），[构建脚本](../../scripts/remote.mjs) 将守护进程和中继实际引用的工作区文件、注入的 SQL、清单、锁文件和补丁的内容哈希写入 `yuki-remote.meta.json`。并发连接共享一次构建。下次连接发现输入变化、丢失或旧清单缺少哈希时，[部署器](../../apps/host/src/ssh/deploy.ts) 重新构建，失败后也可重试。打包版 `Yuki.app` 内置主机由 `remoteBundleRootOf` 定位随包预构建产物（`Contents/Resources/host/apps/remote/dist/`），在只读挂载下零写盘直接读取，不触发运行时构建。经连接传过去的文件最多等十五分钟，机器不再接收时按没送到收场：连接照常建立，页面上说明原因。
3. 之后的目录、仓库和 worktree 由守护进程在那台机器上答，规则与本机同一份 `@yuki/reposcan`。工作区状态、单文件差异与批量差异在守护进程声明 `workspace.status`、`workspace.diff`、`workspace.diffBatch` 能力（[工作区聚合操作](../../packages/reposcan/src/workspace-ops.ts)）时单次 RPC 在远端本地并发完成，并直接用 Node `fs` 统计未跟踪文件行数与 `readdir(..., { withFileTypes: true })`（[目录遍历](../../packages/reposcan/src/project-files.ts)）跳过不必要的 `lstat`；连接旧守护进程时主机自动回落到并行化的 `git.run` 路径。`places.serve` 在执行前登记并在结束时清理，客户端断连时立即取消在途扫描。
4. 在那边建的智能体，会话在那边开。主机这边的 `ThinRuntime` 只转发，`--version` 和安装情况都在那边问。远端守护程序将 `session.contextBreakdown` 拆为独立 RPC（由 `hello.capabilities` 宣告），不再在 `session.members` 中顺带调用 `session.contextBreakdown()`，防止查 `resources` / `nativeSessionFile` 时误触发 Claude Code 的批量 `count_tokens` 请求；[RemoteRuntimes](../../apps/host/src/ssh/runtimes.ts) 在连接未宣告该能力的旧版守护程序时自动回退至 `session.members`，并统一解包 `{ error: string }` 向上抛出可读错误。验证见 [context-breakdown.test.ts](../../apps/remote/test/context-breakdown.test.ts) 与 [context-sources.test.ts](../../apps/host/test/context-sources.test.ts)。
5. 点断开不打断正在跑的会话。主机自己停时先收掉它起的 ssh 主连接。

Git 项目的 `worktree.create`、`workspace.status`、`workspace.diff` 和 `workspace.diffBatch` 分别通过[工作树处理器](../../apps/remote/src/daemon/worktree-rpc.ts)与[工作区处理器](../../apps/remote/src/daemon/workspace-rpc.ts)传递可选的 `remoteName`，让自动选取的任务起点和比较分支都来自该机绑定的远端。只读 PR 徽章（`workspace.pullRequest`）和[检查详情](../workspace/README.md)（`workspace.pullRequestDetails`）都传递检出绑定的 `remoteName` 和 `canonicalKey`，仓库身份不符时不查询。守护进程使用该机的登录环境、工作目录和 CLI 登录状态。未传绑定信息的本地项目沿用 Git 探测。详情每次重新读取。[PR 交付](../workspace/README.md#从输入框查看改动和创建-pr)通过同一只读请求的可选字段 `delivery` 向执行机查询权限、远端和工作树摘要。缺少这些字段时只提供查看入口。旧守护进程未声明详情能力或读取失败时，主机返回 错误码 `unavailable`，不改用本机凭据，徽章仍可单独查询。验证见 [SSH 工作区测试](../../apps/host/test/ssh-agents-worktrees.test.ts)。

[审阅关联 PR](../workspace/README.md#审阅关联的-pr)使用单独的 `workspace.pullRequestDiff` 能力。主机把已核对的任务链接和检出路径交给[远端处理器](../../apps/remote/src/daemon/workspace-rpc.ts)。本机和 SSH 共用[读取逻辑](../../packages/reposcan/src/pull-request-diff.ts)，通过执行机的 `gh api` 或 `glab api` 分页读取差异，前后核对仓库、编号、两端提交和文件数。每个 PR 的 SSH 请求最多等 35 秒，其中 30 秒供执行机读取平台数据，见[读取时限](../../postmortem/112-linked-pr-read-timeout.md)。检出仅用于选择执行环境，不会拉取分支。旧程序缺少此能力时不会改用本机凭据。见[SSH 绑定测试](../../apps/host/test/ssh-agents-worktrees.test.ts)。

查询[任务关联的 PR](tasks.md#任务关联的-pr)时，主机先确认链接属于该任务，再向 `workspace.pullRequest` 传 `linkedUrl`。它与 `branch` 互斥。[执行机](../../packages/reposcan/src/hosted-review.ts)核对检出绑定后按链接查询。旧程序可能忽略这个字段并返回当前分支的 PR，[主机](../../apps/host/src/tasks/task-workspace.ts)只采用链接与编号都匹配的结果。

远端的 `worktree.create`、`worktree.checkpoint`、`worktree.captureSnapshot`、`worktree.verifySnapshot`、`worktree.inspect` 和 `worktree.remove` 由 daemon 在执行机本地处理。[任务工作空间](tasks.md#layerfs-工作空间)的 LayerFS 探测、挂载和保存都在远端进行。主机不传项目文件或本机工具路径，部署远端程序也不安装 LayerFS。

为支持[任务分支](tasks.md#任务分支)，`worktree.create` 可传入首选名 `branchName`、已保留的分支 `reservedBranches` 与同机上游任务编号 `baseTaskNumber`。主机保存执行机返回的实际分支。旧主机省略首选名时继续使用原编号规则。工作区比较可传入 `taskBranchPrefix`，让自动选择基线时跳过自定义前缀下的任务分支。

`worktree.leftovers` 在扫描工作区时可附带按路径索引的写入层占用、当前 LayerFS 已挂载路径标记（`layerMounted`）与该机挂载槽位汇总（`layerSlots`）；`worktree.layerGuide` 可附带该执行机的数据库占用汇总与挂载槽位信息（`checks.slots`）。两者均在执行机本地只读采集，不传回登记表内容。远端程序同时声明 `worktree.layerLimit`（调用 `layerfs machine update --workspaces <K>` 调整上限 1–256，守护进程存活时如实返回 `inUse`）与 `worktree.unmountLayer`（先 `workspace commit` 再安全 `workspace unmount`，保留快照且不强杀 `Busy` 进程）。旧程序省略可选字段或未声明新能力时，主机分别沿用原有显示并返回 `upgrade` 提示。详见[任务工作空间](tasks.md#layerfs-工作空间)。

主机收到 `layerfs.guide` 时向支持 `worktree.layerGuide` 的远端程序查询执行机检查结果。旧程序仅返回原有状态，无法查询时保留离线或升级提示。主机不会将本机的系统和安装建议套用到远端。

用户在 SSH 主机详情点击安装时，[主机](../../apps/host/src/product.ts) 核对远端程序声明的 `worktree.layerfs` 和平台，先查询执行机状态，仅在缺少程序且条件满足时选择该平台的[安装包](../layerfs-release.md)。传输前后确认仍是原远端程序，断线不会改投本机或新连接。离线包由 [sendLayerPackage](../../apps/host/src/ssh/deploy.ts) 通过 SSH 传到远端用户目录。在线包由[远端服务](../../apps/remote/src/daemon/services.ts)下载。两者都会在远端校验 SHA-256 并试挂载。旧程序提示重连，离线时不能安装。[SSH 测试](../../apps/host/test/layerfs.test.ts)覆盖传输和两端设置隔离。

主机重启接回会话或同一会话 ID 重新开流时，[RemoteRuntimes](../../apps/host/src/ssh/runtimes.ts) 从守护进程保留的第一条记录回放，保留远端序号与转录进度对齐。守护进程 [Ring](../../apps/remote/src/daemon/records.ts) 默认使用热内存环形缓冲叠加磁盘分段 WAL 日志（`<root>/journal/`，默认 256 MiB），大幅降低离线高输出触发断号的概率，并在启动时清理遗留目录。若仍发生 `session.gap`，主机标记 `session_gap` 并通过 `Mirror.resync` 按 `earliestSeq` 降级重对齐继续流式接收，仅在重对齐失败时才终止会话。若主机在断连重连或重启后调用 `session.start` 命中远端同名存活会话，守护进程在 `ErrorCode.already_exists` 的错误载荷中返回 `SessionAlreadyExistsData`（`sessionId`、`restricted`、`runtimeId`、`cwd`）：Leader 启动仅在远端明确证实 `restricted === true` 且 `runtimeId` 与 `cwd` 一致时经 `RemoteRuntimes.resume` 安全接管（MCP 桥接仍经 `filterLeaderMcpServers` 严格过滤，且若本机残留已关闭/断号镜像会先重置再回放）；非受限进程、约束不匹配或旧版守护进程未返回 `restricted` 时继续拒绝接管；普通会话亦拒绝复用 `restricted === true` 的 Leader 进程。验证见 [ssh-replay.test.ts](../../apps/host/test/ssh-replay.test.ts)、[ssh-agents-restart.test.ts](../../apps/host/test/ssh-agents-restart.test.ts) 与 [daemon.test.ts](../../apps/remote/test/daemon.test.ts)。

[McpBridges](../../apps/remote/src/daemon/mcp-bridges.ts) 按会话管理每条 MCP 桥接的主机连接、CLI 侧的 stdio 进程和待答调用。守护进程在启动 CLI 前注册桥接，启动失败或会话结束时释放。主机断线后，未收到答复的调用和新到的调用共享从断线时刻算起的等待窗口（默认 25 秒，上限为 `unattendedMs`），超时返回 `ErrorCode.bridge_disconnected`（`-32009`）。

[会话处理器](../../apps/remote/src/daemon/session-rpc.ts) 在 `session.attach` 时转移桥接归属，并通过 `pendingRequests` 返回尚未应答的 `toApp` 交互请求。声明 `claimBridges: true` 的主机注册好本地工具后发送 `mcp.claim`，桥接先转发积压通知，再重放挂起调用。旧主机省略该字段，守护进程安排好接管回复后即开始转发。

[主机工具桥](../../apps/host/src/ssh/mcp-bridge.ts)调用 [Blood](../../native/core/mcp_bridge.blood) 识别带数字或字符串 ID 的 `tools/call`，生成包含桥接 ID、shim 代次和带类型请求 ID 的键前缀。主机按 [N0 契约](../blood-n0-contracts.md)对工具名和参数做规范化 JSON 编码，追加摘要。shim 退出后代次递增，参数或 ID 类型变化时也不会重用旧结果。

Blood 优先选择 [SQLite](../../apps/host/src/mcp/idempotency.ts) 中 24 小时内的答复，其次复用同键的在途调用。只有 HTTP 转发成功的单行答复写入[原表](../../apps/host/src/migrations/0060-mcp-tool-idempotency.sql)。并发等待者在调用完成后再查一次缓存，未命中就转发本次返回的所有行，没有答复则返回 `bridge_disconnected`。验证见 [ssh-bridge.test.ts](../../apps/host/test/ssh-bridge.test.ts)、[daemon.test.ts](../../apps/remote/test/daemon.test.ts)、[resilience.test.ts](../../apps/remote/test/resilience.test.ts) 与 [ssh-agents-restart.test.ts](../../apps/host/test/ssh-agents-restart.test.ts)。

## Blood 远端通道与跨平台分发

SSH 远端执行已统一到原生 Blood `yuki-server remote-daemon`（含 `--stdio-bridge`），不再保留 `.TwoFileJs`（`yuki-remote.cjs` / `yuki-remote-relay.cjs`）或 Node 远端守护进程。

- **目标三元组与无 Node 引导**：支持 `linux-x86_64-gnu`、`linux-arm64-gnu`、`linux-x86_64-musl`、`linux-arm64-musl`、`darwin-arm64` 与 `darwin-x86_64`（远端不再探测 Node.js）。引导脚本使用可移植 POSIX 锁（优先 `flock`，否则原子 `mkdir` 锁）、可移植 SHA-256 核验（`sha256sum` / `shasum -a 256`）与原子目录符号链接切换（`mv -Tf` / `mv -hf`）。
- **四步确定性二进制解析**：按顺序查找（1）环境变量 `YUKI_SSH_BLOOD_BIN_<OS>_<ARCH>` / `YUKI_SSH_BLOOD_BIN`；（2）运行中的 `yuki-server` 自身（含 macOS Universal Mach-O）；（3）随包同级目录 `<exe_dir>/../remote-bins/<triple>/yuki-server` 与 `remote-bins/manifest.json`（`Yuki.app` 位于 `Contents/Resources/host/remote-bins/`，Linux ELF 以 `0644` 数据资源打包并通过 SHA-256 与魔数校验，绕开 Apple `codesign` 限制，由 `YUKI_REMOTE_BINS_DIR` 传入打包脚本）；（4）本机缓存 `<data_dir>/remote-bin/<triple>/yuki-server`（配对 `.sha256`）。缺失目标二进制时失败关闭，绝不静默联网下载。
- **验证入口**：原生单测位于 `native/server/*_tests.blood`；跨平台 Wasm 与桥接回归见 [packages/native/test/sysmon.test.ts](../../packages/native/test/sysmon.test.ts)、[packages/remote-protocol/test/protocol.test.ts](../../packages/remote-protocol/test/protocol.test.ts)、[packages/reposcan/test/workspace-image.test.ts](../../packages/reposcan/test/workspace-image.test.ts)、[apps/host/test/blood-remote-stdio-bridge.test.ts](../../apps/host/test/blood-remote-stdio-bridge.test.ts) 与 [scripts/mac-desktop-host.test.mjs](../../scripts/mac-desktop-host.test.mjs)。

独立 [Blood Host](../../native/server/domain_ssh.blood) 的手动连接只尝试一次。失败后显示错误并允许重试。手动输入别名时，默认端口 22 交给 OpenSSH 配置解析，其他端口用 `-p` 指定。连接探测、批处理和 PTY 使用相同的目标参数。

SSH 握手通过后，无需安装守护进程即可[浏览远端目录](../../native/server/ssh_places.blood)和打开已有项目。读取目录前在同一条 SSH 命令里复核机器指纹和主目录，失败时禁止回落到本机同名路径。远端暂不支持嵌套仓库扫描，客户端直接打开选中的目录。缺少远端资源采样时，机器仍可在线。见[目录与项目回归](../../apps/host/test/blood-w13-07-ssh.test.ts)。

## 交互式终端

[主机 PTY](../../apps/host/src/terminal/pty.ts) 在 Linux x64 上默认优先用 [`yuki-server pty-serve`](../../native/server/pty_serve.blood)。启动请求被拒绝时，主机关闭控制管道。主进程退出后，后台输出不能延长收尾期限。见[终端回归测试](../../apps/host/test/blood-terminal-n5.test.ts)。

自动选择时找不到原生程序，主机使用对应架构的 `@lydell/node-pty`，由 [Blood Wasm](../../native/core/pty.blood) 管理输入、尺寸和退出状态。没有可用后端时不声明终端能力。SSH 终端由主机在本机 PTY 内启动 ssh -tt。远端 MCP、扫描和监控共用的 Wasm 随 [yuki-remote.cjs](../../scripts/remote.mjs) 分发，无需另传程序。

从[工作区](../workspace/README.md)标题栏的「＋」打开或重连 SSH 终端，终端显示在[中央标签](../../apps/client/src/pages/chat/center-terminal-tab.tsx)。主机在本机 PTY 里运行 `ssh -tt`，远端无需为终端安装守护进程。路由、身份文件、主机密钥校验和可复用的 control socket 来自 [`SshHosts.terminal`](../../apps/host/src/ssh/hosts.ts) 给出的种子，参数由 [`terminalArgs`](../../apps/host/src/ssh/run.ts) 拼（`-tt` 代替 `-T`，不开 BatchMode，口令在终端里直接回答，不经页面的 askpass）；远端命令先 `cd` 到绑定目录再 exec 那边的登录 shell，逐字引号，带空格的路径也对。SSH 一侧起不来就拒绝（`no_terminal`），**绝不退回本机 shell**。这条会话不保证断线后常驻：连接或远端 shell 结束，中央标签显示「已退出」并可重新打开。

验证：`apps/host/test/terminal-ssh.test.ts`（临时回环 sshd、临时密钥、隔离目录，真实 SSH；没有 `sshd` 的机器跳过）。

## 约束

- 参数以数组传给 `ssh`。远端脚本是 `sh -c` 加逐字引号。`ProxyCommand` 和 `Match exec` 仍会由登录 shell 在本机执行，所以只接受用户自己看得懂的配置。
- 问一台机器有什么的脚本（`Deployer.PROBE`；浏览目录、列文件、测试连接都会跑）只读，不删机器上的东西：两台电脑的 Yuki 共用一台远端机器时，一边正在写的文件不能被另一边的浏览删掉。上传脚本仅清理本次独占创建的暂存目录，探测不读取临时文件。
- 密码和私钥内容不写入主机状态，也不进日志。
- 别的机器上的智能体不能进这台机器的项目（`agent_other_machine`）。主机没连着时不开工（`machine_offline`）。
- 远端程序的环境在守护进程里再探一次登录 shell，不把 SSH 会话变量带进去。

## 现有验证命令

- 不起真 ssh 的：`apps/host/test/ssh.test.ts`、`ssh-connection.test.ts`、`ssh-agents.test.ts`、`ssh-agents-restart.test.ts`、`ssh-agents-streams.test.ts`、`ssh-agents-worktrees.test.ts`、`ssh-remote.test.ts`、`ssh-replay.test.ts`（`pnpm test` 会跑到）。
- 对着实验 sshd 的：`apps/host/test/ssh.lab.test.ts`、`ssh.remote.lab.test.ts`。没有 `YUKI_SSH_LAB` / `YUKI_REMOTE_LAB` 时跳过。
- 远端程序自己：`apps/remote/test/`。

## MCP 和技能

Antigravity Leader 启动或恢复时，如果 yuki 工具连接在仍有请求等待应答时关闭，且没有新连接接管，[会话启动](../../apps/remote/src/daemon/session-start.ts) 会根据 [McpBridges](../../apps/remote/src/daemon/mcp-bridges.ts) 记录的断开状态，在发布会话前释放它。仅当释放完成并收到明确的 `leader_mcp_preload` 拒绝时，[RemoteRuntimes.open](../../apps/host/src/ssh/runtimes.ts) 才用新的桥接 ID 重试一次。正常结束的探测、普通断连和已经发出的消息不触发重试。验证见 [leader-preload.test.ts](../../apps/remote/test/leader-preload.test.ts)。

[设置页](../../apps/client/src/pages/settings/library/machine-library.tsx) 按机器 ID 创建独立视图。主机声明 `agents.library` 后，本机继续订阅原有的 `mcp` 和 `skills`。选 SSH 主机时，[主机](../../apps/host/src/product.ts) 通过 `runtime.library` 把操作交给对应的远端程序。断线或远端不支持时不会回退到本机。切换机器会卸载旧视图，远端返回的序号用于丢弃较晚到达的旧快照。

[远端资源库](../../packages/machine-library/src/index.ts) 在远端根目录的 `library` 下保存自己的 SQLite 数据库和技能文件。发现、检查、登录、启动 MCP 和放置技能都使用该机器的环境。设置页的运行时选择在原有 `agents` 字段保存为 `runtime:<id>`。已有本机智能体分配保留原范围，取消对应运行时也会清掉旧分配。项目级技能仍由项目页管理。

普通 SSH 会话启动时，[启动配置](../../apps/remote/src/daemon/session-options.ts) 按运行时加入远端资源库的 MCP 服务。[selectMcpServers](../../apps/remote/src/daemon/permissions.ts) 根据运行时能力选择接入方式。若运行时接受 stdio 服务但拒绝明文凭据（`mcpServerCredentials`），守护进程用本机私有 socket 转发，CLI 只收到无凭据的 stdio 命令。主机的任务工具仍走主机桥接，本机资源库不会转发。Leader 和命名会话不接入远端资源库。改动共享的主机资源库或迁移会使远端打包缓存失效。验证见 [permissions.test.ts](../../apps/remote/test/permissions.test.ts) 与 [library.test.ts](../../apps/remote/test/library.test.ts)。

验证用 `pnpm exec vitest run apps/remote/test/library.test.ts apps/remote/test/daemon.test.ts apps/host/test/mcp.test.ts` 和 `pnpm test:client test/machine-library.test.tsx`。

## 远端多账号 Profile 隔离

远端守护程序在 `~/.yuki-remote/agent-profiles/<runtime>/<profileId>/`（`paths.agentProfiles`，强制 `0o700` 且拒绝符号链接）维护隔离账号目录，并在 `hello.capabilities` 中声明 `runtime.profilePrepare` 与 `runtime.profileRemove`（[services.ts](../../apps/remote/src/daemon/services.ts)）。主机仅传递不透明的 `profile` 引用（`{ id, sharedHostAssets }`）给 `session.start`、`runtime.admin` 和 `runtime.accountUsage`，不跨 SSH 传输凭证或路径；若远端是未声明 `runtime.profilePrepare` 的旧守护程序，[RemoteRuntimes](../../apps/host/src/ssh/runtimes.ts) 与 [RuntimeProfiles](../../apps/host/src/runtime-profiles.ts) 立即失败关闭（`remote_upgrade_required`），绝不静默回落到远端宿主默认登录目录。验证见 [apps/remote/test/agent-profiles.test.ts](../../apps/remote/test/agent-profiles.test.ts)。

## 后台任务和版本切换

[守护进程](../../apps/remote/src/daemon/daemon.ts) 按会话和智能体路径跟踪运行时报告的原生任务。即使主回复已经结束，未结束的子智能体和后台命令仍会阻止无人连接时的空闲回收与自动换版。部署只请求 `daemon.stop { ifIdle: true }`，守护进程在停止前再次核对在途请求、会话状态和未读结果。旧守护进程不认识该参数，有存活会话时会拒绝停止，主机保留它并暂存新版本。用户明确停止会话的操作仍然有效。

重新连接时，任务调度器恢复正在运行的任务。已经结束回复、仍有原生任务的会话由 [Sessions.rejoinBackground](../../apps/host/src/sessions/index.ts) 核对主机记录、运行时、工作目录和权限后接回。只恢复观察与工具连接，不为旧回复再建一轮。新版守护进程还会返回会话启动时的附加目录和 Rust 加速配置标识，供主机判断配置是否变化，旧版缺少这两个字段时沿用既有默认值。若启动记录已超出日志窗口，守护进程会随连接返回仍在运行的任务信息，供主机恢复列表，不重复写入聊天记录。旧版守护进程没有后台任务标志，不能主动接回这类会话。验证见 [SSH 重启测试](../../apps/host/test/ssh-agents.test.ts) 和 [守护进程测试](../../apps/remote/test/daemon.test.ts)。

## 重连接回会话

[连接客户端](../../apps/host/src/ssh/remote.ts)在握手成功后接管这台机器的会话游标。来自旧连接的迟到回执和关闭通知不能推进或删除新连接的游标。同一条流里，重复投递不回退游标。重新打开同 ID 的新流时先丢弃旧游标。

[回放管理](../../apps/host/src/ssh/session-replay.ts)按连接和会话跟踪进行中的接回请求。守护进程在回复前就可能发出记录，因此发送请求前即安装[本地镜像](../../apps/host/src/ssh/session-mirror.ts)的起始位置。主机收到所需记录后才接管会话。遇到保留窗口缺口，按最早保留的序号继续。断线或新请求取代旧请求后，旧请求不能清空镜像、发布不完整会话或结束仍在运行的会话。见[复盘 083](../../postmortem/083-stale-ssh-session-replay.md)。

## 并发上传和目录回退

[Node 下载](../../apps/host/src/ssh/node-runtime.ts)按目标路径和摘要共享进行中的请求，重用缓存时重新验证。上传和解包在目标文件系统内独占创建临时目录，仅在写入和核验成功后移动到正式路径。两个连接可同时传输同一份文件。安装 Node 时只在最后发布时互斥，先检查对方是否已完成安装。脚本只清理自己创建的临时目录，旧版留下的 `.part` 不作删除依据。部署器仅从探测时已存在的完整版本对中选择过期文件。见[复盘 082](../../postmortem/082-ssh-deployment-temp-collision.md)。

守护进程不可用时，[目录回退](../../apps/host/src/ssh/shell-places.ts)只解析命令成功且包含约定标记的输出。脚本报告路径不存在、目录无法读取与 SSH 没有给出有效回答时，分别保留对应错误。目录截断和排序与本地共用[目录列表](../../packages/places/src/listing.ts)。

## 定时任务常驻与同步

绑定 SSH 机器项目的用户定时任务在连接时通过 `schedules.bind` 绑定主机与目标机器的持久标识，再由 `schedules.sync` / `schedules.upsert` / `schedules.delete` / `schedules.runNow` / `schedules.pullRuns` 同步到[远端调度器](../../apps/remote/src/daemon/schedules.ts)，状态原子写入远端根目录的 `schedules/state.json`。只要远端仍有 `active` 定时任务、在途执行或尚未被主机确认（ack）的执行记录，[守护进程](../../apps/remote/src/daemon/daemon.ts)就不会在无连接时自动空闲退出，从而在本地主机休眠或 SSH 断线期间也能独立按 cron 触发；主机重连后幂等拉回执行结果并写入独立会话与收件箱，详见[定时任务](schedules.md)。验证见 `apps/remote/test/schedules.test.ts` 与 `apps/host/test/schedules.test.ts`。

离线期间无法核实远端工作，主机拒绝归档和删除有关项目、删除执行者和账号、暂停或删除计划。重连后重新提交时，主机用 `schedules.guard` 核对实际运行并在远端暂时阻止新触发。旧守护进程仍可接新任务，无法提供证明时拒绝相关变更。详见 [ADR-0013](../adr/0013-remote-schedule-changes.md)。

## 内嵌浏览器节点

已连接的 SSH 机器（包括 SSH Linux 开发机与 `MacBook-Pro-96` 等 SSH Mac 节点）由[远端浏览器管理器](../../apps/remote/src/daemon/browsers.ts)在守护进程内集成 `@yuki/browser-engine`，通过现有 stdio framed RPC 提供 `browser.probe`、`browser.open`、`browser.close`、`browser.command`、`browser.streamAttach`、`browser.streamDetach`、`browser.streamAck` 方法与 `browser.frame`、`browser.state`、`browser.selectPopup`、`browser.download`、`browser.closed` 推送通知，不放宽现有 SSH `ClearAllForwardings=yes` 策略。

- 支持托管 Chromium（Linux 使用 `--headless=new`，macOS 节点拉起本机 Chrome/Chromium）与 Attach 本机回环 Chrome（`--remote-debugging-port`，不接入 Aside）。
- [托管无头 Chromium](../../packages/browser-engine/src/runtime.ts) 使用 2 倍原生绘制比例。[帧流](../../packages/browser-engine/src/screencast.ts)按客户端视口与 DPR 限制 JPEG 像素尺寸，鼠标坐标仍用 CSS 像素。切换视口或画质时先停流再启动。最低画质仍超限时，高分屏退到 CSS 尺寸，打开新网页、改变视口或重新连接后再尝试高清。重新启动失败时尝试恢复上一次可用的编码参数。Attach 不修改外部 Chrome 的启动参数。验证见[真实 Chromium 测试](../../packages/browser-engine/test/chromium.integration.test.ts)。
- 仅在存在活跃远端 viewer 时开启 Screencast；单帧受 `BROWSER_FRAME_MAX_BYTES`（256 KiB）与每 viewer 单帧 `BROWSER_STREAM_ACK_WINDOW = 1` 门控，并在连接写背压时让位于 `session.record` 与 `mcp.write`。客户端断开时立即停流；守护进程退出或无连接且无存活会话空闲超时后自动回收托管 Chromium 子进程（不终止 Attach 模式的外部 Chrome）。
- 主机侧由 [SshBrowsers](../../apps/host/src/ssh/browsers.ts) 的 `attachToRegistry` / `attachSshBrowserNodes` 在 [Tasks](../../apps/host/src/tasks/index.ts) 启动时自动接入 [TaskBrowsers](../../apps/host/src/tasks/browser.ts) 与 [BrowserNodeRegistry](../../apps/host/src/tasks/browser-registry.ts)：在线 SSH 机器自动登记为 `ssh:<machineId>` 节点并支持按机器名/标签路由（如 `MacBook-Pro-96`），断连自动摘除并向所有订阅客户端发送 `closed(node_disconnected)`；SSH Linux 工作区默认落在该机器本地执行并直连远端 `127.0.0.1`；跨机路由到在线 Mac 节点时不透传本机工作区 `workspaceRoot` 且硬拦截跨机文件上传（`browser_policy_denied`）。旧版未声明 `browser.*` 能力的守护进程标记为 `unavailable` 并在打开时返回 `browser_unavailable`，离线机器返回 `machine_offline` 且绝不回退到本机。

同一个远端程序在下次连接状态通知时更新显示名与别名，已有页签和观看者保留。桌面客户端按明确的节点 ID 或 `client` 选择，显示名不参与匹配。打开请求在等待节点前占用工作区和节点名额。接管失败保留等待期间到达的新状态，页签状态按独立修订号推送。

[浏览器引擎](../../packages/browser-engine/src/engine.ts)逐个核对回收对象的活动、控制和观看状态。命名上下文由已登记页签的关闭路径释放。支持加载生命周期事件的目标按文档加载器确认导航，缺少加载器信息时使用原有页面事件。验证见[引擎生命周期测试](../../packages/browser-engine/test/engine-lifecycle.test.ts)。

[页签点击](../../packages/browser-engine/src/tab.ts)在最后一次释放鼠标后向渲染进程发送一次只读请求，再收集点击处理器同步输出的控制台错误。如果导航更换了渲染进程或请求超时，沿用已收到的事件，不重复点击。验证见[页签回归测试](../../packages/browser-engine/test/aria-and-tab.test.ts)。

验证：`apps/remote/test/browsers.test.ts`、`apps/host/test/ssh-browsers.test.ts` 与 `apps/host/test/browser-w3-e2e.test.ts`。

## 机器与会话轻量资源监控

TypeScript 本机与 SSH 远端守护程序共用 [资源采集模块](../../apps/remote/src/monitor/index.ts)，提供两层低开销监控：

- **机器级低频快照**：[MachinePresenceResourceSampler](../../apps/remote/src/monitor/machine-resources.ts) 在不阻塞事件循环的前提下，通过 `os.cpus()` 差值计算 CPU 占用，并按防抖缓存（默认内存 30 秒、磁盘 60 秒；失败时保留上次有效读数）异步采集可回收内存（Linux 读取 `/proc/meminfo` 的 `MemAvailable` 并叠加 cgroup v2 `memory.max`/`memory.current`/`memory.stat`/`memory.pressure`；macOS 读取 `vm_stat` 与 `kern.memorystatus_vm_pressure_level`）及数据目录磁盘剩余空间（`fs.statfs`）。远端守护程序随 `hello.resources` 返回初始快照，并在有主机连接时按 15 秒低频推送有变化的 `machine.resources` 通知（不增加额外轮询请求，背压时跳过）；[SshHosts](../../apps/host/src/ssh/hosts.ts) [校验快照](../../apps/host/src/ssh/machine-resources.ts)后将其附带到在线机器的 `SshHostView.resources` / `MachineView.resources`，断连或移除时清除。
- **按需会话进程树监控**：仅当客户端查看机器详情并发起 `machines.resources` 时，[MachineResourceService](../../apps/host/src/machine-resources.ts) 对本机（优先经 `LocalDaemon` 的 `machine.resources` RPC，并合并直连进程会话）或支持 `machine.resources` 能力的在线 SSH 守护程序发起按需采样。[SessionResourceMonitor](../../apps/remote/src/monitor/session-monitor.ts) 经 MCP shim 溯源各活跃会话的根进程：Linux 优先读取独立 cgroup v2 精确计数（`memory.current`/`cpu.stat`/`pids.current`），否则走进程树聚合（`ps` + macOS `top -l 1` physical footprint，失败降级 RSS），无 PID 时退回 OAR `session.resources()`；按运行态与内存降序排列并截断上限（默认 50 条），主机补齐智能体、任务与会话标题。旧版未声明 `machine.resources` 的远端守护程序与离线机器均静默返回 `sessionsSupported: false`，不发未知 RPC 也不报错。

选择 [Linux Blood Broker](../../native/server/broker_resources.blood) 时，按需查询沿用同一个 `machine.resources` RPC。每次读取一次进程表，以 PID 和启动时间识别 ACP 根进程，返回进程树 RSS 估计值和进程数。首次 CPU 采样为空，后续由 Broker 用相邻计数差计算。机器内存考虑 cgroup v2 上限、可回收缓存和压力。共享 OAR 不向各会话重复归账，标记 `shared` 和 `unavailable`。其他系统上的 Blood Broker 不声明此能力。Host 遇到升级期间缺少机器快照的旧回复时，本机回到直接采样，远端按不支持会话统计处理。

[进程表](../../apps/remote/src/monitor/process-table.ts) 在 Windows 上按需通过限时 PowerShell CIM 探针读取 PID、父 PID、启动时间、CPU 时间和工作集。[Blood](../../native/core/sysmon.blood) 批量解析各会话的根进程，按根 PID、进程组、父链的顺序归属进程。父进程启动时间晚于子进程时停止追溯，同一进程只计一次。独立 cgroup 仍优先。

验证：`apps/remote/test/native-sysmon.test.ts`、`apps/remote/test/monitor.test.ts`、`apps/host/test/machine-resources.test.ts`、`apps/host/test/blood-resources.test.ts` 与 `apps/client/test/ssh-hosts.test.tsx`。

## 连接独立 Devbox

「打开独立主机」切换整台 Yuki Host。Mac 上已有的 SSH 远端任务仍由 Mac 的数据库管理。新入口在 Devbox 上保存身份、设备、项目和任务，SSH 断开只结束这条连接。不会自动复制历史或启用另一份定时任务。手机单独配对 Devbox 后，即使 Mac 关机也可向 Devbox 发指令。Devbox 必须保持运行，并能访问所用的智能体与[中继](relay.md)。

### 在 Linux 上安装

选择一个稳定的仓库检出目录，使用需要运行任务的普通用户。准备 Node 24、仓库指定的 pnpm、用户级 systemd 和本机所需的 Agent CLI。先用这个账号完成 CLI 登录。以下命令在仓库根目录执行。

```sh
pnpm install --frozen-lockfile
pnpm devbox install
pnpm devbox status
pnpm devbox logs
loginctl show-user "$(id -u)" -p Linger
```

[安装器](../../scripts/devbox.mjs)写入用户服务 yuki-devbox.service 和 ~/.local/bin/yuki-devbox。服务使用安装时的 Node、PATH 和检出目录，启动 [Host](../../apps/host/src/main.ts) 的 --devbox 模式。它使用 ~/.yuki-devbox、临时回环端口与独立访问令牌。服务目录应由当前用户所有，权限 0700。[单写者锁](../../apps/host/src/host.ts)阻止同一目录的第二个 Host 启动。私有 host.sock 只接受本用户访问，不能通过反向代理或端口转发公开。

Linger 未开启时，注销后用户服务可能被系统终止。经机器管理员允许后，运行 `loginctl enable-linger "$(id -un)"`。退出所有 SSH 登录，用另一台已配对设备发起一次新请求，确认服务仍可用。升级前停服并备份数据，更新检出目录与依赖后重跑安装。切勿删除仍被服务引用的目录。执行 `pnpm devbox uninstall` 停用服务并移除受管文件，数据和设备授权保留。回滚时使用相容的程序和备份。

### 连接与恢复

1. 在桌面端「设置 → 机器」登记 SSH 主机，核实指纹，确保非交互公钥登录可用。选「打开独立主机（仅 SSH）」即可在没有 Relay 的情况下配对。此路径不需要域名。若命令找不到，先检查登录账号和安装器生成的辅助程序。
2. 手机访问需要 Devbox 已连接到手机可达的中继。首次在 Devbox 上通过标准输入配置 WSS 注册密钥（见下方第一条命令）。此后在 Mac 本机的「设置 → 机器」打开目标 SSH 主机的菜单，选择「配对手机」。桌面通过 SSH 向这台 Devbox 请求二维码和短期链接，无需切换当前主机。手机在连接页或「设置 → 手机远程连接」选择「扫描电脑上的二维码」，也可粘贴链接。已切换到 Devbox 的桌面可直接在「设置 → 手机远程连接」生成二维码。没有桌面时可用下方第二条命令。链接包含临时凭据，切勿贴入日志或工单。
3. 桌面端选择「打开独立主机（SSH 优先）」时，[连接器](../../apps/host/src/devbox/connector.ts)只在收到远端数据之前、OpenSSH 确认网络故障时，按 [Blood 选路](../../native/transport/route.blood)授权回退。首次配对依赖 SSH。已配对的桌面设备还需要通过在线中继安装自己的恢复凭据。认证失败、指纹变化和撤销不能触发回退。仅中继连接可在本机的「已配对主机」列表选择。链路恢复不会抢占健康连接。

   [客户端](../../apps/client/src/services/paired-connection.ts)只在 SSH 建连前收到连接器的 `4410` 时尝试一次中继。SSH 登录或指纹错误会暂停自动重试。手动重试仍连接同一台 Devbox，切回本机需要单独选择。系统报告公网断开时仍可重试内网 SSH。SSH 建连预留 35 秒，覆盖连接器的 15 秒、中继接入的 10 秒和握手的 10 秒。已连接后的心跳时限仍为 10 秒。见[重试与授权测试](../../apps/client/test/mobile-wake.test.tsx)。

4. 首次 SSH 配对丢失确认时，桌面用保存的设备密钥签名重连。仅当主机明确回复设备未登记时才重试原配对。撤销和身份不符时停止自动重试。
5. 主机身份变化后先核实 SSH 指纹和 Devbox 身份。确认要更换时返回本机，忘记旧配对，再经 SSH 配对。忘记仅清除本设备记录。在主机上撤销设备才能终止其现有授权。仍拥有 Devbox 操作系统账号的人有权重新发起配对。

```sh
pnpm devbox relay wss://relay.example.org < /path/to/join-secret
pnpm devbox pair
```

[连接器](../../apps/host/src/devbox/connector.ts)只从已存 SSH 条目取目标。仅本机桌面可调用 `relay.devboxPair`，固定执行 `yuki-devbox pair`。请求绑定所选记录的 `id` 和 `updatedAt`。Host 在取码前后核对版本，桌面收到记录变更时关闭配对弹窗。桌面连接仍使用 `offer` 和 `connect`。SSH 不分配 PTY。桌面回环票据只在进程内存中保存，最多 64 条，重启本机 Host 后需从本机重新打开。连接器仅转交 WebSocket 握手所需字段，远端辅助程序只转发到[私有套接字](../../apps/host/src/devbox/socket.ts)。两条路径共用[设备认证](../../apps/host/src/relay/data-legs.ts)，SSH 配对与 Relay 邀请分开消费。后者的恢复令牌通过认证后的加密连接安装。跨路径重试创建任务、子任务和重跑任务，限同一台设备、相同请求编号、相同内容和去重有效期。其他写入断线后应先读取主机状态。

[服务测试](../../apps/host/test/devbox-service.test.ts)隔离 HOME 和 systemctl。[双路径集成测试](../../apps/host/test/relay-e2e.test.ts)用临时数据目录验证离线配对、桌面断开后手机创建任务、中继切换、Host 重启、设备撤销及错误分类。测试使用脚本 Agent，桌面断开后才放行回复，通过手机端读取同一会话的新内容。部署验收仍需核对实际模型、注销后持续运行和重启后的任务状态。
