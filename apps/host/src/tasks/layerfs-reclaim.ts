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
import type {
  BloodLayerSlotInput,
  BloodLayerTaskInput,
  BloodWorkspaceClient,
} from "../workspaces/blood-workspace-client";
import { finished } from "./status";
import type { TaskRecord } from "./store";

export type { BloodWorkspaceClient } from "../workspaces/blood-workspace-client";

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
  /** Optional compiled Blood `workspace-serve` client owning LayerFS reclaim policy. */
  readonly bloodWorkspace?: BloodWorkspaceClient | null | undefined;
}

const taskKey = (taskId: string, directoryId: string): string =>
  `task:${taskId}:${directoryId}`;
const leftoverKey = (machineId: string, path: string): string =>
  `leftover:${machineId}:${path}`;

const isTaskFinished = (task: TaskRecord): boolean =>
  finished(task.status) || task.archivedAt !== null;

function collectLiveLayerStepInputs(
  slotEntries: readonly LayerMountSlot[],
  currentTasks: readonly TaskRecord[],
  currentClaimed: readonly ClaimedLayerWorktree[],
  ctx: Pick<ReclaimMachineContext, "hasDirectory" | "running" | "isTaking">,
): {
  readonly liveTaskInputs: BloodLayerTaskInput[];
  readonly ownedDirs: string[];
  readonly busyTaskIds: string[];
} {
  const seenTaskDir = new Set<string>();
  const liveTaskInputs: BloodLayerTaskInput[] = [];
  const ownedDirSet = new Set<string>();
  const busyTaskIds = new Set<string>();

  for (const slot of slotEntries) {
    if (slot.directoryId !== undefined && ctx.hasDirectory(slot.directoryId)) {
      ownedDirSet.add(slot.directoryId);
    }
  }
  for (const task of currentTasks) {
    if (ctx.isTaking(task.id)) {
      busyTaskIds.add(task.id);
    }
    for (const ws of task.workspaces) {
      if (ctx.hasDirectory(ws.directoryId)) {
        ownedDirSet.add(ws.directoryId);
      }
      const k = taskKey(task.id, ws.directoryId);
      seenTaskDir.add(k);
      liveTaskInputs.push({
        taskId: task.id,
        number: task.number,
        directoryId: ws.directoryId,
        path: ws.path,
        finished: isTaskFinished(task),
        running: ctx.running(task.id),
        updatedAt: task.updatedAt,
      });
    }
  }
  for (const item of currentClaimed) {
    if (ctx.hasDirectory(item.directoryId)) {
      ownedDirSet.add(item.directoryId);
    }
    if (ctx.isTaking(item.task.id)) {
      busyTaskIds.add(item.task.id);
    }
    const k = taskKey(item.task.id, item.directoryId);
    if (!seenTaskDir.has(k)) {
      seenTaskDir.add(k);
      liveTaskInputs.push({
        taskId: item.task.id,
        number: item.task.number,
        directoryId: item.directoryId,
        path: item.path,
        finished: isTaskFinished(item.task),
        running: ctx.running(item.task.id),
        updatedAt: item.task.updatedAt,
      });
    }
  }
  return {
    liveTaskInputs,
    ownedDirs: [...ownedDirSet],
    busyTaskIds: [...busyTaskIds],
  };
}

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
  const mountedMap = inventory?.layerMounted;

  // Production Blood path: delegate 3-priority LayerFS slot reclamation (live ghost claim
  // recheck, proven host-owned orphan proof, and oldest-first finished ordering) step-by-step
  // to compiled `yuki-server workspace-serve`, re-querying live tasks/claims after EVERY await.
  const bloodWs = ctx.bloodWorkspace;
  if (bloodWs !== undefined && bloodWs !== null && !bloodWs.closed) {
    const bloodSlots: BloodLayerSlotInput[] = slotEntries.map((slot) => ({
      workspace: slot.workspace,
      path: slot.path,
      ...(slot.directoryId !== undefined
        ? { directoryId: slot.directoryId }
        : {}),
      ...(slot.claimedPath !== undefined
        ? { claimedPath: slot.claimedPath }
        : {}),
      ghost: slot.ghost,
      retained: slot.retained,
    }));
    const initialClaims = claimed.map((item) => ({
      taskId: item.task.id,
      directoryId: item.directoryId,
      path: item.path,
      finished: isTaskFinished(item.task),
      running: ctx.running(item.task.id),
    }));
    const mountedPaths = Object.entries(mountedMap ?? {})
      .filter(([, mounted]) => mounted)
      .map(([path]) => path);
    const handledSlotIndices = new Set<number>();
    const maxSteps =
      slotEntries.length + Math.max(claimed.length, liveTasks().length) + 4;

    const markSlotHandled = (path: string, key: string): void => {
      for (let i = 0; i < slotEntries.length; i += 1) {
        if (handledSlotIndices.has(i)) {
          continue;
        }
        const slot = slotEntries[i];
        if (slot === undefined) {
          continue;
        }
        if (
          (path !== "" && (slot.path === path || slot.claimedPath === path)) ||
          leftoverKey(machine.id, slot.path || slot.workspace) === key
        ) {
          handledSlotIndices.add(i);
        }
      }
    };

    for (let stepNum = 0; stepNum < maxSteps; stepNum += 1) {
      const { liveTaskInputs, ownedDirs, busyTaskIds } =
        collectLiveLayerStepInputs(
          slotEntries,
          liveTasks(),
          liveClaimed(),
          ctx,
        );

      const step = await bloodWs.reclaimLayerStep({
        machineId: machine.id,
        slots: bloodSlots,
        initialClaims,
        liveTasks: liveTaskInputs,
        mountedPaths,
        ownedDirs,
        handledSlotIndices: [...handledSlotIndices],
        handledClaimedKeys: [...handledClaimed],
        busyTaskIds,
      });

      for (const skipped of step.skippedRows) {
        rows.push(skipRow(skipped.key, skipped.reason));
        markSlotHandled(skipped.path, skipped.key);
        if (skipped.key.startsWith("task:")) {
          handledClaimed.add(skipped.key);
        }
      }

      const candidate = step.candidate;
      if (candidate === null) {
        break;
      }
      markSlotHandled(candidate.path, candidate.key);
      if (candidate.kind === "claimed") {
        handledClaimed.add(candidate.key);
        const owner = liveClaimed().find(
          (item) =>
            taskKey(item.task.id, item.directoryId) === candidate.key &&
            item.path === candidate.path,
        );
        if (owner === undefined) {
          rows.push(skipRow(candidate.key, "not-mounted"));
        } else {
          const matchingGhost = slotEntries.find(
            (slot) =>
              slot.ghost &&
              ((slot.claimedPath !== undefined &&
                slot.claimedPath === owner.path) ||
                slot.path === owner.path),
          );
          const initiallyOwnedBySameTask =
            matchingGhost?.claimedPath !== undefined &&
            claimed.some(
              (item) =>
                item.path === matchingGhost.claimedPath &&
                item.task.id === owner.task.id &&
                item.directoryId === owner.directoryId,
            );
          rows.push(
            await unmountClaimed(
              owner,
              matchingGhost === undefined ? true : !initiallyOwnedBySameTask,
            ),
          );
        }
      } else {
        // The service selected a leftover from a snapshot. Its path (or canonical
        // alias) may have been claimed, or creation started, during that RPC.
        const slot = slotEntries.find((item) => item.path === candidate.path);
        const owner = liveClaimed().find(
          (item) =>
            item.path === candidate.path || item.path === slot?.claimedPath,
        );
        if (owner !== undefined) {
          rows.push(skipRow(candidate.key, "running"));
        } else if (
          slot === undefined ||
          slot.retained ||
          (slot.directoryId !== undefined &&
            !ctx.hasDirectory(slot.directoryId)) ||
          (!slot.ghost && !isProvenHostOrphan(slot, liveTasks(), ctx))
        ) {
          rows.push(skipRow(candidate.key, "busy"));
        } else {
          rows.push(
            await unmountSlot(candidate.key, candidate.path, () => {
              ctx.onClearMountedFlag(candidate.key);
            }),
          );
        }
      }
      if (stopAfterFreeingOne && freed > 0) {
        break;
      }
    }
    return { rows, touched };
  }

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
