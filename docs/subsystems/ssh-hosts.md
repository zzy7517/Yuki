# SSH 主机

## 职责与边界

一台 SSH 主机是用户登记的另一台机器。主机用系统的 `ssh` 连上去，把原生的 `yuki-server` 放到那台机器的 `~/.yuki-remote/`，启动 `yuki-server remote-daemon` 并经 `yuki-server remote-daemon --stdio-bridge` 通信，让目录、仓库、克隆、worktree 和会话在那边回答。本机不替那台机器读文件，也不在本机跑它的编码 CLI。旧版 TypeScript/Node 两文件远端程序（`apps/remote`、`scripts/remote.mjs`、`.TwoFileJs`）已退场。

不在这一页里的：任务规则本身（[任务](tasks.md)）、会话如何折事件（[会话引擎](sessions.md)）。

[帧协议](../../packages/remote-protocol/src/frames.mjs)由主机、守护程序与本机 Broker 的 MCP 代理共用。[Blood](../../native/frame/frame.blood)（以及原生服务端 [frame.blood](../../native/server/frame.blood)）读写 13 字节大端帧头，检查 4 MiB 正文上限和分包完整性。见[边界测试](../../packages/remote-protocol/test/frames.test.ts)、[协议测试](../../packages/remote-protocol/test/protocol.test.ts)与[原生 stdio 桥测试](../../apps/host/test/blood-remote-stdio-bridge.test.ts)。

## 事实来源

- **登记、连接与状态机**：[domain_ssh.blood](../../native/server/domain_ssh.blood)、[domain_ssh_config.blood](../../native/server/domain_ssh_config.blood)、[domain_ssh_connect.blood](../../native/server/domain_ssh_connect.blood)、[domain_ssh_ops.blood](../../native/server/domain_ssh_ops.blood) 与 [domain_ssh_askpass.blood](../../native/server/domain_ssh_askpass.blood)。OpenSSH 配置词法/指令/`Include`/`Host` 块/`ssh -G` 纯解析以及重连退避、就绪时钟与状态阶段判定同时覆盖于 [ssh_policy.blood](../../native/server/ssh_policy.blood) 与 [Blood Wasm](../../native/core/ssh.blood)。
- **SSH 传输与跨平台二进制解析**：[host_ssh_client.blood](../../native/server/host_ssh_client.blood)、[ssh_remote_bin.blood](../../native/server/ssh_remote_bin.blood) 与 [ssh_places.blood](../../native/server/ssh_places.blood)。
- **原生远端守护进程（`yuki-server remote-daemon`）**：[remote_daemon.blood](../../native/server/remote_daemon.blood) 组装 [remote_daemon_runtime.blood](../../native/server/remote_daemon_runtime.blood)、[remote_daemon_runtime_ext.blood](../../native/server/remote_daemon_runtime_ext.blood)、[remote_daemon_workspace.blood](../../native/server/remote_daemon_workspace.blood)、[remote_daemon_workspace_git.blood](../../native/server/remote_daemon_workspace_git.blood)、[remote_daemon_worktree.blood](../../native/server/remote_daemon_worktree.blood)、[remote_daemon_pty.blood](../../native/server/remote_daemon_pty.blood)、[remote_daemon_schedules.blood](../../native/server/remote_daemon_schedules.blood)、[remote_daemon_schedules_exec.blood](../../native/server/remote_daemon_schedules_exec.blood)、[remote_daemon_browser.blood](../../native/server/remote_daemon_browser.blood)、[remote_daemon_browser_exec.blood](../../native/server/remote_daemon_browser_exec.blood)、[remote_daemon_quota.blood](../../native/server/remote_daemon_quota.blood) 与 [remote_daemon_rust.blood](../../native/server/remote_daemon_rust.blood)。
- **共享协议与错误编解码**：[共享协议包](../../packages/remote-protocol/src/index.ts)定义协议版本、13 字节帧头、能力名称、参数与响应；[运行时错误](../../packages/remote-protocol/src/runtime-errors.ts)在独立入口配对编码和解码，缺少会话 ID 等异常报文保留错误消息，避免误触发会话恢复。

[SSH 会话桥](../../native/server/host_api_remote.blood) 和[本机 Broker 客户端](../../native/server/host_broker_client.blood) 在轮询结束和等待下一批 RPC 数据前确认已读的会话记录。这样即使连续输出超过默认的 128 条记录或 8 MiB，插话回执也能按序到达。记录确认只释放传输窗口，插话是否生效由运行时另行确认。见[复盘 258](../../postmortem/258-steer-record-window.md)。

