export const verificationMessages = {
  projectChecksSection: ["Verification checks", "验收检查"],
  projectChecksHint: [
    "Commands run on the project's machine in each task workspace",
    "命令在项目所在机器的任务工作区中独立运行",
  ],
  projectChecksEmpty: [
    "No checks configured yet. Add one to verify task changes",
    "尚未配置验收检查，添加后可在待验收时独立校验代码",
  ],
  projectCheckAdd: ["Add check", "添加检查"],
  projectCheckEdit: ["Edit check", "编辑检查"],
  projectCheckRemove: ["Remove check", "移除检查"],
  projectCheckRemoveTitle: ["Remove verification check?", "移除这项验收检查？"],
  projectCheckRemoveBody: [
    "“{{name}}” will no longer run on tasks in this project.",
    "「{{name}}」不会再用于这个项目的任务验收。",
  ],
  projectCheckNameLabel: ["Check name", "检查名称"],
  projectCheckNamePlaceholder: ["e.g. Gate check", "例如：提交门"],
  projectCheckCommandLabel: ["Command", "检查命令"],
  projectCheckCommandPlaceholder: [
    "e.g. CI=1 pnpm run check",
    "例如：CI=1 pnpm run check",
  ],
  projectCheckEnabledLabel: ["Run by default", "默认启用"],
  projectCheckSave: ["Save check", "保存检查"],
  projectCheckSavedToast: ["Verification checks updated", "已更新验收检查"],
  projectCheckDisabledBadge: ["Optional", "可选"],

  verificationTitle: ["Verification", "独立验证"],
  verificationStatusPassed: ["Verified", "独立通过"],
  verificationStatusPassedAt: ["Verified · {{head}}", "独立通过 · {{head}}"],
  verificationStatusPassedDirty: [
    "Verified · {{head}} (uncommitted)",
    "独立通过 · {{head}}（含未提交改动）",
  ],
  verificationStatusFailed: ["Checks failed", "检查失败"],
  verificationStatusStale: ["Verification stale", "验证已过期"],
  verificationStatusSelfReported: ["Self-reported only", "仅执行者自报"],
  verificationStatusUnverified: ["Unverified", "未验证"],
  verificationStatusRunning: ["Running checks…", "正在运行检查…"],

  verificationReasonVerified: [
    "Passed on HEAD {{head}}",
    "已在 HEAD {{head}} 通过独立检查",
  ],
  verificationReasonVerifiedDirty: [
    "Passed on HEAD {{head}} with uncommitted files",
    "已在 HEAD {{head}}（含未提交改动）通过检查",
  ],
  verificationReasonNoProject: [
    "This task has no project workspace",
    "此任务没有关联项目工作区",
  ],
  verificationReasonNoChecks: [
    "No verification checks configured on this project",
    "项目尚未配置可信验收检查",
  ],
  verificationReasonNotRun: [
    "Configured checks have not run yet",
    "尚未运行项目验收检查",
  ],
  verificationReasonSelfReport: [
    "Executor reported checks without host verification",
    "仅执行者自报结果，未经主机独立运行确认",
  ],
  verificationReasonFailed: [
    "At least one configured check exited with an error",
    "至少一项独立检查未通过",
  ],
  verificationReasonTimedOut: [
    "A verification check timed out",
    "独立检查运行超时",
  ],
  verificationReasonMissingProgram: [
    "Check command was not found on the machine",
    "所在机器未找到检查命令",
  ],
  verificationReasonCheckError: [
    "Check execution could not complete",
    "独立检查未能完成",
  ],
  verificationReasonChangedDuring: [
    "Workspace files or HEAD changed while the check ran",
    "检查运行期间工作区代码发生了变更",
  ],
  verificationReasonHeadChanged: [
    "HEAD moved from {{verified}} to {{current}}",
    "HEAD 已从 {{verified}} 变为 {{current}}",
  ],
  verificationReasonHeadMoved: [
    "HEAD moved since verification",
    "检查通过后 HEAD 已变化",
  ],
  verificationReasonStagedChanged: [
    "Staged changes differ from the verified state",
    "暂存区改动与通过检查时不一致",
  ],
  verificationReasonUnstagedChanged: [
    "Unstaged changes differ from the verified state",
    "未暂存改动与通过检查时不一致",
  ],
  verificationReasonUntrackedChanged: [
    "Untracked files differ from the verified state",
    "未跟踪文件与通过检查时不一致",
  ],
  verificationReasonConfigChanged: [
    "Project check configuration changed after this run",
    "项目检查配置已更新，旧结果已过期",
  ],
  verificationReasonMissingCheck: [
    "{{passed}}/{{total}} required checks verified",
    "已通过 {{passed}}/{{total}} 项必需检查，仍有检查未运行",
  ],
  verificationReasonMissingWorkspace: [
    "Not all task workspaces have been verified",
    "部分任务工作区目录尚未完成检查",
  ],
  verificationReasonUnversioned: [
    "Workspace has no Git HEAD to pin verification to",
    "工作区不是有提交记录的 Git 仓库，无法确认代码版本",
  ],
  verificationReasonUnconfirmable: [
    "Current workspace code state could not be confirmed",
    "无法确认当前工作区完整代码状态",
  ],
  verificationReasonWorkspaceMissing: [
    "Task workspace is no longer on disk",
    "任务工作树尚未创建或已被清理",
  ],
  verificationReasonMachineOffline: [
    "SSH host is offline; current workspace cannot be confirmed",
    "SSH 主机未连接，无法运行或确认当前工作区",
  ],
  verificationReasonRemoteUnsupported: [
    "Remote program on SSH host needs reconnect to support checks",
    "SSH 远端程序版本不支持独立检查，请重连主机更新",
  ],

  verificationRunAll: ["Run checks", "运行检查"],
  verificationRerunAll: ["Rerun checks", "重新检查"],
  verificationSelectMenu: ["Choose checks", "选择检查"],
  verificationRunEnabled: ["Run enabled checks", "运行默认启用的检查"],
  verificationRunSingle: ["Run “{{name}}”", "只运行「{{name}}」"],
  verificationRefreshState: ["Recheck workspace state", "重新核对代码版本"],
  verificationCurrentStateLabel: ["Current workspace", "当前工作区"],
  verificationCleanTree: ["Clean working tree", "工作区干净"],
  verificationDirtyTree: [
    "Staged {{staged}} · Unstaged {{unstaged}} · Untracked {{untracked}}",
    "暂存 {{staged}} · 未暂存 {{unstaged}} · 未跟踪 {{untracked}}",
  ],
  verificationHistoryHeading: ["Verification history", "检查记录"],
  verificationSourceProject: [
    "Project check v{{version}}",
    "项目检查 v{{version}}",
  ],
  verificationSourceSelf: ["Executor self-report", "执行者自报"],
  verificationByUser: ["Triggered by you", "由你触发"],
  verificationByAgent: ["Triggered by {{name}}", "由 {{name}} 触发"],
  verificationExitCode: ["exit {{code}}", "退出码 {{code}}"],
  verificationOutcomeTimedOut: ["timed out", "超时"],
  verificationOutcomeMissing: ["command missing", "命令不存在"],
  verificationOutcomeTooMuch: ["output limit exceeded", "输出超限"],
  verificationOutcomeError: ["execution error", "执行异常"],
  verificationVersionBeforeAfter: [
    "{{before}} -> {{after}}",
    "{{before}} -> {{after}}",
  ],
  verificationChangedMidRun: ["Changed during check", "运行中发生变更"],
  verificationFailedToast: [
    "Could not run verification checks",
    "未能运行验收检查",
  ],
} as const;
