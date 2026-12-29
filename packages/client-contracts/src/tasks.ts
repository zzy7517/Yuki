/**
 * The task board: the `tasks` target and one `tasks.<id>` target per task.
 *
 * A task is a piece of work the user can see and move: a number (so a conversation can say "#12"
 * and mean one task forever), a status, an executor, and a timeline of what happened to it. This is
 * the product's board, not the session's own todo list (`Task` in `data.ts`): the two have nothing
 * in common but the word.
 *
 * Tasks are created by agents (`draft_task`, `create_task`, `create_subtask`) with an optional
 * `assignee`, or by the user via `tasks.create` with an explicit `assignee`. A task's executor is
 * `assigneeAgentId ?? createdBy.agentId`, fixed at creation time: every run is a session of that
 * agent in the task's workspace. The user sends messages through `conversations.send` on
 * `executionConversationId`. Only the executor receives them. The task timeline keeps events
 * for the board, the inbox and MCP tools.
 *
 * `tasks` publishes the board. Each `tasks.<id>` target carries the task's details.
 * The source chat receives the result through `originConversationId`. A
 * draft an agent proposes is a row of that conversation's timeline (`task_draft`) that becomes
 * the task's card (`task_card`) when the user confirms it.
 *
 * Times are epoch milliseconds. Names carry a `Board`/`Task` prefix because `Task` and
 * `TaskStatus` already mean the session's todo items.
 */
import type {
  TaskDispatch,
  TaskDispatchTiersConfig,
  TaskDispatchTiersByHost,
  DefaultBugReviewer,
  DefaultBugReviewerByHost,
  TaskDispatchTier,
} from "./dispatch-tiers";
import type { TaskTokenTotals } from "./task-usage";
import type { AgentRuntime } from "./agent-runtime";
import type { ThinkingLevel } from "./data";
import type { AttachmentView } from "./attachments";

/* ------------------------------------------------------------------ views */

export const TASK_NEXT_ACTIONS = [
  "answer_question",
  "unblock",
  "review",
  "fix_failure",
  "in_progress",
  "queued",
  "later",
  "backlog",
  "done",
] as const;

/**
 * What the human or system needs to do next on a task, decoupled from task priority
 * (`pinned` and `downstreamBlockCount`).
 */
export type TaskNextAction = (typeof TASK_NEXT_ACTIONS)[number];

/** Derive the canonical next action from task status, run status, and open question facts. */
export function deriveTaskNextAction(input: {
  status: BoardTaskStatus;
  runStatus?: TaskRunStatus | null | undefined;
  hasQuestion?: boolean | undefined;
  waitingOnCount?: number | undefined;
}): TaskNextAction {
  if (input.status === "done" || input.status === "cancelled") {
    return "done";
  }
  if (input.status === "later") {
    return "later";
  }
  if (input.hasQuestion === true) {
    return "answer_question";
  }
  if (input.runStatus === "failed" || input.runStatus === "interrupted") {
    return "fix_failure";
  }
  if (input.status === "blocked") {
    return "unblock";
  }
  if (input.status === "in_review") {
    return "review";
  }
  if (input.status === "backlog") {
    return "backlog";
  }
  if (
    input.runStatus === "queued" ||
    (input.waitingOnCount !== undefined && input.waitingOnCount > 0)
  ) {
    return "queued";
  }
  return "in_progress";
}

/**
 * Priority score decoupled from next action: manually pinned tasks rank highest, followed by
 * tasks blocking active downstream dependents.
 */
export function computeTaskPriorityScore(input: {
  pinned?: boolean | undefined;
  downstreamBlockCount?: number | undefined;
}): number {
  const pinnedBonus = input.pinned === true ? 1000 : 0;
  const downstream = Math.max(0, input.downstreamBlockCount ?? 0);
  return pinnedBonus + downstream;
}

/** Execution mode of a task: one executor or a Swarm Coordinator with parallel workers. */
export const TASK_EXECUTION_MODES = ["single", "swarm"] as const;
export type TaskExecutionMode = (typeof TASK_EXECUTION_MODES)[number];

