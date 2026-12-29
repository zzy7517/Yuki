import { TaskProposals } from "./proposals";
import type { TasksDeps, TaskServices } from "./dependencies";
import { MutationDedup } from "../relay/devices";
import {
  executorOf,
  isExecutingRunStatus,
  type BoardTaskDetail,
  type TaskActor,
  type TaskWorkspaceMode,
} from "@yuki/client-contracts";
import { messageOf } from "@yuki/host-core/store";
import type { SwarmDeliveryPayload } from "../swarms";
import {
  isActiveSwarmTask,
  resolveTaskExecutionCwd,
} from "../swarms/task-policy";
import { TaskPlacement } from "./task-placement";
import { TaskDispatch } from "./dispatch-policy";
import { TaskRecords } from "./task-records";
import { TaskWorkspaces } from "./task-workspaces";
import { TaskExecution } from "./task-execution";
import { unknownTask } from "./task-args";
import { workable } from "./status";
import type { TaskRecord } from "./store";

export class TaskRuntime {
  readonly deps: TasksDeps;
  readonly #reopeningSwarmTasks = new Set<string>();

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
    this.#attachSwarms();
  }

  #attachSwarms(): void {
    const swarms = this.deps.swarms;
    if (swarms === undefined) {
      return;
    }
    const retireTask = async (
      taskId: string,
      reason: string,
    ): Promise<string[]> => {
      try {
        const archivedIds = await swarms.retireByTask(taskId, reason);
        for (const id of archivedIds) {
          this.deps.wire.pushNow(`conversations.${id}`);
        }
        return archivedIds;
      } catch (error) {
        this.deps.warn(
          `[tasks] failed to retire swarm for task ${taskId}: ${messageOf(error)}`,
        );
        return [];
      }
    };
    const stopTaskWorkers = async (taskId: string): Promise<string[]> => {
      try {
        return await swarms.stopAllByTask(taskId);
      } catch (error) {
        this.deps.warn(
          `[tasks] failed to stop swarm workers for task ${taskId}: ${messageOf(error)}`,
        );
        return [];
      }
    };
    const stopActiveWorkers = async (taskId: string): Promise<void> => {
      try {
        await swarms.stopWorkersByTask(taskId);
      } catch (error) {
        this.deps.warn(
          `[tasks] failed to stop active swarm workers for task ${taskId}: ${messageOf(error)}`,
        );
      }
    };
    this.records.board.attachSwarm({
      hasActiveWorkers: (taskId): boolean => swarms.hasActiveWorkers(taskId),
      markDone: (taskId, summary): void => {
        swarms.markDoneByTask(taskId, summary);
      },
      reopen: (taskId): boolean =>
        this.#reopeningSwarmTasks.has(taskId)
          ? true
          : swarms.reopenByTask(taskId),
      retire: retireTask,
      stopAll: stopTaskWorkers,
      ensureTaskSwarm: (task): void => {
        this.ensureTaskSwarmFor(task);
      },
      syncWorkspace: (taskId, cwd): void => {
        swarms.syncTaskWorkspace(taskId, cwd);
      },
    });
    this.execution.runner.attachSwarm({
      needsCoordinatorSkill: (taskId): boolean =>
        swarms.needsCoordinatorSkill(taskId),
      markCoordinatorSkillInjected: (taskId, injected): void => {
        swarms.markCoordinatorSkillInjected(taskId, injected);
      },
      markDone: (taskId, summary): void => {
        swarms.markDoneByTask(taskId, summary);
      },
      reopen: (taskId): boolean => swarms.reopenByTask(taskId),
      onLaneSettled: (conversationId): void => {
        swarms.onLaneSettled(conversationId);
      },
      stopAll: stopTaskWorkers,
      stopWorkers: stopActiveWorkers,
    });
    this.execution.schedule.attachFullStop(async (taskId): Promise<void> => {
      const task = this.records.tasks.get(taskId);
      if (task === undefined || task.executionMode !== "swarm") {
        return;
      }
      const initialRunningIds = new Set(
        this.records.runs
          .openOf(taskId)
          .filter(
            (run) =>
              run.agentId === null &&
              run.role !== "bug_review" &&
              run.status === "running",
          )
          .map((run) => run.id),
      );
      await stopTaskWorkers(taskId);
      // Clear any Coordinator run/input that raced worker shutdown during `stopAllByTask`
      // without blocking on an already-stopping running turn whose steer may still be in flight.
      const lateRuns = this.records.runs
        .openOf(taskId)
        .filter(
          (run) =>
            run.agentId === null &&
            run.role !== "bug_review" &&
            !initialRunningIds.has(run.id),
        );
      for (const run of lateRuns) {
        this.execution.runner.interrupt(taskId, run.id, { skipSwarm: true });
      }
      const queuedOrStarting = lateRuns.filter(
        (run) => run.status === "queued" || run.status === "starting",
      );
      if (queuedOrStarting.length > 0) {
        await Promise.all(
          queuedOrStarting.map(async (run) => {
            await this.execution.runner.settled(run.id);
          }),
        );
      }
      this.deps.engine.queue.clear({ taskId, agentId: null });
    });
  }

  /** Eagerly create/sync `SwarmState` for an active non-archived, non-finished Swarm task. */
  ensureTaskSwarmFor(task: TaskRecord): void {
    const swarms = this.deps.swarms;
    if (
      swarms === undefined ||
      !isActiveSwarmTask(task) ||
      this.records.board.isPlan(task.id) ||
      this.records.board.isBugReviewTask(task.id)
    ) {
      return;
    }
    const execChatId =
      this.records.chats.id(task.id) ??
      this.records.chats.ensure(task.id, "restore");
    if (execChatId === undefined || execChatId === "") {
      return;
    }
    const executorId = executorOf(task);
    const agent =
      executorId === null || executorId === ""
        ? undefined
        : this.deps.agents.get(executorId);
    if (agent === undefined || agent.systemRole !== null) {
      return;
    }
    const machineId = agent.machineId ?? this.deps.primary.id;
    let cwd = resolveTaskExecutionCwd(
      task,
      this.deps.primary.id,
      this.deps.dataDir,
    );
    if (cwd === null && task.projectId !== null && task.projectId !== "") {
      const firstDirId = task.workspaces[0]?.directoryId;
      const explicitDir =
        firstDirId === undefined
          ? undefined
          : this.deps.projects.directory(firstDirId);
      const project = this.deps.projects.get(task.projectId);
      const machineDir =
        project === undefined
          ? undefined
          : this.deps.projects.checkoutsOnMachine(project.id, machineId)[0]
              ?.directory;
      cwd =
        explicitDir?.path ??
        machineDir?.path ??
        project?.directories[0]?.path ??
        null;
    }
    const rawModel =
      task.modelOverride !== undefined && task.modelOverride !== ""
        ? task.modelOverride
        : agent.model;
    swarms.ensureTaskSwarm({
      taskId: task.id,
      title: task.title,
      executionConversationId: execChatId,
      projectId: task.projectId,
      cwd,
      agentId: agent.id,
      runtime: agent.runtime,
      model: rawModel ?? null,
      machineId,
    });
  }

  /** Ensure every active Swarm task on disk has a live `SwarmState` (called on host startup). */
  reconcileSwarms(): void {
    if (this.deps.swarms === undefined) {
      return;
    }
    for (const task of this.records.tasks.listActiveSwarmTasks()) {
      this.ensureTaskSwarmFor(task);
    }
  }

  /**
   * Single canonical authority for switching an eligible leaf task one-way into Swarm mode.
   * Called by both Wire `tasks.enableSwarm` and Global Leader MCP `enable_task_swarm`.
   */
  async enableTaskSwarm(
    taskId: string,
    _actor: TaskActor,
  ): Promise<BoardTaskDetail> {
    const { task, changed } = this.records.board.enableSwarm(taskId);
    const existingChatId = this.records.chats.id(task.id);
    const execChatId =
      existingChatId ?? this.records.chats.ensure(task.id, "restore");
    if (
      existingChatId === undefined &&
      execChatId !== undefined &&
      execChatId !== ""
    ) {
      this.deps.engine.publishConversation(execChatId);
    }
    const record = this.records.tasks.get(task.id);
    if (record !== undefined) {
      this.ensureTaskSwarmFor(record);
    }
    if (changed && execChatId !== undefined && execChatId !== "") {
      await this.deps.sessions.releaseConversationOnIdle(execChatId, {
        defer: this.hasExecutingExecutorRun(task.id),
      });
    }
    this.deps.wire.pushNow("tasks");
    this.deps.wire.pushNow(`tasks.${task.id}`);
    if (execChatId !== undefined && execChatId !== "") {
      this.deps.wire.pushNow(`conversations.${execChatId}`);
    }
    return this.records.board.detail(task.id) ?? task;
  }

  /** Stop open Coordinator runs and queued inputs without touching Swarm workers. */
  async stopCoordinatorOnly(taskId: string): Promise<void> {
    const record = this.records.tasks.find(taskId);
    if (record === undefined) {
      return;
    }
    const openRuns = this.records.runs
      .openOf(record.id)
      .filter((run) => run.agentId === null && run.role !== "bug_review");
    for (const run of openRuns) {
      this.execution.runner.interrupt(record.id, run.id, { skipSwarm: true });
    }
    if (openRuns.length > 0) {
      await Promise.all(
        openRuns.map(async (run) => {
          await this.execution.runner.settled(run.id);
        }),
      );
    }
    this.deps.engine.queue.clear({ taskId: record.id, agentId: null });
  }

  /**
   * Full Stop ("全停"): stop both Coordinator (open runs + queued inputs) and every active
   * Swarm worker (plus cancel all `swarm_wait`s) without killing workers.
   */
  async stopTaskAndSwarm(taskId: string): Promise<{
    task: BoardTaskDetail;
    stoppedWorkers: string[];
  }> {
    const record = this.records.tasks.find(taskId);
    if (record === undefined) {
      throw unknownTask(taskId);
    }
    await this.stopCoordinatorOnly(record.id);
    const stoppedWorkers =
      this.deps.swarms === undefined
        ? []
        : await this.deps.swarms.stopAllByTask(record.id);
    // Clear any Coordinator wake/input that raced worker shutdown during `stopAllByTask`.
    await this.stopCoordinatorOnly(record.id);
    const detail = this.records.board.detail(record.id);
    if (detail === undefined) {
      throw unknownTask(record.id);
    }
    return { task: detail, stoppedWorkers };
  }

  /** Whether an executor run (excluding reviewer and bug-review lanes) is open on `taskId`. */
  hasOpenExecutorRun(taskId: string): boolean {
    return this.records.runs
      .openOf(taskId)
      .some((run) => run.agentId === null && run.role !== "bug_review");
  }

  /** Whether an executor run (excluding reviewer and bug-review lanes) is actively starting/running on `taskId`. */
  hasExecutingExecutorRun(taskId: string): boolean {
    return this.records.runs
      .openOf(taskId)
      .some(
        (run) =>
          run.agentId === null &&
          run.role !== "bug_review" &&
          isExecutingRunStatus(run.status),
      );
  }

  /** Transition an active `in_review` Swarm task back to `in_progress` when direct `@worker` traffic reopens it. */
  handleSwarmReopened(taskId: string): void {
    if (this.#reopeningSwarmTasks.has(taskId)) {
      return;
    }
    const task = this.records.tasks.get(taskId);
    if (
      task === undefined ||
      !isActiveSwarmTask(task) ||
      task.status !== "in_review" ||
      this.records.board.isPlan(task.id) ||
      this.records.board.isBugReviewTask(task.id)
    ) {
      return;
    }
    this.#reopeningSwarmTasks.add(task.id);
    try {
      this.records.board.update(
        task.id,
        { status: "in_progress" },
        { kind: "system", agentId: null },
      );
    } finally {
      this.#reopeningSwarmTasks.delete(task.id);
    }
  }

  /** Whether `taskId` has a pending durable `ask_user` question waiting on the human. */
  waitingForQuestion(taskId: string): boolean {
    return this.execution.questions.waiting(taskId) !== null;
  }

  /**
   * Atomically deliver a Swarm board wake/nudge to a Task Swarm Coordinator (`scope === "task"`).
   * Writes the `swarm_delivery` system card, enqueues it in `conversation_input`, and commits
   * Swarm delivery cursors inside one SQLite transaction before pumping `TaskRunner`.
   */
  deliverSwarmCoordinatorMessage(
    taskId: string,
    conversationId: string,
    payload: SwarmDeliveryPayload,
    commitDelivery?: () => void,
  ): boolean {
    const task = this.records.tasks.get(taskId);
    if (
      task === undefined ||
      !isActiveSwarmTask(task) ||
      !workable(task.status) ||
      this.records.board.isPlan(task.id) ||
      this.records.board.isBugReviewTask(task.id)
    ) {
      return false;
    }
    const executorId = executorOf(task);
    if (executorId === null || executorId === "") {
      return false;
    }
    if (
      this.waitingForQuestion(task.id) ||
      this.hasOpenExecutorRun(task.id) ||
      this.deps.engine.isLaneBusy(conversationId, executorId)
    ) {
      return false;
    }
    this.deps.store.transaction(() => {
      const system = this.deps.engine.timeline.system(
        conversationId,
        payload.text,
        payload.data,
      );
      this.deps.engine.queue.leave(
        { taskId: task.id, agentId: null },
        { messageId: system.id },
      );
      commitDelivery?.();
    });
    this.execution.runner.pump();
    this.deps.wire.pushNow(`conversations.${conversationId}`);
    return true;
  }

  /**
   * Synchronize a Swarm `[done]` close (from Coordinator `swarm_post` or user `swarms.end`)
   * onto the owning task per ADR-0014.
   */
  async handleSwarmDone(event: {
    readonly taskId: string;
    readonly swarmId: string;
    readonly summary: string;
    readonly source: "coordinator" | "panel";
  }): Promise<void> {
    const task = this.records.tasks.get(event.taskId);
    if (
      task === undefined ||
      !isActiveSwarmTask(task) ||
      this.records.board.isPlan(task.id) ||
      this.records.board.isBugReviewTask(task.id)
    ) {
      return;
    }
    const summary = event.summary.trim() || "Swarm completed.";
    if (event.source === "coordinator") {
      const submitted = await this.execution.runner.submitFromSwarmDone(
        task.id,
        summary,
      );
      if (submitted) {
        return;
      }
      const fresh = this.records.tasks.get(task.id);
      if (
        fresh !== undefined &&
        (fresh.archivedAt === null || fresh.archivedAt === undefined) &&
        (fresh.status === "in_progress" || fresh.status === "todo")
      ) {
        const executorId = executorOf(fresh);
        const actor: TaskActor =
          executorId !== null && executorId !== ""
            ? { kind: "agent", agentId: executorId }
            : { kind: "system", agentId: null };
        this.deps.store.transaction(() => {
          this.records.board.recordMessage(fresh.id, actor, () =>
            this.records.chats.append(fresh.id, summary, actor, "record"),
          );
          this.records.board.update(fresh.id, { status: "in_review" }, actor);
        });
      }
      return;
    }
    // `source === "panel"` (`swarms.end` triggered by user from SwarmPanel Overview).
    if (task.status !== "in_progress" && task.status !== "todo") {
      return;
    }
    await this.stopCoordinatorOnly(task.id);
    const fresh = this.records.tasks.get(task.id);
    if (
      fresh === undefined ||
      (fresh.archivedAt !== null && fresh.archivedAt !== undefined) ||
      (fresh.status !== "in_progress" && fresh.status !== "todo")
    ) {
      return;
    }
    const userActor: TaskActor = { kind: "user", agentId: null };
    this.deps.store.transaction(() => {
      this.records.board.recordMessage(fresh.id, userActor, () =>
        this.records.chats.append(fresh.id, summary, userActor, "record"),
      );
      this.records.board.update(fresh.id, { status: "in_review" }, userActor);
    });
  }

  requireServices(): TaskServices {
    if (!this.services) {
      throw new Error("Tasks not registered");
    }
    return this.services;
  }
}
