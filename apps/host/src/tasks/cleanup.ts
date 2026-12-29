/*
 * The worktrees' cleanup: what each one holds, which of the user's rules it meets, and taking away
 * the ones that meet one.
 *
 * The model is orca's workspace cleanup (`stablyai/orca`, MIT, at the commit in ``scripts/vendor/``, and
 * `src/shared/workspace-cleanup/` there): a list that says why each worktree is kept, rules that
 * are off until asked for, a report of every run, and manual removal that reads each one again
 * before it goes. What is read and taken of a worktree is `@yuki/reposcan`'s (`cleanup.ts`
 * there), the same on a machine reached over ssh.
 *
 * The one thing worth being careful about: **the verdict is decided in exactly one place**
 * (`verdictOf`), and both the page's "what would happen" and the run that happens go through it. A
 * preview drawn from a second copy of these rules is a preview that can disagree with the run, and
 * the user only finds out afterwards. So this function is pure — a task, what its machine said, the
 * settings, the time — and is tested on its own (`apps/host/test/cleanup.test.ts`).
 *
 * Rules never discard work. An automatic run removes a worktree only when nothing in it is
 * uncommitted and its ignored files — `.env`, a local config — have a copy in the project's
 * checkout, or the user says otherwise by hand. A worktree removed while a session's working
 * directory still points into it leaves that process nowhere to be, which is why the idle sessions
 * of a removed task are let go with it.
 */
import {
  type BoardTaskStatus,
  type LayerMountSlots,
  type WorkspaceChanges,
  type WorkspaceCleanupRun,
  type WorkspaceCleanupRunRow,
  type WorkspaceCleanupSettings,
  type WorkspaceCleanupTrigger,
  type WorkspaceFactsView,
  type WorkspaceMachineLayerSlots,
  type WorkspaceRule,
  type WorkspaceSections,
  type WorkspaceView,
  type WorkspaceVerdict,
  type WorkspacesUnmountFinishedResult,
  type WorkspacesUnmountFinishedRow,
  DEFAULT_WORKSPACE_CLEANUP_SETTINGS,
  IDLE_DAYS,
  MERGED_DAYS,
  RUNS_KEPT,
} from "@yuki/client-contracts";
import { workspaceCleanupVerdict, workspaceManualVerdict } from "@yuki/native";

import { finished } from "./status";
import {
  branchNames,
  isValidBranchRef,
  keptForIgnoredFiles,
  type LayerUnmountResult,
  type Leftover,
  type WorktreeInventory,
  type WorktreeFacts,
  type WorktreeTaking,
} from "@yuki/reposcan";
import {
  formatSkippedSlotsLog,
  reclaimMachineLayerSlots,
  summarizeUnmountRows,
  type BloodWorkspaceClient,
} from "./layerfs-reclaim";
import { jsonArray } from "@yuki/host-core/json-columns";
import {
  newId,
  type Store,
  sqlText,
  sqlNumber,
  rowOf,
} from "@yuki/host-core/store";
import {
  effectiveDirectoriesOf,
  type DirectoryRecord,
  type ProjectRecord,
} from "../projects";
import type { Settings } from "../settings";
import { basename } from "node:path";
import type { TaskRecord, TaskStore } from "./store";

/** Minimal contract satisfied by `BloodTasksClient` for cleanup locks & policy. */
export interface BloodTasksCleanupClient {
  readonly closed: boolean;
  lockTryAcquire(
    taskId: string,
  ): Promise<{ readonly acquired: boolean; readonly token: number | null }>;
  lockRelease(taskId: string, token: number): Promise<boolean>;
  effectiveKeepIgnored(
    settingKeepIgnored: boolean,
    discardIgnoredFiles: boolean,
  ): Promise<boolean>;
}

/* ------------------------------------------------------------------ the machines */

/** What became of taking a worktree away, including kept-for-ignored-files refusals. */
export type WorkspaceTakeResult =
  | WorktreeTaking
  | { readonly result: "kept"; readonly why: "ignored-files" };

/** What one machine can be asked of its worktrees. Built for this host by `tasks/index.ts`. */
export interface WorkspaceMachine {
  readonly id: string;
  readonly name: string;
  /** Linked, and answering: nothing is asked of one that is not. */
  readonly online: boolean;
  /** What one worktree holds, by `@yuki/reposcan`'s rules on that machine. */
  inspect(input: {
    path: string;
    projectPath?: string | undefined;
    base?: string | undefined;
  }): Promise<WorktreeFacts>;
  /** Unclaimed directories and any writable layer measurements for this scan. */
  leftovers(claimed: readonly string[]): Promise<WorktreeInventory>;
  /** Take one away, as asked. */
  take(input: {
    path: string;
    projectPath?: string | undefined;
    branch?: string | undefined;
    base?: string | undefined;
    discardChanges?: boolean | undefined;
    deleteBranch?: boolean | undefined;
    keepIgnoredFiles?: boolean | undefined;
  }): Promise<WorkspaceTakeResult>;
  /**
   * Take away a leftover whose repository is gone (`removeDeadWorktree`), as plain files: git has
   * nothing to say of one, so nothing is checked and everything in it goes. Only when the user
   * says so.
   */
  removeDead(path: string): Promise<void>;
  /**
   * Safely checkpoint and unmount a mounted LayerFS workspace without deleting its snapshot or
   * uncommitted work. Optional for legacy remote daemons and unit-test fakes.
   */
  unmountLayer?(
    path: string,
  ): Promise<
    | LayerUnmountResult
    | { readonly outcome: "skipped"; readonly reason: "upgrade" }
  >;
}

/** What the rules need of the host around them. */
interface WorkspaceCleanupDeps {
  machines: () => readonly WorkspaceMachine[];
  /** Every task, archived or not: a worktree is a `path` of one of its workspaces. */
  tasks: () => readonly TaskRecord[];
  projects: () => readonly ProjectRecord[];
  /** Direct lookup by directory id, covering Git checkouts and soft-deleted projects. */
  directory?: ((id: string) => DirectoryRecord | undefined) | undefined;
  /** A run is going in this task, on any lane. */
  running: (taskId: string) => boolean;
  /**
   * Told when a task's worktree is done being taken away (`taking` is let go of it): the runner
   * starts then the run it kept waiting for it.
   */
  settled?: ((taskId: string) => void) | undefined;
  /** It has subtasks: a task done because they all are waits for its archive. */
  hasChildren: (taskId: string) => boolean;
  /** Let go the sessions of a task whose worktree is gone, so nothing works in a directory removed. */
  letGo: (taskId: string) => void;
  /** The path a task's workspace is cleared from once the directory is gone. */
  clearWorktree: TaskStore["clearWorktree"];
  settings: Pick<Settings, "get" | "set">;
  store: Pick<Store, "readAll" | "run">;
  /** The worktrees' root of this host: what a leftover of the local machine is found under. */
  localRoot: string;
  /** Told when what a page draws has moved. */
  onChange?: (() => void) | undefined;
  now?: (() => number) | undefined;
  warn?: ((message: string) => void) | undefined;
  /** Optional compiled Blood `tasks-serve` client owning non-reentrant cleanup locks & policy. */
  bloodTasks?: BloodTasksCleanupClient | null | undefined;
  /** Optional compiled Blood `workspace-serve` client selecting LayerFS reclaim candidates. */
  bloodWorkspace?: BloodWorkspaceClient | null | undefined;
}

/** The settings' key, beside the board's own (`tasks/archiver.ts`). */
const SETTINGS_KEY = "workspaces.cleanup";

/** How long after the last of a machine's moves its look goes: a link's stages are seconds apart, not more. */
const LOOK_DELAY_MS = 1500;

