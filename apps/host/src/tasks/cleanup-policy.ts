/**
 * Pure workspace cleanup eligibility rules.
 *
 * `verdictOf` delegates single-source rule precedence to Blood (`workspaceCleanupVerdict`
 * in `native/core/tasks.blood`), shared by UI previews (`WorkspaceCleanup.list`) and
 * execution passes (`WorkspaceCleanup.run`). Rare user-click manual removal helpers
 * and branch string ownership checks remain in TypeScript. Host `cleanup.ts` retains
 * two-read disk verification, `#taking` mutual exclusion, SQLite run history, and git removal.
 */
import type {
  BoardTaskStatus,
  WorkspaceChanges,
  WorkspaceCleanupSettings,
  WorkspaceFactsView,
  WorkspaceKeepCause,
  WorkspaceVerdict,
} from "@yuki/client-contracts";
import { workspaceCleanupVerdict } from "@yuki/native";
import { branchNames, keptForIgnoredFiles } from "@yuki/reposcan";

/** What a rule that counts days needs of a task: when it last moved. */
const daysSince = (from: number, now: number): number =>
  Math.floor((now - from) / (24 * 60 * 60 * 1000));

/** What the cleanup asks of one worktree to judge it. */
export interface VerdictInput {
  /** A task's worktree, or a directory under a machine's root that no task claims. */
  readonly kind: "task" | "leftover";
  /** Whether the machine it is on is linked: nothing is asked of one that is not. */
  readonly machineOnline: boolean;
  /** What its machine last said of it; null until a scan has asked. */
  readonly facts: WorkspaceFactsView | null;
  /** The task it belongs to; null for a leftover. */
  readonly task: {
    readonly status: BoardTaskStatus;
    readonly archived: boolean;
    /** When the task last moved: what a rule that counts days measures from. */
    readonly updatedAt: number;
    /**
     * It has subtasks of its own. A task that is done only because they all are waits for its
     * archive before its worktree goes — the work in it is the thing being reviewed (`README.md`).
     */
    readonly hasChildren: boolean;
    /** A run is going in it, on any lane. */
    readonly running: boolean;
  } | null;
  readonly settings: WorkspaceCleanupSettings;
}

/** Whether nothing in the worktree is uncommitted. */
export const nothingUncommitted = (changes: WorkspaceChanges | null): boolean =>
  changes !== null &&
  changes.staged === 0 &&
  changes.unstaged === 0 &&
  changes.untracked === 0;

/** Whether any rule is switched on at all. */
export const anyRuleOn = (settings: WorkspaceCleanupSettings): boolean =>
  settings.finished || settings.merged !== null || settings.idle !== null;

/**
 * What to do with one worktree, and why. Pure: the page's preview and the run that follows both
 * call this, so they cannot disagree.
 */
export function verdictOf(
  input: VerdictInput,
  now: number = Date.now(),
): WorkspaceVerdict {
  const { task, facts, settings } = input;
  return workspaceCleanupVerdict({
    isLeftover: input.kind === "leftover",
    machineOnline: input.machineOnline,
    factsState: facts === null ? null : facts.state,
    hasTask: task !== null,
    taskStatus: task === null ? null : task.status,
    archived: task !== null && task.archived,
    hasChildren: task !== null && task.hasChildren,
    running: task !== null && task.running,
    finishedOn: settings.finished,
    mergedDays: settings.merged,
    idleDays: settings.idle,
    keepIgnoredFiles: settings.keepIgnoredFiles,
    aheadZero: facts !== null && facts.ahead === 0,
    clean: facts !== null && nothingUncommitted(facts.changes),
    ignoredAtRisk: facts !== null && keptForIgnoredFiles(facts.atRisk),
    quietDays: task === null ? 0 : daysSince(task.updatedAt, now),
  });
}

export type ManualTaskRemovalDecision =
  | { readonly action: "keep"; readonly cause: WorkspaceKeepCause }
  | { readonly action: "remove" };

