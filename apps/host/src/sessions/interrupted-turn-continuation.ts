/*
 * One-shot safe continuation planner for turns interrupted by an irreversible
 * process loss (host crash / SIGKILL, local SessionBroker crash / reboot, or
 * live session `{ gone }` on an online daemon).
 *
 * Safety invariants:
 * - Zero schema migrations and zero hot-path writes: eligibility is decided
 *   purely from existing durable message / task_run / session state.
 * - Requires a live native session id (`hasNativeSession === true`): never
 *   sends `"continue"` to an empty or retired session.
 * - Never replays the original user prompt or task brief: settles the old turn
 *   first, then appends a single system-authored `continue` message with a
 *   deterministic `yuki-continue-<interruptedId>` id.
 * - Strictly at most once: continuation ids/turns never trigger another
 *   continuation if interrupted again, preventing crash loops.
 * - Human wins: archived conversations/tasks/projects, non-workable tasks,
 *   pending queues, or newer user messages skip continuation.
 */

/** The exact prompt sent to resume an interrupted turn without replaying the original prompt. */
export const INTERRUPTED_TURN_CONTINUATION_TEXT = "continue";

/** Stable deterministic ID prefix: identifies continuation records and blocks recursion. */
export const INTERRUPTED_TURN_CONTINUATION_ID_PREFIX = "yuki-continue-";

/** Timeline system notice event name for an automatically continued interrupted turn. */
export const INTERRUPTED_TURN_CONTINUATION_EVENT =
  "interrupted_turn_continuation";

export function interruptedTurnContinuationId(
  interruptedTurnId: string,
): string {
  return `${INTERRUPTED_TURN_CONTINUATION_ID_PREFIX}${interruptedTurnId}`;
}

export function isInterruptedTurnContinuationId(
  id: string | null | undefined,
): boolean {
  return (
    typeof id === "string" &&
    id.startsWith(INTERRUPTED_TURN_CONTINUATION_ID_PREFIX)
  );
}

export function isInterruptedTurnContinuationMessage(
  message:
    | { id?: string | null; kind?: string; data?: Record<string, unknown> }
    | null
    | undefined,
): boolean {
  if (message === null || message === undefined) {
    return false;
  }
  return (
    isInterruptedTurnContinuationId(message.id) ||
    message.data?.event === INTERRUPTED_TURN_CONTINUATION_EVENT
  );
}

export type ChatInterruptedContinuationSkipReason =
  | "not-interrupted-by-process-end"
  | "continuation-interrupted"
  | "session-unavailable"
  | "conversation-unavailable"
  | "conversation-archived"
  | "agent-unavailable"
  | "already-continued"
  | "newer-input"
  | "queued-input"
  | "not-a-user-turn";

export type ChatInterruptedContinuationPlan =
  | {
      kind: "continue";
      continuationId: string;
      text: typeof INTERRUPTED_TURN_CONTINUATION_TEXT;
      agentId: string;
      interruptedReplyId: string;
    }
  | { kind: "skip"; reason: ChatInterruptedContinuationSkipReason };

export interface ChatInterruptedContinuationInput {
  interruptedReplyId: string;
  interruptedTriggerId: string | null;
  interruptedByProcessEnd: boolean;
  hasNativeSession: boolean;
  trigger:
    | {
        id: string;
        author: string;
        kind: string;
        seq: number;
        isSlashCommand?: boolean;
        data: Record<string, unknown>;
      }
    | undefined;
  reply:
    | {
        id: string;
        agentId: string | null;
        seq: number;
        data: Record<string, unknown>;
      }
    | undefined;
  conversation:
    | {
        id: string;
        archived: boolean;
        scope: string;
        kind: string;
      }
    | undefined;
  projectArchived: boolean;
  agentAvailable: boolean;
  continuationExists: boolean;
  hasNewerUserMessage: boolean;
  queuedCount: number;
}

