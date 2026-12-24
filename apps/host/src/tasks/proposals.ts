/*
 * What becomes of a proposal: a draft the user decides, or, when the settings say so, the task
 * itself.
 *
 * An agent proposes work with `draft_task` (a task's executor, `tools.ts`) or `draft_task` in a
 * chat (a conversation's agent, `conversation-tools.ts`). Both write the same row of the
 * conversation's timeline (`drafts.ts`); the two differ in who is talking, not in what a proposal
 * is. This file is the one place that turns a settled proposal into a row, so the two tools cannot
 * drift: a draft waiting for the user, or the task at once when the user switched
 * `tasks.createTasksDirectly` on (`archiver.ts` reads the setting on every call, so a change is in
 * effect for the next proposal and no session is opened again).
 *
 * The task itself is made by the board (`board.make`) in the proposing agent's name (`madeBy`), as
 * the user's own confirmation does it: the setting is the user's standing yes, so what the board
 * sees is still the user's call, and the board's checks (the executor on each project's machine,
 * the dependencies, the base) are the ones that refuse it.
 *
 * The duplicate check is here too, because it is the same question of every proposal: a project and
 * a parent that already have an open task with that title do not get a second one unless the caller
 * said it meant it (Multica's `issue create`, which refuses and names the task it found).
 */
import type {
  BoardTaskDetail,
  BoardTaskView,
  MessageView,
  TaskActor,
  TaskDraftData,
  TaskWorkspaceMode,
} from "@yuki/client-contracts";
import type { DependencyInput, NewTaskInput, TaskBoard } from "./board";
import { dispatchText } from "./worker-runtime";
import type { TaskDrafts } from "./drafts";
import { finished } from "./status";
import { landingStatus } from "./drafts";

/**
 * The body a proposal shows, in three parts: what it is for, what the work already knows, and
 * what makes it done. A reader who knows nothing else decides from these, so the goal and the
 * acceptance are not optional. The same words a task's executor and a chat's bot write, since a
 * person reads both.
 */
export function proposedDescription(input: {
  goal?: string | undefined;
  decided?: string | undefined;
  acceptance?: string | undefined;
}): string {
  const goal = input.goal?.trim() ?? "";
  const decided = input.decided?.trim() ?? "";
  const acceptance = input.acceptance?.trim() ?? "";
  if (goal === "") throw new Error("a task needs a goal");
  if (acceptance === "")
    throw new Error("a task needs to say how the work will be judged done");
  return [
    "**Goal**",
    "",
    goal,
    "",
    ...(decided === "" ? [] : ["**Already decided**", "", decided, ""]),
    "**Done when**",
    "",
    acceptance,
  ].join("\n");
}

/**
 * Reject any `workspace` argument passed to agent task-proposal tools (`draft_task`,
 * `create_subtask`): the host always chooses the workspace mode from the target directory.
 */
export function rejectWorkspaceArg(
  input: Readonly<Record<string, unknown>>,
): void {
  if (input.workspace !== undefined)
    throw new Error(
      "workspace is chosen automatically by the host (isolated worktree for Git repositories) and cannot be specified",
    );
}

/** The user, as the board names whoever a call acts for. The setting is their yes; they act. */
const USER: TaskActor = { kind: "user", agentId: null };

/** What a proposal needs of the board and of the conversation. */
interface ProposalDeps {
  board: Pick<TaskBoard, "make" | "list" | "whereTheyWork">;
  drafts: Pick<TaskDrafts, "propose" | "confirmed" | "made">;
  /** Whether a proposal is made at once, read at each proposal (`boardSettings().createTasksDirectly`). */
  directly: () => boolean;
  /** Resolve the host-determined workspace mode for a direct task creation. */
  workspaceFor: (
    projectId: string,
    directoryIds: readonly string[],
  ) => Promise<TaskWorkspaceMode>;
  /** Execution machine for an agent id, used when resolving cross-machine Git project checkouts. */
  machineForAgent?: ((agentId: string) => string | undefined) | undefined;
}

