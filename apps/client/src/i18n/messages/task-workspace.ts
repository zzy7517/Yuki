export const taskWorkspaceMessages = {
  workspacePanel: ["Workspace", "工作区"],
  workspaceChangesTab: ["Changes", "更改"],
  workspaceFilesTab: ["Files", "文件"],
  // An empty state says what comes here, not only that there is nothing (DESIGN §13).
  workspaceNoChanges: ["No changes yet", "还没有更改"],
  workspaceNoChangesHint: [
    "Files this task changes appear here",
    "任务改动的文件会显示在这里",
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
};
