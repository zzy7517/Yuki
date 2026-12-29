import {
  taskMessageMeta,
  taskReportData,
  taskRunReplyData,
  type TaskActor,
  type TimelineSection,
  type CommentDelivery,
  type TaskActivityView,
  type MessageView,
} from "@yuki/client-contracts";
import type { Agents } from "../agents";
import type { MessageRecord } from "../conversations/store";
import {
  IN_FLIGHT,
  LAST_RUN_REPLY_SQL,
  UNREAD_TASK_REPLY_SQL,
} from "../conversations/message-queries";
import type { Engine } from "../conversations/engine";
import {
  effectiveDirectoriesOf,
  effectivePrimaryOf,
  type Projects,
} from "../projects";
import {
  newId,
  type Store,
  sqlText,
  sqlNumber,
  sqlNullableNumber,
  rowOf,
} from "@yuki/host-core/store";
import {
  INTERRUPTED_TURN_CONTINUATION_ID_PREFIX,
  isInterruptedTurnContinuationId,
  isInterruptedTurnContinuationMessage,
} from "../sessions/interrupted-turn-continuation";
import { legacyHistory, taskRequest } from "./history";
import { isDeliveryRun } from "./delivery-policy";
import { executorOf, type TaskRecord, type TaskStore } from "./store";

/** Workspace chat lists need task labels without loading each task and its runs. */
export function workspaceTaskLabels(
  store: Store,
  taskIds: readonly string[],
): Map<string, { number: number; title: string; archived: boolean }> {
  const labels = new Map<
    string,
    { number: number; title: string; archived: boolean }
  >();
  if (taskIds.length === 0) {
    return labels;
  }
  const rows = store.readAll(
    rowOf({
      id: sqlText,
      number: sqlNumber,
      title: sqlText,
      archived_at: sqlNullableNumber,
    }),
    "SELECT id, number, title, archived_at FROM task WHERE id IN (SELECT value FROM json_each(?))",
    JSON.stringify(taskIds),
  );
  for (const row of rows) {
    labels.set(row.id, {
      number: Number(row.number),
      title: row.title,
      archived: row.archived_at !== null,
    });
  }
  return labels;
}

/** The board schedules work and owns the working directory. The transcript, including
 * live replies, belongs to a private one-member conversation. Opening it never runs a task. */
export class TaskChats {
  constructor(
    private readonly store: Store,
    private readonly tasks: TaskStore,
    private readonly engine: Engine,
    private readonly agents: Agents,
    private readonly projects: Pick<Projects, "get"> &
      Partial<Pick<Projects, "directory">>,
  ) {}

  id(taskId: string): string | undefined {
    return this.engine.conversations.taskChatId(taskId);
  }

  /** Count only execution chats. Source chats and free chats in the workspace have their own badges. */
  unread(): Record<string, number> {
    const rows = this.store.readAll(
      rowOf({ task_id: sqlText, unread: sqlNumber }),
      `SELECT c.task_id,
         (SELECT count(*) FROM message WHERE conversation_id = c.id AND seq > c.read_seq
           AND ${UNREAD_TASK_REPLY_SQL}) AS unread
       FROM conversation c
       JOIN task t ON t.id = c.task_id
       WHERE c.scope = 'task' AND c.archived = 0 AND c.deleted_at IS NULL
         AND t.archived_at IS NULL AND c.last_seq > c.read_seq`,
    );
    return Object.fromEntries(
      rows
        .filter((row) => row.unread > 0)
        .map((row) => [row.task_id, row.unread]),
    );
  }