/** A proposal, settled: the caller checked its title, its executor and where it goes. */
export interface Proposal {
  /** The agent proposing, which is the maker of the task. */
  agentId: string;
  /** The conversation its row goes in. */
  conversationId: string;
  data: TaskDraftData;
  /** The reply row this proposal came out of, when it came out of one. */
  turnMessageId?: string | undefined;
  /** Explicitly allow a duplicate open title in the same project and parent. */
  allowDuplicate?: boolean | undefined;
  /** Re-validate proposer liveness after async workspace resolution before creating the task. */
  beforeCreate?: (() => void) | undefined;
}

/** What a proposal left behind: the row, and the task when one was made at once. */
interface ProposalWritten {
  message: MessageView;
  /** The task, when the settings let the proposal be one; absent for a draft. */
  task?: BoardTaskDetail | undefined;
}

export class TaskProposals {
  readonly #deps: ProposalDeps;

  constructor(deps: ProposalDeps) {
    this.#deps = deps;
  }

  /** Whether proposals are made at once now, with nothing for the user to confirm. */
  get direct(): boolean {
    return this.#deps.directly();
  }

  /**
   * Write the proposal: the task and its card at once when the setting is on, else the draft the
   * user confirms, edits or discards. The task first: a board that refuses it leaves no row saying
   * a task was asked for that never was.
   */
  async write(proposal: Proposal): Promise<ProposalWritten> {
    const { data, agentId, conversationId } = proposal;
    const assignee = data.assignee ?? agentId;
    const machineId = this.#deps.machineForAgent?.(assignee);
    // Enforce the duplicate-title invariant at the proposal seam so no caller can bypass it.
    requireNoDuplicate({
      board: this.#deps.board,
      title: data.title,
      machineId,
      parentId: data.parentId ?? null,
      conversationId,
      ...(data.projectId === undefined ? {} : { projectId: data.projectId }),
      allowDuplicate: proposal.allowDuplicate,
    });
    if (!this.direct)
      return {
        message: this.#deps.drafts.propose({
          conversationId,
          agentId,
          data,
          ...(proposal.turnMessageId === undefined
            ? {}
            : { turnMessageId: proposal.turnMessageId }),
        }),
      };
    const places = this.#deps.board.whereTheyWork({
      ...(data.parentId === undefined ? {} : { parent: data.parentId }),
      conversationId,
      ...(data.projectId === undefined ? {} : { projectId: data.projectId }),
      machineId,
    });
    const workspace = await this.#deps.workspaceFor(
      places.projectId,
      places.directoryIds,
    );
    proposal.beforeCreate?.();
    requireNoDuplicate({
      board: this.#deps.board,
      title: data.title,
      machineId,
      parentId: data.parentId ?? null,
      conversationId,
      ...(data.projectId === undefined ? {} : { projectId: data.projectId }),
      allowDuplicate: proposal.allowDuplicate,
    });
    // The task in the maker's name, as the user's own confirmation makes it: the board still acts
    // for the user, since the setting is what says a proposal may become a task unasked.
    const [task] = this.#deps.board.make(
      {
        tasks: [this.#inputOf(data, agentId)],
        conversationId,
        ...(data.parentId === undefined
          ? {}
          : { parent: data.parentId, delegated: data.delegated }),
        ...(data.projectId === undefined ? {} : { projectId: data.projectId }),
        status: landingStatus(data, undefined),
        workspace,
        madeBy: agentId,
      },
      USER,
    );
    if (task === undefined) throw new Error("the proposal made no task");
    return {
      task,
      message: this.#deps.drafts.made({
        conversationId,
        agentId,
        task,
        ...(proposal.turnMessageId === undefined
          ? {}
          : { turnMessageId: proposal.turnMessageId }),
      }),
    };
  }

  /** A proposal as the board reads a new task: its executor absent is the agent proposing it. */
  #inputOf(data: TaskDraftData, agentId: string): NewTaskInput {
    return {
      title: data.title,
      description: data.description,
      assignee: data.assignee ?? agentId,
      modelOverride: data.modelOverride,
      dispatch: data.dispatch,
      ...(data.dependsOn === undefined || data.dependsOn.length === 0
        ? {}
        : {
            dependsOn: data.dependsOn.map(
              (edge): DependencyInput => ({
                task: edge.taskId,
                requireDone: edge.requireDone,
              }),
            ),
          }),
      ...(data.base === undefined || data.base === ""
        ? {}
        : { base: data.base }),
    };
  }
}

