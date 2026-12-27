import type { ConversationSummary, MessageView } from "./product";

const CAPTAIN_ASSIGNMENT_STATUSES = [
  "dispatched",
  "working",
  "completed",
  "failed",
  "blocked",
  "cancelled",
] as const;
type CaptainAssignmentStatus = (typeof CAPTAIN_ASSIGNMENT_STATUSES)[number];

const CAPTAIN_OPERATION_STATUSES = [
  "pending",
  "approved",
  "rejected",
  "applied",
  "failed",
  "expired",
] as const;
type CaptainOperationStatus = (typeof CAPTAIN_OPERATION_STATUSES)[number];

const CAPTAIN_PROMPT_KINDS = ["instructions", "persona", "base"] as const;
type CaptainPromptKind = (typeof CAPTAIN_PROMPT_KINDS)[number];

interface CaptainIdentityView {
  agentId: string;
  name: string;
  home: string;
  /** `provider:modelId`, or null until the user chooses what answers for Captain. */
  model: string | null;
  conversationId: string | null;
  createdAt: number;
}

/**
 * The `identity` section of the `captain` target: Captain, and its conversation as a row of
 * `conversations.list` would show it (last message, unread, members and their sessions). Captain's
 * conversation is not in that list, so this is where a client reads it.
 */
export interface CaptainIdentitySection extends CaptainIdentityView {
  conversation: ConversationSummary | null;
}

interface CaptainAssignmentTargetView {
  id: string;
  agentId: string;
  replyId: string | null;
  status: CaptainAssignmentStatus;
  taskCount: number;
}

interface CaptainAssignmentView {
  id: string;
  conversationId: string;
  messageId: string;
  rootMessageId: string | null;
  captainAgentId: string;
  round: number;
  status: CaptainAssignmentStatus;
  targets: CaptainAssignmentTargetView[];
  createdAt: number;
  updatedAt: number;
}

export interface CaptainOperationView {
  id: string;
  kind: string;
  actorAgentId: string | null;
  requiresApproval: boolean;
  status: CaptainOperationStatus;
  payload: Record<string, unknown>;
  result: Record<string, unknown> | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

/**
 * Every proposal Captain makes goes the same way: a pending operation of its kind (`create_group`,
 * `create_agent`), a card in the conversation it was proposed from, the user's answer on that card,
 * and a message that tells Captain how it ended. What follows is what clients read of that.
 */

/** The `event` of the system row that draws a proposal as a card. */
const CAPTAIN_PROPOSAL_EVENT = "captain_proposal";

/** A proposal card's row, as `captainProposalOf` reads it. */
interface CaptainProposalRow<P = Record<string, unknown>> {
  kind: string;
  operationId: string;
  proposal: P;
}

/**
 * The events rows were drawn from before every kind shared one, with the kind each stands for. A
 * row of these carries the same `operationId` and `proposal`.
 */
const LEGACY_PROPOSAL_EVENTS: Record<string, string> = {
  captain_group_proposal: "create_group",
  captain_agent_proposal: "create_agent",
};

/** The proposal a row draws as a card, old rows included; undefined for any other row. */
export function captainProposalOf<P = Record<string, unknown>>(
  message: Pick<MessageView, "data">,
): CaptainProposalRow<P> | undefined {
  const { event, kind, operationId, proposal } = message.data as {
    event?: unknown;
    kind?: unknown;
    operationId?: unknown;
    proposal?: unknown;
  };
  if (typeof event !== "string") {
    return undefined;
  }
  const known =
    event === CAPTAIN_PROPOSAL_EVENT
      ? typeof kind === "string"
        ? kind
        : undefined
      : LEGACY_PROPOSAL_EVENTS[event];
  if (
    known === undefined ||
    typeof operationId !== "string" ||
    typeof proposal !== "object" ||
    proposal === null
  ) {
    return undefined;
  }
  return { kind: known, operationId, proposal: proposal as P };
}

/** The keys the mark had before every kind shared one; messages carrying them are still skipped. */
const LEGACY_OUTCOME_KEYS = ["captainGroupOutcome", "captainAgentOutcome"];

/**
 * The opening of the outcome message as the host wrote it before it carried a mark at all:
 * `Your proposed group "<name>" (operation <uuid>) was confirmed…` or `…was rejected…`. Only a
 * `system` message is matched, and only the host writes those. The host still opens a group's
 * outcome this way, so a client from before the shared mark keeps skipping it.
 */
const LEGACY_GROUP_OUTCOME =
  /^Your proposed group "[\s\S]*" \(operation ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\) was (?:confirmed|rejected) by the user/u;

/** Whether a row is the message that tells Captain how a proposal it made ended; clients skip it. */
export function isCaptainOutcome(
  message: Pick<MessageView, "author" | "kind" | "text" | "data">,
): boolean {
  if (message.author !== "system" || message.kind !== "message") {
    return false;
  }
  for (const key of ["captainOutcome", ...LEGACY_OUTCOME_KEYS]) {
    const outcome = message.data[key];
    if (typeof outcome === "object" && outcome !== null) {
      return true;
    }
  }
  return LEGACY_GROUP_OUTCOME.test(message.text);
}

/** The operation id of a Captain proposal-outcome row, if present (including legacy rows). */
export function captainOutcomeOperationId(
  message: Pick<MessageView, "author" | "kind" | "text" | "data">,
): string | undefined {
  if (message.author !== "system" || message.kind !== "message") {
    return undefined;
  }
  for (const key of ["captainOutcome", ...LEGACY_OUTCOME_KEYS]) {
    const outcome = message.data[key];
    if (
      typeof outcome === "object" &&
      outcome !== null &&
      "operationId" in outcome &&
      typeof outcome.operationId === "string"
    ) {
      return outcome.operationId;
    }
  }
  return LEGACY_GROUP_OUTCOME.exec(message.text)?.[1];
}

interface CaptainPromptVersionView {
  id: string;
  subjectId: string;
  kind: CaptainPromptKind;
  version: number;
  content: string;
  actorAgentId: string | null;
  createdAt: number;
}

interface CaptainSettingView {
  key: string;
  value: unknown;
  version: number;
  updatedAt: number;
}

interface CaptainMemoryPauseView {
  scopeType: "conversation" | "task";
  scopeId: string;
  paused: boolean;
  updatedBy: string | null;
  updatedAt: number;
}

export interface CaptainResults {
  ensure: { identity: CaptainIdentityView; created: boolean };
  direct: { identity: CaptainIdentityView; conversationId: string };
  setModel: { identity: CaptainIdentityView };
  assign: {
    assignment: CaptainAssignmentView;
    messageId: string;
    replyIds: string[];
  };
  decideOperation: { operation: CaptainOperationView };
  setMemoryPaused: { pause: CaptainMemoryPauseView };
  promptHistory: { versions: CaptainPromptVersionView[] };
  setPrompt: { version: CaptainPromptVersionView };
  rollbackPrompt: { version: CaptainPromptVersionView };
  setSetting: { setting: CaptainSettingView };
  settingHistory: { versions: CaptainSettingView[] };
  rollbackSetting: { setting: CaptainSettingView };
  markNotificationRead: { notificationId: string };
}
