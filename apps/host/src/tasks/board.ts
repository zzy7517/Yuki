/*
 * Changed:
 * - What belongs to a conversation's task cards is left out with the cards (`cards.ts`): the draft
 *   an agent proposes is written and decided in `drafts.ts`, which this board's `make` is called
 *   from once the user confirms it (`madeBy`), and the refreshing of the cards in the same write as
 *   the change. A Worker that delegates via either proposal tool retains its own executor, while
 *   manual plans take their status from their subtasks.
 * - A comment may carry files (`attachments.ts`), which it claims in the same write that records
 *   it.
 * - The rows are written through this host's `Store`, and the news of a change waits until the
 *   write it was made in is in (`#announce`): nobody is told of a change that is rolled back.
 * - After a write, every task whose page reads the changed one is told of it, whether or not its
 *   own status moved (`#readersOf`). A parent's page that was open would otherwise grow stale as
 *   its subtasks moved, and so would the page of a task whose dependency was retitled. An
 *   announcement that changes nothing sends no frame.
 */
import {
  type TaskActor,
  type BoardTaskStatus,
  type AttachmentView,
  type TaskRefView,
  type TaskWaitView,
  type TaskDependencyView,
  type BoardTaskView,
  deriveTaskNextAction,
  MAX_TASK_PULL_REQUESTS,
  type TaskArchivedFilter,
  type BoardTaskDetail,
  type TaskActivityView,
  type TaskWorkspaceMode,
  type CommentDelivery,
  commentForExecutor,
  commentEntry,
  executorOf,
  statusEntry,
  type TaskActivityKind,
  type TaskBaseSyncView,
  type TaskExecutionMode,
  isTaskSwarmSwitchable,
  statusData,
  type TaskArtifactEntry,
  artifactData,
  type TaskBaseBranch,
} from "@yuki/client-contracts";
import type { TaskRecord, TaskInboxActivity } from "./store";
import {
  type GraphTask,
  TaskGraph,
  type GraphEdge,
  branchKnown,
  nameOf,
  requireTask,
  checkNewDependency,
} from "./graph";
import {
  finished,
  startingStatus,
  workable,
  checkedTaskStatus,
} from "./status";
import type { MessageRecord, TaskBoardDeps } from "./board-dependencies";
import {
  legacyBase,
  planAssignment,
  firstAssigneeMachine,
  projectPlacement,
  type TaskPlacement,
  type NewTaskInput,
  requireProbedPlacement,
  baseTaskNumber,
  type DependencyInput,
  taskTitle,
} from "./creation";
import { Refusal } from "@yuki/host-core/wire";
import { canonicalReviewUrl } from "@yuki/reposcan/workspace-ops";
import { viewOf as runViewOf } from "./runs";
import { isActiveSwarmTask } from "../swarms/task-policy";

/** What the system writes on a parent's status it found stale and made again (`reconcile`). */
const RECOMPUTED = "recomputed";

/** What the system writes on a status it gave a task whose dependency was cancelled (`blockOnCancelled`). */
const DEPENDENCY_CANCELLED = "dependency_cancelled";

const SYSTEM: TaskActor = { kind: "system", agentId: null };

/** A parent whose status moved in a write. */
interface Moved {
  id: string;
  status: BoardTaskStatus;
}

/**
 * What the board asks of the runs of its tasks (`runner.ts` is the one that answers; it is made
 * after the board, because it works through the board, so it is attached afterwards).
 */
export interface TaskRuns {
  /** A task that may run was made (or moved out of the backlog): queue its first run. */
  start: (taskId: string) => void;
  /** The task is done or cancelled: its runs stop. */
  stop: (taskId: string, why: string) => void;
  /**
   * The task is finished, archived or deleted: the worktrees it has, in any of its projects, can
   * go.
   */
  release: (task: {
    id: string;
    workspaces: readonly { directoryId: string; path: string | null }[];
  }) => void;
  /** Whether a run of the task is starting or going. */
  active: (taskId: string) => boolean;
  /**
   * The executor's runs that have not started are withdrawn: they end interrupted, with no words
   * of their own, since the board's entry next to them says why. A broken dependency pauses
   * starts and retains their input. A new plan gives up all queued execution.
   */
  withdraw: (taskId: string, reason: "dependency" | "plan") => void;
  /** Something that decides whether a queued run may start has changed: look at the queue again. */
  pump: () => void;
  receive: (
    taskId: string,
    message: MessageRecord,
    wake: boolean,
  ) => Promise<void>;
}

/**
 * Lifecycle hooks for Task Swarm mode (`swarms/service.ts` via `TaskRuntime`). Attached after
 * construction so `TaskBoard` stays decoupled from Swarm internals while enforcing ADR-0014 sync.
 */
export interface TaskSwarmHooks {
  hasActiveWorkers(taskId: string): boolean;
  markDone(taskId: string, summary: string): void;
  reopen(taskId: string): boolean;
  retire(taskId: string, reason: string): Promise<string[]>;
  stopAll(taskId: string): Promise<string[]>;
  ensureTaskSwarm(task: TaskRecord): void;
  syncWorkspace(taskId: string, cwd: string): void;
}

/** Something a viewer of the board may want to read again. */
interface BoardChange {
  taskId: string;
  kind: "created" | "changed" | "removed";
  /** Only the task receiving this new user message, never a related task. */
  executorComment?: boolean;
}

/** The fields of a task as a caller sends them; anything that came off the wire is a `string`. */
export interface FieldsInput {
  expectedCancelledIds?: readonly string[];
  initialAttachments?: boolean | undefined;
  title?: string | undefined;
  description?: string | undefined;
  /** Files the description carries; only read when `description` is set. */
  attachments?: readonly string[] | undefined;
  status?: string | undefined;
  pinned?: boolean | undefined;
}

/** The same fields once they have been checked. */
interface Fields {
  title?: string;
  description?: string;
  descriptionAttachments?: AttachmentView[];
  status?: BoardTaskStatus;
  pinned?: boolean;
}

/** A task as the graph needs it. */
const graphTaskOf = (task: TaskRecord): GraphTask => ({
  id: task.id,
  number: task.number,
  title: task.title,
  status: task.status,
  projectId: task.projectId,
  workspaceMode: task.workspaceMode,
  parentId: task.parentId,
  runsWithChildren: task.runsWithChildren,
  branch: task.worktreeBranch,
  workspaces: task.workspaces.map((one) => ({
    directoryId: one.directoryId,
    branch: one.branch,
  })),
});

/** Another task, as one names it. */
const refOf = (task: GraphTask): TaskRefView => ({
  taskId: task.id,
  number: task.number,
  title: task.title,
  status: task.status,
});

/** What the task's work still waits for, its parents' edges included. */
const waitingOnOf = (graph: TaskGraph, id: string): TaskWaitView[] =>
  graph.heldBy(id).flatMap((edge) => {
    const state = graph.stateOf(edge);
    if (state === "resolved") {
      return [];
    }
    const owner = graph.task(edge.taskId)!;
    return [
      {
        ...refOf(graph.task(edge.dependsOnId)!),
        state,
        via: edge.inherited ? owner.number : null,
      },
    ];
  });

/** Its subtasks, counted without the cancelled ones; null for a task that has none. */
const subtasksOf = (
  graph: TaskGraph,
  id: string,
): { total: number; done: number } | null => {
  const children = graph.childrenOf(id);
  if (children.length === 0) {
    return null;
  }
  const live = children.filter((child) => child.status !== "cancelled");
  return {
    total: live.length,
    done: live.filter((child) => child.status === "done").length,
  };
};

/** One end of an edge, as the task at the other end reads it. */
const endOf = (
  graph: TaskGraph,
  edge: GraphEdge,
  other: string,
): TaskDependencyView => {
  const task = graph.task(other)!;
  return {
    taskId: task.id,
    number: task.number,
    title: task.title,
    status: task.status,
    requireDone: edge.requireDone,
    state: graph.stateOf(edge),
  };
};

/** What the task waits for, each edge with where it stands. */
const dependsOnOf = (graph: TaskGraph, id: string): TaskDependencyView[] =>
  graph.dependenciesOf(id).map((edge) => endOf(graph, edge, edge.dependsOnId));

/** Number of non-finished downstream tasks currently waiting on `id`. */
const downstreamBlockCountOf = (graph: TaskGraph, id: string): number => {
  let count = 0;
  for (const edge of graph.dependentsOf(id)) {
    const dependent = graph.task(edge.taskId);
    if (!dependent || finished(dependent.status)) {
      continue;
    }
    if (graph.stateOf(edge) !== "resolved") {
      count += 1;
    }
  }
  return count;
};

/** A task as the board lists it: without what only its own page shows. */
const viewOf = (
  task: TaskRecord,
  graph: TaskGraph,
  hasOpenQuestion?: (taskId: string) => boolean,
  bugReviewTargetId?: string,
): BoardTaskView => {
  const waitingOn = waitingOnOf(graph, task.id);
  const downstreamBlockCount = downstreamBlockCountOf(graph, task.id);
  const nextAction = deriveTaskNextAction({
    status: task.status,
    runStatus: task.runStatus,
    hasQuestion: hasOpenQuestion?.(task.id) ?? false,
    waitingOnCount: waitingOn.length,
  });
  return {
    id: task.id,
    number: task.number,
    title: task.title,
    status: task.status,
    ...(bugReviewTargetId === undefined ? {} : { bugReviewTargetId }),
    createdBy: task.createdBy,
    assigneeAgentId: task.assigneeAgentId,
    ...(task.dispatch ? { dispatch: task.dispatch } : {}),
    ...(task.modelOverride !== undefined && task.modelOverride !== ""
      ? { modelOverride: task.modelOverride }
      : {}),
    conversationId: task.conversationId,
    originConversationId: task.originConversationId,
    ...(task.originTaskId !== undefined && task.originTaskId !== ""
      ? { originTaskId: task.originTaskId }
      : {}),
    // Said here too (Yuki's own), so a page can pick a project's tasks out of the list without
    // opening each one.
    projectId: task.projectId,
    ...(task.machineId !== undefined &&
    task.machineId !== null &&
    task.machineId !== ""
      ? { machineId: task.machineId }
      : {}),
    // A task belongs to one project, counted once there, however many of its directories the task
    // works in. `directoryIds` is where it works; `projectIds` is kept for a client older than it.
    ...(task.projectId === null ? {} : { projectIds: [task.projectId] }),
    ...(task.workspaces.length === 0
      ? {}
      : { directoryIds: task.workspaces.map((one) => one.directoryId) }),
    workspaceMode: task.workspaceMode,
    ...(task.executionMode === "swarm"
      ? { executionMode: task.executionMode }
      : {}),
    ...(task.runId !== undefined ? { runId: task.runId } : {}),
    runStatus: task.runStatus,
    ...(task.runStartedAt !== undefined
      ? { runStartedAt: task.runStartedAt }
      : {}),
    ...(task.runFinishedAt !== undefined
      ? { runFinishedAt: task.runFinishedAt }
      : {}),
    // Why its run waits, for a card to say ("waits for a machine to come up"); null when none does.
    queueReason: task.queueReason ?? null,
    dependsOn: dependsOnOf(graph, task.id),
    waitingOn,
    parentId: task.parentId,
    ...(task.runsWithChildren === true ? { runsWithChildren: true } : {}),
    subtasks: subtasksOf(graph, task.id),
    comments: task.comments,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    ...(task.completedAt !== undefined
      ? { completedAt: task.completedAt }
      : {}),
    pinned: task.pinned === true,
    downstreamBlockCount,
    nextAction,
    ...(task.lastActivityAt !== undefined
      ? { lastActivityAt: task.lastActivityAt }
      : {}),
    archivedAt: task.archivedAt ?? null,
    archivedBy: task.archivedBy ?? null,
  };
};