/**
 * Whether a task may be switched one-way from single mode into Swarm mode.
 * Both host validation (which additionally checks live project/agent state) and client UI
 * controls share this predicate.
 */
export function isTaskSwarmSwitchable(task: {
  executionMode?: TaskExecutionMode | undefined;
  status: BoardTaskStatus;
  archivedAt?: number | null | undefined;
  subtasks?: { total: number; done: number } | null | undefined;
  children?:
    | readonly ({
        taskId?: string | undefined;
        status?: BoardTaskStatus | undefined;
      } & Partial<TaskRefView>)[]
    | undefined;
  bugReview?:
    | {
        reviewTaskId?: string | null | undefined;
        phase?: BugReviewPhase | undefined;
      }
    | null
    | undefined;
  bugReviewTargetId?: string | null | undefined;
  bugReviewTarget?: unknown;
  assigneeAgentId?: string | null | undefined;
  createdBy?: (Pick<TaskActor, "agentId"> & Partial<TaskActor>) | undefined;
  projectId?: string | null | undefined;
}): boolean {
  const executor = executorOf(task);
  const rawReviewTaskId = task.bugReview?.reviewTaskId;
  const reviewTaskId =
    rawReviewTaskId !== undefined &&
    rawReviewTaskId !== null &&
    rawReviewTaskId !== ""
      ? rawReviewTaskId
      : null;
  const hasRegularChildren =
    task.children?.some(
      (child) => reviewTaskId === null || child.taskId !== reviewTaskId,
    ) === true;
  const bugReviewCountedInSubtasks =
    reviewTaskId !== null &&
    (task.children !== undefined
      ? task.children.some(
          (child) =>
            child.taskId === reviewTaskId && child.status !== "cancelled",
        )
      : task.bugReview?.phase !== "cancelled");
  const regularSubtaskTotal = Math.max(
    0,
    (task.subtasks?.total ?? 0) - (bugReviewCountedInSubtasks ? 1 : 0),
  );
  return (
    task.executionMode !== "swarm" &&
    (task.archivedAt === undefined || task.archivedAt === null) &&
    task.status !== "done" &&
    task.status !== "cancelled" &&
    !hasRegularChildren &&
    regularSubtaskTotal === 0 &&
    (task.bugReviewTargetId === undefined || task.bugReviewTargetId === null) &&
    (task.bugReviewTarget === undefined || task.bugReviewTarget === null) &&
    executor !== null &&
    executor !== "" &&
    task.projectId !== undefined &&
    task.projectId !== null &&
    task.projectId !== ""
  );
}

/**
 * Whether a task may be manually pinned. Archived, parked (`later`), completed, and cancelled
 * tasks are never pinnable; both host normalization and client controls share this predicate.
 */
export function isTaskPinnable(task: {
  status: BoardTaskStatus;
  archivedAt?: number | null | undefined;
}): boolean {
  return (
    task.archivedAt == null &&
    task.status !== "later" &&
    task.status !== "done" &&
    task.status !== "cancelled"
  );
}

/** Stable comparator placing pinned tasks ahead of unpinned tasks. */
export function compareTaskPinned(
  a: { pinned?: boolean | undefined },
  b: { pinned?: boolean | undefined },
): number {
  return Number(b.pinned === true) - Number(a.pinned === true);
}

export const TASK_STATUSES = [
  "backlog",
  "todo",
  "in_progress",
  "in_review",
  "later",
  "done",
  "blocked",
  "cancelled",
] as const;
export type BoardTaskStatus = (typeof TASK_STATUSES)[number];

/** Where the executor works: a git worktree of its own, or the project's directory itself. */
const TASK_WORKSPACE_MODES = ["worktree", "local"] as const;

/**
 * A branch or commit to start from. The host resolves a task reference using
 * the upstream task's workspace. Null requests the default base.
 */
export type TaskBaseBranch = string | null;
export type TaskWorkspaceMode = (typeof TASK_WORKSPACE_MODES)[number];

/** Starting and running occupy a machine. A queued run is active but still waiting. */
export const EXECUTING_RUN_STATUSES = ["starting", "running"] as const;

