# 启用 LayerFS

打开 Git 项目概述里的「LayerFS 工作空间」，或进入「设置 → Beta」（多主机时先选择对应机器）。看清机器名，点 **安装并启用**。如果已经装好，点 **启用 LayerFS**。打开页面只会检查，安装时 Yuki 会自动核对安装包，在这台机器上试挂载、保存并卸载，通过后才启用。

设置影响这台机器上所有项目的新隔离任务。已有任务不变。点「停用 LayerFS」可让新隔离任务使用 Git worktree。LayerFS 快照包含任务中新写入的忽略文件，请勿在任务中写入凭据。

## 从 2.0.0 升级

Yuki 的安装和启用验证使用 [LayerFS 2.0.1](https://github.com/Ephemeral-AI-Lab/layerfs/releases/tag/v2.0.1)。更新 Yuki 不会自动替换已安装的 LayerFS。

1. 在对应执行机上保存并正常卸载工作区，等守护进程退出。
2. 按原安装方式一起更新 CLI、daemon 和 Linux 所需的 bundle。若由管理员提供安装包，请联系管理员更新。保留 `worktrees/.layerfs/runtime` 和任务记录。
3. 用 Yuki 实际调用的程序运行 `layerfs --version`，确认输出为 `layerfs 2.0.1`。智能体托管安装的程序在 `worktrees/.layerfs/tools/local/bin/layerfs`，可能不在 `PATH` 中。回到「设置 → Beta」重新检查。

Yuki 默认创建的 SQLite Store 沿用原格式。若另有 PostgreSQL Store，请先阅读[上游升级说明](https://github.com/Ephemeral-AI-Lab/layerfs/releases/tag/v2.0.1#before-you-update)，备份数据库并更新所有连接该 Store 的机器。PostgreSQL 迁移不可逆，Yuki 不会自动执行。

## 没看到安装按钮时

- **已在使用 LayerFS**。自动检测到的程序也可以点「验证挂载」。
- **机器离线**。在「设置 → 机器」连接对应的 SSH 主机，再查看状态。中途断开时先重连确认结果。
- **需要管理员**。点「查看命令」可复制给管理员运行，或直接点「让智能体来安装」在临时会话中由智能体确认后协助处理。若提示设备或权限问题，请管理员检查该机的 FUSE 配置。
- **暂无适用的安装包**。目前 Yuki 还没有发布预编译包。可以直接点「让智能体来安装」打开临时会话自动安装，也可以将机器名称和「详情」里的系统信息交给 Yuki 管理员，由管理员[提供离线包](layerfs-release.md)。可以继续用 Git worktree。
- **安装或验证未通过**。按页面提示处理网络、磁盘、安装包或挂载权限问题，再重试。验证未通过不会改变原设置。

支持普通用户运行的 Linux 和 macOS（x64 或 arm64），需要 Git 和 tar。Linux 任务盘须为本地 ext4、XFS 或 Btrfs，macOS 以试挂载为准。

## 让智能体来安装

机器在线、处于缺少安装包或缺少 FUSE 3 状态且主机支持 `layerfs.installChat` 时，在「设置 → Beta」或项目概述点「让智能体来安装」会直接打开一条独立的临时安装会话（无需选择项目，也不会写入任何项目的任务看板）。若该机器上还没有可用智能体，面板会就地提示选择或配置一个运行方式。同一台机器已有未归档的安装会话时会直接回到该会话。

会话创建后会自动发送针对当前系统和架构的安装指引，固定使用 Yuki 托管目录（`worktrees/.layerfs/build` 作为临时构建目录，安装到 `worktrees/.layerfs/tools/local`），不再追问构建与安装路径，也无需修改 `PATH`。每次使用 sudo、安装系统包或拉取镜像前仍会先征得同意，拒绝即停，不更改 `/dev/fuse` 或 `fusermount3` 的权限。

智能体回复完成后，Yuki 会自动检测托管目录中的 `layerfs` 并执行试挂载、保存和卸载验证。通过后自动启用并在会话中发出系统提示。若验证未通过，会在会话中显示具体报错，方便继续排查。

新安装使用独立会话。升级前已创建的安装任务仍可从原看板打开，在原目录继续执行和回答问题。