  ensure(
    taskId: string,
    mode: "new" | "restore" = "restore",
  ): string | undefined {
    const existing = this.id(taskId);
    if (existing !== undefined && existing !== "") {
      return existing;
    }
    const task = this.tasks.get(taskId);
    if (!task) {
      return undefined;
    }
    const executor = executorOf(task);

    // The chat belongs to the task's project and works in the directories the task works in: the
    // task's own chat, opened where the work is.
    const project =
      task.projectId === null ? undefined : this.projects.get(task.projectId);
    if (project === undefined) {
      return undefined;
    }
    const allDirs = effectiveDirectoriesOf(project);
    const directories = task.workspaces
      .map(
        (w) =>
          allDirs.find((one) => one.id === w.directoryId) ??
          this.projects.directory?.(w.directoryId),
      )
      .filter((one) => one !== undefined);
    const fallbackPrimary = effectivePrimaryOf(project, task.machineId);
    if (directories.length === 0 && fallbackPrimary !== undefined) {
      directories.push(fallbackPrimary);
    }
    if (directories.length === 0) {
      return undefined;
    }
    const member =
      executor !== null &&
      executor !== "" &&
      this.agents.get(executor) &&
      (project.kind !== "agent_home" || project.ownerAgentId === executor)
        ? executor
        : undefined;
    return this.store.transaction(() => {
      const chat = this.engine.conversations.create(
        {
          name: `#${task.number} ${task.title}`,
          directoryIds: directories.map((one) => one.id),
          agentIds: member !== undefined && member !== "" ? [member] : [],
        },
        {
          taskId,
          project,
          directories,
          agentOf: (id) => this.agents.get(id),
        },
      );
      const timeline = this.engine.timeline;
      if (mode === "new") {
        timeline.append(taskRequest(task, chat.id));
        return chat.id;
      }
      // Creating the chat, copying its transcript and replacing inline comments
      // with references commit together. A restart sees all of them or none.
      const { messages, session, comments } = legacyHistory(
        this.store,
        this.tasks,
        task,
        chat.id,
      );
      for (const message of messages) {
        timeline.append(message);
        const activityId = comments.get(message.id);
        if (activityId !== undefined && activityId !== "") {
          this.store.run(
            "UPDATE task_activity SET message_id = ?, body = NULL, data = '{}' WHERE id = ? AND task_id = ? AND kind = 'comment' AND message_id IS NULL",
            message.id,
            activityId,
            taskId,
          );
        }
      }
      // Databases older than execution chats had no conversation at the
      // time migration 0031 ran. Adopt their sessions in this transaction.
      this.store.run(
        "UPDATE session SET conversation_id=?, task_id=NULL, purpose='chat' WHERE task_id=? AND conversation_id IS NULL",
        chat.id,
        taskId,
      );
      this.store.run(
        "UPDATE usage SET conversation_id=? WHERE task_id=? AND conversation_id IS NULL",
        chat.id,
        taskId,
      );
      if (
        session !== undefined &&
        session !== "" &&
        member !== undefined &&
        member !== ""
      ) {
        this.engine.conversations.attachSession(chat.id, member, session);
      }
      return chat.id;
    });
  }

  reviewChat(task: TaskRecord, agentId: string): string {
    const project =
      task.projectId !== null && task.projectId !== ""
        ? this.projects.get(task.projectId)
        : undefined;
    if (!project) {
      throw new Error("Review project is missing");
    }
    const directories = task.workspaces.flatMap(
      (w) => this.projects.directory?.(w.directoryId) ?? [],
    );
    const chat = this.engine.conversations.draft(
      {
        name: `Bug Review #${task.number}`,
        agentIds: [agentId],
        directoryIds: directories.map((d) => d.id),
        ownContext: true,
      },
      {
        taskId: task.id,
        project,
        directories,
        agentOf: (id) => this.agents.get(id),
      },
    );
    delete chat.taskId;
    this.store.transaction(() => {
      this.engine.conversations.insertDraft(chat, [agentId]);
      this.store.run(
        "UPDATE conversation SET bug_review_task_id=? WHERE id=?",
        task.id,
        chat.id,
      );
      this.store.run(
        "UPDATE task_bug_review SET conversation_id=? WHERE task_id=?",
        chat.id,
        task.id,
      );
      this.engine.timeline.append({
        ...taskRequest(task, chat.id),
        data: { woke: [agentId] },
      });
    });
    return chat.id;
  }

  /** New-task images can finish uploading just after creation. Keep the initial
   * request in sync with the board, without scheduling a second turn. */
  updateRequest(task: TaskRecord): void {
    const id = this.id(task.id);
    if (id === undefined || id === "") {
      return;
    }
    this.engine.conversations.update(id, {
      name: `#${task.number} ${task.title}`,
    });
    const first = this.engine.timeline.firstUserMessage(id);
    if (!first) {
      return;
    }
    // The request is a row already said (`done`), not a reply to end: only its words change.
    const timeline = this.engine.timeline;
    timeline.setText(first.id, task.description.trim() || task.title);
    timeline.setData(first.id, {
      ...first.data,
      attachments: task.descriptionAttachments,
    });
  }

