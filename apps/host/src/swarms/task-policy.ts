/** Shared Task Swarm eligibility and execution-directory resolution policy. */
import type {
  BoardTaskStatus,
  TaskExecutionMode,
} from "@yuki/client-contracts";
import { layerTaskDirectory } from "../tasks/layerfs";

/** True when a task is an active (non-archived, non-finished) Swarm task. */
export function isActiveSwarmTask(task: {
  readonly executionMode?: TaskExecutionMode | undefined;
  readonly status: BoardTaskStatus;
  readonly archivedAt?: number | null | undefined;
}): boolean {
  return (
    task.executionMode === "swarm" &&
    (task.archivedAt === undefined || task.archivedAt === null) &&
    task.status !== "done" &&
    task.status !== "cancelled"
  );
}

/** Resolve a task's allocated execution directory (LayerFS dir on primary or first workspace path). */
export function resolveTaskExecutionCwd(
  task: {
    readonly id: string;
    readonly layerMachineId?: string | undefined;
    readonly workspaces: readonly { readonly path: string | null }[];
  },
  primaryMachineId: string,
  dataDir: string,
): string | null {
  if (
    task.layerMachineId !== undefined &&
    task.layerMachineId !== "" &&
    task.layerMachineId === primaryMachineId
  ) {
    return layerTaskDirectory(dataDir, task.id);
  }
  for (const workspace of task.workspaces) {
    if (workspace.path !== null && workspace.path.trim() !== "") {
      return workspace.path;
    }
  }
  return null;
}
