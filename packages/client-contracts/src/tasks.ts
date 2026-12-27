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
  DefaultBugReviewer,
  DefaultBugReviewerByHost,
  TaskDispatch,
  TaskDispatchTier,
  TaskDispatchTiersByHost,
  TaskDispatchTiersConfig,
} from "./dispatch-tiers";
import type { ThinkingLevel, TaskStatus } from "./data";
import type {
  AgentRuntime,
  AttachmentView,
  MessageView,
  TimelineSection,
} from "./product";
import type { CacheReportMetrics, TokenBreakdownWithRetention } from "./usage";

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
  if (input.status === "done" || input.status === "cancelled") return "done";
  if (input.status === "later") return "later";
  if (input.hasQuestion) return "answer_question";
  if (input.runStatus === "failed" || input.runStatus === "interrupted")
    return "fix_failure";
  if (input.status === "blocked") return "unblock";
  if (input.status === "in_review") return "review";
  if (input.status === "backlog") return "backlog";
  if (
    input.runStatus === "queued" ||
    (input.waitingOnCount !== undefined && input.waitingOnCount > 0)
  )
    return "queued";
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
  const pinnedBonus = input.pinned === true ? 1_000 : 0;
  const downstream = Math.max(0, input.downstreamBlockCount ?? 0);
  return pinnedBonus + downstream;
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
  assigneeAgentId?: string | null;
  createdBy?: Pick<TaskActor, "agentId">;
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
export const TASK_OUTPUT_IDLE_MS = 1_000;

/** Legacy client silence window constant retained for older protocol consumers. */
export const TASK_OUTPUT_CLIENT_IDLE_MS = 1_300;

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

