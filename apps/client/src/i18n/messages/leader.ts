/**
 * The project Leader, the main chat, and agents asking other agents (the Leader version of the
 * host). "Leader" is the word in both languages: not Captain, not a steward, not an owner.
 */
export const leaderMessages = {
  leader: ["Leader", "Leader"],
  leaderUnset: ["No Leader yet", "待指定 Leader"],
  leaderPick: ["Leader", "Leader"],
  leaderPickHint: [
    "A message that names nobody goes to the project's Leader. Any agent that runs on the project's machine can be chosen.",
    "没有点名的消息交给项目的 Leader。在项目所在的机器上能运行的智能体都可以选。",
  ],
  leaderChange: ["Change Leader…", "更换 Leader…"],
  leaderChanged: ["{{name}} is the Leader now", "Leader 现在是 {{name}}"],
  leaderChangeFailed: ["The Leader was not changed", "Leader 没有改成"],
  leaderNoneOnMachine: [
    "No agent on {{machine}} yet",
    "{{machine}} 上还没有智能体",
  ],
  leaderPickSearch: ["Search agents", "搜索智能体"],
  leaderNewAgent: ["New agent…", "新建智能体…"],
  leaderRequiredTitle: [
    "This project has no Leader yet",
    "这个项目还没有 Leader",
  ],
  leaderRequiredBody: [
    "Choose one before the first message: a message that names nobody goes to them.",
    "发第一条消息前先选一位：没有点名的消息都交给它。",
  ],
  leaderChoose: ["Choose Leader", "选择 Leader"],
  leaderProjectWide: [
    "The project's chats share one Leader. Change it in the project's settings.",
    "这个项目的聊天共用一个 Leader，在项目设置里更换。",
  ],
  upgradeForLeader: [
    "Update the host to choose a Leader and open the project's main chat.",
    "更新主机后才能指定 Leader、进项目的主聊天。",
  ],

  /* ------------------------------------------------------------ the main chat */
  mainChat: ["Main chat", "主聊天"],
  openMainChat: ["Open main chat", "打开主聊天"],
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
    "This agent is still the Leader of {{projects}}. Give those projects another Leader first.",
    "这个智能体还是 {{projects}} 的 Leader。先给这些项目改派 Leader。",
  ],

  /* ------------------------------------------------------- the context's scope */
  sharedContextNote: [
    "The topics of this project share what {{name}} learns here.",
    "同项目的多个话题共享 {{name}} 在这里的上下文。",
  ],
  ownContextNote: [
    "This topic keeps a context of its own.",
    "这个话题的上下文是它自己的。",
  ],
  participantsHistory: ["Agents that took part", "参与过的智能体"],
  noParticipantsYet: [
    "No agent has replied here yet",
    "还没有智能体在这里回复过",
  ],
  leaderChangeInSettings: ["Change in project settings", "在项目设置中更换"],
  projectTasksLabel: ["Project tasks", "项目任务"],
  chatTasksLabel: ["Tasks of this chat", "本聊天任务"],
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
  shareReports: ["Share recent task reports", "共享最近任务汇报"],
  shareReportsHint: [
    "Agents working in this project are told, at the start of a turn of their own, of the task reports they have not seen. Nothing is woken for it.",
    "在这个项目里干活的智能体开自己新一轮时，顺带得知它还没看过的任务汇报。不会为此唤醒谁。",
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
  globalLeader: ["Global Leader", "全局 Leader"],
  globalLeaderEntry: ["The global Leader's door", "全局 Leader 入口"],
  globalLeaderIs: [
    "The global Leader's door is “{{name}}”: its agent coordinates across projects.",
    "全局 Leader 入口是「{{name}}」：由它的智能体跨项目协调。",
  ],
  globalLeaderSet: [
    "Make this the global Leader's door",
    "设为全局 Leader 入口",
  ],
  globalLeaderUnset: [
    "No longer the global Leader's door",
    "取消全局 Leader 入口",
  ],
  globalLeaderFailed: [
    "The global Leader's door was not changed",
    "全局 Leader 入口没有改成",
  ],
  globalLeaderChatRefused: [
    "Change or unset the global Leader in this chat's settings first.",
    "先在设置里更换或取消全局 Leader。",
  ],
  notAFreeChat: [
    "The global Leader's door is a free chat with one agent.",
    "全局 Leader 的入口是一位智能体的自由聊天。",
  ],
};
