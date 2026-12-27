import {
  type TaskDependencyEntry,
  type TaskActivityKind,
  type BoardTaskStatus,
  TASK_STATUSES,
  type CommentDelivery,
  COMMENT_DELIVERIES,
  type TaskActor,
} from "./tasks";
import type { AttachmentView } from "./attachments";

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
  if (typeof action !== "string" || !DEPENDENCY_ACTIONS.includes(action)) {
    return undefined;
  }
  const number = typeof data.number === "number" ? data.number : null;
  if (number === null && action !== "unblocked") {
    return undefined;
  }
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
  if (typeof value !== "object" || value === null) {
    return null;
  }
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
  if (from === null && to === null) {
    return undefined;
  }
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
  if (data.action === "all_cancelled") {
    return { action: "all_cancelled" };
  }
  const task = entryRef(data);
  if (
    task === null ||
    (data.action !== "added" &&
      data.action !== "removed" &&
      data.action !== "deleted")
  ) {
    return undefined;
  }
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
  if (to === null) {
    return undefined;
  }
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
  if (from === null && to === null) {
    return undefined;
  }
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
  if (value === undefined) {
    return "steer";
  }
  if (!(COMMENT_DELIVERIES as readonly unknown[]).includes(value)) {
    throw new TypeError(
      `delivery is ${COMMENT_DELIVERIES.join(", ")}, not ${String(value)}`,
    );
  }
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
  if (meta.taskReport) {
    return "report";
  }
  if (meta.taskRole === "executor" && meta.progressForRunId !== null) {
    return "executor_progress";
  }
  if (meta.taskRole === "worker") {
    return "worker_message";
  }
  if (meta.taskRole === "leader") {
    return comment.delivery === "record" ? "leader_note" : "leader_directive";
  }
  if (meta.taskRole === "reviewer") {
    return "reviewer";
  }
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
  if (data.taskReport === true || data.taskReport === 1) {
    return {};
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (!INTERNAL_ACTIVITY_MESSAGE_KEYS.has(key)) {
      out[key] = value;
    }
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
