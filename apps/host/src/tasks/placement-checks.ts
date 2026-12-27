import type { WorkspaceFor } from "./machine-host";
import type { reviewResolver } from "./worker-runtime";
import type { NewTaskInput } from "./creation";
import type { ProjectRecord } from "../projects";

export interface TaskPlacementChecks {
  workspaceFor: WorkspaceFor;

  resolveReview: ReturnType<typeof reviewResolver>;

  machineForAgent(agentId: string | undefined): string | undefined;

  executorOn(agentId: string, projectId: string, target?: string): void;

  executorsOn(
    tasks: readonly NewTaskInput[],
    projectId: string,
    target?: string,
  ): void;

  onThisMachine(
    project: ProjectRecord | undefined,
    target?: string | null,
  ): void;
}
