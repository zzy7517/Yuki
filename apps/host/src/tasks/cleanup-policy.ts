/**
 * Pure workspace cleanup eligibility rules.
 *
 * Single source of truth shared by UI previews (`WorkspaceCleanup.list`) and
 * execution passes (`WorkspaceCleanup.run` / `remove`). Preserves the workspace
 * whenever evidence is missing, stale, unreadable, incomplete, or contradicted
 * by an active run. Host `cleanup.ts` retains two-read disk verification,
 * `#taking` mutual exclusion, SQLite run history, and actual git removal.
 */
import type {
  BoardTaskStatus,
  WorkspaceChanges,
  WorkspaceCleanupSettings,
  WorkspaceFactsView,
  WorkspaceKeepCause,
  WorkspaceRule,
  WorkspaceVerdict,
} from "@yuki/client-contracts";
import { branchNames, keptForIgnoredFiles } from "@yuki/reposcan";
import { finished } from "./status";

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

/**
 * The rules in the order they are looked for, and the first that matches is the one. `finished` is
 * what this host has always done; the other two count quiet days from the task's own last move.
 */
const matchedRule = (
  input: VerdictInput,
  now: number,
): { rule: WorkspaceRule } | { waiting: WorkspaceVerdict } | null => {
  const task = input.task;
  const facts = input.facts;
  if (task === null || facts === null) {
    return null;
  }

  // A parent that is done because its subtasks are has nothing to take away yet: its work is the
  // thing being reviewed, and only archiving ends that.
  const finishedForUs =
    finished(task.status) && !(task.hasChildren && !task.archived);
  if (input.settings.finished && (finishedForUs || task.archived)) {
    return { rule: "finished" };
  }

  const quiet = daysSince(task.updatedAt, now);

  // Its work has landed: every commit of its branch is in the project's checkout, so nothing in the
  // worktree is the only copy of anything. A branch with no commits of its own counts — git cannot
  // tell "landed" from "never started", and neither loses anything.
  const mergedDays = input.settings.merged;
  if (mergedDays !== null && facts.ahead === 0) {
    if (quiet >= mergedDays) {
      return { rule: "merged" };
    }
    return {
      waiting: {
        action: "keep",
        cause: "waiting",
        rule: "merged",
        waiting: { elapsedDays: quiet, afterDays: mergedDays },
      },
    };
  }

  const idleDays = input.settings.idle;
  if (idleDays !== null) {
    if (quiet >= idleDays) {
      return { rule: "idle" };
    }
    return {
      waiting: {
        action: "keep",
        cause: "waiting",
        rule: "idle",
        waiting: { elapsedDays: quiet, afterDays: idleDays },
      },
    };
  }

  return null;
};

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
  // 1. Nothing is asked of a machine that is not linked: even its leftovers are its own to list.
  if (!input.machineOnline) {
    return { action: "keep", cause: "machine-offline" };
  }

  // 2. The directory is gone. Not kept — the host drops the path it had for it — and not removed.
  if (input.facts !== null && input.facts.state === "missing") {
    return { action: "keep", cause: "missing" };
  }

  // 3. A run is working in it, on any lane.
  if (input.task !== null && input.task.running) {
    return { action: "keep", cause: "run-going" };
  }

  // 4. Git would not say of it, so nothing is known of what is inside.
  if (input.facts === null || input.facts.state === "unreadable") {
    return { action: "keep", cause: "unreadable" };
  }

  // 5. A directory no task claims: listed, and removed by hand alone.
  if (input.kind === "leftover") {
    return { action: "keep", cause: "leftover" };
  }

  // 6. No rule switched on: nothing is ever taken automatically.
  if (!anyRuleOn(input.settings)) {
    return { action: "keep", cause: "rules-off" };
  }

  // 7. The first rule that matches, one that counts days saying how far it has got.
  const matched = matchedRule(input, now);
  if (matched === null) {
    return { action: "keep", cause: "no-rule-matched" };
  }
  if ("waiting" in matched) {
    return matched.waiting;
  }
  const rule = matched.rule;

  // 8. A rule matched: the two protections are what still keeps it.
  if (!nothingUncommitted(input.facts.changes)) {
    return { action: "keep", cause: "uncommitted", rule };
  }

  // The rule of the ignored files is `@yuki/reposcan`'s (`keptForIgnoredFiles`), read here
  // rather than again: doubt keeps the worktree in one place.
  if (
    input.settings.keepIgnoredFiles &&
    keptForIgnoredFiles(input.facts.atRisk)
  ) {
    return { action: "keep", cause: "ignored-files", rule };
  }

  return { action: "remove", rule };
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
