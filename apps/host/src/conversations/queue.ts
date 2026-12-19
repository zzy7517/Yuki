import type { Store } from "../store";
import type { MessageRecord } from "./store";

export interface TaskLane {
  taskId: string;
  /** Null means the task executor. A reviewer does not join the chat. */
  agentId: string | null;
}

/** Only unstarted input survives a restart. The running session owns input
 * once a turn starts. Private review and dismissal notes have no user row. */
export class ConversationQueue {
  constructor(private readonly store: Store) {}

  add(message: MessageRecord, reply?: MessageRecord): void {
    this.store.run(
      "INSERT INTO conversation_input(conversation_id,message_id,reply_id) VALUES(?,?,?) ON CONFLICT(message_id) DO NOTHING",
      message.conversationId,
      message.id,
      reply?.id ?? null,
    );
  }

  pending(replyId: string): boolean {
    return !!this.store.value(
      "SELECT 1 FROM conversation_input WHERE reply_id=?",
      replyId,
    );
  }

  replies(): { id: string; conversation_id: string; agent_id: string }[] {
    return this.store.all<{
      id: string;
      conversation_id: string;
      agent_id: string;
    }>(
      `SELECT m.id,m.conversation_id,m.agent_id FROM conversation_input q
       JOIN message m ON m.id=q.reply_id WHERE m.status='queued' AND m.agent_id IS NOT NULL ORDER BY q.seq`,
    );
  }

  leave(
    lane: TaskLane,
    input: { messageId: string } | { text: string },
    fresh = false,
  ): void {
    this.store.run(
      `INSERT INTO conversation_input(conversation_id,reviewer_id,message_id,note,fresh)
       SELECT id,?,?,?,? FROM conversation WHERE task_id=? ON CONFLICT(message_id) DO NOTHING`,
      lane.agentId,
      "messageId" in input ? input.messageId : null,
      "text" in input ? input.text : null,
      Number(fresh),
      lane.taskId,
    );
  }

  lanes(): { taskId: string; agentId: string | null; fresh: number }[] {
    return this.store.all<{
      taskId: string;
      agentId: string | null;
      fresh: number;
    }>(
      `SELECT c.task_id AS taskId,q.reviewer_id AS agentId,MAX(q.fresh) AS fresh
       FROM conversation_input q JOIN conversation c ON c.id=q.conversation_id
       WHERE c.task_id IS NOT NULL AND q.reply_id IS NULL
       GROUP BY c.id,q.reviewer_id ORDER BY MIN(q.seq)`,
    );
  }

  forget(taskId: string): void {
    this.store.run(
      "DELETE FROM conversation_input WHERE conversation_id=(SELECT id FROM conversation WHERE task_id=?)",
      taskId,
    );
  }

  clear(lane: TaskLane, keepFresh = false): void {
    this.store.run(
      `DELETE FROM conversation_input WHERE conversation_id=(SELECT id FROM conversation WHERE task_id=?)
      AND reviewer_id IS ? AND reply_id IS NULL AND (?=0 OR fresh=0)`,
      lane.taskId,
      lane.agentId,
      Number(keepFresh),
    );
  }

  inputs(
    conversationId: string,
    reviewerId: string | null,
  ): { seq: number; message_id: string | null; note: string | null }[] {
    return this.store.all<{
      seq: number;
      message_id: string | null;
      note: string | null;
    }>(
      `SELECT seq,message_id,note FROM conversation_input
       WHERE conversation_id=? AND reviewer_id IS ? AND reply_id IS NULL ORDER BY seq`,
      conversationId,
      reviewerId,
    );
  }

  consumed(
    conversationId: string,
    reviewerId: string | null,
    through: number,
  ): void {
    this.store.run(
      "DELETE FROM conversation_input WHERE conversation_id=? AND reviewer_id IS ? AND reply_id IS NULL AND seq<=?",
      conversationId,
      reviewerId,
      through,
    );
  }
}
