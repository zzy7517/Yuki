import { TaskProposals } from "./proposals";
import type { TasksDeps, TaskServices } from "./dependencies";
import { MutationDedup } from "../relay/devices";
import type { TaskWorkspaceMode } from "@yuki/client-contracts";
import { TaskPlacement } from "./task-placement";
import { TaskDispatch } from "./dispatch-policy";
import { TaskRecords } from "./task-records";
import { TaskWorkspaces } from "./task-workspaces";
import { TaskExecution } from "./task-execution";

export class TaskRuntime {
  readonly deps: TasksDeps;

  /** Idempotent deduplication for mutating task RPCs (`clientMutationId`). */
  readonly dedup: MutationDedup;

  readonly offs: (() => void)[] = [];

  services: TaskServices | undefined;

  readonly placement;
  readonly dispatch;
  readonly records: TaskRecords;
  readonly proposals: TaskProposals;
  readonly workspaces: TaskWorkspaces;
  readonly execution: TaskExecution;

  readonly workspaceFor: (
    projectId: string,
    directoryIds: readonly string[],
  ) => Promise<TaskWorkspaceMode>;
  constructor(deps: TasksDeps, workspaceFor: TaskRuntime["workspaceFor"]) {
    this.deps = deps;
    this.workspaceFor = workspaceFor;
    this.dedup = new MutationDedup(
      deps.store,
      deps.now === undefined ? {} : { now: deps.now },
    );
    this.dedup.sweep();

    this.placement = new TaskPlacement(deps);
    this.dispatch = new TaskDispatch(deps);
    this.records = new TaskRecords(
      deps,
      this.placement,
      (taskId) => this.execution.questions.waiting(taskId) !== null,
    );
    // The setting is read at each proposal, not when a session opens: turning it on or off is in
    // effect for the next one, and no chat or run has to be opened again (`archiver.ts`).
    this.proposals = new TaskProposals({
      resolveReview: this.dispatch.resolveReview,
      board: this.records.board,
      drafts: deps.drafts,
      directly: (): boolean => this.dispatch.directly(),
      workspaceFor,
      machineForAgent: (agentId): string | undefined =>
        this.placement.machineForAgent(agentId),
    });
    this.workspaces = new TaskWorkspaces(
      deps,
      this.records,
      () => this.execution.runner,
    );
    this.execution = new TaskExecution(
      deps,
      this.records,
      this.workspaces,
      this.offs,
    );
  }

  requireServices(): TaskServices {
    if (!this.services) {
      throw new Error("Tasks not registered");
    }
    return this.services;
  }
}