/** One workspace's key: a task's, or a leftover's. */
const taskKey = (taskId: string, directoryId: string): string =>
  `task:${taskId}:${directoryId}`;
const leftoverKey = (machineId: string, path: string): string =>
  `leftover:${machineId}:${path}`;

/** What a removal by hand may be told: `WorkspacesRemoveInput`, as the op reads it. */
type RemovalOptions = {
  discardChanges?: boolean | undefined;
  discardIgnoredFiles?: boolean | undefined;
  deleteBranches?: boolean | undefined;
};

/** A run of the rules as the table keeps it. */
const readRunRow = rowOf({
  id: sqlText,
  trigger: sqlText,
  started_at: sqlNumber,
  finished_at: sqlNumber,
  removed: sqlNumber,
  kept: sqlNumber,
  failed: sqlNumber,
  rows: sqlText,
});

/** What a worktree a task claims is, before its machine is asked anything. */
interface Claimed {
  task: TaskRecord;
  directoryId: string;
  path: string;
  branch: string | null;
  branchChanged: boolean;
  allocatedBranch?: string;
  base: string | null;
}

/** What a rule that counts days needs of a task: when it last moved. Non-finite timestamps stay NaN (fail-closed). */
const daysSince = (from: number, now: number): number =>
  Number.isFinite(from) && Number.isFinite(now)
    ? Math.floor((now - from) / (24 * 60 * 60 * 1000))
    : Number.NaN;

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
const nothingUncommitted = (changes: WorkspaceChanges | null): boolean =>
  changes !== null &&
  changes.staged === 0 &&
  changes.unstaged === 0 &&
  changes.untracked === 0;

/** Whether any rule is switched on at all. */
export const anyRuleOn = (settings: WorkspaceCleanupSettings): boolean =>
  settings.finished || settings.merged !== null || settings.idle !== null;

/**
 * What to do with one worktree, and why. Pure: the page's preview and the run that follows both
 * call this, so they cannot disagree. Delegates rule precedence to Blood (`workspaceCleanupVerdict`).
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

/** A name recorded on a run is not proof that a branch still belongs to the task. */
function ownsBranch(one: Claimed, facts: WorkspaceFactsView): boolean {
  return (
    !one.branchChanged &&
    one.branch !== null &&
    one.branch === facts.branch &&
    (one.allocatedBranch !== undefined
      ? one.allocatedBranch === one.branch
      : branchNames(one.task.number, one.directoryId).includes(one.branch))
  );
}

/** What a worktree no task claims is, as a scan found it. */
interface Found extends Leftover {
  machineId: string;
}

/* ------------------------------------------------------------------ the rules at work */

/** Storage measurements are display-only and never consulted by the cleanup rules. */
const asView = (
  facts: WorktreeFacts,
  layerfsOverlayBytes?: number | null,
): WorkspaceFactsView => ({
  state: facts.state,
  branch: facts.branch,
  changes: facts.changed,
  ahead: facts.ahead,
  atRisk: facts.atRisk,
  sizeBytes: facts.sizeBytes,
  ...(layerfsOverlayBytes !== undefined && { layerfsOverlayBytes }),
});

/** The settings as saved, with the defaults for anything a host did not write. */
function readSettings(saved: unknown): WorkspaceCleanupSettings {
  if (saved === null || typeof saved !== "object") {
    return { ...DEFAULT_WORKSPACE_CLEANUP_SETTINGS };
  }
  const at = saved as Record<string, unknown>;
  // A day count that is not one of the offered ones reads as off rather than as itself: what was
  // saved by an older host, or by hand, is not a rule this one knows.
  return {
    finished:
      typeof at.finished === "boolean"
        ? at.finished
        : DEFAULT_WORKSPACE_CLEANUP_SETTINGS.finished,
    merged:
      at.merged === undefined
        ? DEFAULT_WORKSPACE_CLEANUP_SETTINGS.merged
        : (MERGED_DAYS.find((one) => one === at.merged) ?? null),
    idle:
      at.idle === undefined
        ? DEFAULT_WORKSPACE_CLEANUP_SETTINGS.idle
        : (IDLE_DAYS.find((one) => one === at.idle) ?? null),
    keepIgnoredFiles:
      typeof at.keepIgnoredFiles === "boolean"
        ? at.keepIgnoredFiles
        : DEFAULT_WORKSPACE_CLEANUP_SETTINGS.keepIgnoredFiles,
    deleteMergedBranch:
      typeof at.deleteMergedBranch === "boolean"
        ? at.deleteMergedBranch
        : DEFAULT_WORKSPACE_CLEANUP_SETTINGS.deleteMergedBranch,
  };
}
async function waitForPass(pending: () => boolean): Promise<void> {
  for (let waited = 0; waited < 60_000 && pending(); waited += 100) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 100);
    });
  }
}

const isFinished = (one: Claimed): boolean =>
  finished(one.task.status) || one.task.archivedAt !== null;

/**
 * The worktrees of every machine, the rules that take them away, and the runs that did.
 *
 * It holds what the last scan of each machine said (`#facts`), since a fact costs seven or eight
 * git questions and the page is read far more often than a worktree changes. A run reads again,
 * and reads again a second time before it takes one: what a scan saw and what is there now are not
 * the same thing, and the second read is what a removal is decided on.
 */