export function planChatInterruptedContinuation(
  input: ChatInterruptedContinuationInput,
): ChatInterruptedContinuationPlan {
  if (!input.interruptedByProcessEnd) {
    return { kind: "skip", reason: "not-interrupted-by-process-end" };
  }
  if (
    isInterruptedTurnContinuationId(input.interruptedReplyId) ||
    isInterruptedTurnContinuationId(input.interruptedTriggerId) ||
    input.trigger?.data.event === INTERRUPTED_TURN_CONTINUATION_EVENT ||
    typeof input.reply?.data.continuationOf === "string"
  ) {
    return { kind: "skip", reason: "continuation-interrupted" };
  }
  if (!input.hasNativeSession) {
    return { kind: "skip", reason: "session-unavailable" };
  }
  if (
    input.conversation === undefined ||
    input.conversation.scope === "task" ||
    input.conversation.kind === "captain"
  ) {
    return { kind: "skip", reason: "conversation-unavailable" };
  }
  if (input.conversation.archived || input.projectArchived) {
    return { kind: "skip", reason: "conversation-archived" };
  }
  if (
    !input.agentAvailable ||
    input.reply === undefined ||
    input.reply.agentId === null ||
    input.reply.agentId === ""
  ) {
    return { kind: "skip", reason: "agent-unavailable" };
  }
  if (input.continuationExists) {
    return { kind: "skip", reason: "already-continued" };
  }
  if (input.hasNewerUserMessage) {
    return { kind: "skip", reason: "newer-input" };
  }
  if (input.queuedCount > 0) {
    return { kind: "skip", reason: "queued-input" };
  }
  if (
    input.trigger === undefined ||
    input.trigger.kind !== "message" ||
    input.trigger.author !== "user" ||
    input.trigger.isSlashCommand === true
  ) {
    return { kind: "skip", reason: "not-a-user-turn" };
  }
  return {
    kind: "continue",
    continuationId: interruptedTurnContinuationId(input.interruptedReplyId),
    text: INTERRUPTED_TURN_CONTINUATION_TEXT,
    agentId: input.reply.agentId,
    interruptedReplyId: input.interruptedReplyId,
  };
}

export type TaskInterruptedContinuationSkipReason =
  | "not-interrupted-by-process-end"
  | "continuation-interrupted"
  | "already-reported"
  | "waiting-for-question"
  | "not-executor-run"
  | "session-unavailable"
  | "task-unavailable"
  | "task-archived"
  | "task-not-workable"
  | "agent-unavailable"
  | "already-continued"
  | "queued-input"
  | "newer-input";

export type TaskInterruptedContinuationPlan =
  | {
      kind: "continue";
      continuationId: string;
      text: typeof INTERRUPTED_TURN_CONTINUATION_TEXT;
      interruptedRunId: string;
    }
  | { kind: "skip"; reason: TaskInterruptedContinuationSkipReason };

export interface TaskInterruptedContinuationInput {
  interruptedRunId: string;
  interruptedByProcessEnd: boolean;
  isContinuationRun: boolean;
  reported: boolean;
  asked: boolean;
  isReviewer: boolean;
  hasNativeSession: boolean;
  task:
    | {
        id: string;
        workable: boolean;
        archivedAt: number | null;
        isPlan: boolean;
      }
    | undefined;
  projectArchived: boolean;
  agentAvailable: boolean;
  waitingForQuestion: boolean;
  continuationExists: boolean;
  hasOpenRun: boolean;
  queuedInputCount: number;
  hasNewerUserMessage: boolean;
}

export function planTaskInterruptedContinuation(
  input: TaskInterruptedContinuationInput,
): TaskInterruptedContinuationPlan {
  if (!input.interruptedByProcessEnd) {
    return { kind: "skip", reason: "not-interrupted-by-process-end" };
  }
  if (
    input.isContinuationRun ||
    isInterruptedTurnContinuationId(input.interruptedRunId)
  ) {
    return { kind: "skip", reason: "continuation-interrupted" };
  }
  if (input.reported) {
    return { kind: "skip", reason: "already-reported" };
  }
  if (input.asked || input.waitingForQuestion) {
    return { kind: "skip", reason: "waiting-for-question" };
  }
  if (input.isReviewer) {
    return { kind: "skip", reason: "not-executor-run" };
  }
  if (!input.hasNativeSession) {
    return { kind: "skip", reason: "session-unavailable" };
  }
  if (input.task === undefined || input.task.isPlan) {
    return { kind: "skip", reason: "task-unavailable" };
  }
  if (input.task.archivedAt !== null || input.projectArchived) {
    return { kind: "skip", reason: "task-archived" };
  }
  if (!input.task.workable) {
    return { kind: "skip", reason: "task-not-workable" };
  }
  if (!input.agentAvailable) {
    return { kind: "skip", reason: "agent-unavailable" };
  }
  if (input.continuationExists) {
    return { kind: "skip", reason: "already-continued" };
  }
  if (input.hasOpenRun || input.queuedInputCount > 0) {
    return { kind: "skip", reason: "queued-input" };
  }
  if (input.hasNewerUserMessage) {
    return { kind: "skip", reason: "newer-input" };
  }
  return {
    kind: "continue",
    continuationId: interruptedTurnContinuationId(input.interruptedRunId),
    text: INTERRUPTED_TURN_CONTINUATION_TEXT,
    interruptedRunId: input.interruptedRunId,
  };
}
