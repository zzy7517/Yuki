import type {
  TaskActor,
  TimelineSection,
  CommentDelivery,
  TaskActivityView,
} from "@eta/client-contracts";
import type { Agents } from "../agents";
import type { Timeline } from "../conversations/store";
import type { Engine } from "../conversations/engine";
import type { Projects } from "../projects";
import { newId, type Store } from "../store";
import { legacyHistory, taskRequest } from "./history";
import { executorOf, type TaskRecord, type TaskStore } from "./store";

/** A queued run already has a visible reply. A reminder in the same
 * run needs a new one. Reattachment keeps the row and its event cursor. */
export function reserveReply(
  timeline: Timeline,
  conversationId: string,
  agentId: string,
  runId: string,
  inputIds: readonly string[] = [],
) {
  const trigger = timeline.lastTaskRequest(conversationId);
  if (!trigger) return;
  const reply =
    timeline
      .active(conversationId)
      .find((row) => row.data.taskRunId === runId) ??
    timeline.reply(conversationId, agentId, trigger);
  timeline.setData(reply.id, {
    ...reply.data,
    taskRunId: runId,
    ...(inputIds.length ? { inputIds } : {}),
  });
  return { reply, seen: trigger.seq };
}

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

    const projects = task.workspaces
      .map((w) => this.projects.get(w.projectId))
      .filter((p) => p !== undefined);
    if (!projects.length && task.projectId) {
      const project = this.projects.get(task.projectId);
      if (project) projects.push(project);
    }
    if (!projects.length) return;
    const member =
      executor &&
      this.agents.get(executor) &&
      projects.every(
        (p) => p.kind !== "agent_home" || p.ownerAgentId === executor,
      )
        ? executor
        : undefined;
    return this.store.transaction(() => {
      const chat = this.engine.conversations.create(
        {
          name: `#${task.number} ${task.title}`,
          projectIds: projects.map((p) => p.id),
          agentIds: member ? [member] : [],
        },
        { taskId, projects, agentOf: (id) => this.agents.get(id) },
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
    if (!reply) return this.append(taskId, summary, actor, "steer").id;
    timeline.finish(reply.id, {
      status: reply.status,
      text: summary,
      data: { ...reply.data, taskReport: true },
    });
    return reply.id;
  }

  /** A progress note or the answer to an outstanding question. */
  append(
    taskId: string,
    text: string,
    actor: TaskActor,
    delivery: CommentDelivery,
  ) {
    const conversationId = this.ensure(taskId);
    if (!conversationId)
      throw new Error("This task has no execution conversation.");
    const id = newId();
    return this.engine.timeline.append({
      id,
      conversationId,
      kind: "message",
      author: actor.kind,
      agentId: actor.agentId,
      text,
      rootMessageId: id,
      data: delivery === "steer" ? {} : { delivery },
    });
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
      if (agent) reserveReply(timeline, id, agent, event.runId);
    } else if (
      event.kind === "run_failed" ||
      event.kind === "run_interrupted"
    ) {
      const reply = timeline
        .active(id)
        .find((row) => row.data.taskRunId === event.runId);
      if (reply?.data.taskReport) timeline.finish(reply.id, { status: "done" });
      else if (reply)
        timeline.finish(reply.id, {
          status: event.kind === "run_failed" ? "failed" : "stopped",
          text: event.body ?? "",
        });
      else if (event.kind === "run_failed" && event.body) {
        // The runtime may have finished successfully without submitting a report.
        const last = timeline.window(id, 1).messages[0];
        if (last?.status !== "failed") {
          const request = timeline.lastTaskRequest(id);
          timeline.append({
            conversationId: id,
            replyToId: request?.id ?? null,
            rootMessageId: request?.id ?? null,
            kind: "message",
            author: "agent",
            agentId: this.engine.conversations.require(id).stewardId,
            status: "failed",
            text: event.body,
            createdAt: event.createdAt,
            data: {
              taskRunId: event.runId,
              ...(last?.data.taskRunId === event.runId && last.data.inputIds
                ? { inputIds: last.data.inputIds }
                : {}),
            },
          });
        }
      }
    }
  }
}
