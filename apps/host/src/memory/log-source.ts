import type { DatabaseSync } from "node:sqlite";
import {
  type Row,
  Store,
  rowOf,
  sqlLiteral,
  sqlNullableNumber,
  sqlNullableText,
  sqlNumber,
  sqlText,
} from "@yuki/host-core/store";

const projectColumns = {
  project_id: sqlText,
  project_name: sqlNullableText,
  project_kind: sqlText,
  project_archived: sqlNumber,
  project_deleted_at: sqlNullableNumber,
};
const readConversation = rowOf({
  ...projectColumns,
  id: sqlText,
  scope: sqlLiteral("task", "project", "free", null),
  task_id: sqlNullableText,
  workspace_task_id: sqlNullableText,
  name: sqlText,
  main: sqlNumber,
  archived: sqlNumber,
  deleted_at: sqlNullableNumber,
  created_at: sqlNumber,
  updated_at: sqlNumber,
  history_revision: sqlNumber,
  task_archived_at: sqlNullableNumber,
});
const readTask = rowOf({
  ...projectColumns,
  id: sqlText,
  title: sqlText,
  description: sqlText,
  archived_at: sqlNullableNumber,
  created_at: sqlNumber,
  updated_at: sqlNumber,
});
const readMessage = rowOf({
  row_id: sqlNumber,
  id: sqlText,
  text_revision: sqlNumber,
  conversation_id: sqlText,
  seq: sqlNumber,
  kind: sqlText,
  author: sqlText,
  text: sqlText,
  data: sqlText,
  status: sqlText,
  created_at: sqlNumber,
});
const readEntry = rowOf({
  row_id: sqlNumber,
  rt_session_id: sqlText,
  seq: sqlNumber,
  entry_id: sqlText,
  message: sqlText,
  created_at: sqlNumber,
  conversation_id: sqlNullableText,
  task_id: sqlNullableText,
  purpose: sqlNullableText,
});
const readActivity = rowOf({
  row_id: sqlNumber,
  id: sqlText,
  task_id: sqlText,
  kind: sqlText,
  actor: sqlText,
  body: sqlNullableText,
  created_at: sqlNumber,
});
const readAnchor = rowOf({ row_id: sqlNumber, token: sqlText });
type Anchor = ReturnType<typeof readAnchor>;
export type LogConversation = ReturnType<typeof readConversation>;
type LogTask = ReturnType<typeof readTask>;
type LogMessage = ReturnType<typeof readMessage>;

interface EventQuery<T> {
  table: "session_entry" | "task_activity";
  identity: string;
  select: string;
  decode: (row: Row) => T;
  owner: string;
  include: string;
}

/** A fixed source of events. Cursor ownership, retries and rollback belong to the index. */
export class LogEventRows<T extends { row_id: number }> {
  readonly table: EventQuery<T>["table"];
  readonly #store: Store;
  readonly #anchor: string;
  readonly #query: EventQuery<T>;

  constructor(store: Store, query: EventQuery<T>) {
    this.#store = store;
    this.table = query.table;
    this.#query = query;
    this.#anchor = `SELECT rowid AS row_id, ${query.identity} AS token FROM ${query.table}`;
  }

  tail(): Anchor | undefined {
    return this.#store.readOne(
      readAnchor,
      `${this.#anchor} ORDER BY rowid DESC LIMIT 1`,
    );
  }

  tokenAt(id: number): string | undefined {
    return this.#store.readOne(
      readAnchor,
      `${this.#anchor} WHERE rowid = ?`,
      id,
    )?.token;
  }

  page(through: number, limit: number): T[] {
    const { select, decode } = this.#query;
    return this.#store.readAll(
      decode,
      `${select} WHERE e.rowid <= ? ORDER BY e.rowid DESC LIMIT ?`,
      through,
      limit,
    );
  }

  at(id: number): T | undefined {
    const { select, decode } = this.#query;
    return this.#store.readOne(decode, `${select} WHERE e.rowid = ?`, id);
  }

  *appends(after: number, through: number): IterableIterator<T> {
    const { select, decode } = this.#query;
    const rows = this.#store.iterate(
      `${select} WHERE e.rowid > ? AND e.rowid <= ? ORDER BY e.rowid`,
      after,
      through,
    );
    for (const row of rows) {
      yield decode(row);
    }
  }

  backfill(ids: readonly string[], through: number): T[] {
    const { select, decode, owner, include } = this.#query;
    return this.#store.readAll(
      decode,
      `${select} WHERE ${owner} IN (${ids.map(() => "?").join(", ")})
         AND e.rowid <= ? AND ${include} ORDER BY e.rowid`,
      ...ids,
      through,
    );
  }
}