export const ACTIVE_RUN_STATUSES = [
  "queued",
  ...EXECUTING_RUN_STATUSES,
] as const;

/** A run waits, executes, then ends. */
const TASK_RUN_STATUSES = [
  ...ACTIVE_RUN_STATUSES,
  "completed",
  "failed",
  "interrupted",
] as const;
export type TaskRunStatus = (typeof TASK_RUN_STATUSES)[number];

export function isExecutingRunStatus(
  status: TaskRunStatus | null | undefined,
): boolean {
  return (EXECUTING_RUN_STATUSES as readonly unknown[]).includes(status);
}

export function isActiveRunStatus(
  status: TaskRunStatus | null | undefined,
): boolean {
  return (ACTIVE_RUN_STATUSES as readonly unknown[]).includes(status);
}

/**
 * How a comment reaches an agent that is already running. `steer` joins the turn in flight (and
 * is what a comment means when it does not say). `queue` waits until that turn ends, then starts
 * another in the same session. `restart` stops the turn and starts a new session on this comment.
 * `record` keeps the comment and starts nobody.
 */
export const COMMENT_DELIVERIES = [
  "steer",
  "queue",
  "restart",
  "record",
] as const;
export type CommentDelivery = (typeof COMMENT_DELIVERIES)[number];

/**
 * Why a queued run waits: the task's previous run, the tasks it depends on (`dependsOn` says which
 * are not resolved yet), or the machine being away.
 */
const TASK_QUEUE_REASONS = [
  "task_busy",
  "waiting_deps",
  "machine_offline",
] as const;
export type TaskQueueReason = (typeof TASK_QUEUE_REASONS)[number];

/**
 * Where one dependency stands: the task it waits for is in review or done (`resolved`; done only
 * when the edge requires it), not yet (`waiting`), or was cancelled and never will be
 * (`cancelled`: the user decides).
 */
export type TaskDependencyState = "resolved" | "waiting" | "cancelled";

/** Another task, as a task names it: enough to show it and go to it. */
export interface TaskRefView {
  taskId: string;
  number: number;
  title: string;
  status: BoardTaskStatus;
}

/**
 * Something a task's work still waits for: its own edge or a parent's (`via` names that parent),
 * not resolved yet (`waiting`) or never to be (`cancelled`).
 */
export interface TaskWaitView extends TaskRefView {
  state: Exclude<TaskDependencyState, "resolved">;
  /** The parent whose dependency this is, inherited; null for the task's own. */
  via: number | null;
}

/** One edge of the task graph, from the side of the task that reads it. */
export interface TaskDependencyView {
  /** The task at the other end: the one waited for, or the one waiting. */
  taskId: string;
  number: number;
  title: string;
  status: BoardTaskStatus;
  /** Only `done` resolves this edge; else `in_review` does too. */
  requireDone: boolean;
  state: TaskDependencyState;
}

/** Who did something to a task. `agentId` is set for an agent (which may have been deleted since). */
export interface TaskActor {
  kind: "user" | "agent" | "system";
  agentId: string | null;
}

/**
 * The agent that executes a task: the assignee when one was named (a draft can be written on
 * someone else's behalf), else the maker.
 */
export function executorOf(task: {
  assigneeAgentId?: string | null | undefined;
  createdBy?: Pick<TaskActor, "agentId"> | undefined;
}): string | null {
  return task.assigneeAgentId ?? task.createdBy?.agentId ?? null;
}

/**
 * Lightweight live activity signal emitted on the `tasks` target (`retain: false`) so sidebars
 * reflect when a task's current executor is actively working (thinking, tool calls, streaming
 * text, subagents, local or SSH remote) versus paused for user input or stopped, without
 * subscribing to every execution conversation's transcript.
 */
export const TASK_OUTPUT_EVENT = "output" as const;

/** Minimum interval between repeated `"active"` refresh frames while a run emits live events. */
export const TASK_OUTPUT_REFRESH_MS = 250;