export class WorkspaceCleanup {
  readonly #deps: WorkspaceCleanupDeps;
  /** What a machine last said of a worktree, by key. */
  readonly #facts = new Map<
    string,
    { facts: WorkspaceFactsView; checkedAt: number }
  >();
  /** Latest LayerFS mount slot usage per machine id (only machines actively using LayerFS). */
  readonly #layerSlots = new Map<string, LayerMountSlots>();
  /** Workspace keys currently holding a LayerFS host-sandbox mount slot. */
  readonly #layerMounted = new Map<string, boolean>();
  /** The directories no task claims, as the last scan found them. */
  #leftovers: Found[] = [];
  #scanState: { done: number; total: number; at: number | null } = {
    done: 0,
    total: 0,
    at: null,
  };
  #scanGoing = false;
  #runGoing = false;
  /** The tasks whose worktree a machine is taking away now; a run must not start in one of them. */
  readonly #taking = new Set<string>();
  /** Per-machine serial queue for LayerFS slot reclamation (`reclaimLayerSlot` & `unmountFinished`). */
  readonly #reclaimQueues = new Map<string, Promise<void>>();
  /** Per-machine monotonic generation counter preventing stale slot probes from overwriting newer ones. */
  readonly #slotRefreshSeq = new Map<string, number>();
  /** The look a machine's link asked for, waiting for the last of the link's moves. */
  #lookTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(deps: WorkspaceCleanupDeps) {
    this.#deps = deps;
  }

  #now(): number {
    return this.#deps.now?.() ?? Date.now();
  }

  #warn(message: string): void {
    this.#deps.warn?.(message);
  }

  /**
   * Whether a worktree of the task is being taken away now. The runner asks this before it starts
   * a run of the task (`#takeOne` says why).
   */
  taking(taskId: string): boolean {
    return this.#taking.has(taskId);
  }

  /**
   * Acquire the non-reentrant per-task cleanup lock (Postmortem 131).
   * Synchronously guards `#taking` and, when Blood `tasks-serve` is wired, obtains an exclusive
   * holder token so only the true lock holder may release it.
   */
  async #tryAcquireTaskLock(taskId: string): Promise<{
    readonly acquired: boolean;
    readonly bloodToken: number | null;
  }> {
    if (this.#taking.has(taskId)) {
      return { acquired: false, bloodToken: null };
    }
    this.#taking.add(taskId);
    const bloodTasks = this.#deps.bloodTasks;
    if (bloodTasks !== undefined && bloodTasks !== null && !bloodTasks.closed) {
      try {
        const res = await bloodTasks.lockTryAcquire(taskId);
        if (!res.acquired) {
          this.#taking.delete(taskId);
          return { acquired: false, bloodToken: null };
        }
        return { acquired: true, bloodToken: res.token };
      } catch (error) {
        this.#taking.delete(taskId);
        throw error;
      }
    }
    return { acquired: true, bloodToken: null };
  }

  /** Release the per-task cleanup lock held by `#tryAcquireTaskLock` and notify the runner. */
  async #releaseTaskLock(
    taskId: string,
    bloodToken: number | null,
  ): Promise<void> {
    const bloodTasks = this.#deps.bloodTasks;
    if (
      bloodToken !== null &&
      bloodTasks !== undefined &&
      bloodTasks !== null &&
      !bloodTasks.closed
    ) {
      try {
        await bloodTasks.lockRelease(taskId, bloodToken);
      } catch (error) {
        this.#warn(
          `[workspaces] could not release Blood cleanup lock for ${taskId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    this.#taking.delete(taskId);
    this.#deps.settled?.(taskId);
  }

  /** A settings change during the RPC invalidates its answer. Resolve that case synchronously. */
  async #keepIgnoredPolicy(
    discardIgnoredFiles: boolean,
  ): Promise<(setting: boolean) => boolean> {
    const bloodTasks = this.#deps.bloodTasks;
    if (bloodTasks === undefined || bloodTasks === null) {
      return (setting) => setting && !discardIgnoredFiles;
    }
    const snapshot = this.settings().keepIgnoredFiles;
    const keep = await bloodTasks.effectiveKeepIgnored(
      snapshot,
      discardIgnoredFiles,
    );
    return (setting) =>
      setting === snapshot ? keep : setting && !discardIgnoredFiles;
  }

  /**
   * A look in a moment, however many times asked of in that moment. A machine's link is several
   * moves — connecting, each stage of putting the program there, linked — and the runner is told of
   * each; asked to look on each, it read every worktree of every machine seven times over for one
   * connection. One look after the last of them is what they were asking for. The timer holds
   * nothing open (`unref`); `stop` clears it.
   */
  schedule(trigger: WorkspaceCleanupTrigger, delayMs = LOOK_DELAY_MS): void {
    if (this.#lookTimer !== undefined) {
      clearTimeout(this.#lookTimer);
    }
    this.#lookTimer = setTimeout(() => {
      this.#lookTimer = undefined;
      this.run(trigger).catch((error: unknown) => {
        this.#warn(
          `[workspaces] the look a machine's link asked for failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
      void this.refreshLayerSlots().catch((error: unknown) => {
        this.#warn(
          `[workspaces] could not refresh LayerFS slots after link: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }, delayMs);
    this.#lookTimer.unref?.();
  }

  /** No look asked for by a link goes after this: the host is stopping. */
  stop(): void {
    if (this.#lookTimer !== undefined) {
      clearTimeout(this.#lookTimer);
    }
    this.#lookTimer = undefined;
  }

  /** What the user has switched on. */
  settings(): WorkspaceCleanupSettings {
    return readSettings(this.#deps.settings.get(SETTINGS_KEY));
  }

  /**
   * Switch something on or off. Every field is checked before anything is written, as the board's
   * own settings are (`tasks/archiver.ts`): a day count that is not one of the offered ones is
   * refused rather than stored.
   */
  setSettings(
    patch: Partial<WorkspaceCleanupSettings>,
  ): WorkspaceCleanupSettings {
    const next: WorkspaceCleanupSettings = { ...this.settings(), ...patch };
    if (typeof next.finished !== "boolean") {
      throw new TypeError("workspaces.setSettings: finished is a boolean");
    }
    if (typeof next.keepIgnoredFiles !== "boolean") {
      throw new TypeError(
        "workspaces.setSettings: keepIgnoredFiles is a boolean",
      );
    }
    if (typeof next.deleteMergedBranch !== "boolean") {
      throw new TypeError(
        "workspaces.setSettings: deleteMergedBranch is a boolean",
      );
    }
    if (next.merged !== null && !MERGED_DAYS.includes(next.merged)) {
      throw new TypeError(
        `workspaces.setSettings: merged is one of ${MERGED_DAYS.join(", ")} or null`,
      );
    }
    if (next.idle !== null && !IDLE_DAYS.includes(next.idle)) {
      throw new TypeError(
        `workspaces.setSettings: idle is one of ${IDLE_DAYS.join(", ")} or null`,
      );
    }
    this.#deps.settings.set(SETTINGS_KEY, next);
    this.#deps.onChange?.();
    return next;
  }

  /** The machine a workspace is on, by id. */
  #machine(id: string): WorkspaceMachine | undefined {
    return this.#deps.machines().find((one) => one.id === id);
  }

  /** The directory a workspace is of, by its id: its machine, its path, and the project that lists it. */
  #directory(id: string): DirectoryRecord | undefined {
    for (const project of this.#deps.projects()) {
      for (const one of effectiveDirectoriesOf(project)) {
        if (one.id === id) {
          return one;
        }
      }
    }
    return this.#deps.directory?.(id);
  }

  /** The worktrees every task claims, one per project it works in. */
  #claimed(): Claimed[] {
    const out: Claimed[] = [];
    for (const task of this.#deps.tasks()) {
      for (const workspace of task.workspaces) {
        if (workspace.path === null) {
          continue;
        }
        out.push({
          task,
          directoryId: workspace.directoryId,
          path: workspace.path,
          branch: workspace.branch,
          branchChanged: workspace.branchChanged === true,
          ...(workspace.allocatedBranch !== undefined
            ? { allocatedBranch: workspace.allocatedBranch }
            : {}),
          base: workspace.baseRef ?? workspace.baseCommit ?? task.baseBranch,
        });
      }
    }
    return out;
  }

  /** Re-read live claimed state for `(taskId, directoryId)` and verify its path identity matches. */
  #liveClaimed(
    taskId: string,
    directoryId: string,
    expectedPath: string,
  ): Claimed | undefined {
    if (expectedPath === "") {
      return undefined;
    }
    return this.#claimed().find(
      (item) =>
        item.task.id === taskId &&
        item.directoryId === directoryId &&
        item.path === expectedPath,
    );
  }

  /** Every workspace, as a page reads it: the last scan's facts and the verdict on them. */
  list(): WorkspaceView[] {
    const now = this.#now();
    const settings = this.settings();
    const out: WorkspaceView[] = [];
    for (const one of this.#claimed()) {
      const directory = this.#directory(one.directoryId);
      if (directory === undefined) {
        continue;
      }
      const machine = this.#machine(directory.machineId);
      const key = taskKey(one.task.id, one.directoryId);
      const running = this.#deps.running(one.task.id);
      const layerfsMounted = this.#layerMounted.get(key);
      out.push({
        key,
        kind: "task",
        taskId: one.task.id,
        number: one.task.number,
        title: one.task.title,
        status: one.task.status,
        archived:
          one.task.archivedAt !== null && one.task.archivedAt !== undefined,
        running,
        ...(layerfsMounted !== undefined ? { layerfsMounted } : {}),
        projectId: one.task.projectId,
        directoryId: directory.id,
        projectName: basename(directory.path),
        machineId: directory.machineId,
        machineName: machine?.name ?? directory.machineId,
        path: one.path,
        branch: one.branch,
        updatedAt: one.task.updatedAt,
        ...this.#remembered(key),
        // Nothing is said of a worktree nothing has read: the page says it has not been read
        // yet, where a verdict here would be a guess (`workspacesNotScanned`).
        verdict:
          this.#facts.get(key) === undefined
            ? null
            : verdictOf(
                {
                  kind: "task",
                  machineOnline: machine?.online === true,
                  facts: this.#facts.get(key)?.facts ?? null,
                  task: {
                    status: one.task.status,
                    archived:
                      one.task.archivedAt !== null &&
                      one.task.archivedAt !== undefined,
                    updatedAt: one.task.updatedAt,
                    hasChildren: this.#deps.hasChildren(one.task.id),
                    running,
                  },
                  settings,
                },
                now,
              ),
      });
    }
    for (const leftover of this.#leftovers) {
      const machine = this.#machine(leftover.machineId);
      const key = leftoverKey(leftover.machineId, leftover.path);
      const directory = this.#directory(leftover.projectId);
      const layerfsMounted = this.#layerMounted.get(key);
      out.push({
        key,
        kind: "leftover",
        taskId: null,
        number: null,
        title: null,
        status: null,
        archived: false,
        running: false,
        ...(layerfsMounted !== undefined ? { layerfsMounted } : {}),
        projectId: null,
        directoryId: leftover.projectId,
        projectName: directory === undefined ? null : basename(directory.path),
        machineId: leftover.machineId,
        machineName: machine?.name ?? leftover.machineId,
        path: leftover.path,
        branch: this.#facts.get(key)?.facts.branch ?? null,
        updatedAt: null,
        ...this.#remembered(key),
        verdict:
          this.#facts.get(key) === undefined
            ? null
            : verdictOf(
                {
                  kind: "leftover",
                  machineOnline: machine?.online === true,
                  facts: this.#facts.get(key)?.facts ?? null,
                  task: null,
                  settings,
                },
                now,
              ),
      });
    }
    return out;
  }

  #remembered(key: string): {
    facts: WorkspaceFactsView | null;
    checkedAt: number | null;
  } {
    const at = this.#facts.get(key);
    return { facts: at?.facts ?? null, checkedAt: at?.checkedAt ?? null };
  }

  report(): WorkspaceSections["report"] {
    const layerfsMachines: WorkspaceMachineLayerSlots[] = [];
    for (const machine of this.#deps.machines()) {
      if (!machine.online) {
        continue;
      }
      const slots = this.#layerSlots.get(machine.id);
      if (slots === undefined) {
        continue;
      }
      layerfsMachines.push({
        machineId: machine.id,
        machineName: machine.name,
        mountedCount: slots.mountedCount,
        maxWorkspaces: slots.maxWorkspaces,
        daemonRunning: slots.daemonRunning,
      });
    }
    return {
      running: this.#runGoing,
      nextRunAt: anyRuleOn(this.settings()) ? this.#nextRunAt() : null,
      runs: this.#runs(),
      scan: { going: this.#scanGoing, ...this.#scanState },
      ...(layerfsMachines.length > 0 ? { layerfsMachines } : {}),
    };
  }

  /** Record updated LayerFS slot info for one machine (e.g. after `layerfs.setLimit`) and push. */
  updateLayerSlots(
    machineId: string,
    slots: LayerMountSlots | undefined,
  ): void {
    if (slots === undefined) {
      return;
    }
    this.#bumpSlotRefreshSeq(machineId);
    this.#layerSlots.set(machineId, slots);
    this.#deps.onChange?.();
  }

  #bumpSlotRefreshSeq(machineId: string): number {
    const next = (this.#slotRefreshSeq.get(machineId) ?? 0) + 1;
    this.#slotRefreshSeq.set(machineId, next);
    return next;
  }

  /**
   * Lightweight probe of LayerFS mount slots and mounted workspace flags across online machines
   * without running per-worktree git or `du` inspection.
   */
  async refreshLayerSlots(machineId?: string): Promise<void> {
    const machines = this.#deps
      .machines()
      .filter(
        (one) =>
          one.online && (machineId === undefined || one.id === machineId),
      );
    const byMachine = this.#claimedByMachine();
    let changed = false;
    for (const machine of machines) {
      const seq = this.#bumpSlotRefreshSeq(machine.id);
      const claimed = byMachine.get(machine.id) ?? [];
      const inventory = await machine
        .leftovers(claimed.map((one) => one.path))
        .catch(() => undefined);
      if (
        inventory === undefined ||
        this.#slotRefreshSeq.get(machine.id) !== seq
      ) {
        continue;
      }
      this.#applyLayerInventory(machine.id, claimed, inventory);
      changed = true;
    }
    if (changed) {
      this.#deps.onChange?.();
    }
  }

  #claimedByMachine(): Map<string, Claimed[]> {
    const byMachine = new Map<string, Claimed[]>();
    for (const one of this.#claimed()) {
      const directory = this.#directory(one.directoryId);
      if (directory === undefined) {
        continue;
      }
      const list = byMachine.get(directory.machineId) ?? [];
      list.push(one);
      byMachine.set(directory.machineId, list);
    }
    return byMachine;
  }

  #applyLayerInventory(
    machineId: string,
    claimed: readonly Claimed[],
    inventory: WorktreeInventory,
  ): void {
    if (inventory.layerSlots !== undefined) {
      this.#layerSlots.set(machineId, inventory.layerSlots);
    } else {
      this.#layerSlots.delete(machineId);
    }
    const setMounted = (key: string, path: string): void => {
      if (inventory.layerMounted?.[path] === true) {
        this.#layerMounted.set(key, true);
      } else {
        this.#layerMounted.delete(key);
      }
    };
    for (const one of claimed) {
      setMounted(taskKey(one.task.id, one.directoryId), one.path);
    }
    for (const leftover of inventory.leftovers) {
      setMounted(leftoverKey(machineId, leftover.path), leftover.path);
    }
  }

  sections(): WorkspaceSections {
    return {
      list: this.list(),
      settings: this.settings(),
      report: this.report(),
    };
  }

  /** When the hourly look is next, from the last one. */
  #nextRunAt(): number | null {
    const last = this.#runs()[0]?.finishedAt;
    return last === undefined ? this.#now() : last + 60 * 60 * 1000;
  }

  /** The runs the host keeps, newest first. */
  #runs(): WorkspaceCleanupRun[] {
    return this.#deps.store
      .readAll(
        readRunRow,
        "SELECT * FROM workspace_cleanup_run ORDER BY started_at DESC LIMIT ?",
        RUNS_KEPT,
      )
      .map((row) => ({
        id: row.id,
        trigger: row.trigger as WorkspaceCleanupTrigger,
        startedAt: row.started_at,
        finishedAt: row.finished_at,
        counts: { removed: row.removed, kept: row.kept, failed: row.failed },
        rows: jsonArray(row.rows) as WorkspaceCleanupRunRow[],
      }));
  }

  #saveRun(run: WorkspaceCleanupRun): void {
    this.#deps.store.run(
      `INSERT INTO workspace_cleanup_run
         (id, trigger, started_at, finished_at, removed, kept, failed, rows)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      run.id,
      run.trigger,
      run.startedAt,
      run.finishedAt,
      run.counts.removed,
      run.counts.kept,
      run.counts.failed,
      JSON.stringify(run.rows),
    );
    // Only the last few are kept: the page says what the tidying has done, not everything it ever did.
    this.#deps.store.run(
      `DELETE FROM workspace_cleanup_run WHERE id NOT IN (
         SELECT id FROM workspace_cleanup_run ORDER BY started_at DESC LIMIT ?
       )`,
      RUNS_KEPT,
    );
  }

  /**
   * Ask every machine that is linked what its worktrees hold, and find the directories under its
   * root that no task claims. Answers how many worktrees were asked about; `list` moves as it goes.
   */
  async scan(): Promise<{ scanned: number }> {
    if (this.#scanGoing) {
      // Already going: what it finds is what the caller wanted, and a second pass costs the
      // machines the same again.
      await waitForPass(() => this.#scanGoing);
      return { scanned: this.#facts.size };
    }
    this.#scanGoing = true;
    const started = this.#now();
    let scanned = 0;
    const found: Found[] = [];
    try {
      const machines = this.#deps.machines();
      const online = machines.filter((one) => one.online);
      this.#scanState = { done: 0, total: 0, at: started };
      const byMachine = this.#claimedByMachine();
      this.#scanState.total = online.reduce(
        (all, machine) => all + (byMachine.get(machine.id)?.length ?? 0),
        0,
      );
      for (const machine of online) {
        const claimed = byMachine.get(machine.id) ?? [];
        const paths = claimed.map((one) => one.path);
        const seq = this.#bumpSlotRefreshSeq(machine.id);
        const rawInventory = await machine
          .leftovers(paths)
          .catch((error: unknown) => {
            this.#warn(
              `[workspaces] could not list what nothing claims on ${machine.name}: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
            return null;
          });
        const inventory: WorktreeInventory = rawInventory ?? { leftovers: [] };
        const { leftovers, layerOverlays } = inventory;
        // Read failure means unknown: keep last known LayerFS slot count instead of wiping it.
        if (
          rawInventory !== null &&
          this.#slotRefreshSeq.get(machine.id) === seq
        ) {
          this.#applyLayerInventory(machine.id, claimed, inventory);
        }
        for (const one of claimed) {
          const directory = this.#directory(one.directoryId);
          const key = taskKey(one.task.id, one.directoryId);
          const facts = await machine
            .inspect({
              path: one.path,
              ...(directory === undefined
                ? {}
                : { projectPath: directory.path }),
              ...(one.base === null ? {} : { base: one.base }),
            })
            .catch((error: unknown) => {
              this.#warn(
                `[workspaces] could not read ${one.path} on ${machine.name}: ${
                  error instanceof Error ? error.message : String(error)
                }`,
              );
              return undefined;
            });
          if (facts !== undefined) {
            this.#facts.set(key, {
              facts: asView(facts, layerOverlays?.[one.path]),
              checkedAt: this.#now(),
            });
            scanned += 1;
          }
          if (facts?.state === "missing") {
            this.#deps.clearWorktree(one.task.id, one.directoryId, one);
          }
          this.#scanState.done += 1;
          this.#deps.onChange?.();
        }
        for (const leftover of leftovers) {
          const key = leftoverKey(machine.id, leftover.path);
          const facts = await machine
            .inspect({ path: leftover.path })
            .catch(() => undefined);
          if (facts !== undefined) {
            this.#facts.set(key, {
              facts: asView(facts, layerOverlays?.[leftover.path]),
              checkedAt: this.#now(),
            });
          }
          found.push({ ...leftover, machineId: machine.id });
          scanned += 1;
        }
      }
      this.#leftovers = found;
    } finally {
      this.#scanGoing = false;
      this.#scanState = { ...this.#scanState, at: this.#now() };
      this.#deps.onChange?.();
    }
    return { scanned };
  }

  /**
   * The rules, once, over every task's worktree: read each again, judge it, and take away the ones
   * a rule takes.
   *
   * Nothing is decided on a scan's facts. A scan may be hours old, and a worktree changes under it
   * — a run starts in it, work is left in it — so each is read here, and the read that a removal is
   * decided on is a second one, taken immediately before it goes.
   */
  async run(
    trigger: WorkspaceCleanupTrigger,
    only?: readonly string[],
  ): Promise<WorkspaceCleanupRun> {
    if (this.#runGoing) {
      // One at a time: a second pass would read the same worktrees and decide the same. It waits
      // for the one going instead of answering with its result, since what this call is about —
      // one task's finished run, a user's press — is not what that one looked at.
      await waitForPass(() => this.#runGoing);
      if (this.#runGoing) {
        const last = this.#runs()[0];
        if (last !== undefined) {
          return last;
        }
      }
    }
    this.#runGoing = true;
    const startedAt = this.#now();
    const rows: WorkspaceCleanupRunRow[] = [];
    const run: WorkspaceCleanupRun = {
      id: newId(),
      trigger,
      startedAt,
      finishedAt: startedAt,
      counts: { removed: 0, kept: 0, failed: 0 },
      rows,
    };
    const removedMachines = new Set<string>();
    try {
      const wanted = only === undefined ? undefined : new Set(only);
      for (const snapshot of this.#claimed()) {
        if (wanted !== undefined && !wanted.has(snapshot.task.id)) {
          continue;
        }
        const key = taskKey(snapshot.task.id, snapshot.directoryId);
        // Re-read live task, workspace path identity, settings, and machine status at each item
        // since prior items in this run awaited disk/SSH operations.
        const one = this.#liveClaimed(
          snapshot.task.id,
          snapshot.directoryId,
          snapshot.path,
        );
        if (one === undefined) {
          rows.push({ key, outcome: "kept", cause: "missing" });
          continue;
        }
        const settings = this.settings();
        const directory = this.#directory(one.directoryId);
        const machine =
          directory === undefined
            ? undefined
            : this.#machine(directory.machineId);
        // A machine that is not linked, and a task a run is in, are said no without a read.
        const quick = this.#judgeWithoutReading(one, machine, settings);
        if (quick !== undefined) {
          rows.push(keptRow(key, quick));
          continue;
        }
        if (machine === undefined) {
          continue;
        }
        // The rules matched: read again, judge again, and only what is still there goes. A machine
        // that would not answer on either read keeps the worktree: nothing is taken on an older
        // reading of it.
        for (let read = 0; read < 2; read += 1) {
          const looked = await this.#look(one, machine);
          if (looked === null) {
            rows.push(keptRow(key, UNANSWERED));
            break;
          }
          if (
            looked.verdict.action === "keep" ||
            looked.claimed === undefined
          ) {
            rows.push(keptRow(key, looked.verdict));
            break;
          }
          if (read === 1) {
            const liveSettings = this.settings();
            const row = await this.#takeOne(
              looked.claimed,
              machine,
              looked.verdict.rule,
              looked.facts,
              liveSettings.deleteMergedBranch,
              false,
              false,
            );
            rows.push(row);
            if (row.outcome === "removed" && this.#layerSlots.has(machine.id)) {
              removedMachines.add(machine.id);
            }
          }
        }
      }
      for (const machineId of removedMachines) {
        await this.refreshLayerSlots(machineId);
      }
    } finally {
      run.finishedAt = this.#now();
      run.counts = countRows(rows);
      this.#runGoing = false;
      // A task finishing its run is the commonest trigger by far: its row is worth keeping only
      // when it took something, or the last twenty runs would all be one task's "nothing to do".
      if (
        trigger !== "finished" ||
        run.counts.removed > 0 ||
        run.counts.failed > 0
      ) {
        this.#saveRun(run);
      }
      this.#deps.onChange?.();
    }
    return run;
  }

  /** The run the user asked for, now. */
  async runNow(): Promise<WorkspaceCleanupRun> {
    return this.run("run-now");
  }

  /**
   * A run of a task has wound down: what the rules make of its worktrees, now that nothing is
   * working in them. The runner calls this instead of taking the worktree away itself, so the
   * rules are the one place that decides (`tasks/index.ts`).
   */
  async releaseTask(taskId: string): Promise<WorkspaceCleanupRun> {
    const task = this.#deps.tasks().find((one) => one.id === taskId);
    if (task === undefined) {
      return emptyRun("finished", this.#now());
    }
    const any = task.workspaces.some((one) => one.path !== null);
    if (!any) {
      return emptyRun("finished", this.#now());
    }
    return this.run("finished", [taskId]);
  }

  /**
   * What a worktree is, read now and judged now; null when its machine would not answer, which is
   * kept: nothing is taken on what a machine said before, since what is in a worktree changes and
   * an ignored file's copy is looked for by the read alone (`takeAwayWorktree` asks git only about
   * work not committed). What the machine last said stays with the page (`#facts`), so a machine
   * that is silent for a moment does not turn into a permanent "unreadable" there.
   */
  async #look(
    one: Claimed,
    machine: WorkspaceMachine,
  ): Promise<{
    verdict: WorkspaceVerdict;
    facts: WorkspaceFactsView;
    claimed: Claimed | undefined;
  } | null> {
    const key = taskKey(one.task.id, one.directoryId);
    const directory = this.#directory(one.directoryId);
    const facts = await machine
      .inspect({
        path: one.path,
        ...(directory === undefined ? {} : { projectPath: directory.path }),
        ...(one.base === null ? {} : { base: one.base }),
      })
      .catch((error: unknown) => {
        this.#warn(
          `[workspaces] could not read ${one.path} on ${machine.name}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        return undefined;
      });
    if (facts === undefined) {
      return null;
    }
    const view = asView(facts, this.#facts.get(key)?.facts.layerfsOverlayBytes);
    this.#facts.set(key, { facts: view, checkedAt: this.#now() });
    // Re-read live task, path identity, machine standing, and settings post-await.
    const liveOne = this.#liveClaimed(one.task.id, one.directoryId, one.path);
    const liveMachine = this.#machine(machine.id);
    if (liveOne === undefined) {
      return {
        verdict: { action: "keep", cause: "missing" },
        facts: view,
        claimed: undefined,
      };
    }
    const running = this.#deps.running(liveOne.task.id);
    if (
      view.state === "missing" &&
      !running &&
      !this.#taking.has(liveOne.task.id)
    ) {
      this.#deps.clearWorktree(liveOne.task.id, liveOne.directoryId, liveOne);
    }
    const verdict = verdictOf(
      {
        kind: "task",
        machineOnline: liveMachine?.online === true,
        facts: view,
        task: {
          status: liveOne.task.status,
          archived:
            liveOne.task.archivedAt !== null &&
            liveOne.task.archivedAt !== undefined,
          updatedAt: liveOne.task.updatedAt,
          hasChildren: this.#deps.hasChildren(liveOne.task.id),
          running,
        },
        settings: this.settings(),
      },
      this.#now(),
    );
    return { verdict, facts: view, claimed: liveOne };
  }

  /** The verdicts that need no read of the machine: not linked, or a run in it. */
  #judgeWithoutReading(
    one: Claimed,
    machine: WorkspaceMachine | undefined,
    settings: WorkspaceCleanupSettings,
  ): WorkspaceVerdict | undefined {
    if (machine === undefined || !machine.online) {
      return { action: "keep", cause: "machine-offline" };
    }
    if (this.#deps.running(one.task.id)) {
      return { action: "keep", cause: "run-going" };
    }
    if (!anyRuleOn(settings)) {
      return { action: "keep", cause: "rules-off" };
    }
    return undefined;
  }

  /**
   * Take one away, and let go of what was working in it.
   *
   * The task is held while the machine takes its worktree (`taking`). Whether a run is going is
   * asked once more here, in the same breath as the hold is taken: between the rules' own question
   * and git's `worktree remove` a run could start in the directory — a comment, a dependency
   * delivered, a machine linked (the same move that sets a look going sets queued runs going). The
   * runner asks `taking` before it starts a run, in one breath too (`#pass`), so each of the two
   * is always asked and answered whole, and whichever is first is seen by the other. `settled`
   * tells the runner when the task is let go, so a run kept waiting is started then.
   */
  async #takeOne(
    one: Claimed,
    machine: WorkspaceMachine,
    rule: WorkspaceRule | undefined,
    facts: WorkspaceFactsView,
    deleteBranch: boolean,
    discardChanges: boolean,
    discardIgnoredFiles: boolean,
  ): Promise<WorkspaceCleanupRunRow> {
    const key = taskKey(one.task.id, one.directoryId);
    // Non-reentrant lock: only the caller that acquires `#taking` (+ Blood token) may release it.
    const lock = await this.#tryAcquireTaskLock(one.task.id);
    if (!lock.acquired) {
      return {
        key,
        outcome: "kept",
        cause: "run-going",
        ...(rule === undefined ? {} : { rule }),
      };
    }
    try {
      const policy = await this.#keepIgnoredPolicy(discardIgnoredFiles);
      // No more awaits until take. The lock and policy RPCs can both outlive the claim.
      const liveOne = this.#liveClaimed(one.task.id, one.directoryId, one.path);
      if (liveOne === undefined) {
        return { key, outcome: "kept", cause: "missing" };
      }
      const liveMachine = this.#machine(machine.id);
      if (liveMachine === undefined || !liveMachine.online) {
        return { key, outcome: "kept", cause: "machine-offline" };
      }
      const directory = this.#directory(liveOne.directoryId);
      if (directory?.machineId !== machine.id) {
        return { key, outcome: "kept", cause: "missing" };
      }
      const nowhere = this.#leavesNowhere(liveOne);
      if (this.#deps.running(liveOne.task.id)) {
        return { key, outcome: "kept", cause: "run-going" };
      }
      const liveSettings = this.settings();
      if (rule !== undefined) {
        const liveVerdict = verdictOf(
          {
            kind: "task",
            machineOnline: true,
            facts,
            task: {
              status: liveOne.task.status,
              archived:
                liveOne.task.archivedAt !== null &&
                liveOne.task.archivedAt !== undefined,
              updatedAt: liveOne.task.updatedAt,
              hasChildren: this.#deps.hasChildren(liveOne.task.id),
              running: false,
            },
            settings: liveSettings,
          },
          this.#now(),
        );
        if (liveVerdict.action === "keep") {
          return keptRow(key, liveVerdict);
        }
      }
      const keepIgnoredFiles = policy(liveSettings.keepIgnoredFiles);
      if (keepIgnoredFiles && keptForIgnoredFiles(facts.atRisk)) {
        return { key, outcome: "kept", cause: "ignored-files" };
      }
      const took = await liveMachine.take({
        path: liveOne.path,
        projectPath: directory.path,
        ...(liveOne.branch === null ? {} : { branch: liveOne.branch }),
        ...(liveOne.base === null ? {} : { base: liveOne.base }),
        ...(discardChanges ? { discardChanges: true } : {}),
        ...(keepIgnoredFiles ? { keepIgnoredFiles: true } : {}),
        ...((rule === undefined
          ? deleteBranch
          : liveSettings.deleteMergedBranch) && ownsBranch(liveOne, facts)
          ? { deleteBranch: true }
          : {}),
      });
      if (took.result === "kept") {
        return {
          key,
          outcome: "kept",
          cause: took.why,
          ...(rule === undefined ? {} : { rule }),
        };
      }
      // A deleted name may be taken by someone else before this task reopens.
      let remaining = liveOne.branch;
      if (took.result === "removed") {
        if (took.branch === "deleted") {
          remaining = null;
        } else if (
          typeof facts.branch === "string" &&
          facts.branch !== "HEAD" &&
          isValidBranchRef(facts.branch)
        ) {
          remaining = facts.branch;
        }
      }
      this.#forget(liveOne, nowhere, remaining);
      return {
        key,
        outcome: "removed",
        ...(rule === undefined ? {} : { rule }),
        branch: took.result === "removed" ? took.branch : "none",
      };
    } catch (error: unknown) {
      const said = error instanceof Error ? error.message : String(error);
      this.#warn(`[workspaces] could not take ${one.path} away: ${said}`);
      return {
        key,
        outcome: "failed",
        ...(rule === undefined ? {} : { rule }),
        error: said,
      };
    } finally {
      await this.#releaseTaskLock(one.task.id, lock.bloodToken);
    }
  }

  /**
   * The task's sessions work from its first directory's worktree: when that one is gone they have
   * nowhere to be, though a worktree in another project stays. When the last one goes, they have
   * nowhere to be whatever.
   */
  #leavesNowhere(one: Claimed): boolean {
    return (
      one.task.workspaces[0]?.directoryId === one.directoryId ||
      one.task.workspaces.every(
        (workspace) =>
          workspace.directoryId === one.directoryId || workspace.path === null,
      )
    );
  }

  /** What the bookkeeping of a worktree that is gone: its path, its facts, its sessions. */
  #forget(one: Claimed, nowhere: boolean, remaining: string | null): void {
    const key = taskKey(one.task.id, one.directoryId);
    if (
      !this.#deps.clearWorktree(one.task.id, one.directoryId, one, remaining)
    ) {
      return;
    }
    this.#facts.delete(key);
    this.#layerMounted.delete(key);
    // A session whose working directory was in there has nowhere to be: it is let go, once the
    // worktree the task's sessions work from is gone.
    if (nowhere) {
      this.#deps.letGo(one.task.id);
    }
  }

  /**
   * Safely checkpoint and unmount LayerFS workspaces belonging to finished (`done`, `cancelled`,
   * or archived) tasks with no active run, plus ghost slots and proven host-owned orphan
   * duplicate slots. Strictly decoupled from agent runtimes.
   */
  async unmountFinished(
    machineId?: string,
  ): Promise<WorkspacesUnmountFinishedResult> {
    return this.#reclaimSlots({
      ...(machineId !== undefined ? { machineId } : {}),
      stopAfterFreeingOne: false,
    });
  }

  /**
   * Automatically free at least one LayerFS mount slot on `machineId` when workspace creation hits
   * `Capacity`. Serialized per machine (never coalesced across waiters) so N concurrent `Capacity`
   * waiters each get their own reclamation pass instead of starving on a single freed slot.
   */
  async reclaimLayerSlot(
    machineId: string,
  ): Promise<WorkspacesUnmountFinishedResult> {
    const result = await this.#reclaimSlots({
      machineId,
      stopAfterFreeingOne: true,
    });
    return result;
  }

  /** Run one LayerFS slot reclamation pass exclusively per machine. */
  async #serializeMachineReclaim<T>(
    machineId: string,
    work: () => Promise<T>,
  ): Promise<T> {
    const prev = this.#reclaimQueues.get(machineId);
    const gate = Promise.withResolvers<void>();
    const waitTail = async (): Promise<void> => {
      await prev;
      await gate.promise;
    };
    const tail = waitTail();
    this.#reclaimQueues.set(machineId, tail);
    await prev;
    try {
      return await work();
    } finally {
      gate.resolve();
      if (this.#reclaimQueues.get(machineId) === tail) {
        this.#reclaimQueues.delete(machineId);
      }
    }
  }

  async #reclaimSlots(options: {
    readonly machineId?: string;
    readonly stopAfterFreeingOne: boolean;
  }): Promise<WorkspacesUnmountFinishedResult> {
    const { machineId, stopAfterFreeingOne } = options;
    const rows: WorkspacesUnmountFinishedRow[] = [];

    for (const machine of this.#deps.machines()) {
      if (machineId !== undefined && machine.id !== machineId) {
        continue;
      }
      if (!machine.online) {
        if (machineId !== undefined) {
          const claimed = this.#claimedByMachine().get(machine.id) ?? [];
          for (const one of claimed.filter(isFinished)) {
            rows.push({
              key: taskKey(one.task.id, one.directoryId),
              machineId: machine.id,
              outcome: "skipped",
              reason: "machine-offline",
            });
          }
        }
        continue;
      }

      const machineRows = await this.#serializeMachineReclaim(
        machine.id,
        async () => {
          const claimed = this.#claimedByMachine().get(machine.id) ?? [];
          const seq = this.#bumpSlotRefreshSeq(machine.id);
          const rawBefore = await machine
            .leftovers(claimed.map((one) => one.path))
            .catch(() => null);
          const before = rawBefore ?? undefined;
          if (
            before !== undefined &&
            this.#slotRefreshSeq.get(machine.id) === seq
          ) {
            this.#applyLayerInventory(machine.id, claimed, before);
          }

          const outcome = await reclaimMachineLayerSlots({
            machine,
            tasks: this.#deps.tasks(),
            getTasks: () => this.#deps.tasks(),
            claimed,
            getClaimed: () => this.#claimedByMachine().get(machine.id) ?? [],
            inventory: before,
            stopAfterFreeingOne,
            hasDirectory: (directoryId) =>
              this.#directory(directoryId) !== undefined,
            running: (taskId) => this.#deps.running(taskId),
            isTaking: (taskId) => this.#taking.has(taskId),
            beginTake: (taskId) => {
              this.#taking.add(taskId);
            },
            endTake: (taskId) => {
              this.#taking.delete(taskId);
              this.#deps.settled?.(taskId);
            },
            onUnmountedClaimed: (one) => {
              const claimedOne = this.#liveClaimed(
                one.task.id,
                one.directoryId,
                one.path,
              );
              if (claimedOne !== undefined) {
                this.#forget(
                  claimedOne,
                  this.#leavesNowhere(claimedOne),
                  claimedOne.branch,
                );
              }
            },
            onClearMountedFlag: (key) => {
              this.#layerMounted.delete(key);
            },
            warn: (message) => {
              this.#warn(message);
            },
            ...(this.#deps.bloodWorkspace !== undefined
              ? { bloodWorkspace: this.#deps.bloodWorkspace }
              : {}),
          });

          const skippedLog = formatSkippedSlotsLog(outcome.rows);
          if (skippedLog !== "") {
            this.#warn(
              `[workspaces] LayerFS slot reclamation on ${machine.name} skipped busy/retained slots:${skippedLog}`,
            );
          }
          if (outcome.touched || stopAfterFreeingOne) {
            await this.refreshLayerSlots(machine.id);
          }
          return outcome.rows;
        },
      );
      rows.push(...machineRows);
    }

    this.#deps.onChange?.();
    return summarizeUnmountRows(rows);
  }

  /**
   * Take away the worktrees the user picked out of the list.
   *
   * A user may take away what no rule takes — that is the point of the list — but each is read
   * again first, because what the list showed may be minutes old, and three things are still
   * refused without a word from the user: a run going in it (never), work not committed (unless
   * `discardChanges`), and, while `keepIgnoredFiles` is on, ignored files the project's checkout
   * has no copy of (unless `discardIgnoredFiles`) — the protection a rule is held to is not
   * slipped by a press. A leftover whose repository is gone goes as plain files, and only with
   * `discardChanges`.
   */
  async remove(
    keys: readonly string[],
    options: RemovalOptions = {},
  ): Promise<{ rows: WorkspaceCleanupRunRow[] }> {
    const rows: WorkspaceCleanupRunRow[] = [];
    const removedMachines = new Set<string>();
    for (const key of keys) {
      if (key.startsWith("task:")) {
        const one = this.#claimed().find(
          (it) => taskKey(it.task.id, it.directoryId) === key,
        );
        if (one === undefined) {
          // Taken by a rule between the list and the press: nothing to do, and nothing wrong.
          rows.push({ key, outcome: "kept", cause: "missing" });
          continue;
        }
        const row = await this.#removeOne(key, one, options);
        rows.push(row);
        if (row.outcome === "removed") {
          const machineId = this.#directory(one.directoryId)?.machineId;
          if (machineId !== undefined && this.#layerSlots.has(machineId)) {
            removedMachines.add(machineId);
          }
        }
      } else {
        const leftover = this.#leftovers.find(
          (it) => leftoverKey(it.machineId, it.path) === key,
        );
        if (leftover === undefined) {
          rows.push({ key, outcome: "kept", cause: "missing" });
          continue;
        }
        const row = await this.#removeLeftover(key, leftover, options);
        rows.push(row);
        if (
          row.outcome === "removed" &&
          this.#layerSlots.has(leftover.machineId)
        ) {
          removedMachines.add(leftover.machineId);
        }
      }
    }
    for (const machineId of removedMachines) {
      await this.refreshLayerSlots(machineId);
    }
    this.#deps.onChange?.();
    return { rows };
  }

  async #removeOne(
    key: string,
    one: Claimed,
    options: RemovalOptions,
  ): Promise<WorkspaceCleanupRunRow> {
    const directory = this.#directory(one.directoryId);
    const machine =
      directory === undefined ? undefined : this.#machine(directory.machineId);
    if (machine === undefined || !machine.online) {
      return { key, outcome: "kept", cause: "machine-offline" };
    }
    if (this.#deps.running(one.task.id)) {
      return { key, outcome: "kept", cause: "run-going" };
    }
    const looked = await this.#look(one, machine);
    const liveMachine = this.#machine(machine.id);
    const liveOne =
      looked?.claimed ??
      this.#liveClaimed(one.task.id, one.directoryId, one.path);
    const liveSettings = this.settings();
    const discard = options.discardChanges === true;
    const decision = workspaceManualVerdict({
      isLeftover: false,
      claimedNow: liveOne !== undefined,
      machineOnline: liveMachine?.online === true,
      identityKnown: liveOne !== undefined && liveOne.path !== "",
      running: liveOne !== undefined && this.#deps.running(liveOne.task.id),
      factsState: looked === null ? null : looked.facts.state,
      clean: looked !== null && nothingUncommitted(looked.facts.changes),
      keepIgnoredFiles: liveSettings.keepIgnoredFiles,
      ignoredAtRisk:
        looked !== null && keptForIgnoredFiles(looked.facts.atRisk),
      discardChanges: discard,
      discardIgnoredFiles: options.discardIgnoredFiles === true,
    });
    if (decision.action === "keep") {
      return { key, outcome: "kept", cause: decision.cause };
    }
    if (
      decision.action !== "remove" ||
      looked === null ||
      liveOne === undefined ||
      liveMachine === undefined
    ) {
      return { key, outcome: "kept", cause: "unreadable" };
    }
    return this.#takeOne(
      liveOne,
      liveMachine,
      undefined,
      looked.facts,
      options.deleteBranches === true,
      discard,
      options.discardIgnoredFiles === true,
    );
  }

  async #removeLeftover(
    key: string,
    leftover: Found,
    options: RemovalOptions,
  ): Promise<WorkspaceCleanupRunRow> {
    const machine = this.#machine(leftover.machineId);
    if (machine === undefined || !machine.online) {
      return { key, outcome: "kept", cause: "machine-offline" };
    }
    // Claimed since the scan that listed it (a task's run made its worktree here again): it is
    // that task's now, and a run may be going in it. It is nobody's to take away by hand.
    if (this.#claimed().some((one) => one.path === leftover.path)) {
      this.#forgetLeftover(key, leftover);
      return { key, outcome: "kept", cause: "missing" };
    }
    const discard = options.discardChanges === true;
    // Read now, and decided on that alone: what a scan said of it is not what is there now.
    const facts = await machine
      .inspect({ path: leftover.path })
      .catch(() => undefined);
    const view = facts === undefined ? null : asView(facts);
    if (view !== null) {
      this.#facts.set(key, { facts: view, checkedAt: this.#now() });
    }
    const policy = await this.#keepIgnoredPolicy(
      options.discardIgnoredFiles === true,
    );
    // Re-check occupancy, machine online state, and settings post-await before deleting!
    const liveMachine = this.#machine(leftover.machineId);
    const claimedNow = this.#claimed().some(
      (one) => one.path === leftover.path,
    );
    const liveSettings = this.settings();
    const decision = workspaceManualVerdict({
      isLeftover: true,
      claimedNow,
      machineOnline: liveMachine?.online === true,
      identityKnown: leftover.path !== "",
      running: false,
      factsState: view === null ? null : view.state,
      clean: view !== null && nothingUncommitted(view.changes),
      keepIgnoredFiles: liveSettings.keepIgnoredFiles,
      ignoredAtRisk: view !== null && keptForIgnoredFiles(view.atRisk),
      discardChanges: discard,
      discardIgnoredFiles: options.discardIgnoredFiles === true,
    });
    if (decision.action === "forget_reclaimed") {
      this.#forgetLeftover(key, leftover);
      return { key, outcome: "kept", cause: "missing" };
    }
    if (decision.action === "forget_and_remove") {
      this.#forgetLeftover(key, leftover);
      return { key, outcome: "removed", branch: "none" };
    }
    if (decision.action === "keep") {
      return { key, outcome: "kept", cause: decision.cause };
    }
    if (liveMachine === undefined) {
      return { key, outcome: "kept", cause: "machine-offline" };
    }
    if (decision.action === "remove_dead") {
      try {
        await liveMachine.removeDead(leftover.path);
        this.#forgetLeftover(key, leftover);
        return { key, outcome: "removed", branch: "none" };
      } catch (error: unknown) {
        const said = error instanceof Error ? error.message : String(error);
        this.#warn(
          `[workspaces] could not take ${leftover.path} away: ${said}`,
        );
        return { key, outcome: "failed", error: said };
      }
    }
    const keepIgnoredFiles = policy(liveSettings.keepIgnoredFiles);
    try {
      const took = await liveMachine.take({
        path: leftover.path,
        ...(discard ? { discardChanges: true } : {}),
        ...(keepIgnoredFiles ? { keepIgnoredFiles: true } : {}),
      });
      if (took.result === "kept") {
        return { key, outcome: "kept", cause: took.why };
      }
      this.#forgetLeftover(key, leftover);
      return {
        key,
        outcome: "removed",
        branch: took.result === "removed" ? took.branch : "none",
      };
    } catch (error: unknown) {
      const said = error instanceof Error ? error.message : String(error);
      this.#warn(`[workspaces] could not take ${leftover.path} away: ${said}`);
      return { key, outcome: "failed", error: said };
    }
  }

  #forgetLeftover(key: string, leftover: Found): void {
    this.#facts.delete(key);
    this.#layerMounted.delete(key);
    this.#leftovers = this.#leftovers.filter((one) => one !== leftover);
  }
}