[SSH 客户端](../../native/server/host_ssh_client.blood)在打开、重接和回放时同样按已读批次确认记录。它按间隔主动发送心跳，收到守护进程的回应后只刷新活跃时间。见[复盘 259](../../postmortem/259-ssh-keepalive-echo.md)。

## Blood 远端通道与跨平台分发

SSH 远端执行已统一到原生 Blood `yuki-server remote-daemon`（含 `--stdio-bridge`），不再保留 `.TwoFileJs`（`yuki-remote.cjs` / `yuki-remote-relay.cjs`）或 Node 远端守护进程。

- **目标三元组与无 Node 引导**：支持 `linux-x86_64-gnu`、`linux-arm64-gnu`、`linux-x86_64-musl`、`linux-arm64-musl`、`darwin-arm64` 与 `darwin-x86_64`（远端不再探测 Node.js）。引导脚本使用可移植 POSIX 锁（优先 `flock`，否则原子 `mkdir` 锁）、可移植 SHA-256 核验（`sha256sum` / `shasum -a 256`）与原子目录符号链接切换（`mv -Tf` / `mv -hf`）。
- **四步确定性二进制解析**（[ssh_remote_bin.blood](../../native/server/ssh_remote_bin.blood)）：按顺序查找（1）环境变量 `YUKI_SSH_BLOOD_BIN_<OS>_<ARCH>` / `YUKI_SSH_BLOOD_BIN`；（2）运行中的 `yuki-server` 自身（含 macOS Universal Mach-O）；（3）随包同级目录 `<exe_dir>/../remote-bins/<triple>/yuki-server` 与 `remote-bins/manifest.json`（`Yuki.app` 位于 `Contents/Resources/host/remote-bins/`，由 [mac-desktop-host.mjs](../../scripts/mac-desktop-host.mjs) 以 `0644` 数据资源打包并通过 SHA-256 与魔数校验，由 `YUKI_REMOTE_BINS_DIR` 传入；[mac-release.mjs](../../scripts/mac-release.mjs) 在 `resignBundle` 签完 `darwin-*` Mach-O 载荷后、封签外层 `Yuki.app` 前自动重算并校验 `manifest.json`）；（4）本机缓存 `<data_dir>/remote-bin/<triple>/yuki-server`（配对 `.sha256`）。缺失目标二进制时失败关闭，绝不静默联网下载。
- **单次手动连接与直连浏览**：独立 [Blood Host](../../native/server/domain_ssh.blood) 的手动连接只尝试一次，失败后显示错误并允许重试（见[复盘 232](../../postmortem/232-ssh-manual-connect.md)）。手动输入别名时，默认端口 22 交给 OpenSSH 配置解析，其他端口用 `-p` 指定。SSH 握手通过后，无需安装守护进程即可[浏览远端目录](../../native/server/ssh_places.blood)和打开已有项目；读取目录前在同一条 SSH 命令里复核机器指纹和主目录，失败时禁止回落到本机同名路径（见[复盘 235](../../postmortem/235-ssh-connected-places.md)）。

### 已连接机器的运行方式

[连接路由](../../native/server/host_ssh_client_route.blood)经唯一入口 `ssh_resolve_spec_for_host` 统一核对连接代次、私有 `known_hosts`、控制套接字和程序指纹，供常规远端 RPC、[订阅额度](../../native/server/subscription_probe.blood)、[Magpie](../../native/server/magpie.blood) 与 Devbox 通道共用。非会话短连接桥接以只读 `probe` 方式发送 `hello`，不推进远端守护进程 `conn_gen`。探测、额度与聊天遇到 `no-daemon` 可请求启动，只有取得启动锁的 [broker_check_address](../../native/server/broker_lock.blood) 能核对并清理失效套接字。多目录项目直聊经 `project.workspace` 准备统一软链工作区与 `AGENTS.md`；从设置页执行 `sshHosts.stopSession` 会在远端销毁前先结算本机活跃聊天回复与任务运行。见[复盘 270](../../postmortem/270-blood-ssh-infra-upgrade-devbox-parity.md)。

[远端守护进程](../../native/server/remote_daemon.blood)允许 `~/.yuki-remote` 或 `--root` 通过软链接放到数据盘。启动时解析链接，确认目标是当前用户拥有的私有目录（`0700` 或更严格），用解析后的路径读写状态。套接字保留原地址。见[复盘 246](../../postmortem/246-remote-session-linked-root.md)。

