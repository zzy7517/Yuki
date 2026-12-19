# SSH 主机

## 职责与边界

一台 SSH 主机是用户登记的另一台机器。主机用系统的 `ssh` 连上去，把 `apps/remote` 放到那台机器的 `~/.yuki-remote/`，然后让目录、仓库、克隆、worktree 和会话在那边回答。本机不替那台机器读文件，也不在本机跑它的编码 CLI。

不在这一页里的：任务规则本身（[任务](tasks.md)）、会话如何折事件（[会话引擎](sessions.md)）。

## 事实来源

- 登记、连接状态、重连和「这台机器有什么」：`SshHosts`（`apps/host/src/ssh/hosts.ts`）。
- 留着的主连接和一次 `ssh` 子进程：`apps/host/src/ssh/run.ts`。
- 把远端程序送上去并接上：`apps/host/src/ssh/deploy.ts`。
- 本机这边看远端运行时的瘦客户端：`ThinRuntime`、`RemoteRuntimes`（`apps/host/src/ssh/runtimes.ts`）。
- 远端进程：`apps/remote/src/daemon/daemon.ts`，git 与 worktree 用 `@yuki/reposcan`（`apps/remote/src/daemon/services.ts` 里的 `gitEnv`）。

## 主要运行路径

1. 用户点连接。`SshHosts` 起一条没有命令的 `ssh -N` 主连接（`run.ts`）。要口令时经 askpass 问到页面上，答案不落盘。
2. 连上之后 `deploy.ts` 按阶段把远端程序放到 `~/.yuki-remote/versions/`，核对哈希，再脱离这条 SSH 会话启动守护进程。
3. 之后的目录、仓库和 worktree 由守护进程在那台机器上答，规则与本机同一份 `@yuki/reposcan`。
4. 在那边建的智能体，会话在那边开。主机这边的 `ThinRuntime` 只转发，`--version` 和安装情况都在那边问。
5. 点断开不打断正在跑的会话。主机自己停时先收掉它起的 ssh 主连接。

远端的 `worktree.create`、`worktree.checkpoint`、`worktree.inspect` 和 `worktree.remove` 由 daemon 在执行机本地处理。[任务工作空间](tasks.md#layerfs-工作空间)的 LayerFS 探测、挂载和保存都在远端进行。主机不传项目文件或本机工具路径，部署远端程序也不安装 LayerFS。

主机收到 `layerfs.guide` 时向支持 `worktree.layerGuide` 的远端程序查询执行机检查结果。旧程序仅返回原有状态，无法查询时保留离线或升级提示。主机不会将本机的系统和安装建议套用到远端。

用户在 SSH 主机详情点击安装时，[主机](../../apps/host/src/product.ts) 核对远端程序声明的 `worktree.layerfs` 和平台，只发送该平台的包信息。离线包由 [sendLayerPackage](../../apps/host/src/ssh/deploy.ts) 通过 SSH 传到远端用户目录。在线包由[远端服务](../../apps/remote/src/daemon/services.ts)下载。两者都会在远端校验 SHA-256 并试挂载。旧程序提示重连，离线时不能安装。[SSH 测试](../../apps/host/test/layerfs.test.ts)覆盖传输和两端设置隔离。

主机重启接回会话或同一会话 ID 重新开流时，[RemoteRuntimes](../../apps/host/src/ssh/runtimes.ts) 从守护进程保留的第一条记录回放，保留远端序号与转录进度对齐。回放过程中出现断号、提前关闭或等不到目标记录时，主机会报告恢复失败。

## 约束

- 参数以数组传给 `ssh`。远端脚本是 `sh -c` 加逐字引号。`ProxyCommand` 和 `Match exec` 仍会由登录 shell 在本机执行，所以只接受用户自己看得懂的配置。
- 密码和私钥内容不写入主机状态，也不进日志。
- 别的机器上的智能体不能进这台机器的项目（`agent_other_machine`）。主机没连着时不开工（`machine_offline`）。
- 远端程序的环境在守护进程里再探一次登录 shell，不把 SSH 会话变量带进去。

## 现有验证命令

- 不起真 ssh 的：`apps/host/test/ssh.test.ts`、`ssh-connection.test.ts`、`ssh-agents.test.ts`、`ssh-remote.test.ts`、`ssh-replay.test.ts`（`pnpm test` 会跑到）。
- 对着实验 sshd 的：`apps/host/test/ssh.lab.test.ts`、`ssh.remote.lab.test.ts`。没有 `YUKI_SSH_LAB` / `YUKI_REMOTE_LAB` 时跳过。
- 远端程序自己：`apps/remote/test/`。
