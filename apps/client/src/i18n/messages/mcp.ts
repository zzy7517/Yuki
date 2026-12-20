// Settings › MCP servers: the host's catalog as one library (docs/DESIGN.md §17). What a row
// says of its server, the editor, the servers the runtimes keep of their own, and Discover.
export const mcpMessages = {
  // The pane.
  mcpInLibrary: ["In the library", "资源库里的"],
  mcpFilesUnread: [
    "These configuration files could not be read to the end, so a server of theirs may be missing:",
    "这些配置文件没读到头，里面的服务器可能没列全：",
  ],
  mcpServersHintRuntime: [
    "Choose which runtimes can use each server in new sessions",
    "选择哪些运行时可以在新会话中使用服务器",
  ],
  mcpServersHint: [
    "A command or a URL on this host, ticked for the agents whose new sessions receive it. One command runs once.",
    "主机上的一条命令或一个地址，勾给哪些智能体，它们的新会话就能用。同一条命令只跑一份。",
  ],
  mcpSearchServers: ["Search servers", "搜索服务器"],
  mcpSearchNothing: ["No server matches", "没有相符的服务器"],
  mcpAdd: ["Add server", "添加服务器"],
  mcpSelectPrompt: [
    "Select a server to view details",
    "选择一个服务器查看详情",
  ],
  mcpRename: ["Rename", "改名"],
  mcpRenameTitle: ["Rename server", "重命名服务器"],
  mcpRemoveEllipsis: ["Remove…", "移除…"],
  mcpDefinition: ["Definition", "定义"],
  mcpCopyCommand: ["Copy command", "复制命令"],
  mcpCopyUrl: ["Copy address", "复制地址"],
  mcpUnenabled: ["Not enabled", "未启用"],
  mcpHasProblem: ["Has an issue", "有问题"],
  mcpEnabledInCount: [
    "Enabled in {{count}} agents",
    "已在 {{count}} 个智能体中启用",
  ],
  mcpEnabledInOne: [
    "Enabled in {{count}} agent",
    "已在 {{count}} 个智能体中启用",
  ],
  mcpEnabledInRuntimeCount: [
    "Enabled in {{count}} runtimes",
    "已在 {{count}} 个运行时中启用",
  ],
  mcpEnabledInRuntimeOne: [
    "Enabled in {{count}} runtime",
    "已在 {{count}} 个运行时中启用",
  ],
  mcpSharedRouter: [
    "Shared router (yuki-mcp) in new sessions",
    "新会话经共享路由（yuki-mcp）接入",
  ],
  mcpDirectSession: [
    "Started directly in each session's project directory",
    "在新会话的项目目录直接启动",
  ],
  mcpOwnConfigAt: [
    "In its own configuration · {{file}}",
    "已有自有配置 · {{file}}",
  ],
  libraryMoreCount: ["+{{count}}", "+{{count}}"],
  mcpEmptyTitle: ["No MCP servers yet", "还没有 MCP 服务器"],
  loadingMcpServers: ["Loading MCP servers…", "正在读取 MCP 服务器…"],
  mcpDidNotLoad: ["MCP servers didn't load", "MCP 服务器没加载出来"],
  mcpEmptyHintRuntime: [
    "Add a command or URL, paste JSON or import from this machine",
    "添加命令或网址、粘贴 JSON，或从这台主机导入",
  ],
  mcpEmptyHint: [
    "Add one here, paste its JSON, bring in one your agents already have, or take one from Discover below",
    "在这里添加一个、粘贴它的 JSON、带进智能体本来就有的，或者从下面的「发现」里挑一个",
  ],
  // A row's status, and why where it could not be asked.
  mcpCheck: ["Check", "检查"],
  mcpChecking: ["Checking…", "正在检查…"],
  mcpAsking: ["Asking the server for its tools…", "正在问它有哪些工具…"],
  mcpOff: ["Off", "关着"],
  mcpOffHint: [
    "Turn it on to ask it for its tools",
    "打开后才会去问它有哪些工具",
  ],
  mcpSigningIn: ["Signing in…", "正在登录…"],
  loadingMcpTools: ["Loading tools…", "正在读取工具…"],
  mcpNoTools: ["The server lists no tools", "这个服务器没有列出工具"],
  mcpToolUse: ["Use {{name}}", "使用 {{name}}"],
  mcpTook: ["{{ms}} ms", "{{ms}} 毫秒"],
  mcpReload: ["Reconnect", "重新连接"],
  retryNow: ["Try again now", "现在再试"],
  mcpWhyNotfound: ["Not on the PATH", "找不到命令"],
  mcpWhyExited: ["Stopped", "退出了"],
  mcpWhyExitedCode: ["Stopped (code {{code}})", "退出（代码 {{code}}）"],
  mcpWhyTimeout: ["No answer", "等不到应答"],
  mcpWhyTimeoutFor: ["No answer in {{seconds}} s", "{{seconds}} 秒内没有应答"],
  mcpWhyHttp: ["HTTP {{code}}", "HTTP {{code}}"],
  mcpWhyRefused: ["Nothing listening", "没有人监听"],
  mcpWhyUnreachable: ["Can't reach it", "连不上"],
  mcpWhyProtocol: ["Not an MCP server", "不是 MCP 服务器"],
  mcpWhyStopped: ["Interrupted", "被打断"],
  // In your agents.
  mcpInAgentsRuntime: ["Configured on this machine", "主机上已有的服务器"],
  mcpInAgents: ["In your agents", "智能体自己就有的"],
  mcpInAgentsHintRuntime: [
    "Import a copy and keep the original runtime configuration",
    "导入副本，保留运行时的原始配置",
  ],
  mcpInAgentsHint: [
    "Found in the agents' own configuration. Bring one in and a copy is kept here; their files are not touched, and the agents that already have it are left unticked",
    "在各智能体自己的配置里找到的。带进来后这里留一份副本，不改它们的文件；本来就有的智能体默认不勾",
  ],
  mcpFoundIn: ["In {{agents}}", "来自 {{agents}}"],
  mcpBringIn: ["Bring in", "带进来"],
  mcpBringAll: ["Bring all in", "全部带进来"],
  // Said in the picker of an agent that already has it: its own runtime's file has it.
  mcpHasOwn: [
    "Already in {{runtime}}'s own configuration",
    "{{runtime}} 自己的配置里就有",
  ],
  mcpNoneForAgent: ["{{agent}} has no server", "{{agent}} 没有服务器"],
  // Discover.
  mcpDiscover: ["Discover", "发现"],
  mcpSearchRegistry: ["Search the MCP Registry", "搜索 MCP 目录"],
  mcpDiscoverNothing: [
    "Nothing listed. Search for what you need",
    "没有列出什么。搜一搜要用的",
  ],
  mcpAdded: ["Added", "已添加"],
  // The editor.
  mcpSave: ["Save server", "保存服务器"],
  mcpAddCount: ["Add {{count}} servers", "添加 {{count}} 个服务器"],
  mcpEdit: ["Edit {{name}}", "编辑 {{name}}"],
  mcpModeForm: ["Form", "表单"],
  mcpSecretsHint: ["Tokens and keys stay on the host", "令牌和密钥留在主机上"],
  mcpJsonPlaceholder: [
    "Paste an .mcp.json, one server, or a command",
    "粘贴 .mcp.json、一个服务器或一条命令",
  ],
  mcpJsonProblem: ["No server in what was pasted", "粘贴的内容里没有服务器"],
  mcpJsonLabel: ["The servers as JSON", "服务器的 JSON"],
  mcpValueRequired: [
    "This server cannot run without a value for {{name}}",
    "这个服务器没有 {{name}} 的值跑不起来",
  ],
  mcpJsonHint: ["{{count}} found", "找到 {{count}} 个"],
  mcpName: ["Name", "名字"],
  mcpNamePlaceholder: [
    "Follows the command until you write one",
    "先跟着命令起名，可以改",
  ],
  mcpNameRule: [
    "Starts with a letter or a digit; then letters, digits, - or _",
    "以字母或数字开头，后面只能是字母、数字、- 或 _",
  ],
  mcpNameTaken: [
    "A server with this name is already here",
    "已经有同名的服务器",
  ],
  mcpStdio: ["Command line", "命令行"],
  mcpHttp: ["HTTP", "HTTP"],
  mcpSse: ["SSE", "SSE"],
  mcpCommand: ["Command", "命令"],
  mcpCommandNeeded: ["Write what starts the server", "请写启动它的命令"],
  mcpArgs: ["Arguments", "参数"],
  mcpEnv: ["Environment", "环境变量"],
  mcpUrl: ["Address", "地址"],
  mcpUrlRule: [
    "An address that starts with http:// or https://",
    "地址要以 http:// 或 https:// 开头",
  ],
  mcpHeaders: ["Headers", "请求头"],
  mcpKeyName: ["Name", "名字"],
  mcpKeyValue: ["Value", "值"],
  mcpValueSaved: ["Saved on the host", "已保存在主机上"],
  mcpRemoveLine: ["Remove {{name}}", "移除 {{name}}"],
  mcpKeepSaved: [
    "Leave a saved value's field empty to keep it",
    "已保存的值留着不填就是保留",
  ],
  mcpDirect: ["Start in the project", "在项目目录里启动"],
  mcpDirectHint: [
    "This session starts the command in its project directory",
    "这个会话在自己的项目目录里启动这条命令",
  ],
  mcpEnabled: ["On", "开着"],
  mcpAgents: ["Given to", "勾给"],
  mcpAbout: ["What it is for", "它是做什么的"],
  mcpAboutPlaceholder: [
    "One line, said to the models that reach it",
    "一句话，会说给能用到它的模型",
  ],
  mcpAboutHint: [
    "Said on its row and to the models whose sessions receive it",
    "显示在这一行，也写进模型看到的说明里",
  ],
  mcpRemove: ["Remove server", "移除服务器"],
  mcpRemoveTitle: ["Remove {{name}}?", "移除 {{name}}？"],
  mcpRemoveBody: [
    "New sessions will not receive it, and a process it started is stopped",
    "新会话不再带上它，已经拉起来的进程会停掉",
  ],
  // The sign-in.
  mcpSignIn: ["Sign in", "登录"],
  mcpSignInHintRuntime: [
    "Sign in to use this server in the selected runtimes",
    "登录后，选中的运行时可以使用此服务器",
  ],
  mcpSignInHint: [
    "Sign in once, and the agents given this server can use its tools",
    "登录一次，勾了这个服务器的智能体就能用它的工具",
  ],
  mcpWaitingHint: [
    "The browser comes back here by itself. If nothing happens, paste the address it ended on instead",
    "浏览器会自己回到这里。没有动静的话，改成粘贴它最后跳到的地址",
  ],
  mcpPasteInstead: ["Paste the address instead", "改成粘贴地址"],
  mcpSignedIn: ["Signed in", "已登录"],
  mcpConfirmSignOut: ["Sign out of {{server}}?", "退出 {{server}} 的登录？"],
  mcpSignOutHintRuntime: [
    "Sign out of this server for all runtimes on this machine",
    "这台主机上的所有运行时都会退出此服务器",
  ],
  mcpSignOutHint: [
    "This signs out every agent using this server",
    "使用这个服务器的所有智能体都会退出登录",
  ],
  // The library's own: shared by Skills.
  libraryEveryAgent: ["All", "全部"],
  // What the agents already have (`settings/library/found.tsx`): who gets it as it is brought in.
  libraryBringFor: ["Who gets it", "给谁用"],
  libraryHasAgents: ["Already has it: {{agents}}", "已经有它：{{agents}}"],
  libraryBrought: ["{{name}} is in the library now", "{{name}} 已带进来"],
  libraryBroughtFor: [
    "{{name}} is in the library now, for {{agents}}",
    "{{name}} 已带进来，给 {{agents}}",
  ],
  libraryBroughtSome: ["{{count}} brought in", "带进来 {{count}} 个"],
  // Picking several to bring in together.
  libraryPick: ["Select", "选择"],
  libraryPickAll: ["Select all", "全选"],
  libraryPicked: ["{{count}} picked", "已选 {{count}} 项"],
  // Whose rows the page shows.
  libraryAgentFilterRuntime: ["All runtimes", "全部运行时"],
  libraryAgentFilter: ["All agents", "全部 Agent"],
  libraryAgentFilterMenuRuntime: ["Filter by runtime", "按运行时筛选"],
  libraryAgentFilterMenu: ["Filter by agent", "按智能体筛选"],
  discoverAdd: ["Add", "添加"],
  discoverFailed: ["Couldn't search. Try again", "没搜出来，再试一次"],
  discoverSearching: ["Searching…", "正在搜索…"],
  discoverMore: ["Show more ({{count}})", "再显示 {{count}} 个"],
} as const;
