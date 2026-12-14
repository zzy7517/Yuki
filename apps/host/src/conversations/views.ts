/*
 * Conversations as the wire shows them: a row of the list, the conversation's own facts, its
 * members, and its timeline. Each is a read of the database at the moment it is asked for.
 *
 * Ported from eta (`apps/eta/src/conversations/views.ts`, MIT; see VENDORED.md).
 */
import type {
  ConversationInfo,
  ConversationSummary,
  MemberView,
  TimelineSection,
} from "@eta/client-contracts";
import type { Conversations, ConversationRecord, Timeline } from "./store";

/** Rows of a timeline a client is sent; older ones are paged for with `conversations.history`. */
const TIMELINE_WINDOW = 200;

interface ViewDeps {
  conversations: Conversations;
  timeline: Timeline;
}

export class Views {
  readonly #conversations: Conversations;
  readonly #timeline: Timeline;

  constructor(deps: ViewDeps) {
    this.#conversations = deps.conversations;
    this.#timeline = deps.timeline;
  }

  /** Where each member stands: its session, how far it has been shown, and what it has in flight. */
  membersOf(conversationId: string): MemberView[] {
    const activity = this.#timeline.memberActivity(conversationId);
    return this.#conversations.participants(conversationId).map((member) => ({
      agentId: member.agentId,
      sessionId: member.sessionId,
      lastSeq: member.lastSeq,
      status: "idle",
      ...(activity.get(member.agentId) ?? {}),
    }));
  }

  /** What the list shows about every conversation. */
  summaries(): ConversationSummary[] {
    return this.#conversations
      .list()
      .map((conversation) => this.summary(conversation));
  }

  summary(conversation: ConversationRecord): ConversationSummary {
    const digest = this.#timeline.digest(conversation.id, conversation.readSeq);
    return {
      id: conversation.id,
      projectId: conversation.projectId,
      projectIds: conversation.projectIds,
      kind: conversation.kind,
      name: conversation.name,
      nameSource: conversation.nameSource,
      archived: conversation.archived,
      stewardId: conversation.stewardId,
      participants: this.membersOf(conversation.id),
      lastSeq: conversation.lastSeq,
      readSeq: conversation.readSeq,
      unread: digest.unread,
      preview: digest.preview,
      lastMessageAt: digest.lastMessageAt,
      createdAt: conversation.createdAt,
      updatedAt: conversation.updatedAt,
    };
  }

  info(conversation: ConversationRecord): ConversationInfo {
    return {
      id: conversation.id,
      projectId: conversation.projectId,
      projectIds: conversation.projectIds,
      kind: conversation.kind,
      name: conversation.name,
      goal: conversation.goal,
      decided: conversation.decided,
      archived: conversation.archived,
      stewardId: conversation.stewardId,
      readSeq: conversation.readSeq,
      lastSeq: conversation.lastSeq,
      createdAt: conversation.createdAt,
      updatedAt: conversation.updatedAt,
    };
  }

  /** The newest rows, oldest first. Nothing is held back from a timeline here (see the engine's `send`). */
  timeline(conversationId: string): TimelineSection {
    const { messages, hasMore } = this.#timeline.window(
      conversationId,
      TIMELINE_WINDOW,
    );
    return { messages, hasMore, held: [] };
  }
}
