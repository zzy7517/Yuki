import type { TaskDelivery } from "./delivery";
import type { TaskBoard } from "./board";
import type { WorkspaceCleanup } from "./cleanup";
import type { TaskWorkspace } from "./task-workspace";
import type { WorkspaceFor } from "./machine-host";
import type { TaskBrowsers } from "./browser";
import type { TaskTerminals } from "./terminal";
import type { WorkspaceSessionInfo } from "@yuki/client-contracts";

export interface WorkspaceServices {
  board: Pick<TaskBoard, "find" | "workspaceOf">;
  cleanup: WorkspaceCleanup;
  workspacePanel: TaskWorkspace;
  delivery: TaskDelivery;
  workspaceFor: WorkspaceFor;
  browsers: TaskBrowsers;
  terminals: TaskTerminals;
  createWorkspaceSession(
    taskId: string,
    directoryId: string | undefined,
    requestedAgentId: string | undefined,
    requestedName: string | undefined,
    resumeId: string | undefined,
  ): Promise<WorkspaceSessionInfo>;
  listWorkspaceSessions(
    taskId: string,
    directoryId: string | undefined,
  ): WorkspaceSessionInfo[];
}
