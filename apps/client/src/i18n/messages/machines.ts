export const machinesMessages = {
  layerShowCommand: ["Show command", "查看命令"],
  layerRetry: ["Retry setup", "重试启用"],
  layerTarget: [
    "{{machine}} · New isolated tasks use {{engine}}",
    "{{machine}} · 新隔离任务使用 {{engine}}",
  ],
  layerMachineScope: [
    "Applies to new isolated tasks in all projects on this machine. Existing tasks stay unchanged",
    "仅影响该机所有项目的新隔离任务，已有任务不变",
  ],
  layerDevice: ["FUSE device", "FUSE 设备"],
  layerHelper: ["FUSE 3 helper", "FUSE 3 工具"],
  layerProgram: ["LayerFS", "LayerFS"],
  layerSharedStorage: ["Shared baselines and snapshots", "共享基线与快照"],
  layerWritableStorage: [
    "Writable layers ({{count}})",
    "写入层（{{count}} 个）",
  ],
  layerDatabaseTotal: ["Database disk usage", "数据库占用合计"],
  layerStorageNote: [
    "Includes all projects on this machine and space reserved by the databases. Disabling LayerFS keeps this data",
    "含该机所有项目和数据库预留空间，停用 LayerFS 后仍会保留",
  ],
  layerMountSlots: ["Mount slots", "挂载槽位"],
  layerMountSlotsValue: ["{{used}} / {{max}}", "{{used}} / {{max}}"],
  layerMountLimit: ["Mount limit", "挂载上限"],
  layerLimitSave: ["Save limit", "保存上限"],
  layerLimitSaving: ["Saving…", "正在保存…"],
  layerLimitSaved: [
    "LayerFS mount limit updated to {{max}}",
    "LayerFS 挂载上限已更新为 {{max}}",
  ],
  layerLimitInvalid: [
    "Enter a whole number from 1 to 256",
    "请输入 1 到 256 之间的整数",
  ],
  layerLimitIdleHint: [
    "Range 1 to 256. Takes effect the next time the daemon starts",
    "允许范围 1 到 256，下次启动守护进程时生效",
  ],
  layerLimitDaemonHint: [
    "Range 1 to 256. Unmount active workspaces and wait for the daemon to exit idle before changing",
    "允许范围 1 到 256。守护进程运行中不可修改，需先卸载挂载并等待空闲退出",
  ],
  layerLimitInUseMounted: [
    "{{count}} workspace(s) are still mounted. Unmount them in Settings → Workspaces and wait for the daemon to exit idle",
    "当前仍有 {{count}} 个工作区挂载中。请先在「设置 → 工作区」卸载挂载并等待守护进程空闲退出",
  ],
  layerLimitInUseIdle: [
    "The host daemon is winding down while idle. Try saving again shortly",
    "后台守护进程正在空闲退出，请稍后再试",
  ],
  layerLimitSaveFailed: [
    "Could not update the LayerFS mount limit",
    "没能更新 LayerFS 挂载上限",
  ],
  layerReady: ["Ready", "可用"],
  layerUnavailable: ["Unavailable", "不可用"],
  layerDetected: ["Detected", "已检测到"],
  layerMissing: ["Not detected", "未检测到"],
  layerPermission: ["Check permissions", "需检查权限"],
  layerUser: [
    "Run Yuki as a regular user on this machine",
    "请用普通用户在这台机器上运行 Yuki",
  ],
  layerDisk: [
    "Use a local ext4, XFS or Btrfs disk for task workspaces",
    "请将任务目录放在本地 ext4、XFS 或 Btrfs 磁盘上",
  ],
  layerPlatform: [
    "Use a Linux or macOS machine with x64 or arm64",
    "请选择 x64 或 arm64 的 Linux 或 macOS 机器",
  ],
  layerRunCommand: [
    "Ask an administrator to run the FUSE 3 command on this machine, then check again",
    "请管理员在这台机器上运行 FUSE 3 安装命令，再点「重新检查」",
  ],
  layerAdminFuse: [
    "Ask an administrator to install FUSE 3 on this machine, then check again",
    "请管理员在这台机器上安装 FUSE 3，再点「重新检查」",
  ],
  layerHelperAccess: [
    "Ask an administrator to check that fusermount3 is executable, owned by root and setuid",
    "请管理员检查 fusermount3 的执行权限、root 所有权和 setuid 设置",
  ],
  layerDeviceAccess: [
    "Ask an administrator to allow this account to read and write /dev/fuse",
    "请管理员允许当前账号读写 /dev/fuse",
  ],
  layerCopyCommand: ["Copy command", "复制命令"],
  layerReadGuide: ["View setup guide", "查看安装说明"],
  layerTitle: ["LayerFS workspaces", "LayerFS 工作空间"],
  layerAutomatic: [
    "Already in use. You can verify the existing installation",
    "正在使用已有的 LayerFS，可验证挂载",
  ],
  layerEnabled: ["LayerFS enabled", "已启用 LayerFS"],
  layerDisabled: [
    "LayerFS is installed and disabled",
    "已安装 LayerFS，当前已停用",
  ],
  layerAvailable: [
    "LayerFS is installed. Verify a mount to enable it",
    "已安装 LayerFS，验证挂载后可启用",
  ],
  layerInstallable: [
    "Ready to install. Yuki checks the mount before enabling LayerFS",
    "安装后自动验证挂载，通过后启用 LayerFS",
  ],
  layerInstalling: [
    "Setting up LayerFS and checking the mount…",
    "正在准备 LayerFS 并验证挂载…",
  ],
  layerDisabling: ["Disabling LayerFS…", "正在停用 LayerFS…"],
  layerChecking: ["Checking this machine…", "正在检查这台机器…"],
  layerUnsupported: [
    "Check the operating system, user and workspace disk. Git worktree remains available",
    "请检查系统、用户和工作盘，仍可使用 Git worktree",
  ],
  layerNeedsFuse: [
    "Ask an administrator to install FUSE 3 and allow access to /dev/fuse",
    "请管理员安装 FUSE 3，并允许访问 /dev/fuse",
  ],
  layerNoPackage: [
    "No package is available for this machine. Ask the Yuki administrator about an offline package",
    "暂无适用的安装包，请联系 Yuki 管理员提供离线包",
  ],
  layerLocked: [
    "LayerFS is disabled by the machine configuration",
    "这台机器的配置已禁用 LayerFS",
  ],
  layerVerifyFailed: [
    "Mount check failed. Settings are unchanged. Ask an administrator to check mount permissions",
    "挂载验证未通过，已保留原设置。请管理员检查挂载权限",
  ],
  layerChecksumFailed: [
    "Package verification failed. Ask the Yuki administrator to check the package",
    "安装包未通过校验，请 Yuki 管理员核对安装包",
  ],
  layerDownloadFailed: [
    "Could not get or unpack LayerFS. Check the connection and disk space",
    "无法获取或解压安装包，请检查网络和磁盘空间",
  ],
  layerOffline: [
    "Connect this machine to manage LayerFS",
    "连接这台机器后可管理 LayerFS",
  ],
  layerUpgrade: [
    "Reconnect to update the remote program",
    "重新连接以更新远端程序",
  ],
  layerFailed: [
    "Could not confirm LayerFS settings. Check the connection and check again",
    "无法确认 LayerFS 设置，请确认连接后重新检查",
  ],
  layerInstall: ["Install and enable", "安装并启用"],
  layerVerify: ["Verify mount", "验证挂载"],
  layerEnable: ["Enable LayerFS", "启用 LayerFS"],
  layerDisable: ["Disable LayerFS", "停用 LayerFS"],
  layerRecheck: ["Check again", "重新检查"],
  layerScope: [
    "Snapshots include ignored files created by the task",
    "快照包含任务中新写入的忽略文件",
  ],
  layerAskAgent: ["Ask the agent to install", "让智能体来安装"],
  layerNoPackageAgent: [
    "No package is available. A Worker can build LayerFS from source and ask for approval in a separate task",
    "暂无安装包。智能体可在独立任务中向你确认后从源码安装",
  ],
  layerNoPackageChat: [
    "Open a free chat so an agent can install LayerFS into Yuki's managed folder and enable it automatically",
    "直接打开自由聊天，让智能体安装到 Yuki 托管目录并在完成后自动验证启用",
  ],
  layerNeedsFuseChat: [
    "FUSE 3 needs setup on this machine. Open a free chat to let an agent handle it with your approval, or copy the command",
    "这台机器还需配置 FUSE 3。可直接打开自由聊天让智能体在确认后处理，或手动复制命令",
  ],
  layerChatTitle: [
    "Install LayerFS · {{machine}}",
    "安装 LayerFS · {{machine}}",
  ],
  layerChatCreated: ["Opened LayerFS installation chat", "已打开安装自由聊天"],
  layerNeedAgent: [
    "Choose an available agent or runtime on this machine",
    "请选择这台机器上可用的智能体或运行方式",
  ],
  layerAskChatFailed: [
    "Could not open the installation chat. Check the connection",
    "没能打开安装会话，请检查连接",
  ],
  layerTaskTitle: ["Install LayerFS", "安装 LayerFS"],
  layerTaskCreated: ["Installation task created", "已创建安装任务"],
  layerNeedProject: [
    "Add an accessible local folder to an active project",
    "请先为未归档的项目添加可访问的本机目录",
  ],
  layerPickProject: [
    "Choose a project for the installation task",
    "选择安装任务所属的项目",
  ],
  layerNeedWorker: [
    "Choose an available Worker on this machine or set up a runtime in Settings",
    "请选择本机可用的执行者，或在设置里配置运行方式",
  ],
  layerCheckTask: [
    "Check the project and Worker of the existing installation task",
    "请检查已有安装任务的项目和执行者",
  ],
  layerInstallPrompt: [
    "Install LayerFS from source on this machine ({{machine}}). First inspect the OS, architecture, free space, tools and FUSE support. Report your findings before making changes. Ask me in this task where to build and where to install permanently. Keep both outside project repositories and task workspaces. Ask and wait for approval before each sudo command, system package installation or image pull. Stop on refusal. Never change /dev/fuse or fusermount3 permissions. Follow https://github.com/Ephemeral-AI-Lab/layerfs/blob/v2.0.0/docs/install/README.md at tag v2.0.0. On Linux seal the Linux bundle. Keep the daemon and bundle beside the binary and make layerfs discoverable on the Yuki host process PATH. Run layerfs --version here to confirm the program works. Report only what you verified. Remind me to check again in Settings → Beta and verify the mount before reporting enablement.",
    "请在这台机器（{{machine}}）上从源码安装 LayerFS。先检查系统、架构、磁盘空间、工具链和 FUSE 支持，报告结果后再做更改。在本任务里先问我构建目录和持久安装目录，两者都要放在项目仓库和任务工作区之外。每次使用 sudo、安装系统包或拉取镜像前都要单独询问并等我同意，拒绝即停。不要修改 /dev/fuse 或 fusermount3 的权限。按官方指南 https://github.com/Ephemeral-AI-Lab/layerfs/blob/v2.0.0/docs/install/README.md 使用 v2.0.0 标签。Linux 上还要封装 Linux bundle。让 daemon 和 bundle 与程序放在一起，确保 Yuki 主机进程能在 PATH 中找到 layerfs。在本机运行 layerfs --version 确认程序可用。只报告已验证的结果，提醒我回「设置 → Beta」点「重新检查」，验证挂载通过后才能说已启用",
  ],
  layerAskAgentFailed: [
    "Could not open the installation task. Check the connection",
    "没能打开安装任务，请检查连接",
  ],
  machinePrimary: ["Primary", "本机"],
  machineOnline: ["Online", "在线"],
  machineOffline: ["Offline", "离线"],
  machinePending: ["Awaiting approval", "等待批准"],
  machineNeedsUpdate: ["Needs update", "需要更新"],
  machineUpdatingTo: ["Updating to {{version}}…", "正在更新到 {{version}}…"],
  machineUpdatedTo: ["Updated to {{version}}", "已更新到 {{version}}"],
  machineUpdatedToast: [
    "{{name}} updated to {{version}}",
    "{{name}} 已更新到 {{version}}",
  ],
  machineUpdateFailed: ["Update failed", "更新失败"],
  machineLastSeen: ["Last seen {{time}}", "最后在线 {{time}}"],
  machineActions: ["Actions for {{name}}", "{{name}} 的操作"],
  machineMenuRename: ["Rename", "重命名"],
  machineMenuUpdate: ["Update now", "立即更新"],
  machineMenuRemove: ["Remove", "移除"],
  machineRenameTitle: ["Rename {{name}}", "重命名 {{name}}"],
  machineSystem: ["System", "操作系统"],
  machineFolder: ["Folder", "目录"],
  machineBuild: ["Build", "版本"],
  agentsRunOnThatMachineWith: [
    "Agents run on that machine with full permissions. Only connect machines meant for work.",
    "智能体会在那台机器上以完全权限运行，请只接入专门用来干活的机器。",
  ],
  machineFingerprint: ["Machine fingerprint", "机器指纹"],
  machineName: ["Machine name", "机器名称"],
  pasteTheFingerprintFromTheTerminal: [
    "Paste the fingerprint from the terminal",
    "粘贴终端里打印的指纹",
  ],
  removeMachine: ["Remove machine", "移除机器"],
  removeMachine2: ["Remove machine?", "移除机器？"],
  removeMachineWarning: [
    "Permanently remove {{name}}? Its projects, conversations, and all agents pinned to it (built-in agents among them) will be deleted.",
    "确定永久移除 {{name}}？该机器上的项目、对话以及所有绑定到它的智能体（包括绑定的内置智能体）都会被删除。",
  ],
  removeMachineLoading: [
    "Checking what will be deleted…",
    "正在检查将被删除的内容…",
  ],
  removeMachineNoDependents: [
    "No pinned agents, projects, or conversations on this machine",
    "这台机器上没有绑定的智能体、项目或对话",
  ],
  removeMachineAgents: [
    "Pinned agents ({{count}})",
    "绑定的智能体（{{count}}）",
  ],
  removeMachineAgentExternal: [
    "{{name}} ({{runtime}})",
    "{{name}}（{{runtime}}）",
  ],
  removeMachineProjects: ["Projects ({{count}})", "项目（{{count}}）"],
  removeMachineConversations: [
    "Conversations ({{count}})",
    "对话（{{count}}）",
  ],
  removeMachineArchivedTag: ["{{name}} (archived)", "{{name}}（已归档）"],
  removeMachineActiveWork: [
    "Will stop {{runs}} active run(s) and {{replies}} active reply(ies).",
    "将立即停止 {{runs}} 个运行中的任务和 {{replies}} 条进行中的回复。",
  ],
  runningOnThisMachine: ["Running on this machine", "在这台机器上运行"],
  updateMachine: ["Update machine", "更新机器"],
  machineRunWorking: ["Working", "运行中"],
  updateMachineTo: ["Update to {{version}}", "更新到 {{version}}"],
  wantsToConnectPasteTheFingerprint: [
    "{{name}} wants to connect. Paste the fingerprint from its terminal.",
    "{{name}} 请求连接。请粘贴它的终端中显示的指纹。",
  ],
  workingWithCount: ["#{{number}} · Working", "#{{number}} · 运行中"],
  nothingRunningOnThisMachine: [
    "Nothing is running on this machine",
    "现在没有任务在这台机器上运行",
  ],
  loadingMachines: ["Loading machines…", "正在读取机器…"],
  machinesDidNotLoad: ["Machines didn't load", "机器没加载出来"],
  noMachinesYet: ["No machines yet", "还没有机器"],
  noMachinesYetHint: [
    "Add a machine so agents can run on it",
    "添加一台机器，智能体就能在上面运行",
  ],
  runtimesNoneFound: [
    "No runtimes found on {{name}}",
    "{{name}} 上没找到运行方式",
  ],
  runtimesHostUnsupported: [
    "This host can't list runtimes yet. Updating the host adds it.",
    "这台主机还不能列出运行方式。更新主机后就能用。",
  ],
  machineResourcesTitle: ["Resources", "资源占用"],
  machineResourceCpu: ["CPU", "CPU"],
  machineResourceMemory: ["Memory", "内存"],
  machineResourceDisk: ["Disk", "磁盘"],
  machineResourceCpuShort: ["CPU {{percent}}%", "CPU {{percent}}%"],
  machineResourceCpuCores: ["{{cores}} cores", "{{cores}} 核"],
  machineResourceCpuDetail: [
    "{{percent}}% · {{used}} / {{cores}} cores",
    "{{percent}}% · {{used}} / {{cores}} 核",
  ],
  machineResourceMemShort: [
    "Mem {{used}} / {{total}}",
    "内存 {{used}} / {{total}}",
  ],
  machineResourceMemDetail: [
    "{{used}} / {{total}} ({{percent}}%)",
    "{{used}} / {{total}}（{{percent}}%）",
  ],
  machineResourceDiskShort: ["Disk {{free}} free", "磁盘 {{free}} 可用"],
  machineResourceDiskDetail: [
    "{{free}} free / {{total}}",
    "{{free}} 可用 / {{total}}",
  ],
  machineResourcePressureWarning: ["Memory pressure", "内存紧张"],
  machineResourcePressureCritical: ["Memory critical", "内存告急"],
  machineResourceHighCpu: ["High CPU", "CPU 偏高"],
  machineResourceLowDisk: ["Low disk", "磁盘空间不足"],
  machineResourceCriticalDisk: ["Disk nearly full", "磁盘即将耗尽"],
  machineResourceSessionsTitle: ["Active session resources", "活跃会话资源"],
  machineResourceNoSessions: [
    "No active session processes",
    "当前没有活跃会话进程",
  ],
  machineResourceSessionProc: ["{{count}} proc", "{{count}} 进程"],
  machineResourceSessionShared: ["Shared", "共享进程"],
  machineResourceSessionTask: [
    "#{{number}} {{title}}",
    "#{{number}} {{title}}",
  ],
  machineResourceSessionCpu: ["CPU {{percent}}%", "CPU {{percent}}%"],
  machineResourceSessionsTruncated: [
    "Showing top {{shown}} of {{total}} active sessions",
    "仅显示前 {{shown}} / {{total}} 个活跃会话",
  ],
} as const;