[远端配置](../../native/server/domain_runtime_profiles_assets.blood)保存在远端根目录的 `runtime-configs.json`。配置文件本身不能是软链接。读写均限制为 1 MiB，拒绝损坏条目与重复键，更新失败保留原文件。SSH 上未设置复用偏好的旧配置沿用登录环境。显式关闭 Claude 或 Codex 的 `reuseLocalCli` 后，缺少指定路径时不执行 PATH 上的程序。指定的路径无效时直接报错。

[用户 CLI 的路径检查](../../native/server/managed_cli.blood)对 PATH 中的命令与显式指定的程序采用同一规则。末级软链接可以指向带执行位的普通文件，启动和[账号探测](../../native/server/remote_daemon_runtime_ext.blood)都沿用原路径。断链、循环、目录和无执行位的目标均不可用。该规则只适用于用户 CLI，托管 Node、adapter 载荷与配置文件仍按各自的可信边界校验。见[事故 249](../../postmortem/249-runtime-cli-symlinks.md)。

添加自定义 ACP 时，[主机](../../native/server/domain_agents_remote.blood)只向声明 `runtime.createOnly` 的守护进程转发带有 `createOnly` 的 `runtime.configure`。远端在写入前检查 ID，已存在时主机返回 `runtime_id_taken`。旧守护进程返回能力不足时提示升级，保留原有编辑和移除流程。

[远端会话启动](../../native/server/remote_daemon_runtime.blood)在执行机解析自定义 ACP 的命令、参数、原生直连程序路径以及托管 LodyAI adapter（`codex` / `claude`，声明能力 `runtime.managedAdapter`）。主机不再对 `codex` / `claude` 硬编码裸 `acp-extension-*`，而是在启动前把本机离线校验通过的跨平台 adapter 包按 SHA-256 原子同步到远端 `<remoteRoot>/adapters/<runtime>/<version>/`；远端守护进程使用 `<remoteRoot>/runtimes/node-*-<platform>-<arch>/bin/node` 或 `<remoteRoot>/node/` 下的托管 Node 启动，并注入 `CODEX_PATH` / `CLAUDE_CODE_EXECUTABLE`（缺失托管 Node 或包篡改直接失败关闭，不回退全局 PATH `node`）。主机无需为新建的 `acp.<slug>` 再保存一份命令。[定向测试](../../native/server/runtime_config_tests.blood)与[端到端回归](../../apps/host/test/blood-remote-chat-exec.test.ts)覆盖配置损坏、体积限制、撤销授权、路径覆盖与托管 adapter 同步启动（见[复盘 247](../../postmortem/247-remote-ssh-managed-adapter-launch.md)）。

## 主要运行路径

