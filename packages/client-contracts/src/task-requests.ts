import type {
  TaskDraftStatus,
  TaskExecutionMode,
  TaskBugReviewSpec,
  TaskWorkspaceMode,
  BoardTaskStatus,
  TaskRunStatus,
  TaskArtifactRef,
  BoardTaskView,
  TaskBoardSettings,
  BoardTaskDetail,
  TaskRunView,
} from "./tasks";
import type { TaskDispatch } from "./dispatch-tiers";
import type { TimelineSection, MessageView } from "./product";
import type { TaskActivityView } from "./task-activity";
import type { TaskStatus } from "./data";
import type {
  TaskTokenTotals,
  TaskUsageGroup,
  TaskModelUsage,
} from "./task-usage";
import type { AttachmentView } from "./attachments";

/** What a draft proposes, reading a draft written before it could say as `todo`. */
export function draftStatus(
  draft: Pick<TaskDraftData, "status">,
): TaskDraftStatus {
  return draft.status === "backlog" ? "backlog" : "todo";
}

/** `MessageView.data` of a `task_draft` row: what the user is asked to confirm. */
export interface TaskDraftData {
  bugReview?: TaskBugReviewSpec;
  bugReviewDispatch?: TaskDispatch;
  title: string;
  /** Suggested short branch name without its namespace. */
  branchSlug?: string;
  /** Markdown: goal, what was decided, acceptance, and where it came from. */
  description: string;
  /**
   * Historical drafts written before the host chose workspaces automatically may still carry this
   * field. New drafts omit it and the host resolves the workspace mode from the target directory.
   */
  workspace?: TaskWorkspaceMode | undefined;
  /**
   * Execution mode proposed by the global Leader (`"single"` when absent, or `"swarm"`).
   * Preserved across draft confirmation and immediate creation; not editable in `TaskDraftEdits`.
   */
  executionMode?: TaskExecutionMode | undefined;
  /**
   * Where the task goes on the board once confirmed, as the agent proposed it: `todo` starts its
   * first run at once, `backlog` only puts it on the board, to start when the user moves it to
   * todo. Absent on drafts written before a draft could say so, which are `todo` (`draftStatus`).
   */
  status?: TaskDraftStatus | undefined;
  /**
   * Branch, commit or `#number` of another task to start from. Omit for the default base.
   */
  base?: string | undefined;
  /**
   * The agent the work is for, when it is not the one proposing: an agent id. Absent is the
   * proposing agent, which executes it itself, as it always was.
   */
  assignee?: string | undefined;
  modelOverride?: string;
  dispatch?: TaskDispatch;
  /**
   * The tasks it will wait for, checked and resolved to ids when it was drafted and checked again
   * when it is confirmed. Absent is none, as it always was.
   */
  dependsOn?: { taskId: string; requireDone: boolean }[] | undefined;
  /** The task it will be a subtask of, checked like `dependsOn`. Absent is none. */
  parentId?: string | undefined;
  /** Set by create_subtask on the executor's own task, including drafts confirmed later. */
  delegated?: boolean;
  /**
   * The target project for this draft when explicitly chosen (for example from a general chat
   * bound to an `agent_home`, or across projects). Absent means the conversation's own projects.
   */
  projectId?: string | undefined;
  /** The user discarded it: it waits for nothing and makes no task. Absent is still waiting. */
  discarded?: boolean | undefined;
  /**
   * The host decided it, not the user: the draft waited past the `draftTimeout` setting. Set on a
   * draft the host discarded; a draft it confirmed says so on its task's timeline.
   */
  autoHandled?: "timeout" | undefined;
  /** Why the host's own confirmation failed; it keeps the draft waiting and does not try again. */
  autoFailure?: string | undefined;
  /** The Captain instruction that authorized this draft, when it came from one. */
  captainAssignmentId?: string | undefined;
  captainMessageId?: string | undefined;
  /**
   * The reply row this draft came out of — the row the agent was writing when it proposed the
   * work. The page draws the draft inside that turn rather than as a block of its own on the
   * timeline, because that is what it is: a request the turn is making of the reader. Absent on
   * rows written before a draft belonged to a turn (and on any row whose turn is not known);
   * those are drawn on their own, as they always were.
   */
  turnMessageId?: string | undefined;
}