/**
 * What a proposal says to the model, in the words it can tell the user as what happened: the draft
 * that waits for them, or the task that was made, where it is, and who it went to.
 */
export function proposalSaid(input: {
  written: ProposalWritten;
  dispatch?: TaskDraftData["dispatch"];
  title: string;
  /** The agent that does the work, as the reader knows it. */
  executor: string;
  /** For a subtask: the task it went under. */
  subtaskOf?: { number: number } | undefined;
  /**
   * Say that nothing has started. A chat's bot talks about the work as if it were there, so its
   * answer has to say that a draft is not one; a task's executor reads drafts every day, and its
   * own sentence is left as it was.
   */
  sayDraftWaits?: boolean | undefined;
}): string {
  const { task } = input.written;
  const executor = input.dispatch
    ? dispatchText(input.dispatch)
    : input.executor;
  const under =
    input.subtaskOf === undefined
      ? ""
      : ` It is a subtask of #${input.subtaskOf.number}.`;
  if (task === undefined) {
    return `Drafted "${input.title}" for the user to confirm, for ${executor}.${under}${
      input.sayDraftWaits === true
        ? " Nothing has started: say that they decide, and wait for them."
        : ""
    }`;
  }
  return `Created #${task.number} "${task.title}" and assigned it to ${executor} [${task.status}].${
    task.status === "backlog"
      ? " It waits on the board until someone starts it."
      : " It starts now."
  }${under} Its card is in this conversation.`;
}

/**
 * The project a task on the board belongs to: one, or none for a task that is a note. A task works
 * in several directories of it, which are not projects and are counted nowhere.
 */
export const projectsOf = (task: BoardTaskView): readonly string[] =>
  task.projectId === null || task.projectId === undefined
    ? []
    : [task.projectId];

/** A title as it is compared: case and extra spaces do not make two tasks of one piece of work. */
const foldedTitle = (title: string): string =>
  title.trim().replace(/\s+/g, " ").toLowerCase();

/**
 * The open task a proposal would duplicate: one in the tasks' project and under the same parent,
 * with a title that reads the same. `tasks` is the whole board, archived ones included, since a
 * task put away by hand may still be open; only done and cancelled are over.
 */
function duplicateOf(input: {
  tasks: readonly BoardTaskView[];
  title: string;
  parentId: string | null;
  projectIds: readonly string[];
}): BoardTaskView | undefined {
  const wanted = foldedTitle(input.title);
  const projects = new Set(input.projectIds);
  return input.tasks.find((task) => {
    if (finished(task.status)) return false;
    if ((task.parentId ?? null) !== input.parentId) return false;
    if (!projectsOf(task).some((id) => projects.has(id))) return false;
    return foldedTitle(task.title) === wanted;
  });
}

/**
 * Refuse a proposal whose work is already on the board: the same project and parent, an open task
 * with a title that reads the same (Multica's `issue create`). The caller says what it found, so
 * the model can tell the user of the task that is there, or propose it anyway with
 * `allow_duplicate`. A caller that asked for the duplicate goes ahead.
 */
export function requireNoDuplicate(input: {
  board: Pick<TaskBoard, "list" | "whereTheyWork">;
  title: string;
  /** The task it would go under, by id; null for none. */
  parentId?: string | null | undefined;
  /** The conversation it was asked in, which says the projects when there is no parent. */
  conversationId: string;
  /** Explicit target project when the proposal targets one directly. */
  projectId?: string | undefined;
  machineId?: string | undefined;
  allowDuplicate?: boolean | undefined;
}): void {
  if (input.allowDuplicate === true) return;
  const parent = input.parentId ?? null;
  const { projectId } = input.board.whereTheyWork({
    ...(parent === null ? {} : { parent }),
    conversationId: input.conversationId,
    machineId: input.machineId,
    ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
  });
  const same = duplicateOf({
    tasks: input.board.list({ archived: "include" }),
    title: input.title,
    parentId: parent,
    projectIds: [projectId],
  });
  if (same === undefined) return;
  throw new Error(
    `#${same.number} is already open with this title [${same.status}] "${same.title}": ` +
      `this would be a second task for the same work. Say so, or pass allow_duplicate: true ` +
      `if it really is another one`,
  );
}
