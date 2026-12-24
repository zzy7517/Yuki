import type { TaskNextAction } from "./tasks";

/**
 * The `inbox` target: every question an agent's session asks, in one place.
 *
 * A session's question is the session's own (`sessions.<id>` publishes it as its `ask` section and
 * `sessions.answer` settles it). The inbox is the same questions across all sessions, kept as rows:
 * what is waiting for the user now, and what became of the ones that were asked before. Its `list`
 * section is eager, so a client draws the pending count from `hello`.
 *
 * Tools the user marked as needing approval ask through the same channel (`approvals`): to the
 * inbox an approval is a question with two options, `allow` and `deny`.
 */

/**
 * Where a question is in its life. `pending` is the only state that wants an answer. `answered` is
 * a reply that came back; `canceled` means nobody is waiting any more because the run was stopped
 * (or the user answered with `none`); `expired` means the wait ended some other way: its deadline
 * passed, or the process that asked it restarted.
 */
type InteractionStatus = "pending" | "answered" | "canceled" | "expired";

/** What the user says to a question; the shape a session's ask channel takes. */
export type InboxResponse =
  | { kind: "selection"; selections: string[]; comment?: string }
  | { kind: "freeform"; text: string }
  | { kind: "none" };

/** One question. */
export interface InteractionView {
  /** Unique across sessions; this is what `answer` takes. */
  id: string;
  sessionId: string;
  /** The question's id inside its session (the model's tool call id). */
  questionId: string;
  /** The agent whose session asked, and the conversation it was held in; null for a bare session. */
  agentId: string | null;
  conversationId: string | null;
  /** The reply row that was running when it was asked, when the ask happened inside a wake. */
  replyId: string | null;
  prompt: string;
  /** Why the agent asked, when it said. */
  context?: string;
  options: string[];
  /** The user may pick more than one option. */
  multi: boolean;
  status: InteractionStatus;
  /** What was answered, when the answer came through `inbox.answer`; null otherwise. */
  answer: InboxResponse | null;
  /** Grows on every change, so a client can tell newer from a second copy. */
  revision: number;
  createdAt: number;
  updatedAt: number;
}

/** The tool names that ask the user before they run. */
interface ApprovalList {
  tools: string[];
}

/**
 * `list` has every pending question first (newest first), then the most recent ones that were
 * settled (newest first), bounded.
 */
/**
 * One row of the task inbox. A draft uses `draft:<message id>` and has no task. Read, archive
 * and snooze are the host's, so every device and a chat agent see the same row.
 */
export const INBOX_ITEM_KINDS = [
  "question",
  "draft",
  "review",
  "blocked",
  "failed",
  "comment",
  "created",
  "schedule",
] as const;
export type InboxItemKind = (typeof INBOX_ITEM_KINDS)[number];

export interface InboxItemView {
  id: string;
  taskId: string | null;
  kind: InboxItemKind;
  unread: boolean;
  archived: boolean;
  /** When a snooze brings the row back; null when it is not snoozed. */
  snoozeUntil: number | null;
  /** How many events arrived while it was snoozed. */
  held: number;
  /** `due` once a snooze has run out, so the row can say so. */
  woke: "due" | null;
  /** The task's current title, or the draft's. */
  title: string;
  /** The task's current number; null on a draft. */
  number: number | null;
  detail: string;
  /** The task's current status; null on a draft. Not the status at the last event. */
  status: string | null;
  /** The agent whose action the row is about (it may have been deleted since); null when the
   * action was not an agent's, and on a host from before it was sent. */
  actorAgentId: string | null;
  conversationId: string | null;
  messageId: string | null;
  at: number;
  /**
   * When the row arrived, or when a snooze brought it back (`surfaced_at`).
   * Newest first. Absent on a host from before this field; the client then sorts by `at`.
   */
  surfacedAt?: number;
  /** Task priority flag: manually pinned by the user. Absent on older hosts or non-task rows. */
  pinned?: boolean;
  /** Number of active downstream tasks blocked by this task. Absent on older hosts or non-task rows. */
  downstreamBlockCount?: number;
  /** Explicit next action decoupled from priority. Absent on older hosts. */
  nextAction?: TaskNextAction;
}

export interface InboxSections {
  list: InteractionView[];
  approvals: ApprovalList;
  /** Every task and draft row, newest first, including archived and snoozed ones. */
  items: InboxItemView[];
}

export interface InboxResults {
  answer: { interaction: InteractionView; answered: boolean };
  /** The rows the call changed, so the client can offer to undo it. */
  markRead: { ids: string[] };
  archive: { ids: string[] };
  unarchive: { ids: string[] };
  snooze: { ids: string[] };
  wake: { ids: string[] };
  markAllRead: { ids: string[] };
  archiveRead: { ids: string[] };
  archiveCompleted: { ids: string[] };
  archiveAll: { ids: string[] };
}