/**
 * Pure eligibility decision for user-initiated removal of a task worktree
 * after the host has freshly re-read the workspace on disk.
 */
export function evaluateManualTaskRemoval(input: {
  readonly machineOnline: boolean;
  readonly running: boolean;
  readonly facts: WorkspaceFactsView | null;
  readonly keepIgnoredFiles: boolean;
  readonly discardChanges: boolean;
  readonly discardIgnoredFiles: boolean;
}): ManualTaskRemovalDecision {
  if (!input.machineOnline) {
    return { action: "keep", cause: "machine-offline" };
  }
  if (input.facts === null) {
    return { action: "keep", cause: "unreadable" };
  }
  if (input.facts.state === "missing") {
    return { action: "keep", cause: "missing" };
  }
  if (input.running) {
    return { action: "keep", cause: "run-going" };
  }
  if (input.facts.state === "unreadable") {
    return { action: "keep", cause: "unreadable" };
  }
  if (!input.discardChanges && !nothingUncommitted(input.facts.changes)) {
    return { action: "keep", cause: "uncommitted" };
  }
  if (
    input.keepIgnoredFiles &&
    !input.discardIgnoredFiles &&
    keptForIgnoredFiles(input.facts.atRisk)
  ) {
    return { action: "keep", cause: "ignored-files" };
  }
  return { action: "remove" };
}

export type ManualLeftoverRemovalDecision =
  | { readonly action: "keep"; readonly cause: WorkspaceKeepCause }
  | { readonly action: "remove_worktree" }
  | { readonly action: "drop_missing" }
  | { readonly action: "remove_dead" };

/**
 * Pure eligibility decision for user-initiated removal of an unclaimed
 * leftover directory after fresh disk inspection.
 */
export function evaluateManualLeftoverRemoval(input: {
  readonly machineOnline: boolean;
  readonly claimedByTask: boolean;
  readonly facts: WorkspaceFactsView | null;
  readonly keepIgnoredFiles: boolean;
  readonly discardChanges: boolean;
  readonly discardIgnoredFiles: boolean;
}): ManualLeftoverRemovalDecision {
  if (!input.machineOnline) {
    return { action: "keep", cause: "machine-offline" };
  }
  if (input.claimedByTask) {
    return { action: "keep", cause: "missing" };
  }
  if (input.facts === null) {
    return { action: "keep", cause: "unreadable" };
  }
  if (input.facts.state === "present") {
    if (!input.discardChanges && !nothingUncommitted(input.facts.changes)) {
      return { action: "keep", cause: "uncommitted" };
    }
    if (
      input.keepIgnoredFiles &&
      !input.discardIgnoredFiles &&
      keptForIgnoredFiles(input.facts.atRisk)
    ) {
      return { action: "keep", cause: "ignored-files" };
    }
    return { action: "remove_worktree" };
  }
  if (input.facts.state === "missing") {
    return { action: "drop_missing" };
  }
  if (!input.discardChanges) {
    return { action: "keep", cause: "unreadable" };
  }
  return { action: "remove_dead" };
}

/**
 * A name recorded on a run is not proof that a branch still belongs to the task:
 * branch deletion is only eligible when the recorded branch was host-allocated,
 * never switched, and still matches the freshly observed branch on disk.
 */
export function ownsTaskBranch(input: {
  readonly branchChanged: boolean;
  readonly branch: string | null;
  readonly allocatedBranch?: string | undefined;
  readonly taskNumber: number;
  readonly directoryId: string;
  readonly observedBranch: string | null;
}): boolean {
  return (
    !input.branchChanged &&
    input.branch !== null &&
    input.branch === input.observedBranch &&
    (input.allocatedBranch !== undefined
      ? input.allocatedBranch === input.branch
      : branchNames(input.taskNumber, input.directoryId).includes(input.branch))
  );
}