/** Legacy silence window constant retained for older protocol consumers. */
export const TASK_OUTPUT_IDLE_MS = 1000;

/** Legacy client silence window constant retained for older protocol consumers. */
export const TASK_OUTPUT_CLIENT_IDLE_MS = 1300;

export interface TaskOutputEvent {
  taskId: string;
  runId: string;
  state: "active" | "idle";
}

/** One stretch in a single status. Only the current stretch can be open. */
export interface TaskWaitPeriod {
  status: "in_review" | "later";
  start: number;
  end?: number;
}

/** A task as the board lists it. */
export interface BoardTaskView {
  id: string;
  /** Never reused, not even after the task is deleted. */
  number: number;
  title: string;
  status: BoardTaskStatus;
  /**
   * Who made it, and so who executes it when it is an agent and `assigneeAgentId` is null. Tasks
   * created by the user via `tasks.create` have `kind: "user"` and an explicit `assigneeAgentId`;
   * legacy tasks made before tasks ran have `kind: "user"` and `assigneeAgentId: null`, leaving
   * them as notes on the board with no executor.
   */
  createdBy: TaskActor & { kind: "user" | "agent" };
  /**
   * The agent that executes it, when that is not the maker: a draft can be written on someone
   * else's behalf. Null (or a task made before this field) is the maker, as it always was.
   */
  assigneeAgentId: string | null;
  modelOverride?: string;
  dispatch?: TaskDispatch;
  /** Original proposal chat, unchanged by relinking. Older boards only send conversationId. */
  originConversationId?: string | null;
  /** Legacy Worker proposal made in this task’s execution chat. Navigation only. */
  originTaskId?: string;
  /** The conversation it is discussed in, if linked. */
  conversationId: string | null;
  /**
   * The project it belongs to. Said on the board's rows too (Yuki's own), so a page can pick a
   * project's tasks out of the list, and counted once there however many of its directories the
   * task works in; absent from a host that does not say it here.
   */
  projectId?: string | null;
  /** The execution machine this task runs on (especially relevant for cross-machine Git projects). */
  machineId?: string | null;
  /** Repository ids of a Git project that this task targets, in order. */
  repoIds?: string[];
  /**
   * Every project it works in, the first one first, for a client older than `directoryIds`. A
   * task belongs to one project now, so this holds that one (`projectId`).
   */
  projectIds?: string[];
  /**
   * The directories of that project it works in, the first one first: one git worktree of its own
   * in each, or the directory of each, and its session starts in the first. Absent from a host
   * older than this field, and from a task with no project, which the page reads as the one
   * directory of the project in `projectId`.
   */
  directoryIds?: string[];
  /**
   * Where its runs work: the project's directory or a git worktree of it. Absent from a host older
   * than this field, which the page reads as not known.
   */
  workspaceMode?: TaskWorkspaceMode;
  /**
   * How this task executes: one executor (`"single"`, default when absent on older hosts) or a
   * Swarm Coordinator managing parallel workers (`"swarm"`, one-way).
   */
  executionMode?: TaskExecutionMode;
  /** The Captain instruction that authorized this task, when it came from one. */
  captainAssignmentId?: string | null;
  captainMessageId?: string | null;
  /** The id of its executor's newest run; null before the first. Absent from an older host. */
  runId?: string | null;
  /** The status of its newest run; null before the first. */
  runStatus: TaskRunStatus | null;
  /**
   * Why its newest run waits while it is `queued`, as its page says of the run (`TaskRunView`);
   * null when nothing waits. Absent from an older host.
   */
  queueReason?: TaskQueueReason | null;
  /**
   * When its executor's newest run started (or was queued, before it starts); null before the
   * first. Review runs are counted separately. Absent from an older
   * host.
   */
  runStartedAt?: number | null;
  /** End of the same executor run. Omitted if it never started, is live, or the host predates timing. */
  runFinishedAt?: number;
  /**
   * The tasks it waits for: its first run (and a rerun) starts only once every one is resolved.
   * Absent from a host older than dependencies, which is none.
   */
  dependsOn?: TaskDependencyView[];
  /**
   * What its work still waits for, its parents' dependencies included: what the board says
   * "waiting for #12" with. Empty when it may start.
   */
  waitingOn?: TaskWaitView[];
  /** The task it is a subtask of. */
  parentId?: string | null;
  /** Set on a Bug Review subtask: identifies the parent task whose worktree it reviews read-only. */
  bugReviewTargetId?: string | null;
  /** The executor delegated work and retains its own run and status. Older parents summarize a plan. */
  runsWithChildren?: boolean;
  /** Subtask progress excludes cancelled work, including for independently running parents. */
  subtasks?: { total: number; done: number } | null;
  comments: number;
  createdAt: number;
  /** Latest transition into done, only while done. Absent on older hosts or without a status record. */
  completedAt?: number;
  /** Review and deferred periods since the last reopening, in event order. Optional on older hosts. */
  waitPeriods?: TaskWaitPeriod[];
  /** Newest active timeline entry, excluding maintenance and pure transitions into later/done/cancelled. Absent on older hosts. */
  lastActivityAt?: number;
  /** Moves on active changes, comments, and artifacts; pure transitions into later/done/cancelled preserve it so the board order does not jump. */
  updatedAt: number;
  /** Manually pinned by the user as high priority (decoupled from status / nextAction). */
  pinned?: boolean;
  /** Number of non-finished downstream tasks currently waiting on this task. */
  downstreamBlockCount?: number;
  /** Decoupled next action for triage and inbox displays. */
  nextAction?: TaskNextAction;
  /**
   * When it was archived: put away from the board's lists, still itself everywhere else (its page,
   * `#N`, dependencies, a parent's progress). Null, or absent from an older host, is on the board.
   * Anything new on its timeline, or a status moved off done or cancelled, brings it back.
   */
  archivedAt?: number | null;
  /** Who archived it: `auto` (the host, for a quiet done or cancelled task), `user`, or an agent's id. */
  archivedBy?: string | null;
  /**
   * What its own runs used, in brief: what a card or a row says. Null before its first run that
   * got a session (it used nothing, and says nothing). Absent from a host older than this field.
   * The whole breakdown is the task's `usage` section.
   */
  usage?: TaskUsageBrief | null;
  /**
   * The same with every task under it, at any depth, for a task that has subtasks: a parent does
   * no work of its own, so its card says this. Null when none of them has run; absent for a task
   * without subtasks (and from an older host).
   */
  usageWithSubtasks?: TaskUsageBrief | null;
}

