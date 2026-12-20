export const taskWorkspaceMessages = {
  workspaceUnavailable: [
    "Workspace unavailable. Check the directory and machine.",
    "工作区不可用，请检查目录和机器连接。",
  ],
  workspaceIo: [
    "Could not read or write the file. Check permissions and free space.",
    "无法读写文件，请检查权限和磁盘空间。",
  ],
  workspaceLarge: [
    "This content exceeds the workspace size limit.",
    "内容超出工作区大小限制。",
  ],
  workspaceBadPath: [
    "This path cannot be opened in the workspace.",
    "无法在工作区内打开该路径。",
  ],
  workspaceEditor: ["File contents", "文件内容"],
  workspaceProject: ["Workspace project", "工作区项目"],
  workspaceHome: ["Agent directory", "智能体目录"],
  workspaceBind: [
    "Choose a project when starting a chat, or select a single agent to use its folder.",
    "新建聊天时选择项目，或只选一位智能体以使用其目录。",
  ],
  workspaceUnmade: [
    "Worktree not created or already removed",
    "工作树尚未创建或已清理",
  ],
  workspaceStale: [
    "The comparison changed. Refresh to reload the diff.",
    "比较范围已变动，请刷新后查看差异。",
  ],
  workspaceMetadata: ["No text changes", "无文本改动"],
  workspaceWorking: ["Uncommitted", "未提交"],
  workspaceBranchChanges: ["Committed", "已提交"],
  workspaceFoldContext: ["Fold context", "折叠上下文"],
  workspaceShowContext: ["Show context", "显示上下文"],
  workspaceExpandLines: [
    "Show {{count}} hidden lines",
    "展开隐藏的 {{count}} 行",
  ],
  workspaceViewAll: ["View all", "查看全部"],
  workspacePrevFile: ["Previous file", "上一个文件"],
  workspaceNextFile: ["Next file", "下一个文件"],
  workspaceBaseline: ["Comparison branch", "比较分支"],
  workspaceAutomatic: ["Reset to automatic", "重置为自动选择"],
  workspaceSelectBranch: ["Choose a remote branch", "选择远端分支"],
  workspaceFetch: ["Fetch remote", "刷新远端"],
  workspaceCached: ["Local snapshot · may be stale", "本地快照 · 可能过期"],
  workspaceFetched: ["Fetched", "已刷新"],
  workspaceFetchFailed: [
    "Fetch failed · remote status unknown",
    "刷新失败 · 远端状态未知",
  ],
  workspaceMerged: ["Merged · target contains HEAD", "已合入 · 目标包含 HEAD"],
  workspaceAhead: ["Not merged · ahead of target", "未合入 · 领先目标"],
  workspaceSame: [
    "Same branch · comparing local and remote",
    "同名分支 · 比较本地与远端",
  ],
  workspaceDiverged: [
    "HEAD absent · squash/rebase unverified",
    "目标不含 HEAD · 无法确认 squash/rebase",
  ],
  workspaceEquivalent: [
    "Identical trees · squash/rebase unverified",
    "文件树相同 · 无法确认 squash/rebase",
  ],
  workspaceMissing: ["Remote ref unavailable", "远端引用不可用"],
  workspaceDetached: [
    "Detached HEAD · merge unknown",
    "HEAD 游离 · 无法确认合入",
  ],
  workspaceUnborn: ["No HEAD commit", "尚无 HEAD 提交"],
  workspaceUnrelated: ["No common ancestor found", "找不到共同祖先"],
  workspaceCrossed: [
    "Several common ancestors · cannot say whether it is merged",
    "共同祖先不止一个 · 无法确认是否合入",
  ],
  workspaceCompareError: ["Comparison unavailable", "无法比较分支"],
  workspaceScope: [
    "Uncommitted · HEAD to disk, including new files",
    "未提交 · HEAD 与磁盘对比，包含新文件",
  ],
  workspacePartial: [
    "Only part of the file tree is listed",
    "只列出了部分文件",
  ],
  workspaceStaged: ["Staged", "已暂存"],
  workspaceUnstaged: ["Unstaged", "未暂存"],
  workspaceBoth: ["Partial", "部分暂存"],
  workspaceNew: ["Untracked", "未跟踪"],
  workspaceConflict: ["Conflict", "冲突"],
  workspaceDeleted: ["Deleted or missing on disk", "文件已删除或不存在"],
  workspaceOpen: ["Open file at change", "在改动处打开文件"],
  workspaceFirst: ["First", "首处"],
  workspaceNext: ["Next change (F7)", "下一处改动 (F7)"],
  workspacePrev: ["Previous change (Shift+F7)", "上一处改动 (Shift+F7)"],
  workspaceWrap: ["Wrap", "换行"],
  workspaceUnwrap: ["No wrap", "不换行"],
  workspaceSplit: ["Split", "并排"],
  workspaceUnified: ["Unified", "统一"],
  workspaceReview: ["Diff", "差异"],
  workspaceReload: ["Reload", "重载"],
  workspaceResume: ["Unsaved · {{path}}", "未保存 · {{path}}"],
  workspaceDirty: ["Unsaved", "未保存"],
  workspaceKept: ["Draft kept.", "已保留草稿。"],
  workspaceChanged: ["The file changed on disk.", "磁盘上的文件已更改。"],
  workspaceCannotReload: [
    "No complete editable copy on disk.",
    "磁盘上没有完整可编辑的版本。",
  ],
  workspaceReadOnly: [
    "Read only. Check permissions, encoding, line endings and host version.",
    "只读。请检查权限、编码、换行格式和主机版本。",
  ],
  workspaceDiscard: [
    "Discard your draft and reload from disk?",
    "放弃草稿并从磁盘重载？",
  ],
  workspaceCompare: ["Compare with disk", "与磁盘版本比较"],
  workspaceHideDisk: ["Hide disk version", "隐藏磁盘版本"],
  workspaceDisk: ["On disk", "磁盘版本"],
  workspacePanel: ["Workspace", "工作区"],
  workspaceChangesTab: ["Changes", "更改"],
  workspaceFilesTab: ["Files", "文件"],
  // An empty state says what comes here, not only that there is nothing (DESIGN §13).
  workspaceNoChanges: ["No changes yet", "还没有更改"],
  workspaceNoChangesHint: [
    "Files changed in this workspace appear here",
    "工作区改动的文件会显示在这里",
  ],
  workspaceLoading: ["Reading the workspace…", "正在读取工作区…"],
  workspaceFailed: ["The workspace could not be read", "工作区读取失败"],
  workspaceRetry: ["Retry", "重试"],
  workspaceRefresh: ["Refresh", "刷新"],
  // Where the workspace is a plain folder: said where the branch would be, and in the Changes
  // tab. The files are still there, which is what the hint points to.
  workspaceNotRepository: ["Not a Git repository", "不是 Git 仓库"],
  workspaceNotRepositoryHint: [
    "There are no changes to show and nothing to commit here. The files are in the Files tab",
    "这里没有可显示的更改，也没有可提交的内容。文件在「文件」页签里",
  ],
  // A repository whose branch has no name of its own (a detached HEAD).
  workspaceBranchUnknown: ["Unknown", "未知"],
  workspaceMoreChanges: [
    "Only some of the changed files are listed",
    "只列出了一部分更改的文件",
  ],
  workspaceFilterFiles: ["Filter files", "筛选文件"],
  workspaceNoFiles: ["No files in the workspace", "工作区里没有文件"],
  workspaceNoFilesMatch: ["No files match", "没有匹配的文件"],
  workspaceNoChange: [
    "This file has no change to show",
    "这个文件没有可显示的变更",
  ],
  workspaceFileBinary: ["Binary file", "二进制文件"],
  workspaceFileTooBig: [
    "Only the start of the file is shown",
    "只显示文件的开头",
  ],
  workspaceDiffTooBig: [
    "Only the start of the diff is shown",
    "只显示差异的开头",
  ],
  workspaceEmptyFile: ["Empty file", "空文件"],
  workspaceCommitMessage: ["Commit message", "提交说明"],
  /** What the message line says while it is empty: a prompt to write one. */
  workspaceCommitPrompt: ["Commit", "提交"],
  workspaceCommitAction: ["Commit changes", "提交更改"],
  // A commit that was not made says so first, then why (DESIGN §13).
  workspaceCommitNothing: [
    "The commit was not made. There is nothing to commit in the workspace",
    "没有提交，工作区里没有可提交的内容",
  ],
  workspaceCommitNoAuthor: [
    "The commit was not made. Git has no author on that machine, so set user.name and user.email there",
    "没有提交，那台机器上的 git 没有配置作者，请先在那台机器上配置 user.name 和 user.email",
  ],
  workspaceCommitNotRepository: [
    "The commit was not made. The workspace is not a Git repository",
    "没有提交，这个目录不是 Git 仓库",
  ],
  workspaceCommitted: ["Committed {{hash}}", "已提交 {{hash}}"],
  workspaceAnnotate: ["Add comment", "添加批注"],
  workspaceAnnotateAdded: [
    "Comment on added line {{line}}",
    "批注新增第 {{line}} 行",
  ],
  workspaceAnnotateDeleted: [
    "Comment on deleted line {{line}}",
    "批注删除第 {{line}} 行",
  ],
  workspaceAnnotateBefore: [
    "Comment on original line {{line}}",
    "批注修改前第 {{line}} 行",
  ],
  workspaceAnnotateAfter: [
    "Comment on updated line {{line}}",
    "批注修改后第 {{line}} 行",
  ],
  workspaceAnnotateLine: ["Comment on line {{line}}", "批注第 {{line}} 行"],
  workspaceSelectRange: ["Select range", "多选行"],
  workspaceSelectEndLine: ["Select end line", "选择结束行"],
  workspaceSelectEndHint: [
    "Tap another line number in this hunk to complete the range",
    "点击同一改动块中的另一行行号完成范围选择",
  ],
  workspaceCommentLabel: ["Feedback", "批注意见"],
  workspaceCommentPlaceholder: [
    "Describe what to change on the selected lines",
    "说明选中代码行需要如何修改",
  ],
  workspacePreviewLabel: ["Message preview", "发送预览"],
  workspaceResetPreview: ["Reset preview", "重置预览"],
  workspaceUpdatePreview: ["Update preview", "更新预览"],
  workspaceSendComment: ["Send feedback", "发送批注"],
  workspaceRetryComment: ["Retry send", "重试发送"],
  workspaceCommentSent: ["Feedback sent to {{name}}", "已向 {{name}} 发送批注"],
  workspaceCommentSentGeneric: ["Feedback sent", "批注已发送"],
  workspaceDiffSideBefore: ["Before, {{lines}}", "修改前 {{lines}}"],
  workspaceDiffSideAfter: ["After, {{lines}}", "修改后 {{lines}}"],
  workspaceDiffSideContextAfter: [
    "Context · after, {{after}} (before, {{before}})",
    "上下文 · 修改后 {{after}}（修改前 {{before}}）",
  ],
  workspaceDiffSideContextBefore: [
    "Context · before, {{before}} (after, {{after}})",
    "上下文 · 修改前 {{before}}（修改后 {{after}}）",
  ],
  workspaceDiffSideMixed: [
    "Before, {{before}} / after, {{after}}",
    "修改前 {{before}} / 修改后 {{after}}",
  ],
  workspaceLineSingle: ["line {{line}}", "第 {{line}} 行"],
  workspaceLineRange: ["lines {{start}}-{{end}}", "第 {{start}}-{{end}} 行"],
  workspaceRepoTag: ["Repo {{repo}}", "仓库 {{repo}}"],
  workspaceBaselineWorkingBranch: [
    "Uncommitted ({{head}} → working tree, branch {{branch}})",
    "未提交（{{head}} → 工作区，分支 {{branch}}）",
  ],
  workspaceBaselineWorkingDetached: [
    "Uncommitted ({{head}} → working tree)",
    "未提交（{{head}} → 工作区）",
  ],
  workspaceBaselineCommittedRange: [
    "Committed (base {{base}} → {{head}})",
    "已提交（基准 {{base}} → {{head}}）",
  ],
  workspaceBaselineCommittedTarget: [
    "Committed (base {{base}})",
    "已提交（基准 {{base}}）",
  ],
  workspaceAnnotateTo: ["To {{name}}", "发给 {{name}}"],
  workspaceAnnotateStale: [
    "The diff changed since these lines were selected. Reselect lines before sending",
    "代码差异已更新，请重新选择行后再发送",
  ],
  workspaceAnnotatePreviewStale: [
    "Selected lines changed. Update or edit the preview before sending",
    "选中行已更新，发送前请更新或核对预览",
  ],
  workspaceAnnotateArchived: [
    "This task is archived. Unarchive it before sending feedback",
    "任务已归档，取消归档后才能发送批注",
  ],
  workspaceAnnotateNoWorker: [
    "This task has no available executor to receive feedback",
    "当前任务没有可用执行者，无法发送批注",
  ],
  workspaceAnnotateBacklog: [
    "Move this task out of Backlog before sending feedback",
    "任务仍在积压中，移出积压后才能发送批注",
  ],
  workspaceAnnotateClosed: [
    "This task is closed. Reopen it before sending feedback",
    "任务已结束，改为进行中或待验收后才能发送批注",
  ],
  workspaceAnnotateParent: [
    "This parent task tracks subtasks. Send feedback in a subtask",
    "父任务按子任务汇总，请在对应子任务中发送批注",
  ],
};