const DAY = 24 * 60 * 60 * 1000;

/**
 * The task board: what can be done to tasks, whoever asks.
 *
 * What an operation owes does not depend on who asks: the fields are checked, the change and the
 * activity it leaves are one write, and then the people looking are told, the board itself and
 * every task that reads the changed one again. That is all this class is; the rows are `store.ts`,
 * and what the graph of dependencies means is `graph.ts`, which the board asks and never
 * second-guesses.
 */
export class TaskBoard {
  readonly #deps: TaskBoardDeps;
  readonly #listeners = new Set<(change: BoardChange) => void>();
  #runs: TaskRuns | undefined;
  #swarm: TaskSwarmHooks | undefined;
  /** Settling the graph changes statuses, which asks for settling again: once is enough. */
  #settling = false;
  constructor(deps: TaskBoardDeps) {
    this.#deps = deps;
  }

  /** The runner that answers for the runs of tasks; until it is attached, tasks do not run. */
  attach(runs: TaskRuns): void {
    this.#runs = runs;
  }

  /** Attach Task Swarm lifecycle synchronization hooks (ADR-0014). */
  attachSwarm(hooks: TaskSwarmHooks): void {
    this.#swarm = hooks;
  }

  /** Be told of every change to the board, once the write that made it is in, until the returned function is called. */
  onChange(listener: (change: BoardChange) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /* ---------------------------------------------------------------- reads */

  /**
   * The board's tasks, the one touched last first: without the archived ones, unless `archived`
   * asks for them (`only`: those alone, the one archived last first). The graph every view is
   * read against is always the whole board, so a parent's progress and a dependency count an
   * archived task like any other.
   */
  list(
    options: {
      archived?: TaskArchivedFilter | undefined;
      /** Include the time spent in review and later for the client timeline. */
      timing?: boolean;
      /** False to leave the usage briefs out, for a reader that does not show them. */
      usage?: boolean | undefined;
    } = {},
  ): BoardTaskView[] {
    const tasks = this.#deps.tasks.list();
    const graph = this.#graphOf(tasks);
    const archived = (task: TaskRecord): boolean =>
      task.archivedAt !== null && task.archivedAt !== undefined;
    const chosen =
      options.archived === "include"
        ? tasks
        : options.archived === "only"
          ? tasks
              .filter(archived)
              .sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0))
          : tasks.filter((task) => !archived(task));
    const waits =
      options.timing === true
        ? this.#deps.tasks.waitPeriods(chosen.map((task) => task.id))
        : undefined;
    const reviewParents = this.#deps.reviews?.reviewTaskParents();
    return chosen.map((task) => {
      const view = viewOf(
        task,
        graph,
        this.#deps.hasOpenQuestion,
        reviewParents?.get(task.id),
      );
      const periods = waits?.get(task.id);
      if (periods) {
        view.waitPeriods = periods;
      }
      if (this.#deps.usageBrief !== undefined && options.usage !== false) {
        const own = this.#deps.usageBrief(task.id, false);
        const withSub = this.#deps.usageBrief(task.id, true);
        if (own !== null) {
          view.usage = own;
        }
        if (withSub !== null) {
          view.usageWithSubtasks = withSub;
        }
      }
      return view;
    });
  }

  /** Whether `taskId` is a system-managed Bug Review subtask. */
  isBugReviewTask(taskId: string): boolean {
    return this.#deps.reviews?.parentOf(taskId) !== undefined;
  }

  /** Synchronize a Bug Review subtask's status with the host review phase. */
  syncBugReviewSubtask(parentTaskId: string, status: BoardTaskStatus): void {
    const reviewTaskId = this.#deps.reviews?.reviewTaskOf(parentTaskId);
    if (reviewTaskId === undefined) {
      return;
    }
    const reviewTask = this.#deps.tasks.get(reviewTaskId);
    if (
      reviewTask === undefined ||
      (reviewTask.archivedAt !== null && reviewTask.archivedAt !== undefined) ||
      reviewTask.status === status
    ) {
      return;
    }
    this.#commit(reviewTaskId, "changed", () => {
      this.#deps.tasks.update(reviewTaskId, { status }, SYSTEM);
    });
  }

  /** The graph as it is now, to ask (`graph.ts`). */
  graph(): TaskGraph {
    return this.#graphOf(this.#deps.tasks.list());
  }

  /**
   * Where a task's worktree starts in one of its projects: the base it was given, or else what its
   * one dependency makes it (`TaskGraph.derivedBase`), worked out now and not when the task was
   * made. `why` says, for a run's error, where a derived base came from. `projectId` left out is
   * the task's first project; the base a task was given is that one's alone, since a branch names
   * something in one repository.
   */
  baseFor(
    task: TaskRecord,
    directoryId: string | null = task.workspaces[0]?.directoryId ?? null,
  ): { base: string | null; why?: string; baseTaskNumber?: number } {
    if (
      directoryId !== null &&
      directoryId === task.workspaces[0]?.directoryId
    ) {
      if (task.baseTaskNumber !== undefined) {
        return { base: task.baseBranch, baseTaskNumber: task.baseTaskNumber };
      }
      if (task.baseBranch !== null) {
        return legacyBase(task.baseBranch, (number) => {
          const upstream = this.find(`#${number}`);
          return upstream && branchKnown(graphTaskOf(upstream), directoryId);
        });
      }
    }
    const derived = this.graph().derivedBase(task.id, directoryId);
    if (derived.kind !== "branch") {
      return { base: null };
    }
    return {
      base: derived.branch,
      baseTaskNumber: derived.task.number,
      why: `it starts at ${derived.branch}, the branch of ${nameOf(derived.task)}, the one task it depends on, which is not done`,
    };
  }

  /** A plan has no executor of its own. A Worker can delegate and keep executing. */
  isPlan(id: string): boolean {
    return this.graph().derivesStatus(id);
  }

  /** By id or number. */
  find(idOrNumber: string): TaskRecord | undefined {
    return this.#deps.tasks.find(idOrNumber);
  }

  /** By id. */
  detail(id: string): BoardTaskDetail | undefined {
    const task = this.#deps.tasks.get(id);
    return task === undefined ? undefined : this.#detailOf(task);
  }

  activity(id: string): TaskActivityView[] {
    return this.#deps.tasks.activity(id);
  }

  runStarts(id: string): Record<string, number> {
    return this.#deps.tasks.runStarts(id);
  }

  inboxActivities(id: string): TaskInboxActivity[] {
    return this.#deps.tasks.inboxActivities(id);
  }

  /** The workspace a task's new subtasks get: its own (`make` with this parent). */
  workspaceOf(task: string): TaskWorkspaceMode {
    return this.#named(task).workspaceMode;
  }

  /* ---------------------------------------------------------------- changes */

  /**
   * The directories a task of a call works in, the first first, and the project it belongs to: the
   * project the call names explicitly, with the directories it picked out of that project's (its
   * primary one alone when it names none, as a task made from a project's page, a draft a chat
   * dispatches to another project, or a cross-project subtask); else its parent's, for a subtask
   * without an explicit project works where its parent does; else the conversation's, all of them
   * or the ones the call picked out of those. Asked by the caller to check the executors and the
   * machines before anything is written, and by `make`, so the rule is written once.
   */
  whereTheyWork(input: {
    parent?: string | undefined;
    conversationId?: string | undefined;
    /** Explicit project to work in (a project-page task, a cross-project dispatch, or a cross-project subtask). */
    projectId?: string | undefined;
    /**
     * Some of the directories to work in, out of the ones the project above has; read when
     * `projectId` is given or there is no parent.
     */
    directoryIds?: readonly string[] | undefined;
    /** Target execution machine for cross-machine Git projects. */
    machineId?: string | undefined;
    /** Repositories of a Git project to work in, in order. */
    repoIds?: readonly string[] | undefined;
  }): TaskPlacement {
    const parent =
      input.parent === undefined || input.parent.trim() === ""
        ? undefined
        : this.#named(input.parent);
    if (parent !== undefined && this.isBugReviewTask(parent.id)) {
      throw new Error("Cannot add subtasks to a Bug Review subtask.");
    }
    if (parent !== undefined && parent.executionMode === "swarm") {
      throw new Refusal(
        "swarm_no_subtasks",
        "Swarm tasks manage parallel work via Swarm workers and cannot have subtasks.",
      );
    }
    if (input.projectId !== undefined) {
      return projectPlacement(
        this.#deps.projects.require(input.projectId),
        input,
        this.#deps.projects,
      );
    }
    if (
      parent !== undefined &&
      parent.projectId !== null &&
      parent.workspaces.length > 0
    ) {
      return {
        projectId: parent.projectId,
        directoryIds: parent.workspaces.map((one) => one.directoryId),
        ...(parent.machineId !== undefined &&
        parent.machineId !== null &&
        parent.machineId !== ""
          ? { machineId: parent.machineId }
          : {}),
      };
    }
    const conversationId =
      this.#conversation(input.conversationId) ??
      parent?.conversationId ??
      parent?.originConversationId ??
      undefined;
    const conversation =
      conversationId === undefined
        ? undefined
        : this.#deps.conversations.get(conversationId);
    if (conversation !== undefined) {
      const convProject = this.#deps.projects.get(conversation.projectId);
      if (convProject?.mode === "git") {
        return projectPlacement(convProject, input, this.#deps.projects);
      }
      const bound = conversation.directoryIds;
      const asked = [...new Set(input.directoryIds ?? [])];
      const machineId = convProject?.machineId ?? undefined;
      if (asked.length === 0) {
        return {
          projectId: conversation.projectId,
          directoryIds: [...bound],
          ...(machineId !== undefined && machineId !== "" ? { machineId } : {}),
        };
      }
      for (const id of asked) {
        if (!bound.includes(id))
          throw new Refusal(
            "directory_not_in_conversation",
            `this chat does not work in ${id}: a task works in the directories of its chat.`,
            { conversationId: conversation.id, directoryId: id },
          );
      }
      return {
        projectId: conversation.projectId,
        directoryIds: asked,
        ...(machineId !== undefined && machineId !== "" ? { machineId } : {}),
      };
    }
    throw new Error(
      "a task needs a project to work in: give it a parent, or a conversation in a project",
    );
  }

  /**
   * The user makes tasks from the page: one, or several at once (a piece of work split into
   * subtasks). Pressing "Create" in the form is the user's confirmation, so nothing else may come
   * this way.
   *
   * Every task has an executor (an agent that exists). It works in its parent's project, else the
   * conversation's, else the project the call names (`projectId`: a task made from a project's
   * page, which the caller checked to be there); it is discussed in the conversation given, else
   * its parent's. A task of the batch waits for the tasks it names (`dependsOn`) and for the
   * earlier tasks of the batch it points at (`after`, their indexes); it is under the task named
   * `parent`, or under an earlier task of the batch (`under`). The graph checks every edge and
   * parent as it is written, and the whole batch is one write: a refused edge leaves nothing
   * behind.
   */
  make(
    input: {
      tasks: readonly NewTaskInput[];
      /** Placement whose workspace mode the host has already probed. */
      probed?: TaskPlacement;
      /** The task the batch goes under (`#N` or id). */
      parent?: string | undefined;
      conversationId?: string | undefined;
      /** The project they work in when there is no parent and no conversation. */
      projectId?: string | undefined;
      /** Some of the conversation's (or the project's) directories to work in; absent is all of them. */
      directoryIds?: readonly string[] | undefined;
      /** Explicit target machine for a Git project. */
      machineId?: string | undefined;
      /** Repositories of a Git project to work in. */
      repoIds?: readonly string[] | undefined;
      /** Start once what they wait for is there, or keep them in the backlog. */
      status?: string | undefined;
      /** Where they work; absent is the parent's, else what `workspaceFor` chose for the conversation or the project. */
      workspace?: TaskWorkspaceMode | undefined;
      /**
       * The agent whose draft this is, when the batch is an agent's proposal the user confirmed
       * (`drafts.ts`, `tasks.confirmDraft`): the tasks are made as that agent's, so the board says
       * who asked for the work and its executor defaults to that agent. The actor is
       * still the user: an agent cannot make tasks behind their back.
       */
      madeBy?: string | undefined;
      /** The execution chat delegated work. Never set from user-supplied edits. */
      delegated?: boolean | undefined;
      /** Automated delegation chain depth when created directly by an agent proposal. */
      chainDepth?: number | undefined;
    },
    actor: TaskActor,
  ): BoardTaskDetail[] {
    if (actor.kind !== "user") {
      throw new Error(
        "only the user makes tasks this way; an agent drafts one for the user to confirm",
      );
    }
    if (input.tasks.length === 0) {
      throw new Error("nothing to make");
    }
    const status = startingStatus(input.status, "board");
    const parent =
      input.parent === undefined || input.parent.trim() === ""
        ? undefined
        : this.#named(input.parent);
    if (parent !== undefined && this.isBugReviewTask(parent.id)) {
      throw new Error("Cannot add subtasks to a Bug Review subtask.");
    }
    if (parent !== undefined && parent.executionMode === "swarm") {
      throw new Refusal(
        "swarm_no_subtasks",
        "Swarm tasks manage parallel work via Swarm workers and cannot have subtasks.",
      );
    }
    const conversationId =
      this.#conversation(input.conversationId) ??
      parent?.conversationId ??
      parent?.originConversationId ??
      undefined;
    const targetMachine = firstAssigneeMachine(input.tasks, this.#deps);
    const placement = this.whereTheyWork({
      parent: input.parent,
      conversationId: input.conversationId,
      projectId: input.projectId,
      directoryIds: input.directoryIds,
      machineId: input.machineId ?? targetMachine,
      repoIds: input.repoIds,
    });
    const { projectId, directoryIds, machineId } = placement;
    if (input.probed) {
      requireProbedPlacement(input.probed, placement);
      const project = this.#deps.projects.require(projectId);
      if (project.archived || project.kind !== "project") {
        throw new Refusal("project_required", "Choose an active code project.");
      }
    }
    const workspace = input.workspace ?? parent?.workspaceMode ?? "local";
    // Everything named is checked before anything is written.
    const planned = input.tasks.map((entry, index) => {
      const { title, description } = this.#fieldsOf(entry);
      if (title === undefined) {
        throw new Error(`task ${index + 1} needs a title`);
      }
      const { assigneeAgent, modelOverride } = planAssignment(
        entry,
        index,
        placement,
        workspace,
        this.#deps,
      );
      for (const at of [
        ...(entry.after ?? []),
        ...(entry.under === undefined ? [] : [entry.under]),
      ]) {
        if (!Number.isInteger(at) || at < 0 || at >= index)
          throw new Error(
            `task ${index + 1} can only point at a task before it in the batch, not ${at + 1}`,
          );
      }
      if (
        entry.under !== undefined &&
        input.tasks[entry.under]?.executionMode === "swarm"
      ) {
        throw new Refusal(
          "swarm_no_subtasks",
          "Swarm tasks manage parallel work via Swarm workers and cannot have subtasks.",
        );
      }
      const executionMode: TaskExecutionMode | undefined =
        entry.executionMode === "swarm" ? "swarm" : undefined;
      return {
        title,
        description,
        branchSlug: entry.branchSlug,
        assigneeAgent,
        review: entry.review,
        modelOverride,
        dispatch: entry.dispatch,
        ...(executionMode === undefined ? {} : { executionMode }),
        dependsOn: this.#dependenciesOf(entry.dependsOn),
        after: [...new Set(entry.after ?? [])],
        under: entry.under,
        base:
          entry.base === undefined
            ? undefined
            : this.#baseOf(entry.base, projectId),
      };
    });
    const parents = new Set<number>(
      planned.flatMap((entry) =>
        entry.under === undefined ? [] : [entry.under],
      ),
    );
    const { made, reviewTasks } = this.#deps.store.transaction(() => {
      // Persist this with the children. A delayed draft must never turn an existing plan into a run.
      if (
        parent &&
        input.delegated === true &&
        parent.runsWithChildren !== true &&
        !this.isPlan(parent.id)
      ) {
        this.#deps.tasks.retainExecutor(parent.id);
      }
      const rows = planned.map((entry) =>
        this.#deps.tasks.create({
          title: entry.title,
          branchSlug: entry.branchSlug,
          description: entry.description,
          status,
          assigneeAgent: entry.assigneeAgent,
          modelOverride: entry.modelOverride,
          dispatch: entry.dispatch,
          ...(input.madeBy === undefined
            ? {}
            : { createdByAgent: input.madeBy }),
          conversationId,
          projectId,
          machineId: machineId ?? null,
          directoryIds,
          workspaceMode: workspace,
          ...(entry.executionMode === "swarm"
            ? { executionMode: entry.executionMode }
            : {}),
          baseBranch: entry.base,
          ...(input.chainDepth !== undefined && input.chainDepth > 0
            ? { origin: { chainDepth: input.chainDepth } }
            : {}),
        }),
      );
      if (machineId !== undefined) {
        this.#deps.projects.touchMachineUsed(projectId, machineId);
      }
      const createdReviews: TaskRecord[] = [];
      for (const [index, entry] of planned.entries()) {
        const parentRow = rows[index];
        if (parentRow === undefined) {
          throw new RangeError("Missing task in batch");
        }
        const id = parentRow.id;
        const above =
          entry.under === undefined ? parent?.id : rows[entry.under]?.id;
        if (entry.review) {
          if (parents.has(index)) {
            throw new Error("Choose an executable task for Bug Review");
          }
          if (this.#deps.reviews) {
            this.#deps.tasks.retainExecutor(id);
            const reviewRow = this.#deps.tasks.create({
              title: `Bug Review #${parentRow.number}`,
              description: `Read-only Bug Review for #${parentRow.number} ${parentRow.title}.`,
              status: "todo",
              assigneeAgent: entry.review.agentId,
              ...(input.madeBy === undefined
                ? {}
                : { createdByAgent: input.madeBy }),
              conversationId,
              projectId,
              machineId: machineId ?? null,
              directoryIds,
              workspaceMode: workspace,
            });
            this.#setParent(reviewRow.id, id, SYSTEM);
            this.#deps.reviews.create(id, entry.review, reviewRow.id);
            createdReviews.push(reviewRow);
          }
        }
        if (above !== undefined) {
          this.#setParent(id, above, actor);
        }
      }
      planned.forEach((entry, index) => {
        const id = rows[index]!.id;
        for (const edge of entry.dependsOn) {
          this.#addEdge(id, edge.taskId, edge.requireDone, actor);
        }
        for (const at of entry.after) {
          this.#addEdge(id, rows[at]!.id, false, actor);
        }
      });
      // A task of the batch with subtasks of its own takes their status, in this same write, and
      // so does the parent the batch went under.
      for (const index of parents) {
        const row = rows[index];
        if (!row) {
          throw new RangeError("Missing parent in task batch");
        }
        this.#deriveIn(row.id);
      }
      if (parent !== undefined) {
        this.#deriveIn(parent.id);
      }
      return { made: rows, reviewTasks: createdReviews };
    });
    this.#deps.store.afterCommit(() => {
      // The new tasks first, so each has its page before anything is said of it; then every task
      // whose page reads one of them: the parent they went under, above all.
      const announced = [...made, ...reviewTasks];
      for (const task of announced) {
        this.#announce(task.id, "created");
      }
      for (const task of announced) {
        this.#tellReadersOf(task.id);
      }
      if (parent !== undefined) {
        this.#adopted(parent.id);
      }
      // Only regular leaves start here. The Bug Review gate schedules its own subtasks.
      for (const [index, task] of made.entries()) {
        if (!parents.has(index) && workable(task.status)) {
          this.#runs?.start(task.id);
        }
      }
      this.#graphChanged();
    });
    return made.map((task) => this.#detailOf(this.#existing(task.id)));
  }

  /**
   * Change a task's fields. A plan derives its status from its subtasks, so its own cannot be set:
   * only cancelled, with all of them. What a change means for the task's runs (a task that became
   * workable starts; one that is done or cancelled stops) is the runner's, once tasks run.
   */
  update(id: string, input: FieldsInput, actor: TaskActor): BoardTaskDetail {
    const before = this.#existing(id);
    // The form had to create the task before uploading. Another client may have
    // already edited or moved it while the file chunks were in flight.
    if (
      input.initialAttachments === true &&
      (before.status !== "backlog" ||
        before.description !== input.description ||
        before.descriptionAttachments.length !== 0)
    ) {
      throw new Refusal(
        "version_conflict",
        "Task changed during attachment upload",
      );
    }
    const fields = this.#fieldsOf(input);
    if (fields.status === "later" && actor.kind !== "user") {
      throw new Error("Only the user can move a task to later.");
    }
    const reviewParentId = this.#deps.reviews?.parentOf(id);
    if (
      reviewParentId !== undefined &&
      fields.status !== undefined &&
      fields.status !== before.status &&
      actor.kind !== "system"
    ) {
      const parentReview = this.#deps.reviews?.row(reviewParentId);
      const allowDone =
        fields.status === "done" &&
        (parentReview?.phase === "escalated" ||
          parentReview?.phase === "passed");
      if (fields.status !== "cancelled" && !allowDone) {
        throw new Error(
          "Bug Review subtask status is managed automatically; cancel it to skip.",
        );
      }
    }
    const graph = this.graph();
    const parent =
      fields.status !== undefined &&
      fields.status !== before.status &&
      graph.hasChildren(id);
    if (
      parent &&
      graph.derivesStatus(id) &&
      fields.status !== "cancelled" &&
      before.status !== "cancelled"
    ) {
      throw new Error(
        `#${before.number} takes its status from its subtasks (${graph
          .childrenOf(id)
          .map((child) => `#${child.number}`)
          .join(", ")}); change theirs instead, or cancel it with all of them`,
      );
    }
    // Cancelling a parent cancels the work under it that is not finished: it is the user saying the
    // whole of it is off.
    const cancelled =
      parent && fields.status === "cancelled"
        ? graph.descendantsOf(id).filter((t) => !finished(t.status))
        : [];
    // A new descendant may have been delegated while the confirmation was open.
    if (
      fields.status === "cancelled" &&
      input.expectedCancelledIds !== undefined
    ) {
      const expected = new Set(input.expectedCancelledIds);
      if (
        cancelled.length !== expected.size ||
        cancelled.some((child) => !expected.has(child.id))
      ) {
        throw new Refusal(
          "task_subtasks_changed",
          "The subtasks changed. Check them before cancelling again.",
          { taskId: id },
        );
      }
    }
    const deriveParents =
      fields.status === "later" && before.status !== "later"
        ? []
        : [before.parentId];
    const reviewOnDone =
      fields.status === "done" && before.status !== "done"
        ? this.#reviewOnDone(id)
        : undefined;
    // Its parent takes its status again in the same write: a parent's status is a copy of what
    // its subtasks make, and a copy written apart from them is one a crash in between leaves stale.
    // Parking a subtask in `later` never changes its parent's status.
    this.#commit(
      id,
      "changed",
      () => {
        for (const below of cancelled) {
          this.#deps.tasks.update(below.id, { status: "cancelled" }, actor);
        }
        if (fields.status === "cancelled" && before.status !== "cancelled") {
          this.#deps.reviews?.stop(id, "cancel");
        }
        if (reviewParentId !== undefined && fields.status === "cancelled") {
          const parentReview = this.#deps.reviews?.row(reviewParentId);
          this.#deps.reviews?.stop(
            reviewParentId,
            parentReview?.phase === "reviewing" ? "skip" : "cancel",
          );
        }
        if (reviewOnDone !== undefined) {
          if (reviewOnDone.status === "cancelled") {
            this.#deps.reviews?.stop(id, "cancel");
          }
          const child = this.#deps.tasks.get(reviewOnDone.id);
          if (
            child !== undefined &&
            (child.archivedAt === null || child.archivedAt === undefined) &&
            !finished(child.status)
          ) {
            this.#deps.tasks.update(
              reviewOnDone.id,
              { status: reviewOnDone.status },
              SYSTEM,
            );
          }
        }
        // Description files are claimed (or kept) in this write, as a comment's are.
        if (
          fields.description !== undefined &&
          input.attachments !== undefined
        ) {
          fields.descriptionAttachments = this.#deps.attachments.keep(
            { kind: "task", id },
            input.attachments,
            before.descriptionAttachments.map((file) => file.id),
          );
        }
        const updated = this.#deps.tasks.update(id, fields, actor);
        if (
          updated &&
          (fields.description !== undefined || fields.title !== undefined)
        ) {
          this.#deps.chats.updateRequest(updated);
        }
      },
      deriveParents,
    );
    this.#deps.store.afterCommit(() => {
      if (reviewParentId !== undefined && fields.status === "cancelled") {
        this.#tellOf(reviewParentId, "changed");
      }
      if (reviewOnDone !== undefined) {
        this.#tellOf(reviewOnDone.id, "changed");
        if (reviewOnDone.status === "cancelled") {
          this.#runs?.stop(
            reviewOnDone.id,
            `The task is done: #${before.number}.`,
          );
        }
      }
      // A step cancelled with its parent is a change of its own: what waits for it reads it again,
      // and its runs stop.
      for (const below of cancelled) {
        this.#tellOf(below.id, "changed");
        this.#runs?.stop(
          below.id,
          `The task is cancelled with #${before.number}.`,
        );
        if (this.#deps.tasks.get(below.id)?.executionMode === "swarm") {
          void this.#swarm?.retire(below.id, "Task was cancelled.");
        }
      }
      const after = this.#existing(id);
      if (after.status !== before.status) {
        // Done or cancelled work is not worked on any more. Out of the backlog, a task that never
        // ran starts; one that has run already is rerun by hand.
        if (finished(after.status)) {
          this.#runs?.stop(id, `The task is ${after.status}.`);
          this.#runs?.release(after);
          if (after.executionMode === "swarm") {
            if (after.status === "cancelled") {
              void this.#swarm?.retire(after.id, "Task was cancelled.");
            } else {
              this.#swarm?.markDone(after.id, "Task marked done.");
              void this.#swarm?.stopAll(after.id);
            }
          }
          if (after.status === "done") {
            this.#deps.onCompleted?.(after);
          }
        } else {
          if (
            isActiveSwarmTask(after) &&
            (before.status === "in_review" ||
              finished(before.status) ||
              (workable(after.status) && !workable(before.status))) &&
            this.#swarm !== undefined &&
            !this.#swarm.reopen(after.id)
          ) {
            this.#swarm.ensureTaskSwarm(after);
          }
          if (
            workable(after.status) &&
            !workable(before.status) &&
            this.#deps.runs.ofTask(id).length === 0 &&
            !graph.derivesStatus(id) &&
            !this.isBugReviewTask(id)
          ) {
            this.#runs?.start(id);
          }
        }
        // What waits for this task reads it again (above), and may start, block or unblock.
        this.#graphChanged();
      }
    });
    return this.#detailOf(this.#existing(id));
  }

  #reviewOnDone(
    parentId: string,
  ): { id: string; status: "done" | "cancelled" } | undefined {
    const review = this.#deps.reviews?.row(parentId);
    if (review === undefined || review.review_task_id === null) {
      return undefined;
    }
    if (review.phase === "escalated") {
      return { id: review.review_task_id, status: "done" };
    }
    if (
      review.phase === "idle" ||
      review.phase === "reviewing" ||
      review.phase === "waiting_fix"
    ) {
      return { id: review.review_task_id, status: "cancelled" };
    }
    return undefined;
  }

  /**
   * Switch an eligible non-archived, non-finished leaf task one-way into Swarm mode (ADR-0014).
   * Never alters `task.status`; idempotent when already in Swarm mode and still active.
   */
  enableSwarm(idOrNumber: string): {
    task: BoardTaskDetail;
    changed: boolean;
  } {
    const task = this.#named(idOrNumber);
    if (task.archivedAt !== null && task.archivedAt !== undefined) {
      throw new Refusal(
        "swarm_task_ineligible",
        "Archived tasks cannot switch to Swarm mode.",
      );
    }
    if (finished(task.status)) {
      throw new Refusal(
        "swarm_task_ineligible",
        "Finished tasks cannot switch to Swarm mode.",
      );
    }
    if (this.isBugReviewTask(task.id)) {
      throw new Refusal(
        "swarm_task_ineligible",
        "Bug Review subtasks cannot switch to Swarm mode.",
      );
    }
    const project =
      task.projectId === null || task.projectId === ""
        ? undefined
        : this.#deps.projects.get(task.projectId);
    if (
      project === undefined ||
      project.kind !== "project" ||
      project.archived
    ) {
      throw new Refusal(
        "swarm_task_ineligible",
        "Swarm mode requires an active project.",
      );
    }
    const executorId = executorOf(task);
    const agent =
      executorId === null || executorId === ""
        ? undefined
        : this.#deps.agents.get(executorId);
    if (agent === undefined || agent.systemRole !== null) {
      throw new Refusal(
        "swarm_task_ineligible",
        "Swarm mode requires an ordinary executor agent.",
      );
    }
    if (isActiveSwarmTask(task)) {
      return { task: this.#detailOf(task), changed: false };
    }
    const detail = this.#detailOf(task);
    if (
      this.graph()
        .childrenOf(task.id)
        .some((child) => !this.isBugReviewTask(child.id))
    ) {
      throw new Refusal(
        "swarm_no_subtasks",
        "Tasks with subtasks cannot switch to Swarm mode.",
      );
    }
    if (!isTaskSwarmSwitchable(detail)) {
      throw new Refusal(
        "swarm_task_ineligible",
        "This task is not eligible for Swarm mode.",
      );
    }
    const changed = this.#commit(task.id, "changed", () =>
      this.#deps.tasks.setExecutionMode(task.id, "swarm"),
    );
    return { task: this.#detailOf(this.#existing(task.id)), changed };
  }

  /** Update a task's persisted model override and notify board/task subscribers. */
  setModelOverride(taskId: string, model: string | null): boolean {
    const task = this.#deps.tasks.find(taskId);
    if (task === undefined) {
      return false;
    }
    const normalized =
      model !== null && model.trim() !== "" ? model.trim() : null;
    if ((task.modelOverride ?? null) === normalized) {
      return false;
    }
    return this.#commit(task.id, "changed", () =>
      this.#deps.tasks.setModelOverride(task.id, normalized),
    );
  }

  /* ---------------------------------------------------------------- the graph */

  /**
   * `taskId` waits for `dependsOn` (`#N` or id). An edge that is there already only has its
   * `requireDone` changed. The graph refuses what cannot be: itself, a cancelled task, a cycle.
   */
  addDependency(
    taskId: string,
    dependsOn: string,
    options: { requireDone?: boolean | undefined },
    actor: TaskActor,
  ): BoardTaskDetail {
    const task = this.#existing(taskId);
    const target = this.#named(dependsOn);
    this.#commit(task.id, "changed", () => {
      this.#addEdge(task.id, target.id, options.requireDone === true, actor);
    });
    this.#announce(target.id, "changed");
    this.#graphChanged();
    return this.#detailOf(this.#existing(task.id));
  }

  /** `taskId` no longer waits for `dependsOn`. */
  removeDependency(
    taskId: string,
    dependsOn: string,
    actor: TaskActor,
  ): BoardTaskDetail {
    const task = this.#existing(taskId);
    const target = this.#named(dependsOn);
    const removed = this.#commit(task.id, "changed", () => {
      const changed = this.#deps.tasks.removeDependency(task.id, target.id);
      if (changed) {
        this.#deps.tasks.record(task.id, "dependency", actor, {
          data: { action: "removed", ...this.#refOf(target) },
        });
      }
      return changed;
    });
    if (!removed) {
      throw new Error(`#${task.number} does not wait for #${target.number}`);
    }
    this.#announce(target.id, "changed");
    // A task the system blocked on what was removed may start again.
    this.#graphChanged();
    return this.#detailOf(this.#existing(task.id));
  }

  /**
   * Make the task a subtask of `parent` (`#N` or id), or of none (null). The graph refuses a parent
   * that is the task or under it, or one that would close a cycle. Both the old parent and the new
   * one take their status again.
   */
  setParent(
    taskId: string,
    parent: string | null,
    actor: TaskActor,
  ): BoardTaskDetail {
    const task = this.#existing(taskId);
    const next =
      parent === null || parent.trim() === "" ? null : this.#named(parent);
    const before = task.parentId;
    if ((next?.id ?? null) === before) {
      return this.#detailOf(task);
    }
    // Both parents take their status again in the same write.
    this.#commit(
      task.id,
      "changed",
      () => {
        this.#setParent(task.id, next?.id ?? null, actor);
      },
      [next?.id ?? null, before],
    );
    for (const other of [before, next?.id ?? null]) {
      if (other !== null) this.#announce(other, "changed");
    }
    // The new parent may have just become a plan.
    if (next !== null) {
      this.#adopted(next.id);
    }
    this.#graphChanged();
    return this.#detailOf(this.#existing(task.id));
  }

  report(
    id: string,
    runId: string,
    summary: string,
    actor: TaskActor,
    staged = false,
  ): void {
    this.#commit(id, "changed", () => {
      const messageId = this.#deps.chats.report(id, runId, summary, actor);
      if (!staged) {
        this.#deps.tasks.record(id, "comment", actor, { messageId });
      }
    });
  }

  /** Record the feedback and leave review atomically, then use ordinary task input delivery. */
  async returnForChanges(
    id: string,
    feedback: string,
    actor: TaskActor,
  ): Promise<void> {
    const message = this.#deps.store.transaction(() => {
      const row = this.recordMessage(id, actor, () =>
        this.#deps.chats.append(id, feedback, actor, "steer"),
      );
      this.update(id, { status: "in_progress" }, actor);
      return row;
    });
    await this.#runs?.receive(id, message, true);
  }

  /** Client sends, progress notes and answers all live on the conversation timeline.
   * The board retains an ordered reference for inbox, archive and get_task. */
  async postMessage(
    id: string,
    text: string,
    actor: TaskActor,
    options: {
      deliver?: boolean;
      wake?: boolean;
      delivery?: CommentDelivery;
      data?: Record<string, unknown>;
    } = {},
  ): Promise<void> {
    if (!text.trim()) {
      throw new Error("a comment needs some text");
    }
    const message = this.recordMessage(id, actor, () =>
      this.#deps.chats.append(
        id,
        text,
        actor,
        options.delivery ?? "steer",
        options.data,
      ),
    );
    if (options.deliver !== false && message.data.delivery !== "record") {
      await this.#runs?.receive(id, message, options.wake !== false);
    }
  }

  recordMessage(
    id: string,
    actor: TaskActor,
    write: () => MessageRecord,
  ): MessageRecord {
    if (actor.kind !== "system" && this.isBugReviewTask(id)) {
      throw new Refusal(
        "task_executor_only",
        "Send messages to the main task.",
      );
    }
    const before = this.#existing(id);
    const { message, resumed } = this.#deps.store.transaction(() => {
      const written = write();
      this.#deps.tasks.record(id, "comment", actor, {
        messageId: written.id,
        // A restore may finish after the user has archived the task.
        keepArchived:
          actor.kind === "system" &&
          written.data.code === "bug_review_write_reverted",
      });
      if (
        actor.kind === "user" &&
        before.status === "later" &&
        written.data.delivery !== "record" &&
        !this.isPlan(id)
      ) {
        this.#deps.tasks.update(id, { status: "in_progress" }, actor);
        return { message: written, resumed: true };
      }
      return { message: written, resumed: false };
    });
    this.#tellOf(
      id,
      "changed",
      actor.kind === "user" &&
        commentForExecutor(commentEntry(message.data), executorOf(before)),
    );
    if (resumed) {
      this.#graphChanged();
    }
    if (
      isActiveSwarmTask(before) &&
      actor.kind === "user" &&
      message.data.delivery !== "record"
    ) {
      this.#deps.store.afterCommit(() => {
        if (this.#swarm !== undefined && !this.#swarm.reopen(id)) {
          const current = this.#deps.tasks.get(id);
          if (current !== undefined) {
            this.#swarm.ensureTaskSwarm(current);
          }
        }
      });
    }
    return message;
  }

  /** A task reference only. Never change a checkout or a delivery grant. */
  linkPullRequest(id: string, input: string, remove = false): string {
    const task = this.#existing(id);
    if (
      (task.archivedAt !== undefined && task.archivedAt !== null) ||
      finished(task.status) ||
      task.status === "backlog" ||
      this.isBugReviewTask(id) ||
      this.isPlan(id)
    ) {
      throw new Refusal("read_only", "This task is read-only.");
    }
    const url = canonicalReviewUrl(input);
    if (url === undefined) {
      throw new Refusal(
        "bad_args",
        "Expected an HTTPS pull or merge request URL.",
      );
    }
    const changed = this.#deps.store.transaction(() => {
      const current = remove ? [] : this.#deps.tasks.pullRequestLinks(id);
      if (current.length >= MAX_TASK_PULL_REQUESTS && !current.includes(url)) {
        throw new Refusal(
          "limit_reached",
          `A task can link up to ${String(MAX_TASK_PULL_REQUESTS)} pull requests.`,
        );
      }
      return this.#deps.tasks.setPullRequestLink(id, url, remove);
    });
    if (changed) {
      this.#announce(id, "changed");
    }
    return url;
  }

  /** Link the task to a conversation, or (null) take the link away. */
  link(
    id: string,
    conversationId: string | null,
    actor: TaskActor,
  ): BoardTaskDetail {
    this.#existing(id);
    const target = this.#conversation(conversationId ?? undefined) ?? null;
    this.#commit(id, "changed", () => {
      this.#deps.tasks.update(id, { conversationId: target }, actor);
    });
    return this.#detailOf(this.#existing(id));
  }

  /**
   * Delete a task. What waited for it no longer does (the edges go with it), and each of those
   * says so on its timeline. Its subtasks stay, with no parent.
   */
  remove(id: string): void {
    const task = this.#existing(id);
    if (
      this.#runs?.active(id) === true ||
      (task.executionMode === "swarm" &&
        this.#swarm?.hasActiveWorkers(id) === true)
    ) {
      throw new Error("a run is working on this task; stop it before deleting");
    }
    const graph = this.graph();
    const waiting = graph.dependentsOf(id).map((edge) => edge.taskId);
    const awaited = graph.dependenciesOf(id).map((edge) => edge.dependsOnId);
    const children = graph.childrenOf(id);
    this.#deps.store.transaction(() => {
      // Its subtasks stay, with no parent: they say so, and so does the parent it was under.
      for (const child of children) {
        this.#commit(child.id, "changed", () => {
          this.#deps.tasks.record(child.id, "parent", SYSTEM, {
            data: { from: this.#refOf(task), to: null, deleted: true },
          });
        });
      }
      if (task.parentId !== null) {
        this.#commit(task.parentId, "changed", () => {
          this.#deps.tasks.record(task.parentId!, "subtask", SYSTEM, {
            data: { action: "deleted", ...this.#refOf(task) },
          });
        });
      }
      for (const dependent of waiting) {
        this.#commit(dependent, "changed", () => {
          this.#deps.tasks.record(dependent, "dependency", SYSTEM, {
            data: { action: "deleted", ...this.#refOf(task) },
          });
        });
      }
      this.#commit(
        id,
        "removed",
        () => {
          this.#deps.tasks.remove(id);
        },
        [task.parentId],
      );
    });
    for (const other of awaited) {
      this.#announce(other, "changed");
    }
    if (task.executionMode === "swarm") {
      void this.#swarm?.retire(id, "Task was deleted.");
    }
    this.#graphChanged();
    this.#runs?.release(task);
  }

  /* ---------------------------------------------------------------- runs */

  /**
   * A queued run of the task found something it waits for cancelled (the runner asks, in its
   * `pump`): the task cannot start on its own, so it is blocked, saying which dependency and that
   * the user decides, and the runs that would start it are withdrawn. Nothing happens when the
   * graph does not say broken. The status carries the mark that lets the system undo it (`#settle`).
   */
  blockOnCancelled(taskId: string): void {
    const task = this.#deps.tasks.get(taskId);
    if (task === undefined) {
      return;
    }
    const gate = this.graph().gate(taskId);
    if (gate.state !== "broken") {
      return;
    }
    this.#commit(
      taskId,
      "changed",
      () => {
        for (const cancelled of gate.cancelled) {
          this.#deps.tasks.record(taskId, "dependency", SYSTEM, {
            data: { action: "blocked", ...this.#refOf(cancelled) },
          });
        }
        if (task.status !== "blocked" && task.status !== "later") {
          this.#deps.tasks.update(
            taskId,
            { status: "blocked", statusReason: DEPENDENCY_CANCELLED },
            SYSTEM,
          );
        }
      },
      task.status === "later" ? [] : [task.parentId],
    );
    // The run ends with no words: the `blocked` entry above says why, in the reader's language.
    this.#runs?.withdraw(taskId, "dependency");
  }

  /** Only the board can resume a task it paused for a cancelled dependency. */
  blockedByDependency(task: TaskRecord): boolean {
    if (task.status !== "blocked") {
      return false;
    }
    const last = this.#deps.tasks.lastStatusEntry(task.id);
    return (
      last !== undefined &&
      statusEntry(last.data)?.reason === DEPENDENCY_CANCELLED
    );
  }

  /** A user may park the task while its workspace and session are opening. */
  executorStarted(id: string): void {
    this.#deps.store.transaction(() => {
      const current = this.#existing(id);
      if (
        current.status !== "in_progress" &&
        current.status !== "later" &&
        !this.isPlan(id)
      ) {
        this.update(id, { status: "in_progress" }, SYSTEM);
      }
    });
  }

  /**
   * Something happened to a run of the task: it goes on the timeline, and the board is told.
   * `kind` is absent when the run changed in a way the timeline has no entry for (it started
   * waiting for a different reason, it is going now).
   */
  runEvent(
    taskId: string,
    event?: {
      kind: TaskActivityKind;
      runId: string;
      reviewReplyId?: string | undefined;
      body?: string | undefined;
      data?: Record<string, unknown> | undefined;
      actor?: TaskActor | undefined;
    },
  ): void {
    const task = this.#deps.tasks.get(taskId);
    if (task === undefined) {
      return;
    }
    // A user move during execution takes priority. The runner checks the
    // queue after this commit, with the new task and parent statuses.
    // Swarm Coordinator normal turn ends stay `in_progress` until `[done]` or `finish_task` (ADR-0014).
    const review =
      event?.kind === "run_completed" &&
      event.reviewReplyId !== undefined &&
      task.executionMode !== "swarm" &&
      task.status === "in_progress" &&
      task.archivedAt === null &&
      !this.isPlan(taskId) &&
      !this.isBugReviewTask(taskId);
    this.#commit(
      taskId,
      "changed",
      () => {
        if (event === undefined) {
          return;
        }
        if (review) {
          this.#deps.tasks.update(
            taskId,
            { status: "in_review", reviewReplyId: event.reviewReplyId },
            SYSTEM,
          );
        }
        const activity = this.#deps.tasks.record(
          taskId,
          event.kind,
          event.actor ?? SYSTEM,
          event,
        );
        if (activity !== undefined) {
          this.#deps.chats.runEvent(taskId, activity);
        }
      },
      review ? [task.parentId] : [],
    );
  }

  /** The worktree a run made for the task in one of its directories. */
  setWorktree(
    id: string,
    directoryId: string,
    path: string,
    branch: string,
    baseSync?: TaskBaseSyncView,
    allocated = false,
  ): void {
    this.#deps.tasks.setWorktree(
      id,
      directoryId,
      path,
      branch,
      baseSync,
      allocated,
    );
    this.#commit(id, "changed", () => undefined);
    const current = this.#deps.tasks.get(id);
    if (
      current?.executionMode === "swarm" &&
      current.workspaces[0]?.directoryId === directoryId
    ) {
      this.#swarm?.syncWorkspace(id, path);
    }
  }

  /* ---------------------------------------------------------------- archiving */

  /**
   * Put a task away, and its subtasks with it: a parent is never archived with work under it still
   * on the board. Any status may be; a task whose tree has a run that has not ended is refused
   * unless `stopRuns`, which stops them first, the way a cancel does. The runs that were going end
   * after the task is archived, and their ends do not bring it back (`TaskStore`). Who did it is
   * on each timeline. A task archived already is left as it is.
   */
  archive(
    id: string,
    actor: TaskActor,
    options: { stopRuns?: boolean | undefined } = {},
  ): BoardTaskDetail {
    const task = this.#existing(id);
    const tree = this.#archivable(task);
    if (tree.length === 0) {
      return this.#detailOf(task);
    }
    const running = tree.filter(
      (t) =>
        this.#deps.runs.openOf(t.id).length > 0 ||
        (t.executionMode === "swarm" &&
          this.#swarm?.hasActiveWorkers(t.id) === true),
    );
    if (running.length > 0 && options.stopRuns !== true) {
      throw new Error(
        `${running.map((t) => `#${t.number}`).join(", ")} ${running.length === 1 ? "has a run" : "have runs"} that has not ended; archiving stops ${running.length === 1 ? "it" : "them"} (stopRuns)`,
      );
    }
    const treeIds = new Set(tree.map((t) => t.id));
    const notifiedParents: string[] = [];
    // Stop review state BEFORE stopping runs so a queued bug_review run cannot settle as an error
    // escalation and post a spurious report while the parent or review subtask is being archived.
    this.#deps.store.transaction(() => {
      for (const t of tree) {
        this.#deps.reviews?.stop(t.id, "cancel");
        const reviewParentId = this.#deps.reviews?.parentOf(t.id);
        if (reviewParentId !== undefined && !treeIds.has(reviewParentId)) {
          this.#deps.reviews?.stop(reviewParentId, "skip");
          notifiedParents.push(reviewParentId);
        }
      }
    });
    const stopped = new Map<string, string[]>();
    for (const t of running) {
      stopped.set(
        t.id,
        this.#deps.runs.openOf(t.id).map((run) => run.id),
      );
      this.#runs?.stop(t.id, "The task is archived.");
    }
    const by =
      actor.kind === "agent" && actor.agentId !== null ? actor.agentId : "user";
    this.#deps.store.transaction(() => {
      for (const t of tree) {
        this.#commit(t.id, "changed", () => {
          this.#deps.tasks.archive(t.id, by, actor, {
            reason: "manual",
            // A queued run ended as it was stopped; only one that was going ends later.
            stoppedRuns: (stopped.get(t.id) ?? []).filter(
              (runId) => this.#deps.runs.get(runId)?.finishedAt === null,
            ),
            ...(t.id === task.id ? {} : { with: this.#refOf(task) }),
          });
        });
      }
    });
    for (const parentId of notifiedParents) {
      this.#tellOf(parentId, "changed");
    }
    for (const t of tree) {
      if (t.executionMode === "swarm") {
        void this.#swarm?.retire(t.id, "Task was archived.");
      }
      this.#runs?.release(this.#existing(t.id));
    }
    return this.#detailOf(this.#existing(task.id));
  }

  /**
   * What archiving the task would have to stop: the tasks of its tree, not archived yet, with a
   * run that has not ended. `archive` refuses these unless `stopRuns`; this asks first, without
   * trying.
   */
  runningIfArchived(id: string): TaskRecord[] {
    return this.#archivable(this.#existing(id)).filter(
      (t) =>
        this.#deps.runs.openOf(t.id).length > 0 ||
        (t.executionMode === "swarm" &&
          this.#swarm?.hasActiveWorkers(t.id) === true),
    );
  }

  /** The task and everything under it that is not archived yet: what `archive` puts away. */
  #archivable(task: TaskRecord): TaskRecord[] {
    return [
      task,
      ...this.graph()
        .descendantsOf(task.id)
        .map((t) => this.#existing(t.id)),
    ].filter((t) => t.archivedAt === null || t.archivedAt === undefined);
  }

  /** Bring tasks back to the board, each with its archived subtasks. */
  unarchive(ids: readonly string[], actor: TaskActor): BoardTaskDetail[] {
    const roots = ids.map((id) => this.#named(id));
    const graph = this.graph();
    const unarchivedIds: string[] = [];
    this.#deps.store.transaction(() => {
      for (const root of roots) {
        for (const t of [
          root,
          ...graph.descendantsOf(root.id).map((d) => this.#existing(d.id)),
        ]) {
          const now = this.#existing(t.id);
          if (now.archivedAt === null || now.archivedAt === undefined) continue;
          unarchivedIds.push(t.id);
          this.#commit(t.id, "changed", () => {
            this.#deps.tasks.unarchive(t.id, actor, {
              cause: "manual",
              ...(t.id === root.id ? {} : { with: this.#refOf(root) }),
            });
          });
        }
      }
    });
    for (const id of unarchivedIds) {
      const restored = this.#deps.tasks.get(id);
      if (
        restored !== undefined &&
        isActiveSwarmTask(restored) &&
        this.#swarm !== undefined &&
        !this.#swarm.reopen(restored.id)
      ) {
        this.#swarm.ensureTaskSwarm(restored);
      }
    }
    return roots.map((root) => this.#detailOf(this.#existing(root.id)));
  }

  /**
   * The host puts away what is finished and quiet: a done or cancelled task, not archived, whose
   * timeline has had nothing new for `days` days and that has no run left going. A parent goes
   * only once everything under it
   * would too (or is away already), and then the whole tree goes together. Returns the tasks it
   * archived.
   */
  archiveStale(days: number, now: number = Date.now()): string[] {
    const cutoff = now - days * DAY;
    const tasks = this.#deps.tasks.list();
    const byId = new Map(tasks.map((task) => [task.id, task]));
    const graph = this.#graphOf(tasks);
    const last = this.#deps.tasks.lastActivity();
    const isArchived = (task: TaskRecord): boolean =>
      task.archivedAt !== null && task.archivedAt !== undefined;
    const ready = new Map<string, boolean>();
    const readyOf = (task: TaskRecord): boolean => {
      const known = ready.get(task.id);
      if (known !== undefined) {
        return known;
      }
      ready.set(task.id, false);
      const answer =
        isArchived(task) ||
        (finished(task.status) &&
          (last.get(task.id) ?? task.updatedAt) < cutoff &&
          this.#deps.runs.openOf(task.id).length === 0 &&
          !(
            task.executionMode === "swarm" &&
            this.#swarm?.hasActiveWorkers(task.id) === true
          ) &&
          graph
            .childrenOf(task.id)
            .every((child) => readyOf(byId.get(child.id)!)));
      ready.set(task.id, answer);
      return answer;
    };
    const chosen = tasks.filter((task) => !isArchived(task) && readyOf(task));
    if (chosen.length === 0) {
      return [];
    }
    // The top of each tree that goes, so a subtask can say which one it went with.
    const topOf = (task: TaskRecord): TaskRecord => {
      let at = task;
      while (at.parentId !== null) {
        const parent = byId.get(at.parentId);
        if (parent === undefined || isArchived(parent) || !readyOf(parent)) {
          break;
        }
        at = parent;
      }
      return at;
    };
    this.#deps.store.transaction(() => {
      for (const task of chosen) {
        const top = topOf(task);
        this.#commit(task.id, "changed", () => {
          this.#deps.tasks.archive(
            task.id,
            "auto",
            SYSTEM,
            {
              reason: "stale",
              days,
              ...(top.id === task.id ? {} : { with: this.#refOf(top) }),
            },
            now,
          );
        });
      }
    });
    for (const task of chosen) {
      if (task.executionMode === "swarm") {
        void this.#swarm?.retire(task.id, "Task was archived.");
      }
      this.#runs?.release(task);
    }
    return chosen.map((task) => task.id);
  }

  /**
   * Every parent's status made again from its subtasks, deepest first so a parent reads its
   * subtasks as corrected. The host does it as it starts: a parent's status is a copy of what its
   * subtasks make, and one left stale takes everything waiting for it with it. A parent whose
   * stored status was not what its subtasks make is moved, with `recomputed` on its status entry;
   * a cancelled one is left alone, as always. Returns the ids corrected.
   */
  reconcile(): string[] {
    const moved = this.#deps.store.transaction(() => {
      const out: Moved[] = [];
      let graph = this.graph();
      const depth = (id: string): number => graph.ancestorsOf(id).length;
      const parents = this.#deps.tasks
        .list()
        .filter((task) => graph.derivesStatus(task.id))
        .map((task) => task.id)
        .sort((a, b) => depth(b) - depth(a));
      for (const id of parents) {
        const task = this.#deps.tasks.get(id);
        if (task === undefined || task.status === "cancelled") {
          continue;
        }
        const derived = graph.derive(id);
        if (derived === undefined || derived.status === task.status) {
          continue;
        }
        this.#deps.tasks.update(
          id,
          { status: derived.status, statusReason: RECOMPUTED },
          SYSTEM,
        );
        out.push({ id, status: derived.status });
        graph = this.graph();
      }
      return out;
    });
    for (const { id } of moved) {
      this.#tellOf(id, "changed");
    }
    this.#derived(moved);
    return moved.map((entry) => entry.id);
  }

  /* ---------------------------------------------------------------- inside */

  #graphOf(tasks: readonly TaskRecord[]): TaskGraph {
    return new TaskGraph(
      tasks.map(graphTaskOf),
      this.#deps.tasks.dependencies(),
    );
  }

  /**
   * Preserve an explicit task reference as a number until the upstream checkout is known. A
   * branch or commit is kept as written. An empty base is none at all (null), so where the
   * worktree starts is derived, as for a task that names none. One git would take for an option
   * of its own is refused.
   */
  #baseOf(base: string, targetProjectId: string): string | number | null {
    const trimmed = base.trim();
    if (trimmed === "") {
      return null;
    }
    const number = baseTaskNumber(trimmed, targetProjectId, (ref) =>
      this.find(ref),
    );
    if (number !== undefined) {
      return number;
    }
    if (trimmed.startsWith("-")) {
      throw new Error(
        "a base is a branch, a commit or a task's number (#N), not an option of git",
      );
    }
    return trimmed;
  }

  /** A task another one names: by `#N` or id. */
  #named(idOrNumber: string): TaskRecord {
    return requireTask(idOrNumber, this.#deps.tasks.find(idOrNumber.trim()));
  }

  /** The other end of an edge, as a timeline entry keeps it. */
  #refOf(
    task: Pick<GraphTask, "id" | "number" | "title">,
  ): Record<string, unknown> {
    return { taskId: task.id, number: task.number, title: task.title };
  }

  /** Dependencies a caller named, found and with no task named twice; checked when added. */
  #dependenciesOf(
    input: readonly DependencyInput[] | undefined,
  ): { taskId: string; requireDone: boolean }[] {
    const found = new Map<string, boolean>();
    for (const dependency of input ?? []) {
      const task = this.#named(dependency.task);
      found.set(
        task.id,
        (found.get(task.id) ?? false) || dependency.requireDone === true,
      );
    }
    // A task waiting for a cancelled one is refused before anything is made, not after.
    const graph = this.graph();
    for (const id of found.keys()) {
      checkNewDependency(requireTask(id, graph.task(id)));
    }
    return [...found].map(([taskId, requireDone]) => ({ taskId, requireDone }));
  }

  /**
   * Add or change one edge, inside the caller's write: the graph checks it as things are in that
   * write, so a cycle cannot slip in between the check and the row.
   */
  #addEdge(
    taskId: string,
    dependsOnId: string,
    requireDone: boolean,
    actor: TaskActor,
  ): void {
    this.graph().checkEdge(taskId, dependsOnId);
    const target = this.#existing(dependsOnId);
    const before = this.#deps.tasks.setDependency(
      taskId,
      dependsOnId,
      requireDone,
    );
    if (before !== undefined && before.requireDone === requireDone) {
      return;
    }
    this.#deps.tasks.record(taskId, "dependency", actor, {
      data: {
        action: before === undefined ? "added" : "required",
        ...this.#refOf(target),
        requireDone,
      },
    });
  }

  /**
   * Make `taskId` a subtask of `parentId` (or of none), inside the caller's write: the graph checks
   * it as things are in that write. The subtask and both parents say so on their timelines.
   */
  #setParent(taskId: string, parentId: string | null, actor: TaskActor): void {
    const graph = this.graph();
    const task = graph.task(taskId)!;
    if (this.isBugReviewTask(taskId)) {
      throw new Error("Bug Review subtask must stay under its parent task.");
    }
    if (parentId !== null && this.isBugReviewTask(parentId)) {
      throw new Error("Cannot add subtasks to a Bug Review subtask.");
    }
    if (
      parentId !== null &&
      this.#deps.tasks.get(parentId)?.executionMode === "swarm" &&
      actor.kind !== "system"
    ) {
      throw new Refusal(
        "swarm_no_subtasks",
        "Swarm tasks manage parallel work via Swarm workers and cannot have subtasks.",
      );
    }
    if (parentId !== null) {
      graph.checkParent(taskId, parentId);
    }
    const from = task.parentId === null ? undefined : graph.task(task.parentId);
    const to = parentId === null ? undefined : graph.task(parentId);
    if (parentId !== null && parentId !== "") {
      this.#deps.reviews?.checkSibling(taskId, parentId);
    }
    this.#deps.tasks.setParent(taskId, parentId);
    this.#deps.tasks.record(taskId, "parent", actor, {
      data: {
        from: from === undefined ? null : this.#refOf(from),
        to: to === undefined ? null : this.#refOf(to),
      },
    });
    if (from !== undefined) {
      this.#deps.tasks.record(from.id, "subtask", actor, {
        data: { action: "removed", ...this.#refOf(task) },
      });
    }
    if (to !== undefined) {
      this.#deps.tasks.record(to.id, "subtask", actor, {
        data: { action: "added", ...this.#refOf(task) },
      });
    }
  }

  /**
   * A parent takes the status its subtasks make (`TaskGraph.derive`), and its parent then does the
   * same, up the tree while anything changes. A cancelled parent is left alone: that was the
   * user's word on the whole of it. Its timeline says the system moved it, and why.
   *
   * This writes inside the caller's write, the one that changed the subtask: the parent's status is
   * a copy of what its subtasks make, and a copy written apart from them is one a crash in between
   * leaves stale (the startup `reconcile` is the net under that). What it moved is above the
   * task that was changed, so the news of that reaches it (`#tellOf`); what else a parent that
   * moved is owed is `#derived`'s, and this says which moved.
   */
  #deriveIn(id: string | null): Moved[] {
    const moved: Moved[] = [];
    let at = id;
    while (at !== null) {
      const task = this.#deps.tasks.get(at);
      if (task === undefined || task.status === "cancelled") {
        break;
      }
      const derived = this.graph().derive(at);
      if (derived === undefined) {
        break;
      }
      if (derived.status === task.status) {
        if (this.blockedByDependency(task)) {
          if (derived.reason === "all_cancelled") {
            this.#deps.tasks.record(task.id, "subtask", SYSTEM, {
              data: { action: "all_cancelled" },
            });
          }
          this.#deps.tasks.record(task.id, "status", SYSTEM, {
            data: statusData({
              from: task.status,
              to: derived.status,
              reason: derived.reason,
            }),
          });
        }
        break;
      }
      if (derived.reason === "all_cancelled") {
        this.#deps.tasks.record(task.id, "subtask", SYSTEM, {
          data: { action: "all_cancelled" },
        });
      }
      this.#deps.tasks.update(
        task.id,
        { status: derived.status, statusReason: derived.reason },
        SYSTEM,
      );
      moved.push({ id: task.id, status: derived.status });
      at = task.parentId;
    }
    return moved;
  }

  /**
   * What a write that moved parents owes them. They are above the task that changed, so the news
   * of it reached them (`#tellOf`); what is left is the runs': a parent done has its runs
   * stopped, and the queue looks again, since what waits on it may start. Its worktree, if a run
   * made it one before it had subtasks, stays until it is archived, as a finished task's does that
   * was not finished by hand.
   */
  #derived(moved: readonly Moved[]): void {
    if (moved.length === 0) {
      return;
    }
    this.#deps.store.afterCommit(() => {
      for (const { id, status } of moved) {
        if (status === "done") {
          this.#runs?.stop(id, "The task is done: all of its subtasks are.");
          const doneTask = this.#deps.tasks.get(id);
          if (doneTask !== undefined) {
            this.#deps.onCompleted?.(doneTask);
          }
        }
      }
      this.#graphChanged();
    });
  }

  /** A queued executor of a newly formed plan yields to its children. */
  #adopted(parentId: string): void {
    if (!this.isPlan(parentId)) {
      return;
    }
    // No words of its own: the `subtask` entry next to it says why, in the reader's language.
    this.#runs?.withdraw(parentId, "plan");
  }

  /** The graph changed: the system's own blocks that no longer hold are undone, and the queue is looked at again. */
  #graphChanged(): void {
    this.#deps.store.afterCommit(() => {
      this.#settle();
      this.#runs?.pump();
    });
  }

  /** Record a published artifact on the task timeline and notify open readers post-commit. */
  recordArtifact(
    taskId: string,
    actor: TaskActor,
    entry: TaskArtifactEntry,
    runId?: string,
  ): void {
    const task = this.#deps.tasks.get(taskId);
    if (task === undefined) {
      return;
    }
    this.#commit(taskId, "changed", () => {
      this.#deps.tasks.record(taskId, "artifact", actor, {
        ...(runId === undefined ? {} : { runId }),
        data: artifactData(entry),
      });
    });
  }

  /**
   * Undo the blocks the system made itself (`blockOnCancelled`) whose cause is gone: the
   * dependency was removed, or the task it waited for is not cancelled any more. Such a task goes
   * back to `todo` and asks for its first run again, which waits, if it must, like any other. A
   * task someone else blocked (the user, its executor) stays blocked: that is theirs to undo.
   */
  #settle(): void {
    if (this.#settling) {
      return;
    }
    this.#settling = true;
    try {
      for (const task of this.#deps.tasks.list()) {
        if (task.status !== "blocked") {
          continue;
        }
        if (task.archivedAt !== null && task.archivedAt !== undefined) {
          continue;
        }
        if (this.isPlan(task.id)) {
          continue;
        }
        if (!this.blockedByDependency(task)) {
          continue;
        }
        if (this.graph().gate(task.id).state === "broken") {
          continue;
        }
        this.#commit(
          task.id,
          "changed",
          () => {
            this.#deps.tasks.record(task.id, "dependency", SYSTEM, {
              data: { action: "unblocked" },
            });
            this.#deps.tasks.update(task.id, { status: "todo" }, SYSTEM);
          },
          [task.parentId],
        );
        this.#runs?.start(task.id);
      }
    } finally {
      this.#settling = false;
    }
  }

  /**
   * A change, and then the news of it once the write it was made in is in. The parents named in
   * `derive` take their status again in that same write (`#deriveIn`); they are above the task
   * changed, so the news of it reaches them (`#tellOf`), and what else their moving owes is
   * theirs after it (`#derived`).
   */
  #commit<T>(
    id: string,
    kind: BoardChange["kind"],
    work: () => T,
    derive: readonly (string | null)[] = [],
  ): T {
    const { result, moved } = this.#deps.store.transaction(() => {
      const value = work();
      return {
        result: value,
        moved: derive.flatMap((parent) => this.#deriveIn(parent)),
      };
    });
    this.#tellOf(id, kind);
    this.#derived(moved);
    return result;
  }

  /**
   * The news of a change to a task once its write is in: the task itself, and every task whose
   * page reads it (`#readersOf`), whether or not their own status moved. What a page shows of
   * another is compared before anything is sent, so an announcement that changes nothing is not
   * a frame.
   */
  #tellOf(
    id: string,
    kind: BoardChange["kind"],
    executorComment = false,
  ): void {
    this.#announce(id, kind, executorComment);
    this.#tellReadersOf(id);
  }

  /** The news of a change to every task whose page reads `id`. */
  #tellReadersOf(id: string): void {
    for (const other of this.#readersOf(id)) {
      this.#announce(other, "changed");
    }
  }

  /**
   * The tasks whose page shows `id`: what is above it and what is under it (a parent lists its
   * steps, a step names its parents), what waits for it and what is under that (a step waits for
   * what its parent waits for), and what it waits for (each shows the other end of the edge, its
   * title and its status).
   */
  #readersOf(id: string): string[] {
    const graph = this.graph();
    const readers = new Set<string>();
    for (const above of graph.ancestorsOf(id)) {
      readers.add(above.id);
    }
    for (const below of graph.descendantsOf(id)) {
      readers.add(below.id);
    }
    for (const edge of graph.dependentsOf(id)) {
      readers.add(edge.taskId);
      for (const below of graph.descendantsOf(edge.taskId)) {
        readers.add(below.id);
      }
    }
    for (const edge of graph.dependenciesOf(id)) {
      readers.add(edge.dependsOnId);
    }
    readers.delete(id);
    return [...readers];
  }

  /** A surrounding run or review transaction can still roll back a board write. */
  #announce(
    taskId: string,
    kind: BoardChange["kind"],
    executorComment = false,
  ): void {
    const change = {
      taskId,
      kind,
      ...(executorComment ? { executorComment } : {}),
    };
    this.#deps.store.afterCommit(() => {
      for (const listener of this.#listeners) {
        listener(change);
      }
    });
  }

  #detailOf(task: TaskRecord): BoardTaskDetail {
    const bugReviewTarget = this.#deps.reviews?.targetView(task.id);
    const sharedParent =
      bugReviewTarget !== undefined
        ? this.#deps.tasks.get(bugReviewTarget.taskId)
        : undefined;
    const workspaceSource = sharedParent ?? task;
    const {
      description,
      descriptionAttachments,
      projectId,
      originConversationId,
    } = task;
    const { workspaceMode, worktreePath, worktreeBranch, workspaces } =
      workspaceSource;
    const graph = this.graph();
    const baseIn = (at?: string): TaskBaseBranch => {
      const { base, baseTaskNumber: upstream } = this.baseFor(
        workspaceSource,
        at,
      );
      return base ?? (upstream === undefined ? null : `#${upstream}`);
    };
    const executionConversationId = this.#deps.chats.id(task.id);
    const pullRequestLinks = this.#deps.tasks.pullRequestLinks(task.id);
    const first = workspaces[0];
    return {
      ...viewOf(
        task,
        graph,
        this.#deps.hasOpenQuestion,
        bugReviewTarget?.taskId,
      ),
      ...(executionConversationId !== undefined &&
      executionConversationId !== ""
        ? { executionConversationId }
        : {}),
      ...(pullRequestLinks.length > 0 ? { pullRequestLinks } : {}),
      description,
      ...(descriptionAttachments.length === 0
        ? {}
        : { descriptionAttachments }),
      projectId,
      originConversationId,
      workspace: {
        mode: workspaceMode,
        base: baseIn(),
        ...(first?.baseRef !== undefined ? { baseRef: first.baseRef } : {}),
        ...(first?.baseCommit !== undefined
          ? { baseCommit: first.baseCommit }
          : {}),
        ...(first?.baseSync !== undefined ? { baseSync: first.baseSync } : {}),
        path: worktreePath,
        branch: worktreeBranch,
      },
      ...(workspaces.length === 0
        ? {}
        : {
            workspaces: workspaces.map((one) => ({
              // A task's directories are its own project's, so each row says that one.
              projectId: projectId ?? "",
              directoryId: one.directoryId,
              mode: workspaceMode,
              base: baseIn(one.directoryId),
              ...(one.baseRef !== undefined ? { baseRef: one.baseRef } : {}),
              ...(one.baseCommit !== undefined
                ? { baseCommit: one.baseCommit }
                : {}),
              ...(one.baseSync !== undefined ? { baseSync: one.baseSync } : {}),
              path: one.path,
              branch: one.branch,
            })),
          }),
      artifacts: this.#deps.artifacts?.ofTask(task.id) ?? [],
      bugReview: this.#deps.reviews?.view(task.id),
      ...(bugReviewTarget === undefined ? {} : { bugReviewTarget }),
      runs: this.#deps.runs.ofTask(task.id).map(runViewOf),
      dependents: graph
        .dependentsOf(task.id)
        .map((edge) => endOf(graph, edge, edge.taskId)),
      children: graph.childrenOf(task.id).map(refOf),
      ancestors: graph.ancestorsOf(task.id).reverse().map(refOf),
    };
  }

  #existing(id: string): TaskRecord {
    return requireTask(id, this.#deps.tasks.get(id));
  }

  #conversation(id: string | undefined): string | undefined {
    if (id === undefined) {
      return undefined;
    }
    if (this.#deps.conversations.get(id) === undefined) {
      throw new Error(`no such conversation: ${id}`);
    }
    return id;
  }

  /**
   * Check what came from outside. A field left out stays out; one that is wrong is refused.
   */
  #fieldsOf(input: FieldsInput): Fields {
    const fields: Fields = {};
    if (input.title !== undefined) {
      fields.title = taskTitle(input.title);
    }
    if (input.description !== undefined) {
      fields.description = input.description;
    }
    if (input.status !== undefined) {
      fields.status = checkedTaskStatus(input.status);
    }
    if (input.pinned !== undefined) {
      fields.pinned = input.pinned;
    }
    return fields;
  }
}