/**
 * `MessageView.data` of a `task_card` row: the task's facts, refreshed (and the row's `revision`
 * bumped) whenever the task changes. A deleted task leaves its card behind with `deleted: true`
 * and the facts it had.
 */
export interface TaskCardData {
  dispatch?: TaskDispatch;
  /** Execution mode carried onto the chat task card; absent reads as `"single"`. */
  executionMode?: TaskExecutionMode | undefined;
  taskId: string;
  number: number;
  title: string;
  status: BoardTaskStatus;
  runStatus: TaskRunStatus | null;
  /** Where the task is linked now, which is not always the conversation the card is in. */
  conversationId: string | null;
  comments: number;
  /** The latest comment, or empty. */
  summary: string;
  artifacts: TaskArtifactRef[];
  /**
   * The reply row that proposed the task, carried over from the draft so the card stays in the
   * turn that wrote it once the draft has become a card. Absent the same way it is absent on a
   * draft, with the same meaning.
   */
  turnMessageId?: string | undefined;
  /** Captain dispatch provenance, preserved across `TaskCards.sync()` refreshes. */
  captainAssignmentId?: string | undefined;
  captainRound?: number | undefined;
  captainNote?: string | undefined;
  taskNumber?: number | undefined;
  deleted?: true;
}

/* ------------------------------------------------------------------ sections */

/** `tasks`: eager. `list` is the board, without the archived tasks, which are `archived`. */
export interface TaskListSections {
  list: BoardTaskView[];
  /** Archived tasks, the one archived last first. Absent from an older host. */
  archived?: BoardTaskView[];
  /** Absent from an older host. */
  settings?: TaskBoardSettings;
}
/** `tasks.<id>`: registered for every task, from startup or from its creation, until it is deleted. */
export interface TaskDetailSections {
  /** Read-only transcript for historic tasks with no project to host a conversation. */
  timeline?: TimelineSection;
  task: BoardTaskDetail;
  /** Full subscriptions receive the activity log in insertion order. */
  activity?: TaskActivityView[];
  /** Compact subscriptions receive the actual run_started times instead. */
  runStarts?: Record<string, number>;
  /**
   * The tokens its runs used, its subtasks' included (`tasks.usage` with `includeSubtasks`). Pushed
   * again when a run ends or a generation of one is counted, here and on every task above it.
   * Absent from an older host.
   */
  usage?: TaskUsageView;
  /**
   * The plan its executor keeps with `create_step` / `update_step`, as it stood in the session of
   * the executor's latest run: the last known state once the run is over. Empty when the task has
   * not run, or its run made no steps. Read only. Absent from an older host.
   */
  steps?: TaskStepView[];
}

/* ------------------------------------------------------------------ steps */

export type TaskStepStatus = TaskStatus;

/** One step of an executor's plan, in the order it made them. */
export interface TaskStepView {
  /** The session's own id for it (`t1`, `t2`…), never reused in that session. */
  id: string;
  content: string;
  status: TaskStepStatus;
}

/** One run's tokens. Only a run that got a session is here: a run that never started used nothing. */
export interface TaskRunUsage {
  runId: string;
  taskId: string;
  /** The agent that worked in it: the task's executor, or the reviewer. */
  agentId: string | null;
  /** A review or a historical mention. */
  mentioned: boolean;
  status: TaskRunStatus;
  startedAt: number | null;
  finishedAt: number | null;
  /** Null: the run has no token data (its runtime said nothing, or it ran before counting began). */
  tokens: TaskTokenTotals | null;
  /** The models that answered in it, the most tokens first. */
  models: { provider: string; model: string; tokens: TaskTokenTotals | null }[];
}

