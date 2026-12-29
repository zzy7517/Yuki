/** Both proposal tools use the same draft format. The user's setting decides
 * on each call whether to save the draft or create the task immediately. */
import type {
  BoardTaskDetail,
  BoardTaskView,
  MessageView,
  TaskActor,
  TaskDraftData,
  TaskWorkspaceMode,
} from "@yuki/client-contracts";
import type { TaskBoard } from "./board";
import { branchSlug } from "./branch-name";
import { requireProbedPlacement, taskFromDraft, taskTitle } from "./creation";
import type { ChainDepthBudgetCheck } from "./worker-messages";
import {
  bugReviewProperty,
  bugReviewSpec,
  dispatchText,
  workerProperties,
  withSkills,
  type WorkerSelection,
} from "./worker-runtime";
import { schema, stringOf } from "./tool-input";
import { landingStatus, type TaskDrafts } from "./drafts";
import { finished, startingStatus, STARTING_STATUSES } from "./status";

/** The sentence shared by dispatch instructions and proposal tool descriptions. */
export const PROPOSAL_CONSTRAINTS_RULE =
  "Preserve key user wording, explicit constraints, and hard project rules verbatim rather than " +
  "paraphrasing them away. Suggest a public-safe Git branch in `branch_slug`. " +
  "Omit it if the task cannot be summarized without disclosing sensitive information.";

type ProposalSource = "chat" | "worker";
type ToolInput = Readonly<Record<string, unknown>>;

/** Workers always delegate under their own task. Only a chat can name the parent or dependencies. */
export function proposalSchema(
  source: ProposalSource,
  options?: { allowSwarm?: boolean | undefined },
): ReturnType<typeof schema> {
  const chat = source === "chat";
  const allowSwarm = chat && options?.allowSwarm === true;
  return schema(
    {
      title: {
        type: "string",
        description: "A short title for this piece of work",
      },
      branch_slug: {
        type: "string",
        description:
          "Summarize the change in 2–5 lowercase English words joined by hyphens, " +
          "e.g. fix-pr-status. Omit prefixes, task numbers, raw user text and sensitive details.",
      },
      goal: { type: "string", description: "What it should achieve" },
      decided: {
        type: "string",
        description:
          "What you have already established, so the executor need not rediscover it",
      },
      acceptance: {
        type: "string",
        description: "How it will be judged done",
      },
      project: {
        type: "string",
        description: chat
          ? "The target project, by name, name@host, path, or id, as list_projects names them. Required when this " +
            "chat is not bound to a project; optional in a project chat to dispatch work to another project"
          : "Optional target active project by name, name@host, path, or id, as list_projects names them, to run in another project (including on another host). Omit to stay in this task's project.",
      },
      ...workerProperties,
      bug_review: bugReviewProperty,
      assignee: {
        type: "string",
        description: chat
          ? "The agent to do it, by name or id, as list_agents names them. It has " +
            "to run on the machine of the target project: list_agents says which do"
          : "The agent to do it, by name or id; absent defaults to you on the same machine, or pass `runtime` (from list_host_runtimes) across hosts. It has to run on the target project's machine (see list_agents). What the user's own task would be refused for is refused here, before anything is drafted",
      },
      status: {
        type: "string",
        ...(chat ? { enum: [...STARTING_STATUSES] } : {}),
        description: chat
          ? "todo (starts as soon as it is on the board, the default) or backlog (put on the board and started when the user moves it)"
          : "todo (the user confirms it and it starts at once, the default) or backlog (it is only put on the board)",
      },
      base: {
        type: "string",
        description:
          "The branch, commit or `#N` of another task the worktree starts at; absent is the project checkout's HEAD",
      },
      ...(chat
        ? {
            parent: {
              type: "string",
              description:
                "The task this one is a subtask of, by #number or id; absent is none. The parent then takes its status from its subtasks",
            },
            depends_on: {
              type: "array",
              items: { type: "string" },
              description:
                "The tasks this one waits for, by #number or id: it starts once they are in review or done",
            },
          }
        : {}),
      ...(allowSwarm
        ? {
            execution_mode: {
              type: "string",
              enum: ["single", "swarm"],
              description:
                'Execution mode (Global Leader only): "single" (default) runs one executor, or "swarm" makes the task execution conversation a Swarm Coordinator spawning parallel workers. Swarm tasks must remain leaf tasks (no subtasks).',
            },
          }
        : {}),
      allow_duplicate: {
        type: "boolean",
        description:
          "Only when this really is another task of the same name: without it a task already open with this title, in this project and under this parent, is refused and named",
      },
    },
    ["title", "goal", "acceptance"],
    true,
  );
}

export function proposalText(input: ToolInput, source: ProposalSource) {
  const title = taskTitle(
    stringOf(input, "title") ?? "",
    source === "chat" ? "task" : "draft",
  );
  // Worker tools have always treated non-string description fields as absent.
  const fields =
    source === "chat"
      ? input
      : {
          goal: stringOf(input, "goal"),
          decided: stringOf(input, "decided"),
          acceptance: stringOf(input, "acceptance"),
        };
  return {
    title,
    description: withSkills(proposedDescription(fields), input),
    askedAssignee: stringOf(input, "assignee")?.trim() ?? "",
    askedProject: stringOf(input, "project")?.trim() ?? "",
  };
}