/** What a run says of a worktree its machine would not answer of: kept, since nothing is known of it now. */
const UNANSWERED: WorkspaceVerdict = { action: "keep", cause: "unreadable" };

/** A row for a worktree a run keeps, with whatever the verdict said of why. */
const keptRow = (
  key: string,
  verdict: WorkspaceVerdict,
): WorkspaceCleanupRunRow =>
  verdict.action === "remove"
    ? { key, outcome: "kept" }
    : {
        key,
        outcome: "kept",
        cause: verdict.cause,
        ...(verdict.rule === undefined ? {} : { rule: verdict.rule }),
        ...(verdict.waiting === undefined ? {} : { waiting: verdict.waiting }),
      };

const countRows = (
  rows: readonly WorkspaceCleanupRunRow[],
): { removed: number; kept: number; failed: number } => ({
  removed: rows.filter((one) => one.outcome === "removed").length,
  kept: rows.filter((one) => one.outcome === "kept").length,
  failed: rows.filter((one) => one.outcome === "failed").length,
});

const emptyRun = (
  trigger: WorkspaceCleanupTrigger,
  at: number,
): WorkspaceCleanupRun => ({
  id: newId(),
  trigger,
  startedAt: at,
  finishedAt: at,
  counts: { removed: 0, kept: 0, failed: 0 },
  rows: [],
});
