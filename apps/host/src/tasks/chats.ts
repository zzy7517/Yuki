import type {
  TaskActor,
  TimelineSection,
  CommentDelivery,
  TaskActivityView,
} from "@eta/client-contracts";
import type { Agents } from "../agents";
import { IN_FLIGHT, type MessageRecord } from "../conversations/store";
import type { Engine } from "../conversations/engine";
import type { Projects } from "../projects";
import { newId, type Store } from "../store";
import { legacyHistory, taskRequest } from "./history";
import { executorOf, type TaskRecord, type TaskStore } from "./store";

/** The board schedules work and owns the working directory. The transcript, including
 * live replies, belongs to a private one-member conversation. Opening it never runs a task. */
export class TaskChats {
  constructor(
    private readonly store: Store,
    private readonly tasks: TaskStore,
    private readonly engine: Engine,
    private readonly agents: Agents,
    private readonly projects: Pick<Projects, "get">,
  ) {}

  id(taskId: string) {
    return this.engine.conversations.taskChatId(taskId);
  }

  ensure(
    taskId: string,
    mode: "new" | "restore" = "restore",
  ): string | undefined {
    const existing = this.id(taskId);
    if (existing) return existing;
    const task = this.tasks.get(taskId);
    if (!task) return;
    const executor = executorOf(task);

    // The chat belongs to the task's project and works in the directories the task works in: the
    // task's own chat, opened where the work is.
    const project =
      task.projectId === null ? undefined : this.projects.get(task.projectId);
    if (project === undefined) return;
    const directories = task.workspaces
      .map((w) => project.directories.find((one) => one.id === w.directoryId))
      .filter((one) => one !== undefined);
    if (directories.length === 0 && project.primary !== null)
      directories.push(project.primary);
    if (directories.length === 0) return;
    const member =
      executor &&
      this.agents.get(executor) &&
      (project.kind !== "agent_home" || project.ownerAgentId === executor)
        ? executor
        : undefined;
    return this.store.transaction(() => {
      const chat = this.engine.conversations.create(
        {
          name: `#${task.number} ${task.title}`,
          directoryIds: directories.map((one) => one.id),
          agentIds: member ? [member] : [],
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
        if (activityId)
          this.store.run(
            "UPDATE task_activity SET message_id = ?, body = NULL, data = '{}' WHERE id = ? AND task_id = ? AND kind = 'comment' AND message_id IS NULL",
            message.id,
            activityId,
            taskId,
          );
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
      if (session && member)
        this.engine.conversations.setSession(chat.id, member, session);
      return chat.id;
    });
  }

  /** New-task images can finish uploading just after creation. Keep the initial
   * request in sync with the board, without scheduling a second turn. */
  updateRequest(task: TaskRecord) {
    const id = this.id(task.id);
    if (!id) return;
    this.engine.conversations.update(id, {
      name: `#${task.number} ${task.title}`,
    });
    const first = this.engine.timeline.firstUserMessage(id);
    if (!first) return;
    this.engine.timeline.finish(first.id, {
      status: "done",
      text: task.description.trim() || task.title,
      data: { ...first.data, attachments: task.descriptionAttachments },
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

  /** finish_task supplies the answer of the reply already streaming. Its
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
      chat &&
      timeline
        .active(chat)
        .find(
          (row) =>
            row.data.taskRunId === runId && row.agentId === actor.agentId,
        );
    if (!reply)
      return this.append(taskId, summary, actor, "steer", {
        taskRole: "executor",
        taskReport: true,
        progressForRunId: runId,
      }).id;
    timeline.finish(reply.id, {
      status: reply.status,
      text: summary,
      data: { ...reply.data, taskRole: "executor", taskReport: true },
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
  ) {
    const conversationId = this.ensure(taskId);
    if (!conversationId)
      throw new Error("This task has no execution conversation.");
    const id = newId();
    const data: Record<string, unknown> = { ...(extra ?? {}) };
    if (
      typeof data.progressForRunId === "string" &&
      data.progressForReplyId === undefined
    ) {
      const activeReply = this.engine.timeline
        .active(conversationId)
        .find((row) => row.data.taskRunId === data.progressForRunId);
      if (activeReply !== undefined) data.progressForReplyId = activeReply.id;
    }
    if (delivery !== "steer") data.delivery = delivery;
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
   * queued while the executor is finishing or being reminded to report. */
  #lastReply(conversationId: string, runId: string) {
    const id = this.store.value<string>(
      `SELECT id FROM message WHERE conversation_id = ? AND author = 'agent'
       AND json_extract(data, '$.taskRunId') = ? ORDER BY seq DESC LIMIT 1`,
      conversationId,
      runId,
    );
    return id ? this.engine.timeline.get(id) : undefined;
  }

  #request(conversationId: string, previous?: MessageRecord) {
    const timeline = this.engine.timeline;
    if (previous?.replyToId) {
      const original = timeline.get(previous.replyToId);
      if (original?.conversationId === conversationId) return original;
    }
    // A steer belongs to the turn it joined, never to the next one.
    const id = this.store.value<string>(
      `SELECT id FROM message WHERE conversation_id = ? AND author = 'user'
       AND coalesce(json_array_length(data, '$.joined'), 0) = 0
       ORDER BY seq DESC LIMIT 1`,
      conversationId,
    );
    return id ? timeline.get(id) : undefined;
  }

  /** Reattach to a live reply or reopen the run's unreported reply on a reminder turn. */
  reserveReply(
    conversationId: string,
    agentId: string,
    runId: string,
    phase: "queued" | { inputIds: readonly string[]; reopen?: boolean },
  ) {
    // At run_queued there is no earlier turn to search for. At turn
    // start (including SSH reattachment) the reserved row is authoritative.
    const previous =
      phase === "queued"
        ? this.engine.timeline
            .active(conversationId)
            .find((row) => row.data.taskRunId === runId)
        : this.#lastReply(conversationId, runId);
    const trigger = this.#request(conversationId, previous);
    if (!trigger) return;
    const reopened =
      phase !== "queued" &&
      phase.reopen === true &&
      previous !== undefined &&
      previous.status === "done" &&
      previous.data.taskReport !== true
        ? this.engine.timeline.reopen(previous.id)
        : undefined;
    const reply =
      reopened ??
      (previous && IN_FLIGHT.includes(previous.status)
        ? previous
        : this.engine.timeline.reply(conversationId, agentId, trigger));
    this.engine.timeline.setData(reply.id, {
      ...reply.data,
      taskRunId: runId,
      taskRole: "executor",
      ...(phase !== "queued" && phase.inputIds.length
        ? { inputIds: phase.inputIds }
        : {}),
    });
    return {
      reply,
      seen: trigger.seq,
      ...(reopened !== undefined ? { mergePrior: true } : {}),
    };
  }

  /** Reserve the reply as soon as the scheduler queues the work, before opening
   * the worktree. This also gives a failed start or a cancelled wait a visible end. */
  runEvent(taskId: string, event: TaskActivityView) {
    if (!event.runId || event.actor.kind === "agent") return;
    const id = this.id(taskId);
    if (!id) return;
    const timeline = this.engine.timeline;
    if (event.kind === "run_queued") {
      const agent = this.engine.conversations.require(id).stewardId;
      if (agent) this.reserveReply(id, agent, event.runId, "queued");
    } else if (
      event.kind === "run_failed" ||
      event.kind === "run_interrupted"
    ) {
      const last = this.#lastReply(id, event.runId);
      const reply = last && IN_FLIGHT.includes(last.status) ? last : undefined;
      if (reply?.data.taskReport) timeline.finish(reply.id, { status: "done" });
      else if (reply)
        timeline.finish(reply.id, {
          status: event.kind === "run_failed" ? "failed" : "stopped",
          text: event.body ?? "",
        });
      else if (event.kind === "run_failed" && event.body) {
        // The runtime may have finished successfully without submitting a report.
        if (last?.status !== "failed") {
          const request = this.#request(id, last);
          timeline.append({
            conversationId: id,
            replyToId: request?.id ?? null,
            rootMessageId: request?.rootMessageId ?? request?.id ?? null,
            kind: "message",
            author: "agent",
            agentId: this.engine.conversations.require(id).stewardId,
            status: "failed",
            text: event.body,
            createdAt: event.createdAt,
            data: {
              taskRunId: event.runId,
              taskRole: "executor",
              ...(last?.data.inputIds ? { inputIds: last.data.inputIds } : {}),
            },
          });
        }
      }
    }
  }
}
