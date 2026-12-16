/*
 * Conversations as the wire shows them: a row of the list, the conversation's own facts, its
 * members, and its timeline. Each is a read of the database at the moment it is asked for.
 *
 * Ported from eta (`apps/eta/src/conversations/views.ts`, MIT; see VENDORED.md).
 */
import type {
  ConversationArgs,
  ConversationInfo,
  ConversationSummary,
  HistoryResult,
  MemberView,
  TimelineSection,
} from "@eta/client-contracts";
import type { Conversations, ConversationRecord, Timeline } from "./store";

const PAGE_SIZE = 40;
const PAGE_BYTES = 512 * 1024;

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
  summaries(archived = false): ConversationSummary[] {
    return this.#conversations
      .list(archived)
      .map((conversation) => this.summary(conversation));
  }

  summary(conversation: ConversationRecord): ConversationSummary {
    const digest = this.#timeline.digest(conversation.id, conversation.readSeq);
    return {
      id: conversation.id,
      projectId: conversation.projectId,
      // A conversation belongs to one project now; `projectIds` stays for a client older than
      // `directoryIds`, which is where the directories it works in are.
      projectIds: [conversation.projectId],
      directoryIds: conversation.directoryIds,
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
      // A conversation belongs to one project now; `projectIds` stays for a client older than
      // `directoryIds`, which is where the directories it works in are.
      projectIds: [conversation.projectId],
      directoryIds: conversation.directoryIds,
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

  timeline(conversationId: string): TimelineSection {
    const { messages, hasMore } = this.history(conversationId, {});
    return { messages, hasMore, held: [] };
  }

  /** Start at the cursor, so a byte cut never leaves a hole. One oversized row travels
   * alone: every request must make progress, including a jump to a large tool result. */
  history(
    conversationId: string,
    request: Omit<ConversationArgs["history"], "conversationId">,
  ): HistoryResult {
    const size = Math.min(500, Math.max(1, request.limit ?? PAGE_SIZE));
    let remaining = PAGE_BYTES;
    const messages: HistoryResult["messages"] = [];
    const take = (
      direction: "before" | "after",
      cursor: number | undefined,
      count: number,
    ) => {
      const page = this.#timeline.page(
        conversationId,
        cursor,
        count,
        direction,
        (row) => {
          const first = remaining === PAGE_BYTES;
          remaining -= Buffer.byteLength(JSON.stringify(row)) + 1;
          return first || remaining >= 0;
        },
      );
      for (const message of page.messages) {
        // A DingTalk reply address is a signed webhook. Only the host needs it.
        const mark = message.data.channel;
        if (mark && typeof mark === "object" && "replyTo" in mark)
          message.data.channel = { ...mark, replyTo: undefined };
        messages.push(message);
      }
      return page.hasMore;
    };
    if (request.aroundMessageId !== undefined) {
      const anchor = this.#timeline.get(request.aroundMessageId);
      if (anchor?.conversationId !== conversationId)
        return { conversationId, messages, hasMore: false, hasNewer: false };
      const hasMore = take("before", anchor.seq + 1, Math.ceil(size / 2));
      const hasNewer = take("after", anchor.seq, size - messages.length);
      return { conversationId, messages, hasMore, hasNewer };
    }
    if (request.afterSeq !== undefined) {
      const hasNewer = take("after", request.afterSeq, size);
      return {
        conversationId,
        messages,
        hasMore: request.afterSeq > 0,
        hasNewer,
      };
    }
    const hasMore = take("before", request.beforeSeq, size);
    // A small adjustment keeps the first prompt with its replies. The next page
    // starts at the actual first seq, so the skipped fragment is still reachable.
    if (
      hasMore &&
      request.limit === undefined &&
      messages[0]?.author === "agent"
    ) {
      const prompt = messages.findIndex(
        (row) => row.author === "user" && !row.data.into,
      );
      if (prompt > 0 && prompt < 5 && prompt < messages.length / 2)
        messages.splice(0, prompt);
    }
    return { conversationId, messages, hasMore };
  }
}
