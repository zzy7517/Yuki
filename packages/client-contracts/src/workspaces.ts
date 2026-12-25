/*
 * The worktrees a machine holds, and the rules that take them away: what the user is shown, what
 * they may press, and what the host says of each one.
 *
 * A workspace is one task's worktree in one project (`task_workspace` has a `path` for it), or a
 * directory under a machine's worktrees root that no task claims any more — a leftover, from a task
 * deleted while its machine was away, say. A workspace is on a machine: this host's own, or one
 * reached over ssh.
 *
 * What a machine says of a worktree (`WorkspaceFactsView`) costs seven or eight git questions plus
 * a `du` for its size, and more over ssh, so it is read by a scan rather than pushed:
 * `workspaces.scan` asks every machine that is linked, and `list` is pushed as each answers. What a
 * fact means — whose task it is, whether a run is going in it, which of the user's rules it meets —
 * is the host's to say (`verdict`), by one function that both the page's preview and the run itself
 * go through, so what a page says is about to happen cannot disagree with what happened.
 *
 * The model is orca's (`stablyai/orca`, MIT, at the commit in ``scripts/vendor/``): manual removal from a
 * table that says why each one is kept, automatic rules that are off until asked for, a report per
 * run, and never discarding uncommitted work or the ignored files a checkout has no copy of.
 */

import type { BoardTaskStatus } from "./tasks";

/** How many quiet days after its work landed before a worktree's branch is taken with it. */
export const MERGED_DAYS = [1, 3, 7, 14] as const;
type WorkspaceMergedDays = (typeof MERGED_DAYS)[number];

/** How many quiet days take a worktree with no uncommitted work in it, the task staying as it is. */
export const IDLE_DAYS = [7, 14, 30, 60, 90] as const;
type WorkspaceIdleDays = (typeof IDLE_DAYS)[number];

/** Which rule took a worktree, or would. */
export type WorkspaceRule = "finished" | "merged" | "idle";

/**
 * Why a worktree stays. Only the first four are a run's to write: the rest are what a worktree is
 * kept for once a rule has been looked for.
 */
export type WorkspaceKeepCause =
  /** The machine it is on is not linked: nothing is asked of it. */
  | "machine-offline"
  /** The directory is gone. Not kept, and not removed: the host drops the path it had for it. */
  | "missing"
  /** A run is going in it, on any lane. */
  | "run-going"
  /** Git would not say of it. */
  | "unreadable"
  /** No rule is switched on. */
  | "rules-off"
  /** A rule that counts days is not due yet. */
  | "waiting"
  /** The task is not finished and its branch still has commits of its own. */
  | "no-rule-matched"
  /** Work not committed. An automatic run never discards it. */
  | "uncommitted"
  /** Ignored files the project's checkout has no copy of. */
  | "ignored-files"
  /** A directory no task claims: listed, removed by hand alone. */
  | "leftover";

/** Where a rule that counts days has got to: days since the task last moved, and the rule's own. */
interface WorkspaceWaiting {
  elapsedDays: number;
  afterDays: number;
}

/** What a run would do with one workspace, or did. */
export type WorkspaceVerdict =
  | { action: "remove"; rule: WorkspaceRule }
  | {
      action: "keep";
      cause: WorkspaceKeepCause;
      rule?: WorkspaceRule | undefined;
      waiting?: WorkspaceWaiting | undefined;
    };

/** Work not committed, by kind. */
export interface WorkspaceChanges {
  staged: number;
  unstaged: number;
  untracked: number;
}

/** Ignored files a removal would lose, as `@yuki/reposcan`'s `cleanup.ts` counts them. */
interface WorkspaceAtRisk {
  count: number;
  samplePaths: string[];
  /** False when the check was cut short, so there may be more: doubt keeps the worktree. */
  complete: boolean;
}

/** What a machine said of a worktree, without what it said only for the log. */
export interface WorkspaceFactsView {
  state: "present" | "missing" | "unreadable";
  branch: string | null;
  changes: WorkspaceChanges | null;
  /** Commits its base has not; none is every commit of it landed. Null when there is no base to measure. */
  ahead: number | null;
  atRisk: WorkspaceAtRisk | null;
  /** Directory size from du, including visible shared files. */
  sizeBytes: number | null;
  /** Allocated writable database blocks in bytes. Null for an unmeasured LayerFS workspace. */
  layerfsOverlayBytes?: number | null;
  /** True when this workspace currently holds a LayerFS host-sandbox mount slot. */
  layerfsMounted?: boolean;
}

/** Per-machine LayerFS host-sandbox mount slot usage shown on Settings → Workspaces. */
export interface WorkspaceMachineLayerSlots {
  machineId: string;
  machineName: string;
  mountedCount: number;
  maxWorkspaces: number;
  daemonRunning: boolean;
}

/** One worktree, as the page reads it. */
export interface WorkspaceView {
  /** `task:<task id>:<directory id>`, or `leftover:<machine id>:<path>`. */
  key: string;
  kind: "task" | "leftover";
  taskId: string | null;
  number: number | null;
  title: string | null;
  status: BoardTaskStatus | null;
  archived: boolean;
  /** True while a run is actively working in this task. */
  running?: boolean;
  /** True when this workspace currently occupies a LayerFS host-sandbox mount slot. */
  layerfsMounted?: boolean;
  projectId: string | null;
  directoryId?: string;
  projectName: string | null;
  machineId: string;
  machineName: string;
  path: string;
  branch: string | null;
  /** When the task last moved: what a rule that counts days measures from. */
  updatedAt: number | null;
  /** What the last scan of its machine said; null until one has. */
  facts: WorkspaceFactsView | null;
  checkedAt: number | null;
  /** What the last run, or the last scan, would do with it. */
  verdict: WorkspaceVerdict | null;
}