1. **连接与部署**：用户发起连接后，[domain_ssh_connect.blood](../../native/server/domain_ssh_connect.blood) 与 [host_ssh_client.blood](../../native/server/host_ssh_client.blood) 建立 OpenSSH 通道（口令经 [domain_ssh_askpass.blood](../../native/server/domain_ssh_askpass.blood) 问到页面上，答案不落盘），在远端核对目标三元组与 SHA-256 后，以原子符号链接发布 `yuki-server` 并启动 `remote-daemon`，主机通过 `remote-daemon --stdio-bridge` 收发 13 字节帧头 RPC。见[复盘 082](../../postmortem/082-ssh-deployment-temp-collision.md)、[复盘 185](../../postmortem/185-ssh-deployment-ownership.md)与[复盘 215](../../postmortem/215-ssh-concurrent-publish.md)。
2. **目录、工作区与 PR**：远端的目录浏览、Git 状态/差异、worktree 与 LayerFS 操作由 [remote_daemon_workspace.blood](../../native/server/remote_daemon_workspace.blood) 和 [remote_daemon_worktree.blood](../../native/server/remote_daemon_worktree.blood) 在执行机本地完成，规则与本机及 `@yuki/reposcan` 保持一致（[工作区聚合操作](../../packages/reposcan/src/workspace-ops.ts)、[目录遍历](../../packages/reposcan/src/project-files.ts)、[关联 PR 差异](../../packages/reposcan/src/pull-request-diff.ts)、[托管审阅](../../packages/reposcan/src/hosted-review.ts)）。远端 `worktree` 模式任务启动时由 [task_checkout_remote](../../native/server/task_checkout.blood) 经 `worktree.create` 在远端建出独立检出并回写 `task_workspace`；主机 `taskWorkspace.{status,tree,file,diff,diffBatch,search,save}` 分别走 `workspace.*`（`workspace.status` 返回标准 `{ status }` 信封并向后兼容旧版裸视图）与 `places.serve`（`{ callId, op }` 封装），见[复盘 248](../../postmortem/248-remote-task-workspace-read-failure.md)。详情查询使用执行机的登录环境与 CLI 登录态，不改用本机凭据，每个 PR 的 SSH 读取时限见[复盘 112](../../postmortem/112-linked-pr-read-timeout.md)。
3. **会话、重连与工具桥**：远端会话由 [remote_daemon_runtime.blood](../../native/server/remote_daemon_runtime.blood) 经 Blood ACP Client（[acp_client.blood](../../native/server/acp_client.blood)）与随包 Lody Adapter 启动和保活；断开 SSH 不终止正在运行的远端会话，重连时按游标回放并核对连接代次与归属（见[复盘 083](../../postmortem/083-stale-ssh-session-replay.md)、[复盘 094](../../postmortem/094-daemon-startup-ownership.md)、[复盘 095](../../postmortem/095-daemon-session-publication.md)与[复盘 237](../../postmortem/237-blood-remote-ssh-progress-quota-chat.md)）。MCP 工具调用幂等键与去重表由 [mcp_bridge.blood](../../native/core/mcp_bridge.blood) 和 [0060-mcp-tool-idempotency.sql](../../apps/host/src/migrations/0060-mcp-tool-idempotency.sql) 维护。
4. **远端多账号 Profile 与资源库**：[domain_runtime_profiles.blood](../../native/server/domain_runtime_profiles.blood) 仅传递不透明的 `profile` 引用，不跨 SSH 传输凭证或路径；远端守护进程在 `~/.yuki-remote/agent-profiles/<runtime>/<profileId>/`（强制 `0o700` 且拒绝符号链接）维护隔离账号目录，缺少能力时失败关闭，绝不静默回落到远端宿主默认登录目录。机器级 MCP 与技能管理见[设置页](../../apps/client/src/pages/settings/library/machine-library.tsx)、[domain_library.blood](../../native/server/domain_library.blood)与[共享资源库](../../packages/machine-library/src/index.ts)。
5. **定时任务常驻与同步**：远端项目定时任务通过 `schedules.bind` / `schedules.sync` / `schedules.guard` 同步到 [remote_daemon_schedules.blood](../../native/server/remote_daemon_schedules.blood)，状态原子写入 `~/.yuki-remote/schedules/state.json`，在本地主机休眠或 SSH 断连期间独立按 cron 触发并在重连后幂等拉回结果（详见[定时任务](schedules.md)与 [ADR-0013](../adr/0013-remote-schedule-changes.md)）。

[智能体编辑器](../../apps/client/src/pages/settings/agents/form.ts)一次请求 SSH 机器的运行方式清单，使用[主机批量探测](../../native/server/domain_agents_remote.blood)，本机仍按运行方式分别返回。切换机器后，先前机器的响应不再更新当前选项。

[主机](../../native/server/host_boot_ws.blood)在同一事件循环处理同步调用和心跳。[客户端](../../packages/client-transport/src/index.ts)对明确标记的同步调用（如 SSH 探测、机器资源库和删除智能体）按最早的请求期限给心跳留出等待时间。后续调用不能延长已经发出的心跳期限。连接关闭后立即拒绝等待中的调用，不重发写操作。见[心跳测试](../../packages/client-transport/test/wire.test.ts)和[切换机器测试](../../apps/client/test/agent-models.test.tsx)。

## 交互式终端

主机 PTY 默认运行 [`yuki-server pty-serve`](../../native/server/pty_serve.blood)（[domain_terminal.blood](../../native/server/domain_terminal.blood)），启动请求被拒绝时关闭控制管道，主进程退出后后台输出不能延长收尾期限（见[复盘 169](../../postmortem/169-pty-session-exit.md)）。规则层由 [Blood Wasm](../../native/core/pty.blood) 管理输入、尺寸和退出状态。

从[工作区](../workspace/README.md)标题栏的「＋」打开或重连 SSH 终端，终端显示在[中央标签](../../apps/client/src/pages/chat/center-terminal-tab.tsx)。主机在本机 PTY 里运行 `ssh -tt`（不开 BatchMode，口令在终端里直接回答），远端命令先 `cd` 到绑定目录再 exec 登录 shell，逐字引号。SSH 一侧起不来就拒绝（`no_terminal`），**绝不退回本机 shell**。