/** A task's usage, as a card or a list row says it. */
export interface TaskUsageBrief {
  /** Null: not one of its runs reported tokens ("no token data", never 0). */
  tokens: TaskTokenTotals | null;
  /** The model that answered with the most tokens; null without data. */
  model: string | null;
  /** How many models answered: a card says the first, and `+N` for the rest. */
  models: number;
  runs: number;
  runsWithoutData: number;
  /**
   * The session of a run going now, where its live rate is (`sessions.<id>.metrics`); null when
   * none is.
   */
  liveSessionId: string | null;
}

/** Which tasks a list holds: those on the board (the default), only the archived ones, or both. */
export const TASK_ARCHIVED_FILTERS = ["only", "include"] as const;
export type TaskArchivedFilter = (typeof TASK_ARCHIVED_FILTERS)[number];

/** How many quiet days put a done or cancelled task away, as the setting offers; null is never. */
export const TASK_ARCHIVE_DAYS = [3, 7, 30] as const;
export type TaskArchiveDays = (typeof TASK_ARCHIVE_DAYS)[number];
export const DEFAULT_TASK_ARCHIVE_DAYS: TaskArchiveDays = 7;

/** What a draft nobody decided on is made into when its wait runs out: a task, or nothing. */
export const TASK_DRAFT_TIMEOUT_ACTIONS = ["accept", "discard"] as const;
type TaskDraftTimeoutAction = (typeof TASK_DRAFT_TIMEOUT_ACTIONS)[number];
/** How many minutes a draft may wait, as the setting offers. */
export const TASK_DRAFT_TIMEOUT_MINUTES = {
  min: 1,
  max: 1440,
  default: 10,
} as const;

