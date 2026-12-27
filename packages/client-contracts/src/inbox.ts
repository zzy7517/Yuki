import type { ChatAsk } from "./ask";
import type { ComputerUseAsk } from "./computer-use";
import type { TaskDraftData } from "./task-requests";
import type { TaskNextAction } from "./tasks";

/**
 * The eager inbox combines task questions, native chat questions and current deliveries.
 * Native answers go through conversations.answerAsk. Channel pairings belong to channels,
 * independent of the reserved tool approvals section.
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
  | {
      kind: "selection";
      selections: string[];
      comment?: string;
      /** Typed back when the selection loosens a rule (computer use); absent otherwise. */
      proof?: string;
    }
  | { kind: "freeform"; text: string }
  | { kind: "none" };

/** One question. */
export interface InteractionView {
  /** Unique across sessions; this is what `answer` takes. */
  id: string;
  sessionId: string;
  /** The question's id inside its session (the model's tool call id). */
  questionId: string;
  /** Owning execution task, independent of the chat which dispatched it. */
  taskId?: string;
  /** Native replies must preserve question IDs, option descriptions and secret fields. */
  ask?: ChatAsk;
  /** Set when the question is the host asking a person to let the agent operate an app. */
  computerUse?: ComputerUseAsk;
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
  /** Worker report delivered to the Leader, with its own message-scoped read receipt. */
  report?: boolean;
  /** Present only while the source proposal can still be confirmed. */
  draft?: TaskDraftData;
  /** Execution chat holding this draft, independent of its proposed parent. */
  draftTaskId?: string;
  /** Task priority flag: manually pinned by the user. Absent on older hosts or non-task rows. */
  pinned?: boolean;
  /** Number of active downstream tasks blocked by this task. Absent on older hosts or non-task rows. */
  downstreamBlockCount?: number;
  /** Explicit next action decoupled from priority. Absent on older hosts. */
  nextAction?: TaskNextAction;
}

/** A specific delivery. A later submission on the same task has another id. */
export interface InboxReview {
  id: string;
  taskId: string;
  summary: string;
  at: number;
}

export interface InboxSections {
  reviews: InboxReview[];
  /** Pending questions and a bounded history of settled task questions. */
  list: InteractionView[];
  approvals: ApprovalList;
  /** Every inbox row, newest first, including archived and snoozed ones. */
  items: InboxItemView[];
}

export interface InboxResults {
  review: { taskId: string };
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
