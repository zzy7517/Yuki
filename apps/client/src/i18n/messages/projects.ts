export const projectsMessages = {
  createLogicalProject: ["Create", "创建"],
  workingDirectories: ["Working directories", "工作目录"],
  noProjectDirectories: ["No directories", "尚未关联目录"],
  directoryCount: ["{{count}} directories", "{{count}} 个目录"],
  needProjectDirectory: [
    "Link a directory on the project page first",
    "请先在项目页关联工作目录",
  ],
  pickDirectory: ["Select at least one directory", "至少选择一个目录"],
  startDirectory: ["Start here", "起始目录"],
  projectChatLocation: [
    "Project workspace · {{count}} directories",
    "项目工作空间 · {{count}} 个目录",
  ],
  projectChatDirectories: [
    "The Leader and Workers share a workspace linked to these folders. Edits change the original files.",
    "Leader 和 Worker 从同一个工作空间访问这些目录。通过链接修改文件会直接改动原文件。",
  ],
  primaryDirectory: ["Primary", "主目录"],
  makePrimaryDirectory: ["Make primary", "设为主目录"],
  directoryMoveUp: ["Move up", "上移"],
  directoryMoveDown: ["Move down", "下移"],
  manageDirectory: ["Manage {{name}}", "管理 {{name}}"],
  linkDirectory: ["Link directory", "关联目录"],
  linkDirectoryNote: [
    "You can share this directory across projects.",
    "同一个目录可以关联到多个项目。",
  ],
  unlinkDirectory: ["Unlink directory", "解除关联"],
  unlinkDirectoryNote: [
    "Unlink {{path}} from this project? Files and other projects stay unchanged.",
    "要从此项目解除与 {{path}} 的关联吗？文件和其他项目不受影响。",
  ],
  directoryInUse: [
    "Used by {{conversations}} chats and {{tasks}} tasks. This directory must stay linked.",
    "还有 {{conversations}} 个会话和 {{tasks}} 个任务使用此目录，暂时无法解除关联。",
  ],
  directoryChanged: [
    "Directories changed. Check your selection.",
    "工作目录已变更，请重新选择",
  ],
  directoryMachine: [
    "Choose a directory on this project's machine",
    "请选择项目所在机器上的目录",
  ],
  newEmptyProject: ["Create empty project", "创建空项目"],
  ngOneProject: [
    "Choose a project or skip for a general chat",
    "选择一个项目，或跳过创建自由聊天",
  ],
  ngOneGroupProject: [
    "Choose one project for this group chat",
    "选择群聊所属的项目",
  ],
  ngDirectoryOrder: [
    "Select in order. Sessions start in the first directory.",
    "按顺序选择，成员从第一个目录开始工作。",
  ],
  /* The list */
  projectsSearch: ["Search projects", "搜索项目"],
  projectsSearchPlaceholder: ["Name or path", "名称或路径"],
  projectScopeAll: ["All", "全部"],
  projectScopeActive: ["Active", "未归档"],
  projectScopeArchived: ["Archived", "已归档"],
  addProject: ["Add project", "添加项目"],
  projectsEmptyTitle: ["No projects yet", "还没有项目"],
  projectsEmptyDescription: [
    "Add a folder or clone a repository to work in it with agents",
    "添加一个目录或克隆一个仓库，智能体在里面干活",
  ],
  projectsNoMatchTitle: ["No projects match", "没有匹配的项目"],
  projectsClearSearch: ["Clear search", "清除搜索"],
  projectsClearScope: ["Show every project", "显示全部项目"],
  projectsDidNotLoad: ["Projects did not load", "项目没有加载出来"],
  loadingProjects: ["Loading projects…", "正在加载项目…"],
  projectName: ["Name", "名称"],
  projectPath: ["Path", "路径"],
  projectType: ["Type", "类型"],
  projectTasks: ["Tasks", "任务"],
  projectActivity: ["Last activity", "最近活动"],
  projectKindGit: ["Git repository", "Git 仓库"],
  projectKindFolder: ["Plain folder", "普通目录"],
  projectProgress: ["{{done}}/{{total}}", "{{done}}/{{total}}"],
  // design-value: a lone dash is the mark of an empty value, not prose
  projectNoTasks: ["—", "—"],
  archivedLabel: ["Archived", "已归档"],

  /* The list's toolbar: the scope menu, the display menu, the sort, the filter, the selection */
  projectsScopeMenu: ["Projects", "项目"],
  projectsViewMenu: ["Display", "显示"],
  projectsViewList: ["List", "列表"],
  projectsViewBoard: ["Board", "看板"],
  projectsSortMenu: ["Sort", "排序"],
  projectsSortName: ["Name", "名称"],
  projectsSortActivity: ["Last activity", "最近活动"],
  projectsSortAscending: ["Oldest first", "从早到晚"],
  projectsSortDescending: ["Newest first", "从新到旧"],
  /* The same for a list sorted by name, where time says nothing. */
  projectsSortAZ: ["A to Z", "从 A 到 Z"],
  projectsSortZA: ["Z to A", "从 Z 到 A"],
  projectsGroupNone: ["No grouping", "不分组"],
  projectsGroupKind: ["By type", "按类型"],
  projectsGroupMachine: ["By machine", "按机器"],
  projectsGroupProgress: ["By progress", "按进度"],
  projectsFilterMenu: ["Filter", "筛选"],
  projectsFilterKindGit: ["Git repositories", "Git 仓库"],
  projectsFilterKindFolder: ["Plain folders", "普通目录"],
  projectsFilterClear: ["Clear filters", "清除筛选"],
  projectsBoardColumnEmpty: ["No projects", "没有项目"],
  projectsSelect: ["Select {{name}}", "选择 {{name}}"],
  projectsSelected: ["{{count}} selected", "已选 {{count}} 个"],
  projectsSelectedClear: ["Clear selection", "清除选择"],
  projectsGroupNoTasks: ["No tasks", "还没有任务"],
  projectsGroupInProgress: ["In progress", "进行中"],
  projectsGroupDone: ["All done", "全部完成"],

  /* What a refusal says, by its code (the host's own words are English) */
  projectNameRequired: ["The project needs a name.", "项目需要一个名称。"],
  projectNameInvalid: [
    'The name is one folder\'s name: no slash or control character in it, and not ".", ".." or ".git".',
    "名称是一个目录的名字：不能有斜杠或控制字符，也不能是「.」「..」「.git」。",
  ],
  projectTargetNotEmpty: [
    '"{{name}}" already exists at this location and is not empty.',
    "这个位置已经有「{{name}}」了，而且不是空目录。",
  ],
  projectGitIdentity: [
    'Git has no author configured. Run `git config --global user.name "Your Name"` and `git config --global user.email "you@example.com"`, then try again.',
    'Git 还没有配置作者。先运行 `git config --global user.name "你的名字"` 和 `git config --global user.email "you@example.com"`，再试一次。',
  ],
  projectGitInitFailed: [
    "Git could not make the folder a repository.",
    "Git 无法把这个目录变成仓库。",
  ],
  projectCommitFailed: [
    "The first commit could not be made.",
    "无法创建第一个提交。",
  ],
  projectDirectoryFailed: [
    "The folder could not be made.",
    "无法创建这个目录。",
  ],
  projectTargetUnreadable: [
    "That folder could not be read.",
    "无法读取这个目录。",
  ],
  projectDescriptionTooLong: [
    "The description is too long: at most {{max}} characters.",
    "描述太长了：最多 {{max}} 个字符。",
  ],
  projectNotArchived: [
    "Archive this project before deleting it.",
    "请先归档该项目再删除。",
  ],
  projectHomeProtected: [
    "An agent's home directory cannot be deleted.",
    "智能体的主目录不能删除。",
  ],
  projectInUse: [
    "This project still has active work in flight. Wait for it to finish or stop it first.",
    "该项目仍有正在运行的工作，请先等待完成或停止后再删除。",
  ],

  /* The project's page */
  projectOverview: ["Overview", "概述"],
  projectRename: ["Rename", "重命名"],
  projectRemove: ["Remove project", "移除项目"],
  projectRestore: ["Restore project", "恢复项目"],
  projectDelete: ["Delete project", "删除项目"],
  projectDeleteMany: ["Delete projects", "删除项目"],
  projectDeleteTitle: [
    "Delete this archived project?",
    "删除这个已归档的项目？",
  ],
  projectDeleteBatchTitle: [
    "Delete {{count}} archived projects?",
    "删除 {{count}} 个已归档的项目？",
  ],
  projectDeleteDescription: [
    "Yuki will hide this project and keep its history. Local folders and Git files are not deleted, and you cannot restore it from the list",
    "该项目将在 Yuki 中隐藏，历史记录仍会保留。不会删除本地目录或 Git 文件，删除后无法从列表恢复",
  ],
  projectDeleteBatchDescription: [
    "Yuki will hide these projects and keep their history. Local folders and Git files are not deleted, and you cannot restore them from the list",
    "这些项目将在 Yuki 中隐藏，历史记录仍会保留。不会删除本地目录或 Git 文件，删除后无法从列表恢复",
  ],
  projectDeleted: ["Project deleted", "项目已删除"],
  projectsDeleted: ["Deleted {{count}} projects", "已删除 {{count}} 个项目"],
  projectRemoveTitle: ["Remove this project?", "移除这个项目？"],
  projectRemoveDescription: [
    "It leaves the list. Nothing is deleted from the disk, and its tasks and conversations stay.",
    "它只会从列表里消失。磁盘上的文件不会删除，任务和对话都留着。",
  ],
  projectArchivedNote: [
    "This project was removed. Restore it to see it in the list again",
    "这个项目已被移除。恢复后它会回到列表里",
  ],
  projectDescriptionLabel: ["Description", "描述"],
  projectDescriptionPlaceholder: [
    "What should an agent know before working here? How to run it, what to avoid…",
    "智能体在这里干活之前应该知道什么？怎么运行、要避开什么……",
  ],
  projectDescriptionHint: [
    "Agents read this when a task of this project starts",
    "这个项目的任务开始时，智能体会读到这段话",
  ],
  projectDescriptionSaved: ["Description saved", "描述已保存"],
  projectDescriptionEmpty: [
    "Write what agents should know before they start a task here",
    "写上智能体开始这个项目的任务前该知道的事",
  ],
  /* The same three for a project on an SSH host this host cannot run tasks on: said as it is, not as if one did. */
  projectDescriptionPlaceholderRemote: [
    "Notes on this project, kept with it",
    "关于这个项目的备注，跟着项目留着",
  ],
  projectDescriptionHintRemote: [
    "No task reads this yet: tasks can't be started in a project on an SSH host.",
    "暂时没有任务会读到它：SSH 主机上的项目还不能开始任务。",
  ],
  projectDescriptionEmptyRemote: [
    "Write notes for this project; they are kept with it, and no task reads them yet",
    "写上这个项目的备注，跟着项目留着，暂时没有任务会读到它",
  ],
  projectProperties: ["Properties", "属性"],
  projectProgressSection: ["Progress", "进度"],
  projectResources: ["Resources", "资源"],
  projectSeeTasks: ["See the tasks", "查看任务"],
  projectActions: ["Project actions", "项目操作"],
  projectNoTasksYet: ["No tasks in this project yet", "这个项目还没有任务"],
  renameProjectTitle: ["Rename project", "重命名项目"],

  /* A project on an SSH host */
  projectThisMachine: ["This machine", "本机"],
  projectHostFact: ["Machine", "所在机器"],
  projectRemoteNote: [
    "This project is on the SSH host {{name}}. Here you can rename it, change its description and put it away; tasks and conversations can only be started in projects on this machine",
    "这个项目在 SSH 主机 {{name}} 上。这里可以改名、改描述、把它移出列表；任务和对话只能在本机的项目里开始",
  ],
  /** The same, on a host that runs the remote program there: groups are made in it too. */
  projectRemoteNoteRunning: [
    "This project is on the SSH host {{name}}: its chats run there, over the SSH connection kept to it",
    "这个项目在 SSH 主机 {{name}} 上：聊天在那台机器上运行，经留着的那条 SSH 连接",
  ],
  projectTabGroups: ["Chats", "聊天"],
  projectGroupsEmpty: [
    "No chats in this project yet. A chat works in this project's folder, on agents of its machine",
    "这个项目里还没有聊天。聊天在这个项目的目录里干活，用它所在机器上的智能体",
  ],
  projectNewGroup: ["New chat", "新建聊天"],
  projectGroupsMembers: ["{{count}} agents", "{{count}} 个智能体"],
  projectGroupsMembersOne: ["1 agent", "1 个智能体"],
  projectGroupsNoMessages: ["No messages yet", "还没有消息"],
  projectRemoteNoTasks: [
    "This host can't start tasks in a project on an SSH host",
    "这台主机不能在 SSH 主机上的项目里开始任务",
  ],

  /* The Tasks page's filter */
  filterProject: ["Project", "项目"],
  projectFilter: ["Project: {{value1}}", "项目：{{value1}}"],
  allProjects: ["All projects", "全部项目"],
  noProjectTasksYet: ["No project has tasks yet", "还没有带任务的项目"],

  /* Cross-machine Git projects */
  projectKindGitProject: ["Git project", "Git 项目"],
  projectGitMachinesBound: ["{{count}} machines", "{{count}} 台机器"],
  projectGitUnbound: ["No machine bound", "未绑定机器"],
  gitReposSection: ["Git repositories", "Git 仓库"],
  gitRepoDefaultBranch: ["Default branch: {{branch}}", "默认分支：{{branch}}"],
  gitRepoFollowDefault: ["Follow remote default", "跟随远端默认分支"],
  gitAddRepo: ["Add repository", "添加仓库"],
  gitRemoveRepo: ["Remove repository", "移除仓库"],
  gitEditBranch: ["Set default branch", "配置默认分支"],
  gitSaveBranch: ["Save branch", "保存分支"],
  gitBranchInputPlaceholder: [
    "Search remote branches or enter a branch name",
    "搜索远端分支或输入分支名",
  ],
  gitDirectoryBranchHint: [
    "New task branches and pull requests use this branch by default. Leave blank to let Git choose.",
    "新任务分支默认从这里切出，PR 默认合入此分支。留空则由 Git 自动选择。",
  ],
  gitBranchFollowDefaultHint: [
    "Leave empty to follow the remote default branch",
    "留空则跟随远端默认分支",
  ],
  gitBranchFollowKnownDefaultHint: [
    "Leave empty to follow the remote default branch ({{branch}})",
    "留空则跟随远端默认分支（{{branch}}）",
  ],
  gitBranchClearToDefault: ["Clear branch", "清除分支"],
  gitRemoteBranchesHeading: ["Remote branches", "远端分支"],
  gitRemoteBranchesCount: [
    "Remote branches ({{count}})",
    "远端分支（{{count}}）",
  ],
  gitRemoteBranchesFilteredCount: [
    "Remote branches ({{shown}}/{{total}})",
    "远端分支（{{shown}}/{{total}}）",
  ],
  gitRemoteBranchesSource: ["via {{machine}}", "来自 {{machine}}"],
  gitRemoteBranchesRefresh: ["Refresh remote branches", "刷新远端分支"],
  gitRemoteBranchesLoading: ["Fetching remote branches…", "正在拉取远端分支…"],
  gitRemoteBranchesEmptyTitle: ["No remote branches found", "远端仓库暂无分支"],
  gitRemoteBranchesEmptyDescription: [
    "Enter a branch name to save, or leave empty to follow the remote default",
    "可直接输入分支名保存，或留空跟随远端默认分支",
  ],
  gitRemoteBranchesNoMatchTitle: [
    "No matching remote branches",
    "没有匹配的远端分支",
  ],
  gitRemoteBranchesNoMatchDescription: [
    "You can still save the branch name you entered",
    "可直接保存手动输入的分支名",
  ],
  gitRemoteBranchesLoadFailed: [
    "Could not fetch remote branches",
    "未能拉取远端分支",
  ],
  gitRemoteBranchDefaultBadge: ["Remote default", "远端默认"],
  gitMachinesSection: ["Machines and checkouts", "机器与目录"],
  gitMachinesSummary: [
    "{{ready}} ready, {{unbound}} unbound",
    "已就绪 {{ready}} 台，未绑定 {{unbound}} 台",
  ],
  gitMachineUnbound: ["Not bound", "未绑定"],
  gitMachineOffline: ["Offline", "离线"],
  gitBindOrClone: ["Bind or clone folder", "关联或克隆目录"],
  gitConnectMachine: ["Connect {{name}}", "连接 {{name}}"],
  gitMachineConfigTitle: ["{{name}} settings", "{{name}} 机器配置"],
  gitChangeCheckout: ["Change folder", "更换目录"],
  gitDefaultExecutor: ["Default executor", "默认执行者"],
  gitUnbindCheckout: ["Unbind folder", "解除目录绑定"],
  gitUnbindCheckoutTitle: ["Unbind {{name}}?", "解除 {{name}} 的目录绑定？"],
  gitUnbindCheckoutNote: [
    "Unbind {{path}} from this project? Files on {{name}} will not be deleted.",
    "仅解除 Yuki 中此项目与 {{path}} 的关联，不会删除 {{name}} 上的文件。",
  ],
  gitConvertToGit: ["Convert to Git project", "转为 Git 项目"],
  gitConvertTitle: ["Convert to a Git project?", "转为 Git 项目？"],
  gitConvertNote: [
    "Save repository remote info so this project can be used on other machines. Existing tasks, chats, and this machine's checkout stay intact.",
    "将保存当前仓库远端信息，之后可在其他机器关联或克隆使用。已有任务、聊天与本机目录绑定全部保留。",
  ],
  gitConvertConfirm: ["Convert to Git project", "转为 Git 项目"],
  gitConverted: ["Converted to Git project", "已转为 Git 项目"],

  /* First-time checkout binding / shallow clone */
  gitPrepareTitle: ["Prepare on {{name}}", "在 {{name}} 上准备目录"],
  gitDiscovering: ["Checking existing folders…", "正在检查已有目录…"],
  gitFoundExisting: [
    "Found an existing checkout of this repository on {{name}}",
    "在 {{name}} 上发现了同一仓库的已有目录，可直接复用",
  ],
  gitUseThisFolder: ["Use this folder", "使用此目录"],
  gitOtherFolderOrClone: [
    "Choose another folder or clone",
    "选择其他已有目录，或克隆新目录",
  ],
  gitCloneNoExisting: [
    "No checkout of this repository was found on {{name}}. Choose an existing folder or clone it here.",
    "{{name}} 上还没有此仓库的目录。你可以选择已有位置，或浅克隆到这里。",
  ],
  gitCloneTab: ["Clone to {{name}}", "克隆到 {{name}}"],
  gitBrowseTab: ["Browse folders", "浏览已有目录"],
  gitRepoSource: ["Repository", "仓库来源"],
  gitCloneProtocol: ["Protocol", "克隆方式"],
  gitProtocolHttps: ["HTTPS", "HTTPS"],
  gitProtocolSsh: ["SSH", "SSH"],
  gitCloneBranch: ["Branch", "检出分支"],
  gitCloneShallowNote: [
    "Uses shallow clone on {{name}} with that machine's own Git credentials",
    "将在 {{name}} 上优先使用浅克隆，并使用该机器本机的 Git 凭据",
  ],
  gitCloneStart: ["Start clone", "开始克隆"],
  gitCloneCancel: ["Cancel clone", "取消克隆"],
  gitCheckoutBound: ["Checkout bound", "已关联目录"],
  gitClonedAndBound: ["Cloned and bound", "已克隆并关联目录"],
  gitSwitchToHttps: ["Retry with HTTPS", "切换为 HTTPS 重试"],
  gitSwitchToSsh: ["Retry with SSH", "切换为 SSH 重试"],
  gitOfflinePrepareNote: [
    "{{name}} is offline. Connect it first or choose an online machine.",
    "{{name}} 当前离线，无法检查目录或克隆仓库。",
  ],

  /* New task machine & repo selection */
  taskMachine: ["Machine", "执行机器"],
  taskMachinePick: ["Choose machine", "选择机器"],
  taskMachineUnboundNote: [
    "{{name}} has no checkout bound for this Git project yet",
    "{{name}} 上还没有此 Git 项目的目录绑定",
  ],
  taskMachineSetupAction: [
    "Prepare folder on {{name}}",
    "在 {{name}} 上准备目录",
  ],
  taskRepos: ["Repositories", "目标仓库"],
  taskBaseRemoteNote: [
    "Starts a new worktree from {{ref}}",
    "将从 {{ref}} 创建独立工作树",
  ],

  /* Git project refusal messages */
  gitInvalidRemote: [
    "Enter a valid Git repository URL or GitHub owner/repo",
    "请输入有效的 Git 仓库地址或 GitHub 简写（如 org/repo）",
  ],
  gitRemoteHasCredentials: [
    "Remove tokens or passwords from the repository URL; each machine uses its own Git credentials",
    "请移除仓库地址中的密码或令牌，各机器使用本机 Git 凭据认证",
  ],
  gitUnsupportedProtocol: [
    "Git projects require a remote HTTPS, SSH, or Git URL",
    "Git 项目需要远端 HTTPS、SSH 或 Git 地址",
  ],
  gitRemoteMismatch: [
    "This folder's remote ({{actual}}) does not match {{expected}}",
    "此目录的远端是 {{actual}}，与项目仓库 {{expected}} 不一致",
  ],
  gitNoRemote: [
    "This Git repository has no valid remote URL configured",
    "此 Git 仓库未配置有效的远端地址",
  ],
  gitNotRepository: [
    "This folder is not a Git repository",
    "此目录不是 Git 仓库",
  ],
  gitDuplicateRepo: [
    "This repository is already listed in the project",
    "该仓库已经在这个项目中",
  ],
  gitCheckoutMissing: [
    "Bind or clone this repository on the target machine first",
    "请先在目标机器上关联或克隆此仓库目录",
  ],
  gitInvalidBranch: [
    "Enter a valid Git branch name",
    "请输入有效的 Git 分支名",
  ],
  gitRemoteBranchTimeout: [
    "Timed out while fetching remote branches. Retry or enter a branch name manually",
    "拉取远端分支超时，可重试或直接手动输入分支名",
  ],
  gitRemoteBranchAuth: [
    "Authentication failed for this repository. Check credentials or enter a branch name manually",
    "该仓库认证失败或无访问权限，请检查凭据或直接手动输入分支名",
  ],
  gitRemoteBranchNotFound: [
    "Remote repository was not found or access was denied. Check the URL and credentials, or enter a branch name manually",
    "未找到该远端仓库或没有访问权限，请检查仓库地址和凭据，或直接手动输入分支名",
  ],
  gitRemoteBranchUnreachable: [
    "Could not reach the Git remote. Check network connectivity or enter a branch name manually",
    "无法连接该 Git 远端仓库，请检查网络后重试，或直接手动输入分支名",
  ],
  gitRemoteBranchBoundOffline: [
    "Bound machine ({{machines}}) is offline and this host could not reach the remote. Connect it and retry, or enter a branch name manually",
    "已绑定该仓库的机器（{{machines}}）当前离线，且可用机器无法访问远端。请连接后重试，或直接手动输入分支名",
  ],
  gitRemoteBranchMachineOffline: [
    "{{name}} is offline and cannot fetch remote branches",
    "{{name}} 当前离线，无法拉取远端分支",
  ],
  gitRemoteBranchFailed: [
    "Could not fetch remote branches. Retry or enter a branch name manually",
    "未能拉取远端分支，可重试或直接手动输入分支名",
  ],
} as const;