/** The host's own decision for a draft that waited too long; off by default. */
export interface TaskDraftTimeout {
  enabled: boolean;
  /** Whole minutes from `TASK_DRAFT_TIMEOUT_MINUTES.min` to `.max`. */
  minutes: number;
  /** `accept` confirms it as it stands, so the task starts; `discard` makes no task. */
  action: TaskDraftTimeoutAction;
}

/** The board's own settings, on `tasks`. */
export interface TaskBoardSettings {
  /** Namespace for new task branches, without a trailing slash. */
  branchPrefix?: string;
  /** Days a done or cancelled task stays quiet before the host archives it; null never does. */
  archiveAfterDays: TaskArchiveDays | null;
  /** Whether a finished task's result wakes the agent that made it, to review and follow up. Off by default. */
  reactToResults: boolean;
  /** Whether the agent that made a task answers its executor's questions before the user is asked. */
  autoAnswerAsks: boolean;
  /**
   * Whether an agent's proposal becomes the task at once instead of waiting in a draft for the
   * user: off, the proposal is a card to confirm, edit or discard; on, the task is made and its
   * card says so. Absent from a host that predates it, which is off (`false`).
   */
  createTasksDirectly?: boolean | undefined;
  /** What happens to a draft nobody confirmed or discarded in time. Absent from a host that predates it. */
  draftTimeout?: TaskDraftTimeout | undefined;
  /** Absent on older hosts. Legacy global routing table (fallback when a host has no override). */
  dispatchTiers?: TaskDispatchTiersConfig;
  /** Per-machine dispatch routing tables keyed by machineId. Absent on older hosts. */
  dispatchTiersByHost?: TaskDispatchTiersByHost;
  /** Optional custom guidance telling dispatchers how to pick a difficulty tier. Empty string uses defaults. Absent on older hosts. */
  dispatchPrompt?: string;
  /** Applied only on opt-in. Legacy global default reviewer (fallback when a host has no override). */
  defaultBugReviewer?: DefaultBugReviewer | null;
  /** Per-machine default bug reviewer keyed by machineId. Absent on older hosts. */
  defaultBugReviewerByHost?: DefaultBugReviewerByHost;
}

/** The newest version of an artifact published for a task. */
export interface TaskArtifactRef {
  artifactId: string;
  title: string;
  version: number;
  kind?: import("./artifacts").ArtifactKind | undefined;
  filename?: string | undefined;
  size?: number | undefined;
  updatedAt?: number | undefined;
}

export type TaskBaseSyncStatus =
  | "fast_forwarded"
  | "up_to_date"
  | "cached_remote"
  | "local_ahead"
  | "no_upstream"
  | "fixed";

/** How a newly created worktree's starting commit was resolved and synced with its upstream. */
export interface TaskBaseSyncView {
  status: TaskBaseSyncStatus;
  baseRef: string | null;
  localBranch?: string | undefined;
  upstream?: string | undefined;
  startCommit: string;
  previousCommit?: string | undefined;
  note: string;
}

/**
 * Where a task's runs work: the project's directory, or a git worktree of it. A run whose agent is
 * pinned to another machine than the project's has neither there and works in that machine's home
 * instead; `TaskRunView.workspace` says where a run really worked.
 */
export interface TaskWorkspace {
  mode: TaskWorkspaceMode;
  /** Where the worktree starts: a branch or commit the proposer named; null is the project checkout's HEAD. */
  base: TaskBaseBranch;
  /** The resolved base ref recorded when the worktree was created (e.g. `upstream/develop`). */
  baseRef?: string | null;
  /** The exact commit SHA the worktree HEAD started from when created. */
  baseCommit?: string | null;
  /** How the starting commit was synced or kept when the worktree was first created. */
  baseSync?: TaskBaseSyncView | null;
  /** The worktree's directory, once a run has made it; kept after the run. */
  path: string | null;
  /** Recorded branch to display as-is. Null before allocation or in local mode. */
  branch: string | null;
}