## 内嵌浏览器节点

已连接的 SSH 机器由 [remote_daemon_browser.blood](../../native/server/remote_daemon_browser.blood) / [remote_daemon_browser_exec.blood](../../native/server/remote_daemon_browser_exec.blood) 集成 `@yuki/browser-engine`，通过现有 stdio framed RPC 提供 `browser.*` 方法与推送通知，不放宽 SSH `ClearAllForwardings=yes` 策略。

- [托管无头 Chromium](../../packages/browser-engine/src/runtime.ts) 使用 2 倍原生绘制比例，[帧流](../../packages/browser-engine/src/screencast.ts)按客户端视口与 DPR 限制 JPEG 像素尺寸，验证见[真实 Chromium 测试](../../packages/browser-engine/test/chromium.integration.test.ts)。
- 仅在存在活跃远端 viewer 时开启 Screencast；单帧受 `BROWSER_FRAME_MAX_BYTES`（256 KiB）与每 viewer 单帧 `BROWSER_STREAM_ACK_WINDOW = 1` 门控。
- 主机侧由 [domain_browser.blood](../../native/server/domain_browser.blood) 与 [domain_browser_ops.blood](../../native/server/domain_browser_ops.blood) 将在线 SSH 机器登记为 `ssh:<machineId>` 节点，断连自动摘除；跨机路由时不透传本机 `workspaceRoot` 且硬拦截跨机文件上传（`browser_policy_denied`）。
- [浏览器引擎](../../packages/browser-engine/src/engine.ts)生命周期与[页签点击](../../packages/browser-engine/src/tab.ts)回归见[引擎生命周期测试](../../packages/browser-engine/test/engine-lifecycle.test.ts)与[页签回归测试](../../packages/browser-engine/test/aria-and-tab.test.ts)。

## 机器与会话轻量资源监控

Linux 平台上的 [Blood Broker](../../native/server/broker_resources.blood) 与远端守护进程通过 `machine.resources` 提供机器级低频快照与按需会话进程树监控（考虑 cgroup v2 上限、可回收缓存和压力），规则层由 [Blood](../../native/core/sysmon.blood) 批量解析根进程归属。缺少远端资源采样时，机器仍可在线，未声明该能力的远端返回 `sessionsSupported: false`。跨平台规则回归见 [sysmon.test.ts](../../packages/native/test/sysmon.test.ts)。

## 约束

- 参数以数组传给 `ssh`。远端脚本是 `sh -c` 加逐字引号。`ProxyCommand` 和 `Match exec` 仍会由登录 shell 在本机执行，所以只接受用户自己看得懂的配置。
- 探测与目录浏览脚本（[ssh_places.blood](../../native/server/ssh_places.blood)）只读，不删机器上的东西；上传脚本仅清理本次独占创建的暂存目录。
- 密码和私钥内容不写入主机状态，也不进日志。
- 别的机器上的智能体不能进这台机器的项目（`agent_other_machine`）。主机没连着时不开工（`machine_offline`）。
- 远端程序的环境在守护进程里再探一次登录 shell（[login_env.blood](../../native/server/login_env.blood)），不把 SSH 会话变量带进去。
- 目录截断和排序与本地共用[目录列表](../../packages/places/src/listing.ts)。

## 连接独立 Devbox

「打开独立主机」切换整台 Yuki Host。Mac 上已有的 SSH 远端任务仍由 Mac 的数据库管理。新入口在 Devbox 上保存身份、设备、项目和任务，SSH 断开只结束这条连接。手机单独配对 Devbox 后，即使 Mac 关机也可向 Devbox 发指令。Devbox 必须保持运行，并能访问所用的智能体与[中继](relay.md)。

### 在 Linux 上安装

选择一个稳定的仓库检出目录，使用需要运行任务的普通用户。准备 Node 24、仓库指定的 pnpm、用户级 systemd 和本机所需的 Agent CLI。先用这个账号完成 CLI 登录。以下命令在仓库根目录执行。

```sh
pnpm install --frozen-lockfile
pnpm devbox install
pnpm devbox status
pnpm devbox logs
loginctl show-user "$(id -u)" -p Linger
```

