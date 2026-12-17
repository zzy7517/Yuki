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

  /* The project's page */
  projectOverview: ["Overview", "概述"],
  projectRename: ["Rename", "重命名"],
  projectRemove: ["Remove project", "移除项目"],
  projectRestore: ["Restore project", "恢复项目"],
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
} as const;
