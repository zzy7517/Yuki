/*
 * The worktrees' cleanup, as Settings says it: the rules the user switches on, why each worktree
 * is kept, what the last looks did, and taking one away by hand.
 */
export const workspacesMessages = {
  workspacesAllHostsHint: [
    "Select All hosts to scan worktrees, manage cleanup rules or view history",
    "切换到「全部主机」可扫描工作区、管理清理规则和查看历史",
  ],
  workspacesViewAll: ["View global cleanup", "查看全局清理"],
  workspacesGlobalHint: [
    "Scan all connected machines or tidy worktrees using the rules above",
    "扫描所有已连接的机器，或按以上全局规则清理工作区",
  ],
  workspacesRules: ["When a worktree goes", "工作区什么时候删"],
  workspacesList: ["Worktrees", "工作区列表"],
  cleanupHistory: ["View history", "查看历史"],
  cleanupCounts: [
    "{{removed}} removed, {{kept}} kept, {{failed}} failed",
    "删除 {{removed}} 个，保留 {{kept}} 个，失败 {{failed}} 个",
  ],
  cleanupWithErrors: ["Completed with errors", "清理有误"],
  cleanupRemoved: ["Removed", "已删除"],
  workspacesReport: ["Tidying", "清理记录"],
  workspacesRuleFinished: [
    "A finished task's worktree goes",
    "任务结束就删掉它的工作区",
  ],
  workspacesRuleFinishedHint: [
    "Done, cancelled or archived, with nothing uncommitted in it.",
    "已完成、已取消或已归档，且没有未提交的改动。",
  ],
  workspacesRuleMerged: ["Its work has landed", "分支已经合并"],
  workspacesRuleMergedHint: [
    "Every commit in the project, and the task quiet this long.",
    "提交都已在项目里，且任务安静了这么久。",
  ],
  workspacesRuleIdle: ["The task has been quiet", "任务长期没有动静"],
  workspacesRuleIdleHint: [
    "Only with nothing uncommitted; the next run makes it again.",
    "没有未提交改动才删，下次运行会按分支重建。",
  ],
  workspacesRuleOff: ["Never", "从不"],
  workspacesDays: ["{{days}} days", "{{days}} 天"],
  workspacesKeepIgnored: ["Ignored files keep it", "有被忽略的文件就保留"],
  workspacesKeepIgnoredHint: [
    "Ignored files the project has no copy of, such as .env.",
    "项目目录里没有副本的被忽略文件，比如 .env。",
  ],
  workspacesDeleteMergedBranch: [
    "Take a landed branch with its worktree",
    "分支已合并时连同分支一起删",
  ],
  workspacesDeleteMergedBranchHint: [
    "Git's safe delete: a branch not landed, or on another worktree, stays.",
    "只用 git 的安全删除：没合并、或另一个工作区在用的分支不删。",
  ],
  workspacesScan: ["Scan connected hosts", "扫描已连接主机"],
  workspacesScanning: ["Reading…", "正在读取…"],
  workspacesLookNow: ["Apply cleanup rules now", "按规则立即清理"],
  workspacesLooking: ["Tidying…", "正在清理…"],
  workspacesNextLook: ["The next look is at {{time}}.", "下次清理：{{time}}。"],
  workspacesNoNextLook: [
    "No rule is on, so nothing is tidied on its own",
    "没有开启规则，不会自动清理",
  ],
  workspacesEmpty: ["No worktrees yet", "还没有工作区"],
  workspacesEmptyHint: [
    "A task's worktree is made by its first run, and listed here until it is taken away",
    "工作区在任务第一次运行时创建，直到被删除前都会列在这里",
  ],
  workspacesUnsupported: [
    "This host does not say what its worktrees hold",
    "这台主机不提供工作区的情况",
  ],
  workspacesNotScanned: ["Not read yet", "还没读过"],
  workspacesSize: ["Directory size {{size}}", "目录大小 {{size}}"],
  workspacesLayerSize: [
    "Directory size {{size}} including shared files",
    "目录大小 {{size}}（含共享文件）",
  ],
  workspacesLayerOverlay: [
    "LayerFS writable layer {{size}}",
    "LayerFS 写入层占用 {{size}}",
  ],
  workspacesLayerUnknown: [
    "LayerFS writable layer size unknown",
    "LayerFS 写入层占用未知",
  ],
  workspacesChanges: [
    "{{staged}} staged, {{unstaged}} unstaged, {{untracked}} untracked",
    "已暂存 {{staged}}，未暂存 {{unstaged}}，未跟踪 {{untracked}}",
  ],
  workspacesChangesUnknown: [
    "Git did not say what is uncommitted",
    "Git 没说清有没有未提交的改动",
  ],
  workspacesClean: ["Nothing uncommitted", "没有未提交的改动"],
  workspacesAtRisk: [
    "{{count}} ignored files the project has no copy of",
    "{{count}} 个被忽略的文件在项目里没有副本",
  ],
  workspacesAtRiskMaybe: [
    "Ignored files the project has no copy of, or more of them than were counted",
    "有被忽略的文件在项目里没有副本，或者比数到的多",
  ],
  workspacesAhead: [
    "{{ahead}} commits its base has not",
    "{{ahead}} 个提交还没合并",
  ],
  workspacesAheadNone: ["every commit landed", "提交全部已合并"],
  workspacesKeepMachineOffline: [
    "Its machine is not connected",
    "所在机器没连上",
  ],
  workspacesKeepMissing: ["The directory is gone", "目录已经不在了"],
  workspacesKeepRunGoing: ["A run is working in it", "有任务正在里面运行"],
  workspacesKeepUnreadable: ["Git would not say what is in it", "Git 读不出来"],
  workspacesKeepRulesOff: ["No rule is on", "没有开启规则"],
  workspacesKeepWaiting: [
    "Waiting: {{elapsed}} of {{after}} days",
    "等待中：{{elapsed}}/{{after}} 天",
  ],
  workspacesKeepNoRule: [
    "Not finished, and its work has not landed",
    "任务没结束，分支也还没合并",
  ],
  workspacesKeepUncommitted: ["Work not committed", "还有未提交的改动"],
  workspacesKeepIgnoredFiles: [
    "Ignored files the project has no copy of",
    "有被忽略的文件在项目里没有副本",
  ],
  workspacesKeepLeftover: ["No task claims it", "没有任务认领"],
  workspacesWouldGo: ["It goes: {{rule}}", "会被删除：{{rule}}"],
  workspacesLeftover: ["Left behind", "遗留目录"],
  workspacesRemove: ["Remove", "删除"],
  /** What a screen reader says of a row's Remove, since every row has one: which worktree. */
  workspacesRemoveOf: ["Remove {{name}}", "删除 {{name}}"],
  workspacesRemoveTitle: ["Remove this worktree?", "删除这个工作区？"],
  workspacesRemoveDescription: [
    "It is deleted from the disk and cannot be undone. Its branch stays, unless you say to take it too.",
    "工作区会从磁盘上删掉，不能撤销。分支默认保留，除非你也选择删掉它。",
  ],
  workspacesRemoveManyDescription: [
    "They are deleted from the disk and cannot be undone. Their branches stay, unless you say to take them too.",
    "这些工作区会从磁盘上删掉，不能撤销。分支默认保留，除非你也选择删掉它们。",
  ],
  workspacesDiscardChanges: [
    "Delete it with its uncommitted work",
    "连同未提交的改动一起删除",
  ],
  workspacesDiscardAll: [
    "Delete everything in it, unchecked",
    "不检查，里面的东西全部删除",
  ],
  workspacesDeadHint: [
    "Git cannot read this directory, so nothing in it can be checked: everything in it goes, including anything that looks like work.",
    "Git 读不出这个目录，里面的东西没法检查：会全部删掉，包括看着像工作成果的。",
  ],
  workspacesAtRiskHere: [
    "These ignored files have no copy in the project: {{files}}",
    "这些被忽略的文件在项目里没有副本：{{files}}",
  ],
  workspacesDiscardIgnored: ["Delete them too", "连这些文件一起删除"],
  workspacesDeleteBranch: [
    "Take its branch too, if it has landed",
    "分支已合并时一并删除",
  ],
  workspacesRemoveFailed: ["It could not be removed", "没能删掉"],
  workspacesLastLook: [
    "The last look: {{removed}} removed, {{kept}} kept",
    "上次清理：删除 {{removed}} 个，保留 {{kept}} 个",
  ],
  workspacesNoLookYet: ["Nothing has been looked at yet", "还没有清理过"],
  workspacesLayerSlotsTitle: ["LayerFS mount slots", "LayerFS 挂载槽位"],
  workspacesLayerSlotsRatio: [
    "LayerFS mounts: {{used}} / {{max}}",
    "LayerFS 挂载：{{used}} / {{max}}",
  ],
  workspacesLayerMountedRunning: [
    "LayerFS mounted · Running",
    "LayerFS 已挂载 · 运行中",
  ],
  workspacesLayerMountedFinished: [
    "LayerFS mounted · Finished",
    "LayerFS 已挂载 · 已结束",
  ],
  workspacesLayerMountedIdle: [
    "LayerFS mounted · Idle",
    "LayerFS 已挂载 · 空闲",
  ],
  workspacesUnmountFinished: ["Unmount finished mounts", "一键卸载已完成挂载"],
  workspacesUnmountFinishedOf: [
    "Unmount finished LayerFS mounts on {{machine}}",
    "卸载 {{machine}} 上已完成的 LayerFS 挂载",
  ],
  workspacesUnmounting: ["Unmounting…", "正在卸载…"],
  workspacesUnmountFinishedHint: [
    "Unmounts finished tasks to free slots while keeping snapshots and uncommitted changes",
    "只卸载已结束任务的挂载并保留快照与未合并改动，不删除代码",
  ],
  workspacesUnmountNone: [
    "No finished LayerFS mounts to unmount",
    "没有可卸载的已完成 LayerFS 挂载",
  ],
  workspacesUnmountDone: [
    "Unmounted {{unmounted}} finished mount(s); snapshots kept",
    "已卸载 {{unmounted}} 个已完成挂载，快照与改动已保留",
  ],
  workspacesUnmountSkippedBusy: [
    "{{count}} busy skipped",
    "跳过 {{count}} 个占用中",
  ],
  workspacesUnmountSkippedRunning: [
    "{{count}} running skipped",
    "跳过 {{count}} 个运行中",
  ],
  workspacesUnmountSkippedOther: ["{{count}} skipped", "跳过 {{count}} 个"],
  workspacesUnmountFailedCount: ["{{count}} failed", "{{count}} 个失败"],
};
