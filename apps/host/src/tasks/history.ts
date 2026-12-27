import type { AgentMessage, MessageView } from "@yuki/client-contracts";
import { replyOf } from "../conversations/reply";
import {
  newId,
  type Store,
  sqlText,
  sqlNumber,
  rowOf,
} from "@yuki/host-core/store";
import { executorOf, type TaskRecord, type TaskStore } from "./store";

export function taskRequest(
  task: TaskRecord,
  conversationId: string,
): MessageView {
  const executor = executorOf(task);
  const id = conversationId === task.id ? `${task.id}-0` : newId();
  return {
    id,
    conversationId,
    seq: 1,
    kind: "message",
    author: "user",
    agentId: null,
    text: task.description.trim() || task.title,
    thinking: "",
    status: "done",
    revision: 1,
    mentions: [],
    rootMessageId: id,
    replyToId: null,
    data: {
      woke: executor !== null && executor !== "" ? [executor] : [],
      attachments: task.descriptionAttachments,
    },
    createdAt: task.createdAt,
    updatedAt: task.createdAt,
  };
}

/** Read pre-chat tasks without scheduling a turn, sending a report or claiming
 * files again. Projectless notes use stable temporary ids for a read-only view. */
export function legacyHistory(
  store: Store,
  tasks: TaskStore,
  task: TaskRecord,
  conversationId = task.id,
) {
  const taskId = task.id;
  const executor = executorOf(task);
  const request = taskRequest(task, conversationId);
  const messages = [request];
  const comments = new Map<string, string>();
  const add = (
    row: Pick<
      MessageView,
      "createdAt" | "author" | "agentId" | "text" | "data"
    > &
      Partial<Pick<MessageView, "thinking" | "status">>,
    id = conversationId === taskId ? `${taskId}-${messages.length}` : newId(),
  ): string => {
    messages.push({
      ...request,
      ...row,
      id,
      rootMessageId: row.author === "user" ? id : null,
      updatedAt: row.createdAt,
    });
    return id;
  };
  for (const entry of tasks.activity(taskId)) {
    if (entry.kind === "comment" && entry.body !== null) {
      // Keep delivery metadata for the inbox and get_task. A historical
      // mention stays in data and cannot address another member.
      const data = entry.data;
      const clientId = data.clientId;
      const id =
        conversationId !== taskId &&
        entry.actor.kind === "user" &&
        typeof clientId === "string" &&
        clientId.length > 0 &&
        clientId.length <= 128 &&
        !comments.has(clientId) &&
        !store.value("SELECT 1 FROM message WHERE id = ?", clientId)
          ? clientId
          : undefined;
      const messageId = add(
        {
          createdAt: entry.createdAt,
          author: entry.actor.kind,
          agentId: entry.actor.agentId,
          text: entry.body,
          data,
        },
        id,
      );
      comments.set(messageId, entry.id);
    } else if (
      entry.actor.kind !== "agent" &&
      entry.body !== null &&
      entry.body !== "" &&
      (entry.kind === "run_failed" || entry.kind === "run_interrupted")
    ) {
      add({
        createdAt: entry.createdAt,
        author: "agent",
        agentId: executor,
        text: entry.body,
        data: {
          taskRunId: entry.runId,
          ...(entry.kind === "run_failed" &&
          entry.data.failureSource === "worktree"
            ? { failureSource: "worktree" }
            : {}),
        },
        status: entry.kind === "run_failed" ? "failed" : "stopped",
      });
    }
  }
  let session: string | undefined;
  let rows: AgentMessage[] = [];
  let at = 0;
  const flush = (): void => {
    if (rows.length === 0) {
      return;
    }
    const { text, thinking, activity, process } = replyOf(rows);
    rows = [];
    if (!text && !thinking && process.length === 0 && activity.length === 0) {
      return;
    }
    add({
      createdAt: at,
      author: "agent",
      agentId: executor,
      text,
      data: { activity, process },
      thinking,
    });
  };
  for (const entry of store.readAll(
    rowOf({ session_id: sqlText, message: sqlText, created_at: sqlNumber }),
    `SELECT e.session_id,e.message,e.created_at FROM session_entry e JOIN session s ON s.id=e.session_id
       WHERE s.task_id=? AND s.agent_id=? ORDER BY s.created_at,s.rowid,e.seq`,
    taskId,
    executor,
  )) {
    const message = JSON.parse(entry.message) as AgentMessage;
    if (session !== entry.session_id || message.role === "user") {
      flush();
    }
    if (rows.length === 0) {
      at = entry.created_at;
    }
    session = entry.session_id;
    if (message.role !== "user") {
      rows.push(message);
    }
  }
  flush();
  messages.sort((a, b) => a.createdAt - b.createdAt);
  messages.forEach((row, index) => {
    row.seq = index + 1;
  });
  return { messages, session, comments };
}
