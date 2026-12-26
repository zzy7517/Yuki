import type { SendResult } from "@yuki/client-contracts";
import { newId, type Store } from "../store";
import type { SteerAttempt } from "../sessions";
import type { ConversationQueue } from "./queue";
import type { Conversations, MessageRecord, Timeline } from "./store";

function recipients(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((id): id is string => typeof id === "string")
    : [];
}

/**
 * A steer starts in the same transaction as its user row. Preparing input
 * cannot affect the runtime. Once the RPC begins, only its acknowledgement
 * can move the message into joinedReplies. A lost receipt is not a refusal.
 */
export class SteerDeliveries {
  constructor(
    private readonly store: Store,
    private readonly timeline: Timeline,
    private readonly queue: ConversationQueue,
    private readonly conversations: Pick<Conversations, "setSeen">,
  ) {}

  /** What a send did, read back from the rows it wrote: a retried send answers the same. */
  result(message: MessageRecord): SendResult {
    const replies = this.timeline.repliesTo(message.id);
    const joined = recipients(message.data.joined);
    return {
      message,
      replies,
      joined,
      // A task can be waiting for an earlier run to finish before it
      // reserves its reply. Its executor was already selected at send time.
      nobody:
        replies.length === 0 &&
        joined.length === 0 &&
        !this.pending(message.id) &&
        recipients(message.data.woke).length === 0,
    };
  }

  plan(messageId: string, agentId: string, replyId: string): void {
    this.store.run(
      "INSERT INTO steer_intent(message_id,agent_id,reply_id) VALUES(?,?,?)",
      messageId,
      agentId,
      replyId,
    );
  }

  pending(messageId: string): boolean {
    return (
      this.store.value<number>(
        "SELECT 1 FROM steer_intent WHERE message_id=?",
        messageId,
      ) === 1
    );
  }

  deferred(conversationId: string, agentId: string): string[] {
    return this.store
      .all<{ id: string }>(
        `SELECT i.message_id AS id FROM steer_intent i
       JOIN message m ON m.id=i.message_id
       WHERE i.agent_id=? AND m.conversation_id=?`,
        agentId,
        conversationId,
      )
      .map(({ id }) => id);
  }

  sending(
    messageId: string,
    agentId: string,
    seen: number,
  ): SteerAttempt | undefined {
    const inputId = newId();
    const { changes } = this.store.run(
      "UPDATE steer_intent SET input_id=?,seen=? WHERE message_id=? AND agent_id=? AND input_id IS NULL",
      inputId,
      seen,
      messageId,
      agentId,
    );
    if (changes === 0) {
      return undefined;
    }
    return {
      inputId,
      receipt: (requestId, outcome) => {
        // A late callback cannot recreate a withdrawn intent or acknowledge a different attempt.
        this.store.run(
          "UPDATE steer_intent SET request_id=?,outcome=? WHERE input_id=? AND outcome IS NULL",
          requestId,
          outcome,
          inputId,
        );
      },
    };
  }

  withdraw(replyId: string): void {
    this.store.run("DELETE FROM steer_intent WHERE reply_id=?", replyId);
  }