/**
 * `tasks.usage`: what a task's runs used, in tokens. Every run of the task is counted (the
 * executor's and any separate reviews), and with `includesSubtasks` those of every task
 * under it, at any depth. Each run belongs to exactly one task, so the sums are of distinct runs and
 * nothing is counted twice; `taskIds` says which tasks went in.
 */
export interface TaskUsageView {
  taskId: string;
  includesSubtasks: boolean;
  taskIds: string[];
  /** Everything together. `totals.runsWithoutData` is the runs with no token data. */
  totals: TaskUsageGroup;
  /** By the model that answered, the most tokens first. */
  models: TaskModelUsage[];
  /** Oldest first. */
  runs: TaskRunUsage[];
}

/* ------------------------------------------------------------------ actions */

/** What may be changed about a task, and what a draft may be edited to on its way to the board. */
export interface TaskFields {
  title?: string;
  description?: string;
  /**
   * Files the description carries (`tasks.attach`), by id: claimed (or kept, when an earlier
   * description already named them) in the write that records the description. Absent leaves the
   * files as they are; `[]` clears them from the description (their bytes stay until the task goes).
   * Only read when `description` is set.
   */
  attachments?: string[];
  /** Claim a new task's files only if its backlog description is still untouched. */
  initialAttachments?: boolean;
  status?: BoardTaskStatus;
  /** Manually pin or unpin this task for priority triage. */
  pinned?: boolean;
}

/**
 * What the user may change about a draft on its way to the board: the fields a task has
 * (`TaskFields`), and who does the work and which project it targets, which only a draft's
 * confirmation names (a task keeps its executor).
 */
export interface TaskDraftEdits extends TaskFields {
  bugReview?: TaskBugReviewSpec | null;
  /** A replacement for the proposed branch slug. An empty string clears it. */
  branchSlug?: string;
  /** The agent that does it: an id, or the name as the user typed it. Absent is the draft's own. */
  assignee?: string;
  modelOverride?: string | null;
  /** Target project id override; absent keeps the draft's or conversation's own project. */
  projectId?: string;
}

export interface TaskResults {
  create: { tasks: BoardTaskDetail[] };
  createSubtask: { task: BoardTaskDetail };
  update: { task: BoardTaskDetail };
  delete: { taskId: string };
  link: { task: BoardTaskDetail };
  linkPullRequest: { url: string };
  confirmDraft: { task: BoardTaskDetail; message: MessageView };
  discardDraft: { message: MessageView };
  skipBugReview: { task: BoardTaskDetail };
  interrupt: { task: BoardTaskDetail };
  stop: { task: BoardTaskDetail; stoppedWorkers: string[] };
  enableSwarm: { task: BoardTaskDetail };
  rerun: { task: BoardTaskDetail; run: TaskRunView };
  addDependency: { task: BoardTaskDetail };
  removeDependency: { task: BoardTaskDetail };
  setParent: { task: BoardTaskDetail };
  list: { tasks: BoardTaskView[] };
  archive: { task: BoardTaskDetail };
  unarchive: { tasks: BoardTaskDetail[] };
  setSettings: { settings: TaskBoardSettings };
  workspaceFor: { mode: TaskWorkspaceMode };
  usage: { usage: TaskUsageView };
  attach: { attachment: AttachmentView | null };
  unattach: { removed: boolean };
  attachment: { contentType: string; data: string };
}

/** A task branch is public once pushed. Accept only a short, deliberately supplied label. */
export function isTaskBranchSlug(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 64 &&
    /^[a-z][a-z0-9]*(?:-[a-z0-9]+){1,4}$/u.test(value) &&
    !/^(?:task-\d|sk-|gh[opusr]-|github-pat-|glpat-|xox[baprs]-)/u.test(value)
  );
}

/** A namespace, without a trailing slash. */
export function isTaskBranchPrefix(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 48 &&
    /^[a-z0-9]+(?:[-/][a-z0-9]+)*$/u.test(value) &&
    !/(?:^|\/)task-\d/u.test(value) &&
    !/^(?:refs|head|main|master|dev|origin)(?:\/|$)/u.test(value)
  );
}