/** A task with what only its own page needs. */
export interface BoardTaskDetail extends BoardTaskView {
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
export type TaskActivityKind =
  | "created"
  | "comment"
  | "status"
  | "title"
  | "description"
  | "conversation"
  | "artifact"
  | "run_queued"
  | "run_started"
  | "run_completed"
  | "run_failed"
  | "run_interrupted"
  | "run_nudged"
  | "dependency"
  | "parent"
  | "subtask"
  | "archived"
  | "unarchived";

/** What a `dependency` entry's `data` says, when it says it (see `TaskActivityKind`). */
interface TaskDependencyEntry {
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

const DEPENDENCY_ACTIONS: readonly string[] = [
  "added",
  "removed",
  "required",
  "deleted",
  "blocked",
  "unblocked",
];

/** A `dependency` entry's `data` read, or undefined when it is not one this reader knows. */
export function dependencyEntry(
  data: Record<string, unknown>,
): TaskDependencyEntry | undefined {
  const action = data.action;
  if (typeof action !== "string" || !DEPENDENCY_ACTIONS.includes(action))
    return undefined;
  const number = typeof data.number === "number" ? data.number : null;
  if (number === null && action !== "unblocked") return undefined;
  return {
    action: action as TaskDependencyEntry["action"],
    number,
    taskId: typeof data.taskId === "string" ? data.taskId : null,
    title: typeof data.title === "string" ? data.title : "",
    requireDone: data.requireDone === true,
  };
}

/** A task at the other end of a graph entry, as the entry names it. */
interface TaskEntryRef {
  number: number;
  /** Its id; null for an entry written before the host kept it, which only names the number. */
  taskId: string | null;
  title: string;
}

const entryRef = (value: unknown): TaskEntryRef | null => {
  if (typeof value !== "object" || value === null) return null;
  const { number, taskId, title } = value as Record<string, unknown>;
  return typeof number === "number"
    ? {
        number,
        taskId: typeof taskId === "string" ? taskId : null,
        title: typeof title === "string" ? title : "",
      }
    : null;
};

/** What a `parent` entry's `data` says: the parent it left, the one it went under, and why. */
interface TaskParentEntry {
  from: TaskEntryRef | null;
  to: TaskEntryRef | null;
  /** It left `from` because `from` was deleted. */
  deleted: boolean;
}

/** A `parent` entry's `data` read, or undefined when it names no parent at all. */
export function parentEntry(
  data: Record<string, unknown>,
): TaskParentEntry | undefined {
  const from = entryRef(data.from);
  const to = entryRef(data.to);
  if (from === null && to === null) return undefined;
  return { from, to, deleted: data.deleted === true };
}

/** What a `subtask` entry's `data` says (see `TaskActivityKind`). */
type TaskSubtaskEntry =
  | { action: "added" | "removed" | "deleted"; task: TaskEntryRef }
  | { action: "all_cancelled" };

/** A `subtask` entry's `data` read, or undefined when it is not one this reader knows. */
export function subtaskEntry(
  data: Record<string, unknown>,
): TaskSubtaskEntry | undefined {
  if (data.action === "all_cancelled") return { action: "all_cancelled" };
  const task = entryRef(data);
  if (
    task === null ||
    (data.action !== "added" &&
      data.action !== "removed" &&
      data.action !== "deleted")
  )
    return undefined;
  return { action: data.action, task };
}

/**
 * What an `archived` entry's `data` says: who (`by`: `auto`, `user` or an agent's id), why
 * (`reason`: `stale` when the host did it after `days` quiet days, `manual` otherwise), the runs it
 * stopped to do it (`stoppedRuns`), and, for a subtask put away with its parent, that parent
 * (`with`).
 */
interface TaskArchivedEntry {
  by: string;
  reason: "stale" | "manual";
  days: number | null;
  stoppedRuns: string[];
  with: TaskEntryRef | null;
}

/** An `archived` entry's `data` read. */
export function archivedEntry(
  data: Record<string, unknown>,
): TaskArchivedEntry {
  return {
    by: typeof data.by === "string" ? data.by : "user",
    reason: data.reason === "stale" ? "stale" : "manual",
    days: typeof data.days === "number" ? data.days : null,
    stoppedRuns: Array.isArray(data.stoppedRuns)
      ? data.stoppedRuns.filter((id): id is string => typeof id === "string")
      : [],
    with: entryRef(data.with),
  };
}

/**
 * What an `unarchived` entry's `data` says: the kind of entry that brought the task back
 * (`cause`: `comment`, `status`, `run_started`, …), or `manual` when someone restored it, and the
 * parent it came back with (`with`).
 */
interface TaskUnarchivedEntry {
  cause: TaskActivityKind | "manual";
  with: TaskEntryRef | null;
}

export function unarchivedEntry(
  data: Record<string, unknown>,
): TaskUnarchivedEntry {
  return {
    cause:
      typeof data.cause === "string"
        ? (data.cause as TaskActivityKind | "manual")
        : "manual",
    with: entryRef(data.with),
  };
}

const entryStatus = (value: unknown): BoardTaskStatus | null =>
  typeof value === "string" &&
  (TASK_STATUSES as readonly string[]).includes(value)
    ? (value as BoardTaskStatus)
    : null;

/**
 * What a `status` entry's `data` says: the status the task left and the one it moved to, and, for a
 * move the host made by itself, why (`dependency_cancelled`, `subtasks`, `all_cancelled`,
 * `recomputed`).
 */
interface TaskStatusEntry {
  from: BoardTaskStatus | null;
  to: BoardTaskStatus;
  reason: string | null;
}

/** A `status` entry's `data` read, or undefined when it names no status this reader knows. */
export function statusEntry(
  data: Record<string, unknown>,
): TaskStatusEntry | undefined {
  const to = entryStatus(data.to);
  if (to === null) return undefined;
  return {
    from: entryStatus(data.from),
    to,
    reason: typeof data.reason === "string" ? data.reason : null,
  };
}

/**
 * A `status` entry's `data`, as the host writes it. Written here because read here: the task's
 * timeline, its inbox row and its tools all read the move through `statusEntry`.
 */
export function statusData(entry: {
  from: BoardTaskStatus;
  to: BoardTaskStatus;
  reason?: string | undefined;
}): Record<string, unknown> {
  return {
    from: entry.from,
    to: entry.to,
    ...(entry.reason === undefined ? {} : { reason: entry.reason }),
  };
}

/** What a `title` entry's `data` says: the title the task had, and the one it has. */
interface TaskTitleEntry {
  from: string | null;
  to: string;
}

/** A `title` entry's `data` read, or undefined when it names no title. */
export function titleEntry(
  data: Record<string, unknown>,
): TaskTitleEntry | undefined {
  const to = data.to;
  return typeof to === "string"
    ? { from: typeof data.from === "string" ? data.from : null, to }
    : undefined;
}

/** A `title` entry's `data`, as the host writes it. */
export function titleData(entry: {
  from: string;
  to: string;
}): Record<string, unknown> {
  return { from: entry.from, to: entry.to };
}

/**
 * What a `conversation` entry's `data` says: the chat the task was linked to, and the one it is
 * linked to (`null`: none).
 */
interface TaskConversationEntry {
  from: string | null;
  to: string | null;
}

/** A `conversation` entry's `data` read, or undefined when it links the task to nothing. */
export function conversationEntry(
  data: Record<string, unknown>,
): TaskConversationEntry | undefined {
  const from = typeof data.from === "string" ? data.from : null;
  const to = typeof data.to === "string" ? data.to : null;
  if (from === null && to === null) return undefined;
  return { from, to };
}

/** A `conversation` entry's `data`, as the host writes it. */
export function conversationData(entry: {
  from: string | null;
  to: string | null;
}): Record<string, unknown> {
  return { from: entry.from, to: entry.to };
}

/** What an `artifact` timeline entry's `data` says. */
export interface TaskArtifactEntry {
  artifactId: string;
  title: string;
  version: number;
  kind?: import("./artifacts").ArtifactKind | undefined;
  summary?: string | undefined;
}

/** An `artifact` entry's `data` read, or undefined when required fields are missing. */
export function artifactEntry(
  data: Record<string, unknown>,
): TaskArtifactEntry | undefined {
  if (
    typeof data.artifactId !== "string" ||
    typeof data.title !== "string" ||
    typeof data.version !== "number"
  ) {
    return undefined;
  }
  const kind =
    typeof data.kind === "string"
      ? (data.kind as import("./artifacts").ArtifactKind)
      : undefined;
  return {
    artifactId: data.artifactId,
    title: data.title,
    version: data.version,
    ...(kind !== undefined ? { kind } : {}),
    ...(typeof data.summary === "string" ? { summary: data.summary } : {}),
  };
}

/** An `artifact` entry's `data`, as the host writes it. */
export function artifactData(
  entry: TaskArtifactEntry,
): Record<string, unknown> {
  return {
    artifactId: entry.artifactId,
    title: entry.title,
    version: entry.version,
    ...(entry.kind !== undefined ? { kind: entry.kind } : {}),
    ...(entry.summary !== undefined && entry.summary !== ""
      ? { summary: entry.summary }
      : {}),
  };
}

/**
 * What a `comment` entry's `data` says: how it asks to be handed over (`delivery`, a steer when it
 * does not say), historical recipients (`mentions`), the files it carries, and the id a
 * retry repeats it under (`clientId`).
 */
interface TaskCommentEntry {
  delivery: CommentDelivery;
  mentions: string[];
  files: AttachmentView[];
  clientId: string | null;
}

/** A `comment` entry's `data` read. */
export function commentEntry(data: Record<string, unknown>): TaskCommentEntry {
  const delivery = data.delivery;
  const files = data.attachments;
  return {
    delivery: (COMMENT_DELIVERIES as readonly unknown[]).includes(delivery)
      ? (delivery as CommentDelivery)
      : "steer",
    mentions: Array.isArray(data.mentions)
      ? data.mentions.filter((id): id is string => typeof id === "string")
      : [],
    files: Array.isArray(files) ? (files as AttachmentView[]) : [],
    clientId: typeof data.clientId === "string" ? data.clientId : null,
  };
}

/** Pending questions can predate execution chats. Ignore notes and historical
 * messages that were addressed solely to another agent. */
export function commentForExecutor(
  comment: TaskCommentEntry,
  executorId: string | null,
): boolean {
  return (
    comment.delivery !== "record" &&
    (comment.mentions.length === 0 ||
      (executorId !== null && comment.mentions.includes(executorId)))
  );
}

/**
 * How a comment asks to be handed over, as a call's arguments or a tool's input says it: absent is
 * a steer, and a word that is not one of `COMMENT_DELIVERIES` is not a way to hand one over.
 */
export function askedDelivery(value: unknown): CommentDelivery {
  if (value === undefined) return "steer";
  if (!(COMMENT_DELIVERIES as readonly unknown[]).includes(value))
    throw new TypeError(
      `delivery is ${COMMENT_DELIVERIES.join(", ")}, not ${String(value)}`,
    );
  return value as CommentDelivery;
}

/* ------------------------------------------------------------------ task message metadata */

/**
 * Author roles written by the host onto task execution chat messages (`MessageView.data.taskRole`).
 * Kept in one contract so host writers, host inbox sync, and client timeline renderers share the
 * exact same vocabulary instead of duplicating string keys across `Record<string, unknown>`.
 */
export const TASK_ROLES = ["executor", "leader", "worker", "reviewer"] as const;
export type TaskRole = (typeof TASK_ROLES)[number];

/**
 * Semantic classification of a task timeline comment, derived from its linked message metadata and
 * delivery mode. Consumers (such as the host inbox) switch exhaustively on this union so adding a
 * new comment kind forces an explicit user-notification decision at compile time.
 */
export const TASK_COMMENT_KINDS = [
  "report",
  "executor_progress",
  "worker_message",
  "leader_directive",
  "leader_note",
  "reviewer",
  "general",
] as const;
export type TaskCommentKind = (typeof TASK_COMMENT_KINDS)[number];

/** Typed task-owned metadata read from `MessageView.data`. */
export interface TaskMessageMeta {
  taskRole: TaskRole | null;
  taskRunId: string | null;
  taskReport: boolean;
  taskQuestion: boolean;
  progressForRunId: string | null;
  progressForReplyId: string | null;
  inputIds: string[];
  sourceTaskId: string | null;
  sourceTaskNumber: number | null;
}

export type WorkerMessageKind = "message" | "report" | "question";

/** Serializable task-owned fields written into `MessageView.data`. */
export type TaskMessageData = {
  taskRole?: TaskRole;
  taskRunId?: string;
  taskReport?: true;
  taskQuestion?: true;
  progressForRunId?: string;
  progressForReplyId?: string;
  inputIds?: string[];
  sourceTaskId?: string;
  sourceTaskNumber?: number;
  sourceProjectId?: string;
  sourceProjectName?: string;
  sourceMachineId?: string;
  workerMessageKind?: WorkerMessageKind;
  chainDepth?: number;
};

const nonEmptyString = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null;

/** Parse task-owned metadata from a `MessageView.data` bag. */
export function taskMessageMeta(
  data: Record<string, unknown>,
): TaskMessageMeta {
  const role = data.taskRole;
  return {
    taskRole: (TASK_ROLES as readonly unknown[]).includes(role)
      ? (role as TaskRole)
      : null,
    taskRunId: nonEmptyString(data.taskRunId),
    taskReport: data.taskReport === true || data.taskReport === 1,
    taskQuestion: data.taskQuestion === true || data.taskQuestion === 1,
    progressForRunId: nonEmptyString(data.progressForRunId),
    progressForReplyId: nonEmptyString(data.progressForReplyId),
    inputIds: Array.isArray(data.inputIds)
      ? data.inputIds.filter(
          (id): id is string => typeof id === "string" && id.length > 0,
        )
      : [],
    sourceTaskId: nonEmptyString(data.sourceTaskId),
    sourceTaskNumber:
      typeof data.sourceTaskNumber === "number" &&
      Number.isFinite(data.sourceTaskNumber)
        ? data.sourceTaskNumber
        : null,
  };
}

/** Classify a task comment from its typed message metadata and delivery mode. */
export function taskCommentKind(
  meta: Pick<TaskMessageMeta, "taskRole" | "progressForRunId" | "taskReport">,
  comment: Pick<TaskCommentEntry, "delivery">,
): TaskCommentKind {
  if (meta.taskReport) return "report";
  if (meta.taskRole === "executor" && meta.progressForRunId !== null)
    return "executor_progress";
  if (meta.taskRole === "worker") return "worker_message";
  if (meta.taskRole === "leader")
    return comment.delivery === "record" ? "leader_note" : "leader_directive";
  if (meta.taskRole === "reviewer") return "reviewer";
  return "general";
}

/** Data written for an executor's in-run progress comment (`comment_task`). */
export function executorProgressData(runId: string): TaskMessageData {
  return { taskRole: "executor", progressForRunId: runId };
}

/** Data written for a Worker-to-Worker coordination message (`message_worker`, `report_to_leader`, `ask_leader`). */
export function workerMessageData(input: {
  sourceTaskId: string;
  sourceTaskNumber: number;
  sourceProjectId?: string | undefined;
  sourceProjectName?: string | undefined;
  sourceMachineId?: string | undefined;
  workerMessageKind?: WorkerMessageKind | undefined;
  chainDepth?: number | undefined;
}): TaskMessageData {
  return {
    taskRole: "worker",
    sourceTaskId: input.sourceTaskId,
    sourceTaskNumber: input.sourceTaskNumber,
    ...(input.sourceProjectId === undefined
      ? {}
      : { sourceProjectId: input.sourceProjectId }),
    ...(input.sourceProjectName === undefined
      ? {}
      : { sourceProjectName: input.sourceProjectName }),
    ...(input.sourceMachineId === undefined
      ? {}
      : { sourceMachineId: input.sourceMachineId }),
    ...(input.workerMessageKind === undefined
      ? {}
      : { workerMessageKind: input.workerMessageKind }),
    ...(input.chainDepth !== undefined && input.chainDepth > 0
      ? { chainDepth: input.chainDepth }
      : {}),
  };
}

/** Data written for a Global Leader comment on a task (`comment_task`). */
export function leaderCommentData(chainDepth?: number): TaskMessageData {
  return {
    taskRole: "leader",
    ...(chainDepth !== undefined && chainDepth > 0 ? { chainDepth } : {}),
  };
}

/** Data written for a task reviewer's comment. */
export function reviewerCommentData(): TaskMessageData {
  return { taskRole: "reviewer" };
}

/** Data written when `ask_user` posts a question onto the task timeline. */
export function taskQuestionData(): TaskMessageData {
  return { taskRole: "executor", taskQuestion: true };
}

/** Data written when `finish_task` records a task report on a reply or fallback comment. */
export function taskReportData(runId?: string): TaskMessageData {
  return {
    taskRole: "executor",
    taskReport: true,
    ...(runId === undefined ? {} : { progressForRunId: runId }),
  };
}

/** Data written on an executor run's reserved/failed reply row. */
export function taskRunReplyData(
  runId: string,
  inputIds?: readonly string[],
): TaskMessageData {
  return {
    taskRunId: runId,
    taskRole: "executor",
    ...(inputIds !== undefined && inputIds.length > 0
      ? { inputIds: [...inputIds] }
      : {}),
  };
}

/**
 * Keys on a linked chat message that belong to chat rendering/delivery rather than the public
 * `TaskActivityView.data` payload.
 */
const INTERNAL_ACTIVITY_MESSAGE_KEYS: ReadonlySet<string> = new Set([
  "joined",
  "joinedReplies",
  "blocks",
  "woke",
  "taskRole",
  "taskQuestion",
  "progressForRunId",
  "progressForReplyId",
  "sourceTaskNumber",
  "workerMessageKind",
  "chainDepth",
]);

/**
 * Project a linked chat message's `data` onto the public `TaskActivityView.data` wire shape.
 * Report rows collapse to `{}`; internal execution/delivery keys are omitted without mutating
 * the source object.
 */
export function stripTaskActivityMessageData(
  data: Record<string, unknown>,
): Record<string, unknown> {
  if (data.taskReport === true || data.taskReport === 1) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (!INTERNAL_ACTIVITY_MESSAGE_KEYS.has(key)) out[key] = value;
  }
  return out;
}

export interface TaskActivityView {
  id: string;
  kind: TaskActivityKind;
  /** The run the entry is about, for the `run_*` kinds. */
  runId: string | null;
  actor: TaskActor;
  body: string | null;
  data: Record<string, unknown>;
  createdAt: number;
}

/* ------------------------------------------------------------------ timeline rows */

/** The statuses a draft may propose: made and started, or made and kept for later. */
const TASK_DRAFT_STATUSES = ["todo", "backlog"] as const;
export type TaskDraftStatus = (typeof TASK_DRAFT_STATUSES)[number];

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

/* ------------------------------------------------------------------ usage */

/**
 * Tokens and costs summed over the messages of a task, model bucket, or run that reported token
 * data (`TaskUsageBrief.tokens` / `TaskUsageGroup.tokens` is `null` as a whole when no message
 * reported tokens).
 *
 * Composes `TokenBreakdownWithRetention` and `CacheReportMetrics` with `usage.ts`: `reasoning`
 * and `cost` use `null` when unreported or unpriced, while `requests`, `cost`, and `unpriced`
 * remain optional so older hosts that emitted token-only task totals still satisfy the contract.
 */
export interface TaskTokenTotals
  extends TokenBreakdownWithRetention,
    CacheReportMetrics {
  /** Deltas and legacy rows can each cover more than one request. */
  requests?: number;
  estimatedRequests?: number;
  /** Included in the total. These are runtime subagents, separate from subtasks. */
  childRequests?: number;
  childTokens?: number;
  childCost?: number | null;
  childUnpriced?: number;
  /** A subset of `output`. Null when none of the messages broke reasoning out. */
  reasoning: number | null;
  total: number;
  /** USD cost summed from priced rows; null when no row was priced. Absent from older hosts. */
  cost?: number | null;
  /** Requests whose model had no known price. Absent from older hosts. */
  unpriced?: number;
}

/**
 * A group of runs' tokens. `tokens` is null when not one of its messages reported any: that is "no
 * data", never "used nothing". `runsWithoutData` of the `runs` reported nothing at all.
 */
export interface TaskUsageGroup {
  tokens: TaskTokenTotals | null;
  runs: number;
  runsWithoutData: number;
}

/** One model's share: the model that answered, as the provider or runtime reported it. */
export interface TaskModelUsage extends TaskUsageGroup {
  provider: string;
  model: string;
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
  confirmDraft: { task: BoardTaskDetail; message: MessageView };
  discardDraft: { message: MessageView };
  skipBugReview: { task: BoardTaskDetail };
  interrupt: { task: BoardTaskDetail };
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