/** The rules the user has switched on, and the two protections. */
export interface WorkspaceCleanupSettings {
  /**
   * A task that is done, cancelled or archived: its worktree goes when nothing in it is uncommitted.
   * What the host has always done, and on by default.
   */
  finished: boolean;
  /**
   * Every commit of its branch is in the project's checkout (or it has none), and the task has
   * been quiet this many days: the worktree goes, the task's status untouched. Null is off.
   */
  merged: WorkspaceMergedDays | null;
  /**
   * The task has been quiet this many days: the worktree goes when nothing in it is uncommitted,
   * the branch stays and is made again by the next run. Null is off.
   */
  idle: WorkspaceIdleDays | null;
  /** Ignored files the project's checkout has no copy of keep the worktree. On by default. */
  keepIgnoredFiles: boolean;
  /** Take a branch with its worktree when git says it has landed (`git branch -d`, which refuses one that has not). Off by default. */
  deleteMergedBranch: boolean;
}

/** The default rules: orca's own recommended two, and the protection it never drops. */
export const DEFAULT_WORKSPACE_CLEANUP_SETTINGS: WorkspaceCleanupSettings = {
  finished: true,
  merged: 1,
  idle: null,
  keepIgnoredFiles: true,
  deleteMergedBranch: false,
};

/** What set a run going. */
export type WorkspaceCleanupTrigger =
  | "finished"
  | "startup"
  | "hourly"
  | "linked"
  | "settings"
  | "run-now";

/** One workspace's outcome in one run. */
export interface WorkspaceCleanupRunRow {
  key: string;
  outcome: "removed" | "kept" | "failed";
  rule?: WorkspaceRule | undefined;
  cause?: WorkspaceKeepCause | undefined;
  waiting?: WorkspaceWaiting | undefined;
  /** What became of its branch, when one was asked for: only a removal has one. */
  branch?: "deleted" | "kept" | "none" | undefined;
  /** What went wrong, for a failure. */
  error?: string | undefined;
}

/** One run of the rules, kept for the page to say what the last ones did. */
export interface WorkspaceCleanupRun {
  id: string;
  trigger: WorkspaceCleanupTrigger;
  startedAt: number;
  finishedAt: number;
  counts: { removed: number; kept: number; failed: number };
  rows: WorkspaceCleanupRunRow[];
}

/* ------------------------------------------------------------------ sections */

/** `workspaces`: eager at startup, and pushed as a scan or a run moves it. */
export interface WorkspaceSections {
  /** The worktrees every machine holds, the task's own and the leftovers. */
  list: WorkspaceView[];
  settings: WorkspaceCleanupSettings;
  report: {
    /** A run is going now. */
    running: boolean;
    /** When the next hourly look is, or null when no rule is on. */
    nextRunAt: number | null;
    /** The last runs, newest first, at most `RUNS_KEPT`. */
    runs: WorkspaceCleanupRun[];
    /** How far the scan the page asked for has got. */
    scan: { going: boolean; done: number; total: number; at: number | null };
    /** Live LayerFS host-sandbox mount slot counts per online machine using LayerFS. */
    layerfsMachines?: WorkspaceMachineLayerSlots[];
  };
}

/** How many runs the host keeps. */
export const RUNS_KEPT = 20;

/* ------------------------------------------------------------------ operations */

/** `workspaces.scan` takes nothing, and says how many machines it asked. */
export interface WorkspacesScanResult {
  scanned: number;
}

/**
 * `workspaces.remove`: the worktrees the user picked. Each is read again and judged again before it
 * is taken, so one that changed since the list was drawn is kept rather than lost.
 */
export interface WorkspacesRemoveInput {
  keys: string[];
  /** Remove a worktree with uncommitted work in it, discarding that work. */
  discardChanges?: boolean | undefined;
  /**
   * Remove a worktree with ignored files the project's checkout has no copy of (`.env`, a local
   * config), discarding them. Without it, and while `keepIgnoredFiles` is on, such a worktree is
   * kept — by hand as a rule keeps it. Absent from an older host, which asks nothing about them.
   */
  discardIgnoredFiles?: boolean | undefined;
  /** Take a branch that has landed with its worktree. */
  deleteBranches?: boolean | undefined;
}
export interface WorkspacesRemoveResult {
  rows: WorkspaceCleanupRunRow[];
}

export interface WorkspacesSetSettingsResult {
  settings: WorkspaceCleanupSettings;
}

/** `workspaces.runNow`: the run it just did. */
export type WorkspacesRunNowResult = WorkspaceCleanupRun;

/** `workspaces.unmountFinished`: safely checkpoint and unmount finished tasks' LayerFS mounts. */
export interface WorkspacesUnmountFinishedInput {
  /** Scope to one machine; omit to safely unmount across all online machines. */
  machineId?: string;
}

export type WorkspacesUnmountSkipReason =
  | "running"
  | "busy"
  | "not-mounted"
  | "not-layerfs"
  | "machine-offline"
  | "upgrade"
  | "broken";

export interface WorkspacesUnmountFinishedRow {
  key: string;
  machineId: string;
  outcome: "unmounted" | "skipped" | "failed";
  reason?: WorkspacesUnmountSkipReason;
  error?: string;
}

export interface WorkspacesUnmountFinishedResult {
  counts: {
    unmounted: number;
    skippedRunning: number;
    skippedBusy: number;
    skippedOther: number;
    failed: number;
  };
  rows: WorkspacesUnmountFinishedRow[];
}
