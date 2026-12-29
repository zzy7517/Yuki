import {
  BloodWorkspaceClient,
  resolveBloodWorkspaceBackend,
} from "../workspaces/blood-workspace-client";
import {
  BloodTasksClient,
  resolveBloodTasksBackend,
} from "./blood-tasks-client";

export interface BloodTaskServices {
  readonly bloodTasks: BloodTasksClient | undefined;
  readonly bloodWorkspace: BloodWorkspaceClient | undefined;
  shutdown(): Promise<void>;
}

/** Host-owned policy processes. The Host remains the only writer of task and swarm records. */
export async function startBloodTaskServices(
  binPath: string | undefined,
  warn?: (message: string) => void,
): Promise<BloodTaskServices> {
  const tasks = resolveBloodTasksBackend({ binPath });
  const workspace = resolveBloodWorkspaceBackend({ binPath });
  const bloodTasks =
    tasks.kind === "blood" ? new BloodTasksClient(tasks, warn) : undefined;
  const bloodWorkspace =
    workspace.kind === "blood"
      ? new BloodWorkspaceClient(workspace, warn)
      : undefined;
  const shutdown = async (): Promise<void> => {
    await Promise.all([bloodTasks?.shutdown(), bloodWorkspace?.shutdown()]);
  };
  try {
    await Promise.all([bloodTasks?.start(), bloodWorkspace?.start()]);
    return { bloodTasks, bloodWorkspace, shutdown };
  } catch (error) {
    await shutdown();
    throw error;
  }
}