  /** A note left without a project cannot own a persistent conversation.
   * Serve the same transcript read-only without assigning a different project. */
  snapshot(taskId: string): TimelineSection {
    const task = this.tasks.get(taskId);
    return {
      messages: task
        ? legacyHistory(this.store, this.tasks, task).messages
        : [],
      hasMore: false,
      held: [],
    };
  }

  /** finish_task records the report on the reply already streaming. Its
   * comment event points to that same row, even if the host restarts. */
  report(
    taskId: string,
    runId: string,
    summary: string,
    actor: TaskActor,
  ): string {
    const chat = this.id(taskId);
    const timeline = this.engine.timeline;
    const reply =
      chat !== undefined && chat !== ""
        ? timeline
            .active(chat)
            .find(
              (row) =>
                taskMessageMeta(row.data).taskRunId === runId &&
                row.agentId === actor.agentId,
            )
        : undefined;
    if (!reply) {
      return this.append(taskId, summary, actor, "steer", taskReportData(runId))
        .id;
    }
    timeline.finish(reply.id, {
      status: reply.status,
      text: summary,
      data: { ...reply.data, ...taskReportData() },
    });
    return reply.id;
  }

  /** A progress note or the answer to an outstanding question. */
  append(
    taskId: string,
    text: string,
    actor: TaskActor,
    delivery: CommentDelivery,
    extra?: Record<string, unknown>,
  ): MessageView {
    const conversationId = this.ensure(taskId);
    if (conversationId === undefined || conversationId === "") {
      throw new Error("This task has no execution conversation.");
    }
    const id = newId();
    const data: Record<string, unknown> = { ...(extra ?? {}) };
    const meta = taskMessageMeta(data);
    if (meta.progressForRunId !== null && meta.progressForReplyId === null) {
      const activeReply = this.engine.timeline
        .active(conversationId)
        .find(
          (row) =>
            taskMessageMeta(row.data).taskRunId === meta.progressForRunId,
        );
      if (activeReply !== undefined) {
        data.progressForReplyId = activeReply.id;
      }
    }
    if (delivery !== "steer") {
      data.delivery = delivery;
    }
    return this.engine.timeline.append({
      id,
      conversationId,
      kind: "message",
      author: actor.kind,
      agentId: actor.agentId,
      text,
      rootMessageId: id,
      data,
    });
  }

