import {
  commentEntry,
  type AgentMessage,
  type TaskActivityView,
} from "@eta/client-contracts";
import type { Agents, AgentSnapshot } from "../agents";
import type { Engine } from "../conversations/engine";
import { replyOf } from "../conversations/reply";
import type { Projects } from "../projects";
import type { RunOutcome } from "../sessions";
import { newId, type Store } from "../store";
import { executorOf, type TaskRecord, type TaskStore } from "./store";

export interface ChatSubmission {
  id: string;
  blocks?: readonly (readonly [number, number])[] | undefined;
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
    return this.store.value<string>(
      "SELECT id FROM conversation WHERE task_id = ?",
      taskId,
    );
  }

  ensure(taskId: string): string | undefined {
    const existing = this.id(taskId);
    if (existing) return existing;
    const task = this.tasks.get(taskId);
    if (!task?.projectId) return;
    const executor = executorOf(task);
    if (!executor || !this.agents.get(executor)) return;
    const projects = task.workspaces
      .map((w) => this.projects.get(w.projectId))
      .filter((p) => p !== undefined);
    if (
      !projects.length ||
      projects.some(
        (p) => p.kind === "agent_home" && p.ownerAgentId !== executor,
      )
    )
      return;
    return this.store.transaction(() => {
      const chat = this.engine.conversations.create(
        {
          name: `#${task.number} ${task.title}`,
          projectIds: projects.map((p) => p.id),
          agentIds: [executor],
        },
        { projects, agentOf: (id) => this.agents.get(id) },
      );
      this.store.run(
        "UPDATE conversation SET task_id = ? WHERE id = ?",
        taskId,
        chat.id,
      );
      const id = newId();
      this.engine.timeline.append({
        id,
        conversationId: chat.id,
        kind: "message",
        author: "user",
        rootMessageId: id,
        createdAt: task.createdAt,
        text: task.description.trim() || task.title,
        data: { woke: [executor], attachments: task.descriptionAttachments },
      });
      this.importHistory(taskId, chat.id, executor);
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

  /** Before execution chats existed, user text lived in comments and CLI output in
   * session entries. Import each session once, even across several continuations.
   * Never expose the synthetic prompts or dispatch anything during the import. */
  private importHistory(
    taskId: string,
    conversationId: string,
    executor: string,
  ) {
    const events: { at: number; write: () => void }[] = [];
    for (const activity of this.tasks.activity(taskId)) {
      if (activity.kind === "run_failed" || activity.kind === "run_interrupted")
        events.push({
          at: activity.createdAt,
          write: () => this.runEvent(taskId, activity),
        });
      if (activity.kind === "comment")
        events.push({
          at: activity.createdAt,
          write: () => this.comment(taskId, activity),
        });
    }
    let session: string | undefined;
    let rows: AgentMessage[] = [];
    let at = 0;
    const flush = () => {
      if (!rows.length) return;
      const time = at;
      const { text, thinking, activity, process } = replyOf(rows);
      rows = [];
      if (!text && !thinking && !process.length && !activity.length) return;
      events.push({
        at: time,
        write: () =>
          this.engine.timeline.append({
            conversationId,
            kind: "message",
            author: "agent",
            agentId: executor,
            text,
            thinking,
            createdAt: time,
            data: { activity, process },
          }),
      });
    };
    for (const entry of this.store.all<{
      session_id: string;
      message: string;
      created_at: number;
    }>(
      `SELECT e.session_id,e.message,e.created_at FROM session_entry e JOIN session s ON s.id=e.session_id
       WHERE s.task_id=? AND s.agent_id=? ORDER BY s.created_at,s.rowid,e.seq`,
      taskId,
      executor,
    )) {
      const message = JSON.parse(entry.message) as AgentMessage;
      if (session !== entry.session_id || message.role === "user") flush();
      if (!rows.length) at = entry.created_at;
      session = entry.session_id;
      if (message.role !== "user") rows.push(message);
    }
    flush();
    for (const event of events.sort((a, b) => a.at - b.at)) event.write();
    if (session)
      this.engine.conversations.setSession(conversationId, executor, session);
  }

  /** In the same transaction as the board entry so a retried send is a single message. */
  comment(
    taskId: string,
    activity: TaskActivityView,
    message?: ChatSubmission,
  ) {
    const conversationId = this.id(taskId);
    if (!conversationId || activity.body === null) return;
    const comment = commentEntry(activity.data);
    const id = message?.id ?? newId();
    const agentId = activity.actor.agentId;
    const joined =
      comment.delivery === "steer" && activity.actor.kind === "user"
        ? this.engine.timeline
            .active(conversationId)
            .flatMap((r) =>
              r.status === "working" && r.agentId ? [r.agentId] : [],
            )
        : [];
    this.engine.timeline.append({
      id,
      conversationId,
      kind: "message",
      author: activity.actor.kind,
      agentId,
      text: activity.body,
      createdAt: activity.createdAt,
      rootMessageId: id,
      data: { attachments: comment.files, blocks: message?.blocks, joined },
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
      const trigger = timeline.lastUser(id);
      if (!agent || !trigger) return;
      const reply = timeline.reply(id, agent, trigger);
      timeline.setData(reply.id, { taskRunId: event.runId });
    } else if (
      event.kind === "run_failed" ||
      event.kind === "run_interrupted"
    ) {
      const reply = timeline
        .active(id)
        .find((row) => row.data.taskRunId === event.runId);
      if (reply)
        timeline.finish(reply.id, {
          status: event.kind === "run_failed" ? "failed" : "stopped",
          text: event.body ?? "",
        });
      else if (event.kind === "run_failed" && event.body) {
        // The runtime may have finished successfully without submitting a report.
        const last = timeline.window(id, 1).messages[0];
        if (last?.status !== "failed") {
          timeline.append({
            conversationId: id,
            kind: "message",
            author: "agent",
            agentId: this.engine.conversations.require(id).stewardId,
            status: "failed",
            text: event.body,
            createdAt: event.createdAt,
            data: { taskRunId: event.runId },
          });
        }
      }
    }
  }

  /** Run in the scheduler's session (including a resumed SSH session), using the
   * same streaming cursor, reply folding and durable timeline as a direct chat. */
  async turn<T extends RunOutcome>(
    taskId: string,
    runId: string,
    agent: AgentSnapshot,
    sessionId: string,
    run: (
      onStart: (start: { sessionId: string; runFrom: number }) => void,
    ) => Promise<T>,
  ): Promise<T> {
    const id = this.ensure(taskId);
    if (!id) return run(() => {});
    const conversation = this.engine.conversations.require(id);
    const trigger = this.engine.timeline.lastUser(id)!;
    this.engine.conversations.setSession(id, agent.id, sessionId);
    this.engine.conversations.setSeen(id, agent.id, trigger.seq);
    const reply =
      this.engine.timeline
        .active(id)
        .find((row) => row.data.taskRunId === runId) ??
      this.engine.timeline.reply(id, agent.id, trigger);
    this.engine.timeline.setData(reply.id, { ...reply.data, taskRunId: runId });
    this.engine.timeline.transition(reply.id, ["queued"], "working");
    return this.engine.runReply(conversation, reply, agent, run);
  }
}
