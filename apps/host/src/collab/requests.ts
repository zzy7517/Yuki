/*
 * Requests between agents: what one asked another, and what came of it (`ADR-0004`,
 * `docs/project-leader.md`).
 *
 * A request is a row of the host's and not a message in a chat. It is written before anything is
 * started, and every step of it is written as it happens: which side it goes to and where each
 * turn speaks, what was asked, what came back, and why nothing did. A host that stops under one
 * finds it in the row when it starts again (`AgentRequests.open`), instead of a turn nobody
 * remembers having begun.
 */
import { type Row, type Store, newId } from "../store";

export type AgentRequestKind = "consult" | "delegate";
export type AgentRequestStatus =
  | "queued"
  | "working"
  | "answered"
  | "failed"
  | "cancelled";

/** One request, as the row keeps it. */
export interface AgentRequest {
  id: string;
  kind: AgentRequestKind;
  status: AgentRequestStatus;
  text: string;
  result: string | null;
  /** Why nothing came of it, when nothing did. */
  detail: string | null;
  /**
   * How many answers this request stands in a chain of: the answer wakes the one who asked, whose
   * turn may ask again. A turn answering a request of depth 1 may ask one of depth 2, and none
   * deeper.
   */
  depth: number;
  fromAgentId: string;
  fromProjectId: string | null;
  fromConversationId: string | null;
  /**
   * What the asking turn's requests are counted by: the reply row it writes, or — for a turn that
   * answers a request, which writes no reply in any chat — the request it answers.
   */
  fromReplyId: string | null;
  toAgentId: string;
  toProjectId: string | null;
  /** The chat the answering turn speaks in, once it is placed; null when it speaks in none. */
  toConversationId: string | null;
  /** The task the request named, or the one a delegation made. */
  taskId: string | null;
  taskNumber: number | null;
  createdAt: number;
  updatedAt: number;
  /**
   * When how it ended was brought to the one who asked. Null while it is under way, and for one
   * that ended under a host that stopped before bringing it: that host brings it when it starts
   * again (`AgentCollaboration.recover`).
   */
  broughtAt: number | null;
}

export interface NewAgentRequest {
  kind: AgentRequestKind;
  text: string;
  depth: number;
  from: {
    agentId: string;
    projectId: string | null;
    conversationId: string | null;
    replyId: string | null;
  };
  to: { agentId: string; projectId: string };
  taskId?: string | undefined;
  taskNumber?: number | undefined;
}

const COLUMNS = `id, kind, status, text, result, detail, depth,
  from_agent_id, from_project_id, from_conversation_id, from_reply_id,
  to_agent_id, to_project_id, to_conversation_id, task_id, task_number,
  created_at, updated_at, brought_at`;

const recordOf = (row: Row): AgentRequest => ({
  id: row.id as string,
  kind: row.kind as AgentRequestKind,
  status: row.status as AgentRequestStatus,
  text: row.text as string,
  result: (row.result as string | null) ?? null,
  detail: (row.detail as string | null) ?? null,
  depth: Number(row.depth),
  fromAgentId: row.from_agent_id as string,
  fromProjectId: (row.from_project_id as string | null) ?? null,
  fromConversationId: (row.from_conversation_id as string | null) ?? null,
  fromReplyId: (row.from_reply_id as string | null) ?? null,
  toAgentId: row.to_agent_id as string,
  toProjectId: (row.to_project_id as string | null) ?? null,
  toConversationId: (row.to_conversation_id as string | null) ?? null,
  taskId: (row.task_id as string | null) ?? null,
  taskNumber: (row.task_number as number | null) ?? null,
  createdAt: Number(row.created_at),
  updatedAt: Number(row.updated_at),
  broughtAt: row.brought_at == null ? null : Number(row.brought_at),
});

/** The most one turn may ask of others: a turn that asks the whole host is not answering anybody. */
export const MOST_PER_TURN = 5;
/** A chain of answers asking again is cut here: the third link is refused. */
export const DEEPEST = 2;

/** The most of a request's text the host says back anywhere it is named. */
export const clip = (text: string, max = 240): string =>
  text.length <= max ? text : `${text.slice(0, max)}…`;

export class AgentRequests {
  constructor(
    private readonly store: Store,
    private readonly now: () => number,
    /** Told whenever a row is written: a page that lists the requests reads it again. */
    private readonly changed: () => void = () => {},
  ) {}

