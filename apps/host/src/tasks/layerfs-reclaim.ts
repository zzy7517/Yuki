/**
 * Pure LayerFS mount-slot reclamation policy and execution for one machine.
 *
 * Strictly decoupled from agent runtimes: never inspects, signals, or kills runtime processes.
 * Reclaims slots in priority order:
 *   1. Host-owned or unattributed ghost slots (skipping `Retained` custody without resending),
 *   2. Proven host-owned orphan duplicate slots (never touching in-flight creations or foreign hosts),
 *   3. Finished (`done` / `cancelled` / archived) idle task mounts, oldest updated first.
 */
import type {
  WorkspacesUnmountFinishedResult,
  WorkspacesUnmountFinishedRow,
  WorkspacesUnmountSkipReason,
} from "@yuki/client-contracts";
import {
  parseWorktreeDir,
  type LayerMountSlot,
  type LayerUnmountResult,
  type WorktreeInventory,
} from "@yuki/reposcan";
import { basename } from "node:path";
import { finished } from "./status";
import type { TaskRecord } from "./store";

export interface ClaimedLayerWorktree {
  readonly task: TaskRecord;
  readonly directoryId: string;
  readonly path: string;
  readonly branch: string | null;
}

export interface ReclaimMachineAdapter {
  readonly id: string;
  readonly unmountLayer?: (
    path: string,
  ) => Promise<
    | LayerUnmountResult
    | { readonly outcome: "skipped"; readonly reason: "upgrade" }
  >;
}

export interface ReclaimMachineContext {
  readonly machine: ReclaimMachineAdapter;
  readonly tasks: readonly TaskRecord[];
  readonly getTasks?: () => readonly TaskRecord[];
  readonly claimed: readonly ClaimedLayerWorktree[];
  readonly getClaimed?: () => readonly ClaimedLayerWorktree[];
  readonly inventory: WorktreeInventory | undefined;
  readonly stopAfterFreeingOne: boolean;
  readonly hasDirectory: (directoryId: string) => boolean;
  readonly running: (taskId: string) => boolean;
  readonly isTaking: (taskId: string) => boolean;
  readonly beginTake: (taskId: string) => void;
  readonly endTake: (taskId: string) => void;
  readonly onUnmountedClaimed: (one: ClaimedLayerWorktree) => void;
  readonly onClearMountedFlag: (key: string) => void;
  readonly warn: (message: string) => void;
}

const taskKey = (taskId: string, directoryId: string): string =>
  `task:${taskId}:${directoryId}`;
const leftoverKey = (machineId: string, path: string): string =>
  `leftover:${machineId}:${path}`;

const isTaskFinished = (task: TaskRecord): boolean =>
  finished(task.status) || task.archivedAt !== null;

/**
 * Prove that an unclaimed non-ghost slot is an orphan duplicate owned by THIS host — never
 * another host's mount on a shared SSH machine (Postmortem 053) and never a sibling task whose
 * `worktree.create` / `prepareDeps` is still in flight before `board.setWorktree` writes `path`.
 */
function isProvenHostOrphan(
  slot: LayerMountSlot,
  tasks: readonly TaskRecord[],
  ctx: Pick<ReclaimMachineContext, "hasDirectory" | "running" | "isTaking">,
): boolean {
  if (
    slot.claimedPath !== undefined ||
    slot.ghost ||
    slot.path === "" ||
    slot.directoryId === undefined ||
    !ctx.hasDirectory(slot.directoryId)
  ) {
    return false;
  }
  const parsed = parseWorktreeDir(basename(slot.path));
  if (parsed === undefined) {
    return false;
  }
  const sameNumberTasks = tasks.filter(
    (task) =>
      task.number === parsed.number &&
      task.workspaces.some((ws) => ws.directoryId === slot.directoryId),
  );
  for (const task of sameNumberTasks) {
    if (ctx.running(task.id) || ctx.isTaking(task.id)) {
      return false;
    }
    const ws = task.workspaces.find(
      (one) => one.directoryId === slot.directoryId,
    );
    // An open task whose path is still null may have just mounted this slot and be running
    // `prepareDeps` or awaiting `board.setWorktree`. Never unmount out from under it.
    if (!isTaskFinished(task) && ws !== undefined && ws.path === null) {
      return false;
    }
  }
  return true;
}

