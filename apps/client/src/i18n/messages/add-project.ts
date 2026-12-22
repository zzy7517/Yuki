export const addProjectMessages = {
  /* The menu: its title, the host it adds on, and the three ways */
  apBrowseMenu: ["Browse folder…", "浏览目录…"],
  apCloneMenu: ["Clone from URL…", "从 URL 克隆…"],
  apCreateMenu: ["Create new project…", "新建项目…"],

  /* The start step */
  apStartTitle: ["Add a project", "添加项目"],
  apStartNone: ["Add a project to get started", "先添加一个项目，开始使用"],
  apBrowseDetail: [
    "Local project, Git repo, or folder with many repos",
    "本机的项目、Git 仓库，或含多个仓库的目录",
  ],
  apBrowseDetailHost: [
    "Existing Git repository or folder on this host",
    "这台主机上已有的 Git 仓库或目录",
  ],
  apOtherWays: ["Other ways to add", "其他添加方式"],
  apCloneDetail: ["Clone a remote Git repository", "克隆一个远端 Git 仓库"],
  apCreateDetail: ["Start from an empty folder", "从一个空目录开始"],
  apManyRepos: [
    "Want to import many repositories at once? Browse to their parent folder",
    "想一次导入多个仓库？浏览到它们的上一级目录",
  ],
  apScanning: ["Scanning for repositories…", "正在扫描仓库…"],
  apOpening: ["Opening project…", "正在打开项目…"],
  apImporting: ["Adding repositories…", "正在添加仓库…"],
  apStop: ["Stop", "停止"],
  apConnectingHost: [
    "Bringing up the connection to {{name}}. Adding a project here waits for it",
    "正在连接 {{name}}，连上以后才能在这台主机上添加项目",
  ],
  apConnectFirst: [
    "Connect to {{name}} to add a project on it",
    "连接 {{name}} 以后才能在它的目录里添加项目",
  ],

  /* The browser that walks to a folder on this computer or on an SSH host */
  apBrowserTitle: ["Browse folder", "浏览目录"],
  apBrowserUp: ["Up", "上一级"],
  apBrowserHome: ["Home", "主目录"],
  apBrowserFilter: [
    "Type to filter or enter a path…",
    "输入以过滤，或输入路径…",
  ],
  apBrowserClear: ["Clear", "清除"],
  apBrowserEmpty: ["Empty directory", "空目录"],
  apBrowserNoMatch: [
    "No matches for “{{query}}”",
    "没有匹配「{{query}}」的内容",
  ],
  apBrowserFile: ["Files can't be opened as a project", "文件不能作为项目打开"],
  apOpensHere: ["Opens as a project · {{path}}", "将作为项目打开 · {{path}}"],
  apOpensHost: [
    "Opens as a project on {{name}} · {{path}}",
    "将在 {{name}} 上作为项目打开 · {{path}}",
  ],
  apNotDirectory: ["{{path}} isn't a directory", "{{path}} 不是目录"],
  apNotFound: ["{{path}} doesn't exist", "{{path}} 不存在"],
  apSelectFolder: ["Select folder", "选择目录"],
  apChooseFolder: ["Choose folder", "选择目录"],

  /* Asking whether a folder that is no repository is added as it is */
  apFolderTitle: ["Open as folder", "作为目录打开"],
  apFolderBody: [
    "This folder isn't a Git repository. It will be added as a plain folder: tasks in it run in the folder itself, with no worktree of their own.",
    "这个目录不是 Git 仓库。会作为普通目录添加：里面的任务直接在目录里运行，没有自己的工作树。",
  ],
  apCheckedHere: [
    "This path was checked on this computer",
    "路径是在本机检查的",
  ],
  apCheckedHost: [
    "This path was checked on {{name}}",
    "路径是在 {{name}} 上检查的",
  ],
  apOpenAsFolder: ["Open as folder", "作为目录打开"],
  apLookedThreeDown: [
    "Only three folders down were looked at, so there may be repositories deeper still",
    "只看到第三层，更深处可能还有仓库",
  ],

  /* Cloning from a URL */
  apCloneTitle: ["Clone from URL", "从 URL 克隆"],
  apCloneHint: [
    "Enter the Git URL and choose where to clone it",
    "输入 Git URL，选择克隆到哪里",
  ],
  apCloneHintHost: [
    "Enter the Git URL and choose where to clone it on {{name}}",
    "输入 Git URL，选择克隆到 {{name}} 的哪里",
  ],
  apGitUrl: ["Git URL", "Git URL"],
  apGitUrlRequired: ["Enter the repository URL.", "请输入仓库地址。"],
  apParentFolder: ["Parent folder", "父目录"],
  apParentPlaceholder: ["/path/to/destination", "/path/to/destination"],
  apParentPlaceholderHost: ["/home/user/projects", "/home/user/projects"],
  apFolderName: ["Folder name", "文件夹名称"],
  apFolderNameTaken: [
    "{{name}} already exists in this folder, so this clone needs its own folder.",
    "{{name}} 已经在这个目录里了，这次克隆需要自己的文件夹。",
  ],
  apCloneButton: ["Clone repository", "克隆仓库"],
  apCloning: ["Cloning…", "正在克隆…"],
  apCloneExists: [
    "Destination already exists and is not empty: {{path}}. Clone into a different folder name, delete the existing folder, or add the existing repository instead.",
    "目标已经存在且不是空的：{{path}}。换个文件夹名克隆，删掉已有的目录，或者直接添加已有的仓库。",
  ],
  apCloneKeyPassphrase: [
    "A passphrase-protected key cannot prompt there, so load it into an agent on that machine (ssh-add) and retry.",
    "带口令的密钥在那台机器上没法弹窗询问，请先在那台机器上用 ssh-add 把它加载进 agent 再重试。",
  ],
  apCloneHostKey: [
    "The clone runs non-interactively on the machine that will hold the repository, using the SSH keys and agent on that machine rather than the ones on this computer. It has not trusted this host key yet: connect once from a shell on that machine to record it in its known_hosts.",
    "克隆在存放仓库的那台机器上以非交互方式进行，用的是那台机器上的 SSH 密钥和 agent，不是本机的。它还没信任过这个主机密钥：先在那台机器的终端里连一次，把它记进 known_hosts。",
  ],

  /* Making a new project */
  apCreateTitle: ["Create a new project", "新建项目"],
  apCreateHint: [
    "Name it and choose where its folder is made",
    "起个名字，选好它的目录建在哪里",
  ],
  apName: ["Name", "名称"],
  apNamePlaceholder: ["my-project", "my-project"],
  apGitRepositoryIn: [
    "Git repository in {{place}}",
    "Git 仓库，位于 {{place}}",
  ],
  apLocationNone: ["location not selected", "未选择位置"],
  apLocation: ["Location", "位置"],
  apCheckingGit: ["Checking Git on this host…", "正在检查这台主机上的 Git…"],
  apGitRequired: ["Git is required to create a project.", "创建项目需要 Git。"],
  apParentFirst: [
    "Choose or enter a parent folder before creating.",
    "先选择或输入父目录，再创建。",
  ],
  apCreateButton: ["Create project", "创建项目"],
  apCreating: ["Creating…", "正在创建…"],

  /* The repositories found inside a folder */
  apNestedTitle: ["Import repositories from folder", "从目录导入仓库"],
  apNestedFound: [
    "Found {{count}} repositories in {{path}}",
    "在 {{path}} 里找到 {{count}} 个仓库",
  ],
  apNestedFoundOne: [
    "Found 1 repository in {{path}}",
    "在 {{path}} 里找到 1 个仓库",
  ],
  apSelectAll: ["Select all", "全选"],
  apSelectedCount: [
    "{{chosen}} of {{count}} selected",
    "已选 {{chosen}} / {{count}}",
  ],
  apNestedNone: [
    "No repositories are selected. Open the parent folder instead to use it as it is",
    "没有选中任何仓库。可以改为把上一级目录原样打开",
  ],
  apImportSeparately: ["Import separately", "分别导入"],
  apImported: ["Added {{count}} projects", "已添加 {{count}} 个项目"],
  apImportedOne: ["Added 1 project", "已添加 1 个项目"],

  /* What came of it, as a toast says */
  apAdded: ["Project added", "已添加项目"],
  apAddedAlready: ["Project already added", "项目之前就添加过"],
  apAddedOnHost: ["Project added on SSH host", "已添加 SSH 主机上的项目"],
  apFolderAdded: ["Folder added", "已添加目录"],

  /* Cross-machine Git project creation */
  apNewGitProjectMenu: ["New Git project…", "新建 Git 项目…"],
  apGitProjectTitle: ["New Git project", "新建 Git 项目"],
  apGitRepoAddress: ["Repository URL", "仓库地址"],
  apGitRepoAddressPlaceholder: [
    "https://github.com/org/repo.git or org/repo",
    "https://github.com/org/repo.git 或 org/repo",
  ],
  apGitRepoAddressHint: [
    "Stores only the repository URL, without credentials. Use on any machine later",
    "仅保存仓库地址，不含账号密码。可在任意机器按需使用",
  ],
  apGitDefaultBranch: ["Default branch", "默认分支"],
  apGitDefaultBranchPlaceholder: [
    "Follow repository default",
    "跟随仓库默认分支",
  ],
  apGitMoreOptions: ["More options", "更多选项"],
  apGitDuplicateTitle: [
    "Project “{{name}}” already uses this repository",
    "已有项目「{{name}}」使用同一仓库",
  ],
  apGitDuplicateHint: [
    "Open it directly or continue creating an independent project",
    "你可以直接打开它，或继续创建独立项目",
  ],
  apGitOpenExisting: ["Open existing project", "打开已有项目"],
  apGitCreated: ["Git project created", "已创建 Git 项目"],
  apSaveAsGitProject: [
    "Save Git repository info to use across machines",
    "保存 Git 仓库信息，允许在其他机器使用",
  ],
} as const;