function proposedDescription(input: {
  goal?: string | undefined;
  decided?: string | undefined;
  acceptance?: string | undefined;
}): string {
  const goal = input.goal?.trim() ?? "";
  const decided = input.decided?.trim() ?? "";
  const acceptance = input.acceptance?.trim() ?? "";
  if (goal === "") {
    throw new Error("a task needs a goal");
  }
  if (acceptance === "") {
    throw new Error("a task needs to say how the work will be judged done");
  }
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

/** Validate these after resolving the executor, before looking up dependent tasks or reviews. */
export function proposalStart(input: ToolInput): {
  branchSlug?: string;
  base?: string;
  status: "backlog" | "todo";
} {
  if (input.workspace !== undefined) {
    throw new Error(
      "workspace is chosen automatically by the host (isolated worktree for Git repositories) and cannot be specified",
    );
  }
  const status = startingStatus(stringOf(input, "status"), "tool");
  const base = stringOf(input, "base")?.trim();
  const slug = branchSlug(input.branch_slug);
  return {
    status,
    ...(base !== undefined && base !== "" ? { base } : {}),
    ...(slug !== undefined ? { branchSlug: slug } : {}),
  };
}

export function proposalExecution(
  input: ToolInput,
  selected: WorkerSelection | undefined,
) {
  const review = bugReviewSpec(input.bug_review);
  return {
    ...(selected?.dispatch ? { dispatch: selected.dispatch } : {}),
    ...(review ? { bugReview: review } : {}),
    ...(selected?.modelOverride !== undefined && selected.modelOverride !== ""
      ? { modelOverride: selected.modelOverride }
      : {}),
  };
}

/** The user, as the board names whoever a call acts for. The setting is their yes; they act. */
const USER: TaskActor = { kind: "user", agentId: null };

/** What a proposal needs of the board and of the conversation. */
interface ProposalDeps {
  resolveReview?: import("./worker-runtime").ResolveReview;
  board: Pick<TaskBoard, "make" | "list" | "whereTheyWork">;
  drafts: Pick<TaskDrafts, "propose" | "made">;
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
  /** Revalidate the originating turn and read its current budget at the write boundary. */
  beforeCreate: () => ChainDepthBudgetCheck | undefined;
}

/** What a proposal left behind: the row, and the task when one was made at once. */
interface ProposalWritten {
  reviewer?: string | undefined;
  reminder?: string | undefined;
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

  /** For direct creation, write the card only after the board accepts the task. */
  async write(proposal: Proposal): Promise<ProposalWritten> {
    const { data, agentId, conversationId } = proposal;
    // All dispatch paths have resolved the executor by now. Use its checkout for
    // both duplicate detection and workspace selection, including named agents.
    const placement = (): ReturnType<TaskBoard["whereTheyWork"]> => {
      const place = this.#deps.board.whereTheyWork({
        parent: data.parentId,
        conversationId,
        projectId: data.projectId,
        machineId: this.#deps.machineForAgent?.(data.assignee ?? agentId),
      });
      if (proposal.allowDuplicate !== true) {
        requireNoDuplicate(this.#deps.board, place.projectId, data);
      }
      return place;
    };
    const places = placement();
    const assignee = data.assignee ?? agentId;
    const spec = data.bugReview;
    const review = spec
      ? await this.#deps.resolveReview?.(spec, assignee, data.modelOverride, {
          taskTier: data.dispatch?.tier,
        })
      : undefined;
    if (review) {
      data.bugReview = review.spec;
      if (review.dispatch) {
        data.bugReviewDispatch = review.dispatch;
      }
    }
    const revalidate = (): ChainDepthBudgetCheck | undefined => {
      const budget = proposal.beforeCreate();
      requireProbedPlacement(places, placement());
      return budget;
    };
    if (!this.direct) {
      const budget = revalidate();
      return {
        reviewer: review?.label,
        reminder: budget?.reminder,
        message: this.#deps.drafts.propose({
          conversationId,
          agentId,
          data,
          ...(proposal.turnMessageId === undefined
            ? {}
            : { turnMessageId: proposal.turnMessageId }),
        }),
      };
    }
    const workspace = await this.#deps.workspaceFor(
      places.projectId,
      places.directoryIds,
    );
    const budget = revalidate();
    // The user authorized direct creation. Credit the agent that proposed the work.
    const [task] = this.#deps.board.make(
      {
        tasks: [{ ...taskFromDraft(data, assignee), review }],
        conversationId,
        ...(data.parentId === undefined
          ? {}
          : { parent: data.parentId, delegated: data.delegated }),
        ...(data.projectId === undefined ? {} : { projectId: data.projectId }),
        status: landingStatus(data),
        probed: places,
        workspace,
        madeBy: agentId,
        ...(budget ? { chainDepth: budget.nextDepth } : {}),
      },
      USER,
    );
    if (task === undefined) {
      throw new Error("the proposal made no task");
    }
    return {
      task,
      reviewer: review?.label,
      reminder: budget?.reminder,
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
    (input.written.reviewer !== undefined && input.written.reviewer !== ""
      ? " Bug Review: " + input.written.reviewer + "."
      : "") +
    (input.subtaskOf === undefined
      ? ""
      : ` It is a subtask of #${input.subtaskOf.number}.`);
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
  title.trim().replaceAll(/\s+/gu, " ").toLowerCase();

/** Archived tasks may still be open. Only done and cancelled are over. */
function requireNoDuplicate(
  board: Pick<TaskBoard, "list">,
  projectId: string,
  data: TaskDraftData,
): void {
  const wanted = foldedTitle(data.title);
  const same = board
    .list({ archived: "include" })
    .find(
      (task) =>
        task.projectId === projectId &&
        (task.parentId ?? null) === (data.parentId ?? null) &&
        !finished(task.status) &&
        foldedTitle(task.title) === wanted,
    );
  if (!same) {
    return;
  }
  throw new Error(
    `#${same.number} is already open with this title [${same.status}] "${same.title}": ` +
      `this would be a second task for the same work. Say so, or pass allow_duplicate: true ` +
      `if it really is another one`,
  );
}