export async function reclaimMachineLayerSlots(
  ctx: ReclaimMachineContext,
): Promise<{
  readonly rows: WorkspacesUnmountFinishedRow[];
  readonly touched: boolean;
}> {
  const { machine, claimed, inventory, stopAfterFreeingOne } = ctx;
  const liveTasks = (): readonly TaskRecord[] => ctx.getTasks?.() ?? ctx.tasks;
  const liveClaimed = (): readonly ClaimedLayerWorktree[] =>
    ctx.getClaimed?.() ?? ctx.claimed;
  const rows: WorkspacesUnmountFinishedRow[] = [];
  let touched = false;
  let freed = 0;

  const handledClaimed = new Set<string>();
  const handledSlotPaths = new Set<string>();

  const skipRow = (
    key: string,
    reason: WorkspacesUnmountSkipReason,
  ): WorkspacesUnmountFinishedRow => ({
    key,
    machineId: machine.id,
    outcome: "skipped",
    reason,
  });

  const unmountSlot = async (
    key: string,
    path: string,
    onUnmounted: () => void,
  ): Promise<WorkspacesUnmountFinishedRow> => {
    if (path === "") {
      return skipRow(key, "not-layerfs");
    }
    if (machine.unmountLayer === undefined) {
      return skipRow(key, "upgrade");
    }
    try {
      const result = await machine.unmountLayer(path);
      if (result.outcome === "unmounted") {
        onUnmounted();
        touched = true;
        freed += 1;
        return { key, machineId: machine.id, outcome: "unmounted" };
      }
      if (result.outcome === "skipped") {
        if (result.reason === "not-mounted") {
          ctx.onClearMountedFlag(key);
          touched = true;
        }
        return skipRow(key, result.reason);
      }
      ctx.warn(
        `[workspaces] could not safely unmount ${path}: ${result.error}`,
      );
      return {
        key,
        machineId: machine.id,
        outcome: "failed",
        error: result.error,
      };
    } catch (error) {
      const said = error instanceof Error ? error.message : String(error);
      ctx.warn(`[workspaces] could not safely unmount ${path}: ${said}`);
      return { key, machineId: machine.id, outcome: "failed", error: said };
    }
  };

  const unmountClaimed = async (
    one: ClaimedLayerWorktree,
    requireFinished: boolean,
  ): Promise<WorkspacesUnmountFinishedRow> => {
    const key = taskKey(one.task.id, one.directoryId);
    const current = liveClaimed().find(
      (item) =>
        item.task.id === one.task.id &&
        item.directoryId === one.directoryId &&
        item.path === one.path,
    );
    if (current === undefined) {
      return skipRow(key, "not-mounted");
    }
    if (requireFinished && !isTaskFinished(current.task)) {
      return skipRow(key, "running");
    }
    if (ctx.running(current.task.id)) {
      return skipRow(key, "running");
    }
    if (ctx.isTaking(current.task.id)) {
      return skipRow(key, "busy");
    }
    ctx.beginTake(current.task.id);
    try {
      const verified = liveClaimed().find(
        (item) =>
          item.task.id === current.task.id &&
          item.directoryId === current.directoryId &&
          item.path === current.path,
      );
      if (verified === undefined) {
        return skipRow(key, "not-mounted");
      }
      if (
        (requireFinished && !isTaskFinished(verified.task)) ||
        ctx.running(verified.task.id)
      ) {
        return skipRow(key, "running");
      }
      return await unmountSlot(key, verified.path, () => {
        ctx.onUnmountedClaimed(verified);
      });
    } finally {
      ctx.endTake(current.task.id);
    }
  };

  const slotEntries = inventory?.layerSlotEntries ?? [];
  const slotOwnedByOtherHost = (slot: LayerMountSlot): boolean =>
    slot.directoryId !== undefined && !ctx.hasDirectory(slot.directoryId);

  // Priority 1: Ghost slots (mount directory gone or unmounted while daemon still holds a slot).
  for (const slot of slotEntries) {
    if (!slot.ghost || slotOwnedByOtherHost(slot)) {
      continue;
    }
    const owner = liveClaimed().find(
      (item) =>
        (slot.claimedPath !== undefined && item.path === slot.claimedPath) ||
        (slot.path !== "" && item.path === slot.path),
    );
    if (owner !== undefined) {
      const key = taskKey(owner.task.id, owner.directoryId);
      handledClaimed.add(key);
      if (slot.path !== "") {
        handledSlotPaths.add(slot.path);
      }
      // If this slot was not bound to this exact task when the inventory was captured, a task may
      // have mounted and claimed the path since the scan; require it to be finished too.
      const initiallyOwnedBySameTask =
        slot.claimedPath !== undefined &&
        claimed.some(
          (item) =>
            item.path === slot.claimedPath &&
            item.task.id === owner.task.id &&
            item.directoryId === owner.directoryId,
        );
      rows.push(
        slot.retained
          ? skipRow(key, "retained")
          : await unmountClaimed(owner, !initiallyOwnedBySameTask),
      );
    } else {
      if (slot.path !== "") {
        handledSlotPaths.add(slot.path);
      }
      const key = leftoverKey(machine.id, slot.path || slot.workspace);
      rows.push(
        slot.retained
          ? skipRow(key, "retained")
          : await unmountSlot(key, slot.path, () => {
              ctx.onClearMountedFlag(key);
            }),
      );
    }
    if (stopAfterFreeingOne && freed > 0) {
      return { rows, touched };
    }
  }

  // Priority 2: Proven host-owned orphan duplicate slots (not bound to any task's active path).
  for (const slot of slotEntries) {
    if (
      handledSlotPaths.has(slot.path) ||
      liveClaimed().some((item) => item.path === slot.path) ||
      !isProvenHostOrphan(slot, liveTasks(), ctx)
    ) {
      continue;
    }
    handledSlotPaths.add(slot.path);
    const key = leftoverKey(machine.id, slot.path);
    rows.push(
      slot.retained
        ? skipRow(key, "retained")
        : await unmountSlot(key, slot.path, () => {
            ctx.onClearMountedFlag(key);
          }),
    );
    if (stopAfterFreeingOne && freed > 0) {
      return { rows, touched };
    }
  }

  // Priority 3: Mounted workspaces of finished tasks, oldest updated first so idle historical
  // tasks free slots ahead of freshly finished ones, skipping Busy/Retained and continuing.
  const mountedMap = inventory?.layerMounted;
  const claimedSlotByPath = new Map<string, LayerMountSlot>();
  for (const slot of slotEntries) {
    if (slot.claimedPath !== undefined) {
      claimedSlotByPath.set(slot.claimedPath, slot);
    }
  }

  const finishedCandidates = claimed
    .filter((one) => {
      if (!isTaskFinished(one.task)) {
        return false;
      }
      const key = taskKey(one.task.id, one.directoryId);
      if (handledClaimed.has(key)) {
        return false;
      }
      return mountedMap?.[one.path] === true || claimedSlotByPath.has(one.path);
    })
    .toSorted((left, right) => left.task.updatedAt - right.task.updatedAt);

  for (const one of finishedCandidates) {
    const slot = claimedSlotByPath.get(one.path);
    const key = taskKey(one.task.id, one.directoryId);
    rows.push(
      slot?.retained === true
        ? skipRow(key, "retained")
        : await unmountClaimed(one, true),
    );
    if (stopAfterFreeingOne && freed > 0) {
      break;
    }
  }

  return { rows, touched };
}

