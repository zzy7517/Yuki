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
  workspaceScope: [
    "Entire workspace · HEAD to disk, including new files",
    "整个工作区 · HEAD 与磁盘对比，包含新文件",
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
};
