export const machinesMessages = {
  layerTitle: ["LayerFS workspaces", "LayerFS 工作空间"],
  layerAutomatic: [
    "New tasks use the LayerFS installation on this machine",
    "新任务自动使用本机已有的 LayerFS",
  ],
  layerEnabled: ["Enabled for new tasks", "新任务已启用 LayerFS"],
  layerDisabled: ["New tasks use Git worktree", "新任务使用 Git worktree"],
  layerAvailable: [
    "LayerFS is installed. Verify a mount to enable it",
    "已安装 LayerFS，验证挂载后可启用",
  ],
  layerInstallable: [
    "Download LayerFS to this machine and verify a test mount",
    "下载 LayerFS 到这台机器并验证挂载",
  ],
  layerInstalling: [
    "Preparing LayerFS and checking a test mount…",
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
    "No LayerFS package is configured for this machine",
    "尚未为这台机器配置 LayerFS 安装包",
  ],
  layerLocked: [
    "LayerFS is disabled by the machine configuration",
    "这台机器的配置已禁用 LayerFS",
  ],
  layerVerifyFailed: [
    "LayerFS verification failed. Settings were kept",
    "LayerFS 验证失败，已保留原设置",
  ],
  layerChecksumFailed: [
    "The downloaded package failed verification",
    "下载的安装包未通过校验",
  ],
  layerDownloadFailed: [
    "Could not download or unpack LayerFS",
    "无法下载或解压 LayerFS",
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
    "Could not confirm the LayerFS settings",
    "无法确认 LayerFS 设置",
  ],
  layerInstall: ["Install and enable", "安装并启用"],
  layerVerify: ["Verify mount", "验证挂载"],
  layerEnable: ["Enable LayerFS", "启用 LayerFS"],
  layerDisable: ["Disable LayerFS", "停用 LayerFS"],
  layerRecheck: ["Check again", "重新检查"],
  layerScope: [
    "Existing tasks keep their workspaces. Snapshots include ignored files created in the task",
    "已有任务继续使用原工作空间。快照包含任务中新写入的忽略文件",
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
} as const;
