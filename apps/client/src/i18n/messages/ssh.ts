export const sshMessages = {
  /* The pane: its actions, its count and its two groups */
  sshSyncConfig: ["Sync ~/.ssh/config", "同步 ~/.ssh/config"],
  /* A count of one reads in the singular (`…One`); Chinese reads the same either way. */
  sshSynced: ["Synced {{count}} hosts", "已同步 {{count}} 台主机"],
  sshSyncedOne: ["Synced 1 host", "已同步 1 台主机"],
  sshAlreadyInSync: [
    "~/.ssh/config is already in sync",
    "~/.ssh/config 已是同步的",
  ],
  sshHostsCount: ["{{count}} hosts", "{{count}} 台主机"],
  sshHostsCountOne: ["1 host", "1 台主机"],
  sshFilterHosts: ["Filter hosts", "筛选主机"],
  sshNoHostsMatch: ["No hosts match", "没有匹配的主机"],
  sshFromConfigGroup: ["From ~/.ssh/config", "来自 ~/.ssh/config"],
  sshManualGroup: ["Added by hand", "手动添加"],
  sshNoHostsYet: ["No SSH hosts yet", "还没有 SSH 主机"],

  /* How the standing connection is, as a row says it */
  sshStatusConnected: ["Connected", "已连接"],
  sshStatusConnecting: ["Connecting…", "正在连接…"],
  sshStatusDeploying: ["Deploying…", "正在部署…"],
  sshStatusReconnecting: ["Reconnecting…", "正在重连…"],
  sshStatusAuthFailed: ["Auth failed", "认证失败"],
  sshStatusReconnectFailed: ["Reconnection failed", "重连失败"],
  // A first connection that keeps failing is not "re-": it is being made, again and again.
  sshStatusConnectFailed: ["Connection failed", "连接失败"],
  sshFirstTryNote: [
    "Connection failed; trying again (try {{n}})…",
    "连接失败，正在重试（第 {{n}} 次）…",
  ],
  sshStatusError: ["Error", "出错"],
  sshStatusDisconnected: ["Disconnected", "未连接"],
  sshForgetKeyCommand: [
    "In your own known_hosts, to forget the old key:",
    "在你自己的 known_hosts 里删掉旧的主机密钥：",
  ],
  sshDisconnect: ["Disconnect", "断开"],
  sshConnecting: ["Connecting", "正在连接"],
  sshReconnect: ["Reconnect", "重新连接"],
  sshRetry: ["Retry", "重试"],
  sshConnectingNote: [
    "The connection dropped; getting it back…",
    "连接断开了，正在恢复…",
  ],

  /* What brings the connection up, each in its turn */
  sshStageProbing: [
    "Checking {{name}} for what it has…",
    "正在看 {{name}} 上有什么…",
  ],
  sshStageUploading: [
    "Putting Yuki's program on {{name}}…",
    "正在把 Yuki 的程序放到 {{name}} 上…",
  ],
  sshStageUpdating: [
    "Updating Yuki's program on {{name}}…",
    "正在更新 {{name}} 上的 Yuki 程序…",
  ],
  sshStageStarting: [
    "Starting the program on {{name}}…",
    "正在 {{name}} 上启动程序…",
  ],
  sshStageJoining: ["Joining {{name}}…", "正在连接 {{name}}…"],
  sshStageNote: [
    "The program runs on {{name}}, reached over your own SSH connection. Your code and files stay where they are",
    "程序运行在 {{name}} 上，经你自己的 SSH 连接访问；代码和文件留在原地",
  ],

  /* Testing a connection */
  sshTestOk: ["Connected", "已连接"],
  sshTestFailed: ["Connection test failed", "连接测试失败"],
  sshTestAgain: ["Test again", "再测一次"],
  sshEditDots: ["Edit…", "编辑…"],
  sshDetails: ["Details…", "详情…"],
  /** How the remote program stands on a connected host, as its row says it (Yuki's own: orca puts no program anywhere). */
  sshProgramFailed: ["The remote program is not running", "远端程序没有启动"],
  sshProgramUpdate: [
    "The remote program has an update; it is put on at the next connection, once what runs there has finished and been read",
    "远端程序有更新，等那边跑着的结束、说过的话读完，下次连接时换上",
  ],
  sshProgramFailedShort: [
    "Connected · Remote program not running",
    "已连接 · 远端程序未启动",
  ],
  sshProgramUpdateShort: ["Connected · Update pending", "已连接 · 有更新待换"],
  sshRemoveDots: ["Remove…", "移除…"],

  /* Details */
  sshDetailsTitle: ["{{name}}: details", "{{name}}：详情"],
  sshDetailsVersion: ["Program", "程序版本"],
  sshDetailsNode: ["Node", "Node"],
  sshDetailsSystem: ["System", "系统"],
  sshDetailsArch: ["Platform", "平台"],
  sshDetailsHome: ["Home", "主目录"],
  sshDetailsLog: ["Log", "日志"],
  sshDetailsNoLog: [
    "Nothing is logged for this host yet",
    "这台主机还没有日志",
  ],
  sshCopyLog: ["Copy log", "复制日志"],
  // The sessions the remote program has on the computer, in Details.
  sshDetailsSessions: ["Sessions on that computer", "那台机器上的会话"],
  sshSessionsNone: ["No session is running there", "那台机器上没有在跑的会话"],
  sshSessionsShowEnded: ["Show ended ({{count}})", "显示已结束（{{count}}）"],
  sshSessionsHideEnded: ["Hide ended ({{count}})", "收起已结束（{{count}}）"],
  sshSessionsUnavailable: [
    "The sessions there could not be read. Connect the host and open Details again.",
    "读不到那台机器上的会话。连上主机后再打开详情。",
  ],
  sshSessionRunning: ["Running", "运行中"],
  sshSessionEnded: ["Ended", "已结束"],
  sshSessionStarted: ["started {{time}}", "{{time}} 开始"],
  sshSessionStop: ["End", "结束"],
  /* What a session is for, as the host's record of it says: a task's run, in its worktree. */
  sshSessionOfTask: [
    "Task #{{number}} {{title}}",
    "任务 #{{number}} {{title}}",
  ],
  sshSessionInterrupts: [
    "Ending it interrupts the run of task #{{number}}.",
    "结束它会打断任务 #{{number}} 的这一轮运行。",
  ],
  sshSessionStopFailed: ["The session was not ended", "会话没有结束"],
  // The link to an SSH machine is down while work goes on there (a disconnect interrupts nothing).
  linkReconnectingRun: [
    "The connection to {{machine}} dropped; getting it back. The run goes on there, and its log catches up once it is back.",
    "到 {{machine}} 的连接断了，正在重连。运行在那台机器上照常进行，连上后日志会补上来。",
  ],
  linkDownRun: [
    "{{machine}} isn't connected. The run goes on there; its log shows once it is.",
    "{{machine}} 没有连接。运行还在那台机器上进行，连上后才能看到日志。",
  ],
  linkReconnectingTalk: [
    "The connection to {{machine}} dropped; getting it back. Its agents go on working there; what they say arrives once it is back.",
    "到 {{machine}} 的连接断了，正在重连。那边的智能体照常干活，连上后它们说的话会补上来。",
  ],
  // The link to an SSH machine is down while a run of its task has not begun: it waits for the link.
  linkReconnectingWait: [
    "The connection to {{machine}} dropped; getting it back. The run starts there once it is back.",
    "到 {{machine}} 的连接断了，正在重连。连上后运行才开始。",
  ],
  linkDownWait: [
    "{{machine}} isn't connected. The run starts there once it is.",
    "{{machine}} 没有连接。连上后运行才开始。",
  ],
  // The link to an SSH machine is down: its agents, groups and tasks go on all the same.
  linkReconnectingWork: [
    "The connection to {{machine}} dropped; getting it back. Its agents, chats and tasks go on there, and show once it is back.",
    "到 {{machine}} 的连接断了，正在重连。那边的智能体、聊天和任务照常进行，连上后就能看到。",
  ],
  linkDownWork: [
    "{{machine}} isn't connected. Its agents, chats and tasks go on there; they show once it is.",
    "{{machine}} 没有连接。那边的智能体、聊天和任务照常进行，连上后才能看到。",
  ],
  // The link to an SSH machine is down while an agent is being made or seen there.
  linkReconnectingForm: [
    "{{machine}}'s connection is being brought back; an agent is made there once it is.",
    "正在重连 {{machine}}，连上以后才能在它上面建智能体。",
  ],
  linkDownForm: [
    "{{machine}} isn't connected. Connect it to make an agent there, or choose another machine.",
    "{{machine}} 没有连接。连上以后才能在它上面建智能体，或者换一台机器。",
  ],
  linkDownTalk: [
    "{{machine}} isn't connected. Its agents go on working there; what they say shows once it is.",
    "{{machine}} 没有连接。那边的智能体还在干活，连上后才能看到它们说的话。",
  ],
  sshUnknown: ["Not known yet", "还不知道"],

  /* The word ssh is waiting for, asked while a connection is made */
  sshPromptPassphraseTitle: ["SSH key passphrase", "SSH 密钥口令"],
  sshPromptPasswordTitle: ["SSH password", "SSH 密码"],
  sshPromptVerificationTitle: ["SSH verification", "SSH 验证"],
  sshPromptPassphrase: [
    "Enter the passphrase for {{host}}",
    "请输入连接 {{host}} 要用的密钥口令",
  ],
  sshPromptPassword: [
    "Enter the password for {{host}}",
    "请输入 {{host}} 的登录密码",
  ],
  sshPromptVerification: [
    "Answer what {{host}} asked",
    "请回答 {{host}} 提出的问题",
  ],
  sshPromptPassphraseFor: ["Passphrase for {{detail}}", "{{detail}} 的口令"],
  sshPromptPasswordFor: ["Password for {{detail}}", "{{detail}} 的密码"],
  sshPromptPassphrasePlaceholder: ["Enter passphrase", "输入口令"],
  sshPromptPasswordPlaceholder: ["Enter password", "输入密码"],
  sshPromptVerificationPlaceholder: ["Enter response", "输入回答"],
  sshPromptUnlock: ["Unlock", "解锁"],
  sshPromptContinue: ["Continue", "继续"],

  /* Picking a host: this computer, its machines, the SSH hosts */
  sshHostLabel: ["Host", "主机"],
  sshHostThisComputer: ["This computer", "本机"],
  sshHostLocal: ["Local", "本机"],
  sshHostProjectHost: ["Project host", "项目所在主机"],
  sshHostSsh: ["SSH", "SSH"],
  sshHostAddRemote: ["Add remote host", "添加远程主机"],
  sshHostAddSsh: ["Add SSH host", "添加 SSH 主机"],
  sshHostAddSshDetail: [
    "Use an existing machine over SSH",
    "通过 SSH 使用一台现成的机器",
  ],

  /* Choosing an alias of ~/.ssh/config, a page of its own */
  sshConfigPickerTitle: ["Choose from ~/.ssh/config", "从 ~/.ssh/config 选择"],
  sshConfigPickerHint: [
    "Pick a host to fill the form, or add every new host at once.",
    "选一台填入表单，或者把还没添加的一次全部加进来。",
  ],
  sshConfigFilterPlaceholder: ["Filter hosts…", "筛选主机…"],
  sshConfigReading: ["Reading ~/.ssh/config…", "正在读取 ~/.ssh/config…"],
  sshConfigNoHostsHint: [
    "Add a Host entry there, or go back and type the details by hand",
    "在那里加一条 Host，或者返回后手动填写",
  ],
  sshConfigNoMatch: ["No matching hosts", "没有匹配的主机"],
  sshConfigNoMatchHint: [
    "Try another filter, or go back and type by hand",
    "换个筛选词，或者返回后手动填写",
  ],
  sshConfigAddAll: ["Add all ({{count}})", "全部添加（{{count}}）"],
  sshConfigNoNew: ["No new hosts to add", "没有可添加的新主机"],
  sshConfigFilled: [
    "Filled from {{alias}}. Check it, then save",
    "已从 {{alias}} 填入，检查一下再保存",
  ],
  sshConfigFailed: ["~/.ssh/config could not be read", "读不了 ~/.ssh/config"],
  sshSigninNote: [
    "Sign in with a key: one loaded in your ssh agent, or the key file named here. A key's passphrase or the account's password is asked for when you connect, and never kept",
    "用密钥登录：ssh agent 里的，或者在这里指定的密钥文件。需要密钥口令或账号密码时会在连接时问你，不会保存",
  ],

  /* The form, and the config's aliases that fill it */
  sshHostsHint: [
    "Machines you reach over ssh: their folders open as projects, and agents, chats and tasks run on them.",
    "通过 ssh 连接的机器：它的目录可以添加为项目，智能体、聊天和任务可以在上面运行。",
  ],
  sshTest: ["Test connection", "测试连接"],
  sshTesting: ["Testing…", "正在测试…"],
  sshHostActions: ["Actions for {{name}}", "{{name}} 的操作"],
  sshHostAddTitle: ["Add SSH host", "添加 SSH 主机"],
  sshHostEditTitle: ["Edit SSH host", "编辑 SSH 主机"],
  sshHostNameLabel: ["Name", "名称"],
  sshHostNamePlaceholder: ["Optional", "选填"],
  sshHostField: ["Host or alias", "主机或别名"],
  sshHostPlaceholder: [
    "user@host, host:port or an alias",
    "user@host、host:port 或别名",
  ],
  sshUsername: ["Username", "用户名"],
  sshPort: ["Port", "端口"],
  sshHostRequired: ["Enter a host or alias.", "请输入主机或别名。"],
  sshPortRange: [
    "Enter a port from 1 to 65535.",
    "请输入 1 到 65535 之间的端口号。",
  ],
  sshIdentityFile: ["Identity file", "Identity file"],
  sshIdentityHint: [
    "A key file on this machine. Leave empty to use the ssh agent and your default keys",
    "这台机器上的密钥文件。留空则使用 ssh agent 和默认密钥",
  ],
  sshAdvanced: ["Advanced", "高级"],
  sshProxyCommand: ["Proxy command", "Proxy command"],
  sshProxyCommandHint: [
    "ssh runs this command in a shell on this computer when it connects. Paste only one you understand",
    "连接时 ssh 会在本机的 shell 里执行这条命令，只粘贴你看得懂的",
  ],
  sshJumpHost: ["Jump host", "Jump host"],
  sshJumpHostHint: [
    "Connect through this host instead (ssh -J). Leave the proxy command empty when you use it",
    "经由这台主机连过去（ssh 的 -J）。用它时不要填 ProxyCommand",
  ],
  sshFromConfigPicker: ["Fill from ~/.ssh/config…", "从 ~/.ssh/config 填入…"],
  sshNoConfigHosts: ["No hosts in ~/.ssh/config", "~/.ssh/config 里没有主机"],
  sshAlreadyAdded: ["Added", "已添加"],
  sshConfigKeys: ["Keys in the config: {{keys}}", "配置里的密钥：{{keys}}"],
  sshHostsImported: [
    "{{count}} hosts imported from ~/.ssh/config",
    "已从 ~/.ssh/config 导入 {{count}} 台主机",
  ],
  sshHostsImportedOne: [
    "1 host imported from ~/.ssh/config",
    "已从 ~/.ssh/config 导入 1 台主机",
  ],
  sshHostAdded: ["{{name}} added", "已添加 {{name}}"],
  sshHostAddedAlready: ["{{name}} was added already", "{{name}} 之前就添加过"],
  sshAddHost: ["Add host", "添加主机"],
  sshChangesApply: [
    "Changes apply the next time the host is reached",
    "改动在下次连接这台主机时生效",
  ],
  sshKeysOnly: [
    "Only keys and the ssh agent are used, never a password. The host's key has to be trusted in your known_hosts already: run ssh to it once in a terminal if it is not",
    "只使用密钥和 ssh agent，不会使用密码。主机的密钥必须已经在你的 known_hosts 里受信任；还没有的话，先在终端里 ssh 一次",
  ],
  sshRemoveTitle: ["Remove this SSH host?", "移除这台 SSH 主机？"],
  /* What the host does on a removal (`SshHosts.remove`): the connection is taken down, nothing
   * is asked of the computer, no project, group or task is deleted. */
  sshRemoveDescription: [
    "{{name}} is forgotten. Nothing on the computer is removed, and the sessions running there go on. Its projects leave the list; the chats and tasks on them are kept, and the projects come back if you add the host again.",
    "只是忘掉 {{name}}。远端的文件不会动，上面正在跑的会话照常进行。它的项目会从列表里消失，项目上的聊天和任务都留着；重新添加这台主机后项目会回来。",
  ],
  /* Said too while the host is connected: its connection is the one thing closed here. */
  sshRemoveCloses: ["The connection to it is closed.", "并断开和它的连接。"],
  sshHostForgotten: ["Removed {{name}}", "已移除 {{name}}"],
  /* How many projects left the list with a forgotten host: one, or more than one. */
  sshRemoveProject: [
    "Its 1 project left the list; it comes back if you add the host again.",
    "它的 1 个项目已从列表里消失；重新添加这台主机后会回来。",
  ],
  sshRemoveProjects: [
    "Its {{count}} projects left the list; they come back if you add the host again.",
    "它的 {{count}} 个项目已从列表里消失；重新添加这台主机后会回来。",
  ],
} as const;