[安装器](../../scripts/devbox.mjs)写入用户服务 `yuki-devbox.service` 和 `~/.local/bin/yuki-devbox`。服务启动 [Host](../../apps/host/src/main.ts) 的 `--devbox` 模式（交由原生 `yuki-server host --devbox` 执行，见 [host_devbox.blood](../../native/server/host_devbox.blood)）。它使用 `~/.yuki-devbox`、临时回环端口与独立访问令牌。服务目录应由当前用户所有，权限 `0700`，单写者锁阻止同一目录的第二个 Host 启动。私有 `host.sock` 只接受本用户访问，不能通过反向代理或端口转发公开。

### 连接与恢复

1. 在桌面端「设置 → 机器」登记 SSH 主机，核实指纹，确保非交互公钥登录可用。选「打开独立主机（仅 SSH）」即可在没有 Relay 的情况下配对。
2. 手机访问需要 Devbox 已连接到手机可达的中继。首次在 Devbox 上通过标准输入配置 WSS 注册密钥，此后在桌面端「设置 → 手机远程连接」找到已连接的 Devbox，点「配对手机」。也可以从「设置 → 机器」发起。两处都由 [domain_relay_devbox.blood](../../native/server/domain_relay_devbox.blood) 经 SSH 向 Devbox 请求二维码和短期链接。
3. 桌面端选择「打开独立主机（SSH 优先）」时，按 [Blood 选路](../../native/transport/route.blood)仅在收到远端数据之前、OpenSSH 确认网络故障时授权回退。认证失败、指纹变化和撤销不能触发回退。[客户端](../../apps/client/src/services/paired-connection.ts)只在 SSH 建连前收到 `4410` 时尝试一次中继，见[重试与授权测试](../../apps/client/test/mobile-wake.test.tsx)。
4. 首次 SSH 配对丢失确认时，桌面用保存的设备密钥签名重连。仅当主机明确回复设备未登记时才重试原配对。撤销和身份不符时停止自动重试。

```sh
pnpm devbox relay wss://relay.example.org < /path/to/join-secret
pnpm devbox pair
```

## 现有验证命令

- 原生单测与远程守护进程回归：`node scripts/native.mjs server:test`（覆盖 [ssh_progress_tests.blood](../../native/server/ssh_progress_tests.blood)、[ssh_pty_tests.blood](../../native/server/ssh_pty_tests.blood)、[ssh_w13_tests.blood](../../native/server/ssh_w13_tests.blood)、[w3a5_ssh_client_tests.blood](../../native/server/w3a5_ssh_client_tests.blood)、[w3a6_ssh_domain_tests.blood](../../native/server/w3a6_ssh_domain_tests.blood)、[remote_chat_exec_tests.blood](../../native/server/remote_chat_exec_tests.blood)、[remote_quota_tests.blood](../../native/server/remote_quota_tests.blood) 与 [remote_browser_sched_parity_tests.blood](../../native/server/remote_browser_sched_parity_tests.blood)）。
- Host / 跨平台协议与打包回归：
  - [packages/remote-protocol/test/protocol.test.ts](../../packages/remote-protocol/test/protocol.test.ts)
  - [packages/reposcan/test/workspace-image.test.ts](../../packages/reposcan/test/workspace-image.test.ts)
  - [packages/native/test/sysmon.test.ts](../../packages/native/test/sysmon.test.ts)
  - [apps/host/test/blood-remote-stdio-bridge.test.ts](../../apps/host/test/blood-remote-stdio-bridge.test.ts)
  - [apps/host/test/blood-w13-07-ssh.test.ts](../../apps/host/test/blood-w13-07-ssh.test.ts)
  - [apps/host/test/blood-ssh-progress.test.ts](../../apps/host/test/blood-ssh-progress.test.ts)
  - [apps/host/test/blood-remote-chat-exec.test.ts](../../apps/host/test/blood-remote-chat-exec.test.ts)
  - [apps/host/test/blood-remote-quota.test.ts](../../apps/host/test/blood-remote-quota.test.ts)
  - [apps/host/test/blood-w13-08-devbox-relay.test.ts](../../apps/host/test/blood-w13-08-devbox-relay.test.ts)
  - [scripts/mac-desktop-host.test.mjs](../../scripts/mac-desktop-host.test.mjs) 与 [scripts/mac-release.test.mjs](../../scripts/mac-release.test.mjs)
  - [apps/client/test/ssh-hosts.test.tsx](../../apps/client/test/ssh-hosts.test.tsx) 与 [apps/client/test/machine-library.test.tsx](../../apps/client/test/machine-library.test.tsx)