/**
 * Where a task's runs work in one of its directories: a task with several has one of these for
 * each, in the order of its `directoryIds`.
 */
export type ProjectWorkspace = {
  /** The project it belongs to: the one in `BoardTaskView.projectId`, as it always was. */
  projectId: string;
  /** The directory of that project this one is; absent from a host older than the field. */
  directoryId?: string;
} & TaskWorkspace;

/** One attempt of the executor at the task, in the task's session; its transcript is its log. */
export interface TaskRunView {
  role?: "executor" | "reviewer" | "bug_review";
  id: string;
  /** Null for the executor. A separate review or historical mention keeps its agent id. */
  agentId: string | null;
  status: TaskRunStatus;
  /** Why it waits, while it is `queued`. */
  queueReason: TaskQueueReason | null;
  /** The machine the run works on: its agent's, when pinned to one; else the project's. */
  machineId: string | null;
  /** The session it works in (`sessions.<id>` is its live transcript); null until it has started. */
  sessionId: string | null;
  /** Runtime title or generated fallback for this run's session, absent on older hosts or until named. */
  sessionTitle?: string;
  /**
   * The run whose session this one carries on, when it was woken by a comment instead of opening a
   * session of its own. Two runs with one session read as one line of work: the second knows what
   * the first did. `tasks.rerun` never sets it — a rerun forgets.
   */
  continuesRunId: string | null;
  /** The directory the session works in. */
  workspace: string | null;
  /** It was reminded once that a run ends with `finish_task`. */
  nudged: boolean;
  error: string | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

export type BugReviewPhase =
  | "idle"
  | "reviewing"
  | "waiting_fix"
  | "passed"
  | "escalated"
  | "cancelled";
export type BugReviewVerdict = "needs_fix" | "clean";
export interface BugReviewFinding {
  id: string;
  severity: "blocker" | "major" | "nit";
  file: string;
  line?: number;
  title: string;
  evidence: string;
  suggestion?: string;
}

export type { DefaultBugReviewer } from "./dispatch-tiers";

export interface TaskBugReviewSpec {
  enabled: true;
  assignee?: string;
  tier?: TaskDispatchTier;
  runtime?: AgentRuntime;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  maxRounds?: number;
}

export interface TaskBugReviewView {
  spec: TaskBugReviewSpec;
  agentId: string;
  conversationId: string | null;
  /** Real subtask backing this review; null/absent on legacy attached-run records. */
  reviewTaskId?: string | null;
  /** Display number (#N) of the Bug Review subtask when backed by a real subtask. */
  reviewTaskNumber?: number | null;
  phase: BugReviewPhase;
  round: number;
  maxRounds: number;
  verdict: BugReviewVerdict | null;
  summary: string | null;
  findings: BugReviewFinding[];
  fixedCount: number;
  warning: string | null;
}

/** Parent review state projected onto a Bug Review subtask's own detail page. */
export interface TaskBugReviewTargetView {
  taskId: string;
  number: number;
  title: string;
  review: TaskBugReviewView;
}

export const MAX_TASK_PULL_REQUESTS = 32;

/** A task with what only its own page needs. */
export interface BoardTaskDetail extends BoardTaskView {
  /** Explicit task links in insertion order, independent of checkout and delivery. */
  pullRequestLinks?: string[];
  bugReview?: TaskBugReviewView | undefined;
  /** Present on a Bug Review subtask: points back to the parent task and exposes review state/findings. */
  bugReviewTarget?: TaskBugReviewTargetView | undefined;
  /** Private execution chat, separate from the conversation that requested the work. */
  executionConversationId?: string;
  description: string;
  /**
   * The files its description carries (`tasks.attach`), as a comment's `data.attachments` does.
   * Absent from a host older than this field: the page reads that as none.
   */
  descriptionAttachments?: AttachmentView[];
  artifacts: TaskArtifactRef[];
  /** The project the executor works in; null when the project is gone (or for a note). */
  projectId: string | null;
  /** The first of `workspaces`: where a run's session starts. */
  workspace: TaskWorkspace;
  /**
   * Where its runs work in each of its directories, in the order of `directoryIds` (the first one
   * first). Absent from a host older than this field, and from a task with no project, which the
   * page reads as the one in `workspace`.
   */
  workspaces?: ProjectWorkspace[];
  /** The conversation the task was proposed in: where the executor posts its result. */
  originConversationId: string | null;
  /** Oldest first. */
  runs: TaskRunView[];
  /** The tasks that wait for this one; `state` is where each of their edges to it stands. */
  dependents?: TaskDependencyView[];
  /** Its subtasks, oldest first. */
  children?: TaskRefView[];
  /** Its parent, the parent's parent and so on, the top first: a breadcrumb. */
  ancestors?: TaskRefView[];
}

/**
 * What happened to a task. `data` by kind: `created` has the `status` it started with (and the
 * `draftId` it was confirmed from); `status` has `from`, `to` and, when the host moved it by
 * itself, `reason` (`statusEntry`); `title` has `from` and `to` (`titleEntry`); `conversation` has
 * `from` and `to` (conversation ids or null, `conversationEntry`); `comment` has its text in
 * `body` (and, when files came with it, `attachments`: `AttachmentView[]`; `imagesUnseenBy`: the
 * agents it was handed to whose model takes no images, so they got its pictures as files only),
 * with `delivery`, `mentions` and `clientId` beside it (`commentEntry`); `description` says
 * only that it changed; `artifact` has `artifactId`, `title` and `version`. The `run_*` kinds are a
 * run's life (`runId` names it): `run_started` has the `workspace` it works in, `run_failed` and
 * `run_interrupted` say why in `body`. `dependency` is the graph: `action` (`added`, `removed`,
 * `required` when `requireDone` changed, `deleted` when the task waited for was deleted, `blocked`
 * when it was cancelled and the task stopped, `unblocked` when that was undone), and the task at the
 * other end as `taskId`, `number`, `title`, with `requireDone`. It has no `body`: each reader says
 * it in its own language from `data` (`dependencyEntry`); an entry written before that has its
 * words, in English, in `body`.
 * A `status` entry the system wrote because of a cancelled dependency has `reason:
 * "dependency_cancelled"`: only such a block is undone by the system.
 * `parent` is on a task whose parent changed (`from`, `to`: task refs or null, and `deleted` when
 * the parent left because it was deleted); `subtask` on the parent (`action`: `added`, `removed`,
 * `deleted`, with the subtask as `taskId`, `number`, `title`; or `all_cancelled`). Like
 * `dependency`, neither has a `body` (`parentEntry`, `subtaskEntry`). A `status` entry the system
 * wrote because the subtasks moved has `reason: "subtasks"` (or `"all_cancelled"`).
 * `archived` and `unarchived` are the task put away and brought back (`archivedEntry`,
 * `unarchivedEntry`); like the graph's kinds they have no `body`.
 */
export const TASK_ACTIVITY_KINDS = [
  "created",
  "comment",
  "status",
  "title",
  "description",
  "conversation",
  "artifact",
  "run_queued",
  "run_started",
  "run_completed",
  "run_failed",
  "run_interrupted",
  "run_nudged",
  "dependency",
  "parent",
  "subtask",
  "archived",
  "unarchived",
] as const;
export type TaskActivityKind = (typeof TASK_ACTIVITY_KINDS)[number];

/** What a `dependency` entry's `data` says, when it says it (see `TaskActivityKind`). */
export interface TaskDependencyEntry {
  action:
    | "added"
    | "removed"
    | "required"
    | "deleted"
    | "blocked"
    | "unblocked";
  /** The task at the other end; absent for `unblocked`. */
  number: number | null;
  /** Its id; null for `unblocked`, and for an entry written before the host kept it. */
  taskId: string | null;
  title: string;
  requireDone: boolean;
}

/* ------------------------------------------------------------------ timeline rows */

/** The statuses a draft may propose: made and started, or made and kept for later. */
const TASK_DRAFT_STATUSES = ["todo", "backlog"] as const;
export type TaskDraftStatus = (typeof TASK_DRAFT_STATUSES)[number];