/** The only host data the memory index can request. No database handle or caller-supplied SQL. */
export class MemoryLogSource {
  readonly #store: Store;
  readonly #projectName: string;
  readonly #scope: string;
  readonly #messages: string;
  readonly hasHistoryRevision: boolean;
  readonly entries: LogEventRows<ReturnType<typeof readEntry>>;
  readonly activities: LogEventRows<ReturnType<typeof readActivity>>;

  constructor(db: DatabaseSync) {
    const store = new Store(db);
    this.#store = store;
    const projects = store.all("PRAGMA table_info(project)");
    this.#projectName = projects.some((column) => column.name === "name")
      ? "p.name"
      : "NULL";
    const conversations = store.all("PRAGMA table_info(conversation)");
    // Legacy hosts can lack the scope, project name and both history revisions.
    this.#scope = conversations.some((column) => column.name === "scope")
      ? "c.scope"
      : "NULL";
    this.hasHistoryRevision = conversations.some(
      (column) => column.name === "history_revision",
    );
    const revisions = this.hasHistoryRevision
      ? "text_revision, CASE WHEN text_revision > 0 THEN updated_at ELSE created_at END AS created_at"
      : "0 AS text_revision, created_at";
    this.#messages = `SELECT rowid AS row_id, id, conversation_id, seq, kind, author,
                        text, data, status, ${revisions} FROM message`;

    this.entries = new LogEventRows(store, {
      table: "session_entry",
      identity: "json_array(session_id, seq, entry_id)",
      select: `SELECT e.rowid AS row_id, e.session_id AS rt_session_id, e.seq,
                     e.entry_id, e.message, e.created_at, s.conversation_id, s.task_id, s.purpose
                FROM session_entry e LEFT JOIN session s ON s.id = e.session_id`,
      decode: readEntry,
      owner: "s.conversation_id",
      include: "s.purpose IN ('chat', 'task')",
    });
    this.activities = new LogEventRows(store, {
      table: "task_activity",
      identity: "id",
      select: `SELECT e.rowid AS row_id, id, task_id, kind, actor, body, created_at FROM task_activity e`,
      decode: readActivity,
      owner: "task_id",
      include: `kind IN ('comment', 'run_completed', 'run_failed')
         AND body IS NOT NULL AND TRIM(body) <> ''`,
    });
  }

  conversations(): LogConversation[] {
    return this.#store.readAll(
      readConversation,
      `SELECT
          c.id, ${this.#scope} AS scope, c.project_id, c.task_id, c.workspace_task_id,
          c.name, c.main, c.archived, c.deleted_at, c.created_at, c.updated_at,
          ${this.hasHistoryRevision ? "c.history_revision" : "0"} AS history_revision,
          ${this.#projectName} AS project_name, p.kind AS project_kind,
          p.archived AS project_archived, p.deleted_at AS project_deleted_at,
          et.archived_at AS task_archived_at
        FROM conversation c
        JOIN project p ON p.id = c.project_id
        LEFT JOIN task et ON et.id = c.task_id`,
    );
  }

  tasks(): LogTask[] {
    return this.#store.readAll(
      readTask,
      `SELECT
            t.id, t.project_id, t.title, t.description, t.archived_at, t.created_at, t.updated_at,
            ${this.#projectName} AS project_name, p.kind AS project_kind,
            p.archived AS project_archived, p.deleted_at AS project_deleted_at
          FROM task t
          JOIN project p ON p.id = t.project_id`,
    );
  }

  lastMessageId(): number {
    return (
      this.#store.readValue(
        sqlNumber,
        "SELECT COALESCE(MAX(rowid), 0) FROM message",
      ) ?? 0
    );
  }

  messagesAfter(cursor: number, pending: readonly number[]): LogMessage[] {
    const earlier =
      pending.length > 0
        ? ` OR rowid IN (${pending.map(() => "?").join(", ")})`
        : "";
    return this.#store.readAll(
      readMessage,
      `${this.#messages} WHERE rowid > ?${earlier} ORDER BY rowid`,
      cursor,
      ...pending,
    );
  }

  replayMessages(
    conversations: readonly string[],
    through: number,
  ): LogMessage[] {
    return this.#store.readAll(
      readMessage,
      `${this.#messages}
             WHERE conversation_id IN (${conversations.map(() => "?").join(", ")})
               AND rowid <= ?
               AND kind IN ('message', 'mention')
               AND author IN ('user', 'agent')
             ORDER BY rowid`,
      ...conversations,
      through,
    );
  }
}
