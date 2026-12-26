/**
 * The project Leader, the main chat, and agents asking other agents (the Leader version of the
 * host). "Leader" is the word in both languages: not Captain, not a steward, not an owner.
 */
export const leaderMessages = {
  leader: ["Leader", "Leader"],
  memoryPersonal: ["Personal memory", "个人记忆"],
  memoryProject: ["Project memory", "项目记忆"],
  memoryLoading: ["Loading memory…", "正在读取记忆…"],
  memoryReload: ["Refresh memory", "刷新记忆"],
  memoryReadFailed: ["Could not load memory", "没能读取记忆"],
  memoryEmpty: ["No memories saved yet", "还没有保存的记忆"],
  memoryPaused: [
    "Memory is off. Saved memories are still available.",
    "记忆已关闭，仍可查看已有记忆",
  ],
  memoryNeedKey: [
    "Add an EverOS Cloud key in Settings › Memory to view saved memories",
    "在「设置」的「记忆」中添加 EverOS Cloud 密钥后即可查看",
  ],
  memoryPrevious: ["Previous page", "上一页"],
  memoryNext: ["Next page", "下一页"],
  memoryPage: ["Page {{page}}", "第 {{page}} 页"],
  memorySearchPlaceholder: ["Search raw logs…", "检索原始记忆日志…"],
  memorySearchRun: ["Search", "搜索"],
  memorySearchNoResults: ["No matching log entries", "没有找到匹配的日志记录"],
  memoryCacheTitle: ["Hot cache (L0)", "热缓存（L0）"],
  memoryCacheInvalidate: ["Invalidate", "失效"],
  memoryCacheRestore: ["Restore", "恢复"],
  memoryCacheInactiveTitle: ["Inactive ({{count}})", "历史条目（{{count}}）"],
  memoryCacheSuperseded: ["Superseded", "已覆盖"],
  memoryCacheInvalidated: ["Invalidated", "已失效"],
  memoryCacheEvidence: ["Evidence", "依据"],
  memoryCacheHideEvidence: ["Hide evidence", "收起依据"],
  memoryCacheEvidenceEmpty: ["Source log unavailable", "来源日志不可用"],
  memorySourceLongTerm: ["Long-term", "长期记忆"],
  memorySourceLogIndex: ["Raw logs", "历史日志"],
  projectHistory: ["Chat history", "历史对话"],
  projectHistoryHint: [
    "This conversation is read-only. Open the project or choose an agent to continue.",
    "这条历史对话仅供查阅。打开项目或选择智能体即可继续交流。",
  ],
  projectAgent: ["Agent", "智能体"],
  projectNoChats: ["No conversations yet", "还没有对话"],
  leaderUnset: ["No Leader yet", "待指定 Leader"],
  leaderPick: ["Leader", "Leader"],
  leaderNoneOnMachine: [
    "No agent on {{machine}} yet",
    "{{machine}} 上还没有智能体",
  ],
  leaderNoneCapable: [
    "No agent on {{machine}} can be a Leader yet",
    "{{machine}} 上还没有能担任 Leader 的智能体",
  ],
  // A runtime the host cannot confine to its own tools (Mistral Vibe) is no Leader.
  leaderCantLead: ["Cannot be a Leader", "不能担任 Leader"],
  leaderCantLeadReason: [
    "Cannot be a Leader: its tools cannot be limited",
    "不能担任 Leader：无法限制它的工具",
  ],
  leaderUnsupportedTitle: [
    "{{name}} cannot be a Leader",
    "{{name}} 不能担任 Leader",
  ],
  leaderUnsupportedBody: [
    "A Leader may only use the host's own tools, and {{runtime}} cannot be limited to them. Choose another Leader to talk here.",
    "Leader 只能使用主机自己的工具，{{runtime}} 无法被限制到这个范围。换一位 Leader 后才能在这里对话。",
  ],
  leaderUnsupportedChosen: [
    "{{name}} cannot be a Leader. Choose another",
    "{{name}} 不能担任 Leader，请更换",
  ],
  // Under "Use this chat for Leader", for the agent the chat is with.
  leaderUnsupportedDoor: [
    "{{name}} cannot be a Leader: its tools cannot be limited",
    "{{name}} 不能担任 Leader：无法限制它的工具",
  ],
  // First setup: the agent the host would have seated as the Leader, passed over.
  leaderPassedOver: [
    "{{name}} cannot be a Leader: its tools cannot be limited. Choose another agent, or make a new one.",
    "{{name}} 不能担任 Leader：无法限制它的工具。请另选一位，或新建一位。",
  ],
  leaderPickSearch: ["Search agents", "搜索智能体"],
  leaderNewAgent: ["New agent…", "新建智能体…"],
  leaderRequiredTitle: [
    "This project has no configured agent yet",
    "这个项目还没有配置智能体",
  ],

  /* ------------------------------------------------------------ the main chat */
  mainChat: ["Main chat", "主聊天"],
  leaderProjectWide: [
    "A project's chat is the agent it is with. Open that agent's own chat instead.",
    "项目聊天属于它在的那位智能体。请打开那位智能体自己的聊天。",
  ],
  projectAgentInSettings: [
    "Changed in the project's settings",
    "在项目设置里更换",
  ],
  manageProject: ["Project settings…", "项目设置…"],
  chatFoldProject: ["Fold {{project}}", "收起「{{project}}」"],
  chatExpandProject: ["Expand {{project}}", "展开「{{project}}」"],
  newTopic: ["New topic", "新话题"],
  newTopicIn: ["New topic in {{project}}", "在「{{project}}」新建话题"],
  noFolderTitle: ["This project has no folder yet", "这个项目还没有关联目录"],
  noFolderBody: [
    "Link a folder to send messages and run tasks.",
    "关联一个目录后才能发消息、跑任务。",
  ],
  linkFolder: ["Link folder…", "关联目录…"],
  nothingToClearYet: [
    "Nothing to clear yet: the chat begins with its first message.",
    "还没有可清空的上下文：发出第一条消息才有。",
  ],
  /* A topic's folders: chosen as it is made, and changed afterwards, in their order. */
  topicDirectories: ["Working directories…", "工作目录…"],
  topicCreate: ["Create topic", "新建话题"],
  topicDirectoriesOf: [
    "Working directories of “{{name}}”",
    "「{{name}}」的工作目录",
  ],
  topicDirectoriesBody: [
    "The topic works in the ticked folders, in that order, and starts in the first. A task filed in it is offered these alone.",
    "话题在被勾选的目录里工作，顺序就是勾选的顺序，从第一个开始。在这里建的任务只从这些目录里选。",
  ],
  topicDirectoriesNotTaken: [
    "The host did not take the change. Update the host to change a topic's folders.",
    "主机没有接受这次修改。更新主机后才能改话题的目录。",
  ],
  projectTopics: ["Topics", "话题"],
  projectChats: ["Chats", "聊天"],
  projectChatsEmpty: [
    "No other topic in this project yet. The main chat is the project's own row in the sidebar.",
    "这个项目还没有别的话题。主聊天就是侧栏里项目自己的那一行。",
  ],

  /* --------------------------------------------------------------- addressing */
  recipientBusy: ["Busy", "忙碌"],
  sendingTo: ["To {{names}}", "发给 {{names}}"],
  busyElsewhere: ["Working in “{{chat}}”", "在「{{chat}}」里工作"],
  recipientBusyLine: [
    "{{name}} is working in “{{chat}}”.",
    "{{name}} 正在「{{chat}}」里工作。",
  ],
  recipientGone: ["Unavailable recipients: {{names}}", "{{names}} 已不可用"],
  removeUnavailableRecipients: [
    "Remove unavailable recipients",
    "移除不可用的收件人",
  ],
  goalNeedsSession: [
    "Choose one agent with an existing session to manage a goal.",
    "请选择一位已有会话的智能体来管理目标。",
  ],
  agentBusyTitle: [
    "{{names}} are working in another topic",
    "{{names}} 正在别的话题里工作",
  ],
  agentBusyOneTitle: [
    "{{names}} is working in another topic",
    "{{names}} 正在别的话题里工作",
  ],
  agentBusyBody: [
    "The message was not sent. Open that topic to follow it, or wait for it to finish and send again.",
    "这条消息没有发出去。可以打开那个话题去看，或等它结束后再发。",
  ],
  openTopic: ["Open topic", "打开话题"],
  unknownMention: [
    "An agent the message names could not be found. Pick again.",
    "消息里点名的智能体找不到了，重新选一下。",
  ],
  /* An `@name` in the words that names nobody: said in the composer, where the message waits. */
  mentionUnknown: [
    "“@{{name}}” names no agent here. Pick one with @, or take it out, to send.",
    "「@{{name}}」在这里没有对应的智能体。用 @ 重新选一个，或把它删掉，才能发送。",
  ],
  mentionGone: [
    "“{{name}}” can no longer be named in this project. Pick again with @.",
    "「{{name}}」在这个项目里不能再被点名了。用 @ 重新选一个。",
  ],
  agentIsLeader: [
    "This agent is still the runtime of {{projects}}. Choose another one for them first.",
    "这个智能体还是 {{projects}} 的运行配置。先给这些项目换一个。",
  ],

  /* ------------------------------------------------------- the context's scope */
  sharedContextNote: [
    "Each agent keeps its own context across topics in this project.",
    "同一智能体在项目的不同话题间共享上下文。",
  ],
  ownContextNote: [
    "This topic keeps a context of its own.",
    "这个话题使用独立上下文。",
  ],
  participantsHistory: ["Agents that took part", "参与过的智能体"],
  noParticipantsYet: [
    "No agent has replied here yet",
    "还没有智能体在这里回复过",
  ],
  leaderChangeInSettings: ["Change Leader…", "更换 Leader…"],
  foldProjectTasks: ["Fold tasks in {{project}}", "收起「{{project}}」的任务"],
  expandProjectTasks: [
    "Expand tasks in {{project}}",
    "展开「{{project}}」的任务",
  ],
  projectTaskCount: ["Open tasks ({{count}})", "{{count}} 个未完成任务"],
  projectTaskAlerts: [
    "Blocked or failed tasks ({{count}})",
    "{{count}} 个任务已阻塞或运行失败",
  ],
  projectTasksLabel: ["Project tasks", "项目任务"],
  chatTasksLabel: ["Tasks of this chat", "本聊天任务"],
  resetAgentTitle: [
    "Clear {{name}}’s project context?",
    "清空 {{name}} 在此项目中的上下文？",
  ],
  resetAgentBody: [
    "This clears the agent’s context for the conversations below. Messages stay in place.",
    "将清空该智能体在以下对话中共享的上下文。消息记录会保留。",
  ],
  resetProjectTitle: [
    "Clear the context of every topic of {{name}}?",
    "清空 {{name}} 在所有话题里的上下文？",
  ],
  resetProjectBody: [
    "{{name}} shares what it learns across the topics of this project. Clearing its context here clears it in each of these too; the messages stay, and each topic gets a divider.",
    "{{name}} 在这个项目的话题之间共享上下文。在这里清空，下面每条话题里的也会一起清空；消息都留着，每条话题会多一条分隔线。",
  ],
  resetProjectBodyMany: [
    "{{names}} share what they learn across the topics of this project. Clearing their context here clears it in each of these too; the messages stay, and each topic gets a divider.",
    "{{names}} 在这个项目的话题之间共享上下文。在这里清空，下面每条话题里的也会一起清空；消息都留着，每条话题会多一条分隔线。",
  ],
  resetProjectConfirm: ["Clear all", "全部清空"],
  resetSharedFirst: [
    "What {{name}} learns here is one context with the project's other topics: clearing it here clears it there too. Every topic it reaches is shown before it is done.",
    "{{name}} 在这里学到的和这个项目的其他话题是同一份上下文：在这里清空，那边也会一起清空。清空之前会先列出涉及的所有话题。",
  ],
  resetSharedFirstMany: [
    "What {{names}} learn here is one context with the project's other topics: clearing it here clears it there too. Every topic it reaches is shown before it is done.",
    "{{names}} 在这里学到的和这个项目的其他话题是同一份上下文：在这里清空，那边也会一起清空。清空之前会先列出涉及的所有话题。",
  ],
  resetContextBusyElsewhere: [
    "An agent is working in “{{chat}}”. Stop it there before clearing the context.",
    "有智能体正在「{{chat}}」里工作，先在那边停下再清空上下文。",
  ],
  sharedContextEdit: [
    "Topics of a project share this agent's context, so a message cannot be edited and run again from there. Send a new message saying what to change.",
    "同项目的话题共享这个智能体的上下文，没法编辑某条消息再从那里重跑。发一条新消息说明要改什么。",
  ],

  /* ---------------------------------------------------------- reports and asks */
  projectReplyStyle: ["Reply style", "回复风格"],
  adhdMode: ["ADHD mode", "ADHD 模式"],
  adhdModeHint: [
    "New sessions in this project use i-have-adhd. Answer first, no preamble, short numbered steps and up to 5 items per list. Ask for details to get more",
    "本项目新会话默认用 i-have-adhd 风格。结论先行，省去开场白和赘述，步骤用短句编号，每组最多 5 条。要求详解时仍会展开",
  ],
  shareReports: ["Share recent task reports", "共享最近任务汇报"],
  shareReportsHint: [
    "Agents see unread project reports at the start of their next turn. Sharing won’t wake them up.",
    "智能体开始下一轮工作时，会看到项目内未读的任务汇报。共享不会唤醒智能体。",
  ],
  collaboration: ["Collaboration", "协作"],
  projectReportsSection: ["Reports", "汇报"],
  collaborationEmpty: [
    "No requests between agents yet",
    "还没有智能体之间的请求",
  ],
  collaborationConsult: ["Consult", "咨询"],
  collaborationDelegate: ["Delegate", "委派"],
  collaborationQueued: ["Queued", "排队中"],
  collaborationWorking: ["Working", "处理中"],
  collaborationAnswered: ["Answered", "已答复"],
  collaborationFailed: ["Failed", "失败"],
  collaborationCancelled: ["Cancelled", "已取消"],
  collaborationCancel: ["Cancel request", "取消请求"],
  collaborationAsk: ["{{from}} asked {{to}}", "{{from}} 问 {{to}}"],
  collaborationResult: ["Result", "结果"],
  collaborationRequest: ["Request", "请求"],
  collaborationShow: ["Show", "展开"],
  collaborationHide: ["Hide", "收起"],
  collaborationShowMore: ["Show {{count}} more", "再显示 {{count}} 条"],
  collaborationArrivedLine: [
    "A request from another agent arrived",
    "收到另一个智能体的请求",
  ],
  collaborationAnsweredLine: [
    "An answer to this chat's request arrived",
    "这个聊天发出的请求有了答复",
  ],
  collaborationTask: ["Task #{{number}}", "任务 #{{number}}"],

  /* ------------------------------------------------------ the global Leader */
  globalLeader: ["Leader", "Leader"],
  globalLeaderOpening: ["Opening Leader…", "正在打开 Leader…"],
  globalLeaderChoose: ["Choose a Leader", "选择 Leader"],
  globalLeaderScope: [
    "Choose an agent for a dedicated chat. It can see tasks across all projects and coordinate with their Leaders.",
    "选择一个智能体开启专属会话。它可以查看所有项目的任务，与你的项目 Leader 协作。",
  ],
  globalLeaderGreeting: [
    "Ask about progress across projects or what needs your attention.",
    "可以问我各个项目的进度，或有哪些事需要你决定。",
  ],
  leaderFilesEmpty: [
    "Open a project chat with a working directory first",
    "请先打开有工作目录的项目聊天",
  ],
  globalLeaderEntry: ["Leader chat", "Leader 会话"],
  globalLeaderSet: ["Use this chat for Leader", "设为 Leader 会话"],
  globalLeaderFailed: [
    "Could not change the Leader chat",
    "未能更改 Leader 会话",
  ],
  globalLeaderChatRefused: [
    "Change the Leader in Settings first.",
    "请先在设置里更换 Leader。",
  ],
  notAFreeChat: [
    "Choose a free chat with one agent for the Leader.",
    "Leader 的入口是一位智能体的自由聊天。",
  ],
};
