import type {
  TaskAwayDecision,
  TaskAwayInput,
  TaskPendingDecision,
  TaskPendingInput,
  TaskQueuedDecision,
  TaskQueuedInput,
  TaskRecoveryDecision,
  TaskRecoveryInput,
  WorkspaceVerdictRaw,
  WorkspaceVerdictRawInput,
} from "./runtime.d.mts";

export interface TaskRulesApi {
  yuki_task_queued(...args: number[]): number;
  yuki_task_pending(...args: number[]): number;
  yuki_task_recovery(...args: number[]): number;
  yuki_task_away(...args: number[]): number;
  yuki_workspace_verdict(...args: number[]): number;
}

export function createTaskRules(api: TaskRulesApi): {
  taskQueuedDecision(input: TaskQueuedInput): TaskQueuedDecision;
  taskPendingDecision(input: TaskPendingInput): TaskPendingDecision;
  taskRecoveryDecision(input: TaskRecoveryInput): TaskRecoveryDecision;
  taskAwayDecision(input: TaskAwayInput): TaskAwayDecision;
  workspaceCleanupVerdict(input: WorkspaceVerdictRawInput): WorkspaceVerdictRaw;
};