  #take(messageId: string, agentId: string): boolean {
    return (
      this.store.run(
        "DELETE FROM steer_intent WHERE message_id=? AND agent_id=?",
        messageId,
        agentId,
      ).changes > 0
    );
  }

  /** Internal board/tool comments share this bookkeeping after a successful steer. */
  confirm(
    messageId: string,
    agentId: string,
    replyId: string,
    tracked: boolean,
  ): boolean {
    return this.store.transaction(() => {
      if (tracked && !this.#take(messageId, agentId)) {
        return false;
      }
      const row = this.timeline.get(messageId);
      if (!row) {
        return false;
      }
      const data = row.data;
      const joined = recipients(data.joined);
      const replies = data.joinedReplies;
      this.timeline.setData(messageId, {
        ...data,
        woke: recipients(data.woke),
        joined: joined.includes(agentId) ? joined : [...joined, agentId],
        joinedReplies: {
          ...(typeof replies === "object" &&
          replies !== null &&
          !Array.isArray(replies)
            ? replies
            : {}),
          [agentId]: replyId,
        },
      });
      return true;
    });
  }

  /** Take the intent and reserve its replacement atomically. A stopped turn
   * has already withdrawn it and cannot wake another turn. */
  fallback(
    messageId: string,
    agentId: string,
    task: boolean,
  ): MessageRecord | undefined {
    return this.store.transaction((): MessageRecord | undefined => {
      if (!this.#take(messageId, agentId)) {
        return undefined;
      }
      const row = this.timeline.get(messageId);
      if (!row) {
        return undefined;
      }
      this.timeline.setData(row.id, {
        ...row.data,
        woke: [...recipients(row.data.woke), agentId],
      });
      const reply = task
        ? undefined
        : this.timeline.reply(row.conversationId, agentId, row);
      this.queue.add(row, reply);
      return reply;
    });
  }

  #unknown(messageId: string, agentId: string): void {
    this.store.transaction(() => {
      if (!this.#take(messageId, agentId)) {
        return;
      }
      const row = this.timeline.get(messageId);
      if (!row) {
        return;
      }
      this.timeline.append({
        conversationId: row.conversationId,
        kind: "message",
        author: "agent",
        agentId,
        replyToId: row.id,
        rootMessageId: row.rootMessageId ?? row.id,
        status: "failed",
        text: "Delivery is uncertain. Check the conversation before sending this message again.",
        data: { code: "delivery_unknown" },
      });
    });
  }

  /** Prefer the exact persisted reply edge or the OAR response for this attempt.
   * A matching sentence in a transcript is never evidence of delivery. */
  reconcile(
    messageId: string,
    agentId: string,
  ): "accepted" | "pending" | "unknown" | "withdrawn" {
    const intent = this.store.get<{
      reply_id: string;
      input_id: string | null;
      seen: number | null;
      outcome: "accepted" | "rejected" | null;
    }>(
      "SELECT reply_id,input_id,seen,outcome FROM steer_intent WHERE message_id=? AND agent_id=?",
      messageId,
      agentId,
    );
    const row = this.timeline.get(messageId);
    if (!intent || !row) {
      return "withdrawn";
    }
    const replies = row.data.joinedReplies;
    const confirmed: unknown =
      typeof replies === "object" && replies !== null && !Array.isArray(replies)
        ? Reflect.get(replies, agentId)
        : undefined;
    if (
      intent.outcome === "accepted" ||
      confirmed === intent.reply_id ||
      (confirmed === undefined && recipients(row.data.joined).includes(agentId))
    ) {
      this.store.transaction(() => {
        if (intent.seen !== null) {
          this.conversations.setSeen(row.conversationId, agentId, intent.seen);
        }
        this.confirm(messageId, agentId, intent.reply_id, true);
      });
      return "accepted";
    }
    if (intent.input_id === null || intent.outcome === "rejected") {
      return "pending";
    }
    this.#unknown(messageId, agentId);
    return "unknown";
  }

  /** Run before the task scheduler evaluates interrupted runs and before
   * ordinary chat recovery, so both can observe the recovered queue. */
  recover(): void {
    const intents = this.store.all<{
      message_id: string;
      agent_id: string;
      task_id: string | null;
    }>(
      `SELECT i.message_id,i.agent_id,c.task_id FROM steer_intent i
       JOIN message m ON m.id=i.message_id
       JOIN conversation c ON c.id=m.conversation_id ORDER BY i.seq`,
    );
    for (const row of intents) {
      if (this.reconcile(row.message_id, row.agent_id) === "pending") {
        this.fallback(row.message_id, row.agent_id, row.task_id !== null);
      }
    }
  }
}