  #touch(changes: number | bigint): void {
    if (Number(changes) > 0) this.changed();
  }

  insert(
    input: NewAgentRequest,
    status: AgentRequestStatus = "queued",
  ): AgentRequest {
    const id = newId();
    const at = this.now();
    this.store.run(
      `INSERT INTO agent_request (${COLUMNS}) VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL)`,
      id,
      input.kind,
      status,
      input.text,
      input.depth,
      input.from.agentId,
      input.from.projectId,
      input.from.conversationId,
      input.from.replyId,
      input.to.agentId,
      input.to.projectId,
      input.taskId ?? null,
      input.taskNumber ?? null,
      at,
      at,
    );
    this.changed();
    return this.get(id)!;
  }

  get(id: string): AgentRequest | undefined {
    const row = this.store.get<Row>(
      `SELECT ${COLUMNS} FROM agent_request WHERE id = ?`,
      id,
    );
    return row === undefined ? undefined : recordOf(row);
  }

  require(id: string): AgentRequest {
    const found = this.get(id);
    if (found === undefined) throw new Error(`no request is ${id}`);
    return found;
  }

  /**
   * Refused because the one asked is at work: written ended, with why, and nothing to bring to
   * the one who asked (the tool's answer says it there and then).
   */
  refuse(input: NewAgentRequest, detail: string): AgentRequest {
    const refused = this.insert(input);
    this.fail(refused.id, detail);
    this.store.run(
      "UPDATE agent_request SET brought_at = ? WHERE id = ?",
      this.now(),
      refused.id,
    );
    return this.require(refused.id);
  }

  /** How the request ended has been brought to the one who asked, or there is nothing to bring. */
  brought(id: string): void {
    this.store.run(
      "UPDATE agent_request SET brought_at = ? WHERE id = ? AND brought_at IS NULL",
      this.now(),
      id,
    );
  }

  /** The requests that ended and were never brought to the one who asked: what a host that starts again brings. */
  untold(): AgentRequest[] {
    return this.store
      .all<Row>(
        `SELECT ${COLUMNS} FROM agent_request
          WHERE status IN ('answered', 'failed', 'cancelled') AND brought_at IS NULL
          ORDER BY created_at, id`,
      )
      .map(recordOf);
  }

  /** Written as the answering turn begins: status working, and the chat it speaks in, if any. */
  placed(id: string, conversationId: string | null): void {
    const { changes } = this.store.run(
      "UPDATE agent_request SET status = 'working', to_conversation_id = ?, updated_at = ? WHERE id = ? AND status = 'queued'",
      conversationId,
      this.now(),
      id,
    );
    this.#touch(changes);
  }

  /** The answer, from the one asked: said once, and it ends the request. */
  answer(
    id: string,
    result: string,
    task?: { id: string; number: number },
  ): boolean {
    const { changes } = this.store.run(
      "UPDATE agent_request SET status = 'answered', result = ?, detail = NULL, task_id = ?, task_number = ?, updated_at = ? WHERE id = ? AND status = 'working'",
      result,
      task?.id ?? null,
      task?.number ?? null,
      this.now(),
      id,
    );
    this.#touch(changes);
    return changes > 0;
  }

  /** Nothing came of it. `detail` says why, in a sentence the one asking reads. */
  fail(
    id: string,
    detail: string,
    status: "failed" | "cancelled" = "failed",
  ): boolean {
    const { changes } = this.store.run(
      `UPDATE agent_request SET status = ?, result = NULL, detail = ?, updated_at = ? WHERE id = ? AND status IN ('queued', 'working')`,
      status,
      detail,
      this.now(),
      id,
    );
    this.#touch(changes);
    return changes > 0;
  }

  /** How many requests a turn has asked of others: counted by its reply row, or by the request it answers (`fromReplyId`). */
  askedBy(turn: string): number {
    return Number(
      this.store.value(
        "SELECT count(*) FROM agent_request WHERE from_reply_id = ?",
        turn,
      ),
    );
  }

  /** The request a turn is answering, once it is placed and until it is answered. */
  open(id: string): AgentRequest | undefined {
    const found = this.get(id);
    return found === undefined ||
      (found.status !== "queued" && found.status !== "working")
      ? undefined
      : found;
  }

  /** Whether an agent has a request under way in a project (its turn is answering one). */
  answering(projectId: string | null, agentId: string): boolean {
    return (
      this.store.value(
        `SELECT 1 FROM agent_request
          WHERE to_agent_id = ? AND to_project_id IS ? AND status IN ('queued', 'working')`,
        agentId,
        projectId,
      ) !== undefined
    );
  }

  /** Every request not finished: what a host that starts again takes up. */
  openAll(): AgentRequest[] {
    return this.store
      .all<Row>(
        `SELECT ${COLUMNS} FROM agent_request WHERE status IN ('queued', 'working') ORDER BY created_at, id`,
      )
      .map(recordOf);
  }

  /** The newest first, for a project, a chat, a task, or for the whole host. */
  list(
    filter: {
      projectId?: string | undefined;
      conversationId?: string | undefined;
      taskId?: string | undefined;
    } = {},
  ): AgentRequest[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (filter.projectId !== undefined) {
      where.push("(from_project_id = ? OR to_project_id = ?)");
      params.push(filter.projectId, filter.projectId);
    }
    if (filter.conversationId !== undefined) {
      where.push("(from_conversation_id = ? OR to_conversation_id = ?)");
      params.push(filter.conversationId, filter.conversationId);
    }
    if (filter.taskId !== undefined) {
      where.push("task_id = ?");
      params.push(filter.taskId);
    }
    return this.store
      .all<Row>(
        `SELECT ${COLUMNS} FROM agent_request ${where.length === 0 ? "" : `WHERE ${where.join(" AND ")}`}
         ORDER BY updated_at DESC, id DESC LIMIT 200`,
        ...params,
      )
      .map(recordOf);
  }
}

/** Whether a chat still has an outgoing request waiting to be answered and brought back. */
export function hasPendingRequestFrom(
  store: Store,
  conversationId: string,
): boolean {
  return Boolean(
    store.value(
      "SELECT 1 FROM agent_request WHERE from_conversation_id = ? AND brought_at IS NULL AND status IN ('queued', 'working') LIMIT 1",
      conversationId,
    ),
  );
}