  /** The last reply survives a restart. A later question can already be
   * queued while the executor is finishing. */
  #lastReply(conversationId: string, runId: string): MessageView | undefined {
    const id = this.store.readValue(
      sqlText,
      `SELECT id ${LAST_RUN_REPLY_SQL}`,
      conversationId,
      runId,
    );
    return id !== undefined && id !== ""
      ? this.engine.timeline.get(id)
      : undefined;
  }

  #request(
    conversationId: string,
    runId: string,
    previous?: MessageRecord,
    inputIds: readonly string[] = [],
  ): MessageRecord | undefined {
    const timeline = this.engine.timeline;
    // A delivery is its own request, never a replayable user input.
    if (isDeliveryRun(runId)) {
      const notice = timeline.get(runId);
      if (
        notice?.conversationId === conversationId &&
        notice.data.event === "pr_delivery"
      ) {
        return notice;
      }
    }
    for (let i = inputIds.length - 1; i >= 0; i--) {
      const id = inputIds[i];
      if (id === undefined) {
        continue;
      }
      const candidate = timeline.get(id);
      if (
        candidate?.conversationId === conversationId &&
        (candidate.author === "user" ||
          isInterruptedTurnContinuationMessage(candidate) ||
          (candidate.author === "system" &&
            candidate.data.event === "swarm_delivery"))
      ) {
        return candidate;
      }
    }
    if (
      previous?.replyToId !== undefined &&
      previous.replyToId !== null &&
      previous.replyToId !== ""
    ) {
      const original = timeline.get(previous.replyToId);
      if (original?.conversationId === conversationId) {
        return original;
      }
    }
    // A steer belongs to the turn it joined, and a message still queued for a
    // later run belongs to that run, never to an earlier one.
    const id = this.store.readValue(
      sqlText,
      `SELECT id FROM message WHERE conversation_id = ? AND author = 'user'
       AND coalesce(json_array_length(data, '$.joined'), 0) = 0
       AND id NOT IN (
         SELECT message_id FROM conversation_input
         WHERE conversation_id = ? AND message_id IS NOT NULL
       )
       ORDER BY seq DESC LIMIT 1`,
      conversationId,
      conversationId,
    );
    return (
      (id !== undefined && id !== "" ? timeline.get(id) : undefined) ??
      timeline.firstUserMessage(conversationId)
    );
  }

  /** Create the execution reply at turn start, or reuse an in-flight row on
   * SSH reattachment (or an upgraded database's legacy queued row). */
  reserveReply(
    conversationId: string,
    agentId: string,
    runId: string,
    options: { inputIds: readonly string[] },
  ): { reply: MessageRecord; seen: number } | undefined {
    const previous = this.#lastReply(conversationId, runId);
    const trigger = this.#request(
      conversationId,
      runId,
      previous,
      options.inputIds,
    );
    if (!trigger) {
      return;
    }
    const reply =
      previous && IN_FLIGHT.includes(previous.status)
        ? previous
        : this.engine.timeline.reply(conversationId, agentId, trigger);
    const continuationOf = isInterruptedTurnContinuationId(runId)
      ? runId.slice(INTERRUPTED_TURN_CONTINUATION_ID_PREFIX.length)
      : undefined;
    this.engine.timeline.setData(reply.id, {
      ...reply.data,
      ...taskRunReplyData(runId, options.inputIds),
      ...(continuationOf === undefined ? {} : { continuationOf }),
    });
    return {
      reply: this.engine.timeline.get(reply.id) ?? reply,
      seen: trigger.seq,
    };
  }

  /** Record terminal run outcomes on the execution timeline. Runs no longer
   * reserve a reply row at `run_queued`, so messages arriving before start keep
   * their true causal `seq` ahead of the execution reply. */
  runEvent(taskId: string, event: TaskActivityView): void {
    if (
      event.runId === null ||
      event.runId === "" ||
      event.actor.kind === "agent"
    ) {
      return;
    }
    const id = this.id(taskId);
    if (id === undefined || id === "") {
      return;
    }
    const timeline = this.engine.timeline;
    if (event.kind !== "run_failed" && event.kind !== "run_interrupted") {
      return;
    }
    const last = this.#lastReply(id, event.runId);
    const reply = last && IN_FLIGHT.includes(last.status) ? last : undefined;
    if (reply && taskMessageMeta(reply.data).taskReport) {
      timeline.finish(reply.id, { status: "done" });
      return;
    }
    const failureData = {
      ...(event.data.code === "pi_no_answer" ? { code: event.data.code } : {}),
      ...(event.kind === "run_failed" && event.data.failureSource === "worktree"
        ? { failureSource: "worktree" }
        : {}),
    };
    if (reply) {
      timeline.finish(reply.id, {
        status: event.kind === "run_failed" ? "failed" : "stopped",
        text: event.body ?? "",
        data: { ...reply.data, ...failureData },
      });
      return;
    }
    if (event.body === null || event.body === "") {
      return;
    }
    if (event.kind === "run_failed" && last?.status === "failed") {
      return;
    }
    if (event.kind === "run_interrupted" && last !== undefined) {
      return;
    }
    const throughSeq =
      typeof event.data?.throughSeq === "number"
        ? event.data.throughSeq
        : undefined;
    const pendingInputIds =
      last || isDeliveryRun(event.runId)
        ? []
        : this.engine.queue
            .inputs(id, null, throughSeq)
            .flatMap((row) =>
              row.message_id !== null && row.message_id !== ""
                ? [row.message_id]
                : [],
            );
    const lastInputIds = last ? taskMessageMeta(last.data).inputIds : [];
    const inputIds = lastInputIds.length > 0 ? lastInputIds : pendingInputIds;
    const request = this.#request(id, event.runId, last, pendingInputIds);
    timeline.append({
      conversationId: id,
      replyToId: request?.id ?? null,
      rootMessageId: request?.rootMessageId ?? request?.id ?? null,
      kind: "message",
      author: "agent",
      agentId: this.engine.conversations.require(id).stewardId,
      status: event.kind === "run_failed" ? "failed" : "stopped",
      text: event.body,
      createdAt: event.createdAt,
      data: {
        ...taskRunReplyData(event.runId, inputIds),
        ...failureData,
      },
    });
  }
}