export function summarizeUnmountRows(
  rows: WorkspacesUnmountFinishedRow[],
): WorkspacesUnmountFinishedResult {
  const counts = {
    unmounted: 0,
    skippedRunning: 0,
    skippedBusy: 0,
    skippedOther: 0,
    failed: 0,
  };
  for (const row of rows) {
    if (row.outcome === "unmounted") {
      counts.unmounted += 1;
    } else if (row.outcome === "failed") {
      counts.failed += 1;
    } else if (row.reason === "running") {
      counts.skippedRunning += 1;
    } else if (row.reason === "busy") {
      counts.skippedBusy += 1;
    } else {
      counts.skippedOther += 1;
    }
  }
  return { counts, rows };
}

/** Compact diagnostic listing skipped `busy` / `retained` / `broken` slots for host logs. */
export function formatSkippedSlotsLog(
  rows: readonly WorkspacesUnmountFinishedRow[],
): string {
  const skipped = rows
    .filter(
      (row) =>
        row.outcome === "skipped" &&
        (row.reason === "busy" ||
          row.reason === "retained" ||
          row.reason === "broken"),
    )
    .map((row) => `${row.key}(${row.reason ?? "skipped"})`);
  return skipped.length === 0 ? "" : ` skipped=[${skipped.join(", ")}]`;
}
