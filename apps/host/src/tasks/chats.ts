import {
  commentEntry,
  type AgentMessage,
  type TaskActor,
  type MessageView,
  type TimelineSection,
  type CommentDelivery,
  type TaskActivityView,
} from "@eta/client-contracts";
import type { Agents, AgentSnapshot } from "../agents";
import type { Engine } from "../conversations/engine";
import { replyOf } from "../conversations/reply";
import type { Projects } from "../projects";
import type { RunOutcome } from "../sessions";
import { newId, type Store } from "../store";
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
    return this.store.value<string>(
      "SELECT id FROM conversation WHERE task_id = ?",
      taskId,
    );
  }

  ensure(taskId: string): string | undefined {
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
      const { messages, session } = this.history(task, chat.id);
      for (const message of messages) this.engine.timeline.append(message);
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

  /** Before execution chats existed, user text lived in comments and CLI output in
   * session entries. Import each session once, even across several continuations.
   * Never expose the synthetic prompts or dispatch anything during the import. */
  private history(task: TaskRecord, conversationId: string) {
    const taskId = task.id;
    const executor = executorOf(task);
    const messages: MessageView[] = [];
    const add = (
      createdAt: number,
      author: MessageView["author"],
      agentId: string | null,
      text: string,
      data: MessageView["data"],
      thinking = "",
      status: MessageView["status"] = "done",
    ) => {
      const id =
        conversationId === taskId ? `${taskId}-${messages.length}` : newId();
      messages.push({
        id,
        conversationId,
        seq: 0,
        kind: "message",
        author,
        agentId,
        text,
        thinking,
        status,
        revision: 1,
        mentions: [],
        rootMessageId: author === "user" ? id : null,
        replyToId: null,
        data,
        createdAt,
        updatedAt: createdAt,
      });
    };
    add(task.createdAt, "user", null, task.description.trim() || task.title, {
      woke: executor ? [executor] : [],
      attachments: task.descriptionAttachments,
    });
    for (const entry of this.tasks.activity(taskId)) {
      if (entry.kind === "comment" && entry.body !== null) {
        const { files, delivery } = commentEntry(entry.data);
        add(
          entry.createdAt,
          entry.actor.kind,
          entry.actor.agentId,
          entry.body,
          { attachments: files, delivery },
        );
      } else if (
        entry.actor.kind !== "agent" &&
        entry.body &&
        (entry.kind === "run_failed" || entry.kind === "run_interrupted")
      ) {
        add(
          entry.createdAt,
          "agent",
          executor,
          entry.body,
          { taskRunId: entry.runId },
          "",
          entry.kind === "run_failed" ? "failed" : "stopped",
        );
      }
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
      add(time, "agent", executor, text, { activity, process }, thinking);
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
    messages.sort((a, b) => a.createdAt - b.createdAt);
    messages.forEach((row, index) => {
      row.seq = index + 1;
    });
    return { messages, session };
  }

  /** A note left without a project cannot own a persistent conversation.
   * Serve the same transcript read-only without assigning a different project. */
  snapshot(taskId: string): TimelineSection {
    const task = this.tasks.get(taskId);
    return {
      messages: task ? this.history(task, task.id).messages : [],
      hasMore: false,
      held: [],
    };
  }

  /** A host message such as an MCP report or the answer to an outstanding question. */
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
