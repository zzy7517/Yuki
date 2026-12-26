import type { DatabaseSync } from "node:sqlite";
import type { DB } from "../../db";
import { extractSessionEntryEvents } from "./event-data";
import type {
  AppendEventInput,
  HostSyncResolvers,
  SessionMetaInput,
  SessionIndexRow,
} from "./types";
import { parseJsonNumberArray, setMeta } from "./values";

const META_MSG_ROWID = "sync_cursor:message_rowid";
const META_MSG_PENDING_ROWIDS = "sync_cursor:message_pending_rowids";
const REPAIR_PAGE_ROWS = 256;
const MAX_PENDING_MSG_ROWIDS = 500;
const INFLIGHT_MESSAGE_STATUSES = new Set([
  "queued",
  "working",
  "waiting_for_input",
  "stopping",
]);

type SyncedSession = {
  id: string;
  scope: string;
  project_id: string | null;
  project_name: string | null;
  task_id: string | null;
  title: string;
  updated_at: number;
  archived: number;
  deleted: number;
  history_revision: number;
};

interface PendingSessionEvent {
  ts: number;
  orderGroup: number;
  subOrder: number;
  subIndex: number;
  input: AppendEventInput;
}

interface LogWriter {
  upsertSession(input: SessionMetaInput): void;
  appendEvent(input: AppendEventInput): number | null;
  rebuildSessionIndex(sessionId: string): SessionIndexRow | null;
}

interface TaskPlan {
  taskScopes: Map<string, string>;
  backfillTaskIds: Set<string>;
}

interface ConversationPlan {
  convScopes: Map<string, string>;
  backfillConvIds: Set<string>;
  replayMessages: Set<string>;
}

type QueueEvent = (sessionId: string, event: PendingSessionEvent) => void;
type Append = (input: AppendEventInput) => void;

function readConversations(hostDb: DB) {
  const hasHostProjectName = (
    hostDb.prepare("PRAGMA table_info(project)").all() as { name: string }[]
  ).some((col) => col.name === "name");
  const projectNameSelect = hasHostProjectName
    ? "p.name AS project_name,"
    : "NULL AS project_name,";
  // Older sources have neither revision column. Read them with the original cursor.
  const hasHistoryRevision = hostDb
    .prepare("PRAGMA table_info(conversation)")
    .all()
    .some((column) => column.name === "history_revision");
  const convRows = hostDb
    .prepare(
      `SELECT
          c.id,
          c.project_id,
          c.task_id,
          c.workspace_task_id,
          c.name,
          c.main,
          c.archived,
          c.deleted_at,
          c.created_at,
          c.updated_at,
          ${hasHistoryRevision ? "c.history_revision" : "0"} AS history_revision,
          ${projectNameSelect}
          p.kind AS project_kind,
          p.archived AS project_archived,
          p.deleted_at AS project_deleted_at,
          et.archived_at AS task_archived_at
        FROM conversation c
        JOIN project p ON p.id = c.project_id
        LEFT JOIN task et ON et.id = c.task_id`,
    )
    .all() as {
    id: string;
    project_id: string;
    task_id: string | null;
    workspace_task_id: string | null;
    name: string;
    main: number;
    archived: number;
    deleted_at: number | null;
    created_at: number;
    updated_at: number;
    history_revision: number;
    project_name: string | null;
    project_kind: string;
    project_archived: number;
    project_deleted_at: number | null;
    task_archived_at: number | null;
  }[];

  return { convRows, hasHistoryRevision, projectNameSelect };
}

/** Read source rows from the host. All writes, including repair cursors, use the log transaction. */
export class HostLogSync {
  readonly #db: DatabaseSync;
  readonly #log: LogWriter;

  constructor(db: DatabaseSync, log: LogWriter) {
    this.#db = db;
    this.#log = log;
  }

  #getMetaNumber(key: string): number {
    const row = this.#db
      .prepare("SELECT value FROM meta WHERE key = ?")
      .get(key) as { value: string } | undefined;
    if (!row) return 0;
    const parsed = Number(row.value);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
  }

  #getMetaNumberArray(key: string): number[] {
    const row = this.#db
      .prepare("SELECT value FROM meta WHERE key = ?")
      .get(key) as { value: string } | undefined;
    if (!row) return [];
    return parseJsonNumberArray(row.value).filter((n) => n > 0);
  }

  repairPending(): boolean {
    return (
      this.#getMetaNumber("sync_cursor:session_entry_rowid:repair_through") >
        0 ||
      this.#getMetaNumber("sync_cursor:task_activity_rowid:repair_through") > 0
    );
  }

  /**
   * Host inserts allocate max(rowid)+1. While the old last record still owns
   * its rowid every append lies beyond it. Cascading deletes can instead free
   * the tail and another owner can reuse it, even with an unchanged MAX.
   *
   * Repair from the newest records down, one page per sync, if the anchor
   * changed or this is an old index with only a numeric cursor. Keep ingesting
   * live appends in parallel. Both cursors commit with the deduplicated events.
   */
  #sourceRows<T extends { row_id: number }>(
    host: DB,
    table: "session_entry" | "task_activity",
    select: string,
  ): { cursor: number; rows: T[] } {
    const key = `sync_cursor:${table}_rowid`;
    const cursor = this.#getMetaNumber(key);
    const identity =
      table === "session_entry"
        ? "json_array(session_id, seq, entry_id)"
        : "id";
    const anchor = `SELECT rowid AS row_id, ${identity} AS token FROM ${table}`;
    const tail = host.prepare(`${anchor} ORDER BY rowid DESC LIMIT 1`).get();
    const last = Number(tail?.row_id ?? 0);
    const throughKey = `${key}:repair_through`;
    const nextKey = `${key}:repair_next`;
    const tokenKey = `${key}:token`;
    let through = Math.min(last, this.#getMetaNumber(throughKey));
    let next = Math.min(last, this.#getMetaNumber(nextKey));
    let replacement = 0;
    if (cursor > 0) {
      const saved = this.#db
        .prepare("SELECT value FROM meta WHERE key = ?")
        .get(tokenKey);
      const current =
        last === cursor
          ? tail
          : host.prepare(`${anchor} WHERE rowid = ?`).get(cursor);
      if (!saved || saved.value !== current?.token) {
        const changed = Math.min(last, cursor);
        if (through === 0) through = changed;
        else if (changed > through) {
          // Never rewind the active pass. Coalesce changes above it into one
          // follow-up pass, and publish the replacement at the old tail now.
          next = Math.max(next, changed);
          replacement = changed;
        }
      }
    }

    const rows: T[] = [];
    if (through > 0) {
      const limit = REPAIR_PAGE_ROWS - Number(replacement > 0);
      const page = host
        .prepare(`${select} WHERE e.rowid <= ? ORDER BY e.rowid DESC LIMIT ?`)
        .all(through, limit) as T[];
      through = page.length === limit ? (page.at(-1)?.row_id ?? 1) - 1 : 0;
      rows.push(...page.reverse());
      if (replacement > 0) {
        const row = host
          .prepare(`${select} WHERE e.rowid = ?`)
          .get(replacement);
        if (row) rows.push(row as T);
      }
      if (through === 0) {
        through = next;
        next = 0;
      }
    }
    if (last > cursor) {
      const fresh = host
        .prepare(
          `${select} WHERE e.rowid > ? AND e.rowid <= ? ORDER BY e.rowid`,
        )
        .iterate(cursor, last);
      for (const row of fresh) rows.push(row as T);
    }
    setMeta(this.#db, throughKey, String(through));
    setMeta(this.#db, nextKey, String(next));
    setMeta(this.#db, key, String(last));
    setMeta(this.#db, tokenKey, String(tail?.token ?? ""));
    return { cursor: Math.min(last, cursor), rows };
  }

  #syncedSessions(prefix: "conv" | "task"): Map<string, SyncedSession> {
    const rows = this.#db
      .prepare(
        `SELECT id, scope, project_id, project_name, task_id, title, updated_at,
              archived, deleted, history_revision FROM sessions WHERE id LIKE ?`,
      )
      .all(`${prefix}:%`) as SyncedSession[];
    return new Map(rows.map((row) => [row.id, row]));
  }

  #syncVisibleSession(
    prev: SyncedSession | undefined,
    input: SessionMetaInput,
  ): void {
    if (
      prev &&
      !prev.archived &&
      !prev.deleted &&
      prev.scope === input.scope &&
      prev.project_id === input.projectId &&
      prev.project_name === input.projectName &&
      prev.task_id === input.taskId &&
      prev.title === input.title &&
      prev.updated_at >= (input.updatedAt ?? input.startedAt)
    )
      return;
    this.#log.upsertSession(input);
  }

  #hideSession(
    prev: SyncedSession | undefined,
    archived: boolean,
    deleted: boolean,
  ): void {
    if (
      !prev ||
      (prev.archived === Number(archived) && prev.deleted === Number(deleted))
    )
      return;
    this.#db
      .prepare("UPDATE sessions SET archived = ?, deleted = ? WHERE id = ?")
      .run(Number(archived), Number(deleted), prev.id);
  }

  /**
   * Incrementally sync Yuki's host database (`message`, `session_entry`, `task_activity`) into L2
   * using rowid cursors persisted in `meta`, and refresh L1 indexes for touched sessions.
   */
  syncFromHost(
    hostDb: DB,
    resolvers: HostSyncResolvers,
  ): {
    syncedEvents: number;
    touchedSessions: string[];
  } {
    const touched = new Set<string>();
    let syncedEvents = 0;

    const { convRows, hasHistoryRevision, projectNameSelect } =
      readConversations(hostDb);
    const append: Append = (input) => {
      if (this.#log.appendEvent(input) === null) return;
      syncedEvents += 1;
      touched.add(input.sessionId);
    };
    this.#db.exec("BEGIN");
    try {
      const conversations = this.#syncConversations(convRows, resolvers);
      this.#syncTimeline(hostDb, conversations, hasHistoryRevision, append);
      const tasks = this.#syncTasks(
        hostDb,
        resolvers,
        projectNameSelect,
        append,
      );
      this.#syncActivity(hostDb, tasks, append);
      for (const sessionId of touched) {
        this.#log.rebuildSessionIndex(sessionId);
      }

      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }

    return { syncedEvents, touchedSessions: [...touched] };
  }

  #syncConversations(
    convRows: ReturnType<typeof readConversations>["convRows"],
    resolvers: HostSyncResolvers,
  ): ConversationPlan {
    const convScopes = new Map<string, string>();
    const backfillConvIds = new Set<string>();
    const replayMessages = new Set<string>();
    const hostConvSessionIds = new Set<string>();

    const localConvs = this.#syncedSessions("conv");

    for (const c of convRows) {
      const sessionId = `conv:${c.id}`;
      hostConvSessionIds.add(sessionId);
      const scope = resolvers.conversationScope({
        id: c.id,
        projectId: c.project_id,
        taskId: c.task_id,
        workspaceTaskId: c.workspace_task_id,
        main: c.main,
        archived: c.archived,
        deletedAt: c.deleted_at,
        projectKind: c.project_kind,
        projectArchived: c.project_archived,
      });
      const taskArchived = c.task_id !== null && c.task_archived_at !== null;
      const hidden =
        c.archived === 1 ||
        taskArchived ||
        c.deleted_at !== null ||
        c.project_archived === 1 ||
        c.project_deleted_at !== null;
      if (scope && !hidden) {
        convScopes.set(c.id, scope);
        const prev = localConvs.get(sessionId);
        if (
          !prev ||
          prev.archived === 1 ||
          prev.deleted === 1 ||
          prev.scope !== scope
        ) {
          backfillConvIds.add(c.id);
        }
        this.#syncVisibleSession(prev, {
          id: sessionId,
          scope,
          projectId: c.project_id,
          projectName:
            c.project_kind === "project" && scope !== "personal"
              ? c.project_name
              : null,
          conversationId: c.id,
          taskId: c.task_id,
          title: c.name,
          kind: c.task_id ? "task" : "chat",
          startedAt: c.created_at,
          updatedAt: c.updated_at,
          archived: false,
          deleted: false,
        });
        if ((prev?.history_revision ?? 0) !== c.history_revision) {
          replayMessages.add(c.id);
          // Committed together with the new events, or rolled back with a failed sync.
          this.#db
            .prepare("UPDATE sessions SET history_revision = ? WHERE id = ?")
            .run(c.history_revision, sessionId);
        }
      } else {
        this.#hideSession(
          localConvs.get(sessionId),
          c.archived === 1 || c.project_archived === 1 || taskArchived,
          c.deleted_at !== null || c.project_deleted_at !== null || !scope,
        );
      }
    }

    // Mark conversations hard-deleted from the host DB as deleted = 1.
    for (const [id, row] of localConvs) {
      if (!hostConvSessionIds.has(id) && row.deleted === 0) {
        this.#db
          .prepare("UPDATE sessions SET deleted = 1 WHERE id = ?")
          .run(id);
      }
    }

    return { convScopes, backfillConvIds, replayMessages };
  }

  #syncTimeline(
    hostDb: DB,
    plan: ConversationPlan,
    hasHistoryRevision: boolean,
    append: Append,
  ): void {
    const pendingBySession = new Map<string, PendingSessionEvent[]>();
    const pushPending = (
      sessionId: string,
      event: PendingSessionEvent,
    ): void => {
      const list = pendingBySession.get(sessionId);
      if (list) {
        list.push(event);
      } else {
        pendingBySession.set(sessionId, [event]);
      }
    };

    this.#collectMessages(hostDb, plan, hasHistoryRevision, pushPending);
    this.#collectToolEvents(hostDb, plan, pushPending);
    // Merge-sort per-session messages and tool entries by timestamp before assigning seq.
    for (const events of pendingBySession.values()) {
      events.sort(
        (a, b) =>
          a.ts - b.ts ||
          a.orderGroup - b.orderGroup ||
          a.subOrder - b.subOrder ||
          a.subIndex - b.subIndex,
      );

      for (const event of events) append(event.input);
    }
  }

  #collectMessages(
    hostDb: DB,
    { convScopes, backfillConvIds, replayMessages }: ConversationPlan,
    hasHistoryRevision: boolean,
    pushPending: QueueEvent,
  ): void {
    type HostMessageRow = {
      row_id: number;
      id: string;
      text_revision: number;
      conversation_id: string;
      seq: number;
      kind: string;
      author: string;
      text: string;
      data: string;
      status: string;
      created_at: number;
    };

    const maxHostMsgRowid = (
      hostDb
        .prepare("SELECT COALESCE(MAX(rowid), 0) AS max_id FROM message")
        .get() as { max_id: number }
    ).max_id;
    let msgCursor = this.#getMetaNumber(META_MSG_ROWID);
    let prevPendingRowids = this.#getMetaNumberArray(META_MSG_PENDING_ROWIDS);
    if (maxHostMsgRowid < msgCursor) {
      // Revision-aware hosts identify every chat that reused an old rowid.
      // Keep watching pending replies and continue from the shortened tail.
      msgCursor = hasHistoryRevision ? maxHostMsgRowid : 0;
      if (!hasHistoryRevision) prevPendingRowids = [];
    }

    const revisionColumns = hasHistoryRevision
      ? "text_revision, CASE WHEN text_revision > 0 THEN updated_at ELSE created_at END AS created_at"
      : "0 AS text_revision, created_at";
    const messages = `SELECT rowid AS row_id, id, conversation_id, seq, kind, author,
                        text, data, status, ${revisionColumns} FROM message`;
    const pending = prevPendingRowids.length
      ? ` OR rowid IN (${prevPendingRowids.map(() => "?").join(", ")})`
      : "";
    const msgRows = hostDb
      .prepare(`${messages} WHERE rowid > ?${pending} ORDER BY rowid ASC`)
      .all(msgCursor, ...prevPendingRowids) as HostMessageRow[];

    for (const id of backfillConvIds) replayMessages.add(id);
    if (replayMessages.size > 0 && msgCursor > 0) {
      // A queued replacement can have an old rowid and no text yet. Track it until done.
      const seenMsgRowids = new Set(prevPendingRowids);
      const convList = [...replayMessages];
      const convPlaceholders = convList.map(() => "?").join(", ");
      const backRows = hostDb
        .prepare(
          `${messages}
             WHERE conversation_id IN (${convPlaceholders})
               AND rowid <= ?
               AND kind IN ('message', 'mention')
               AND author IN ('user', 'agent')
             ORDER BY rowid ASC`,
        )
        .all(...convList, msgCursor) as HostMessageRow[];
      for (const r of backRows) {
        if (seenMsgRowids.has(r.row_id)) continue;
        msgRows.push(r);
      }
    }

    let nextMsgCursor = msgCursor;
    const nextPendingRowids: number[] = [];
    const msgExistsStmt = this.#db.prepare(
      "SELECT id FROM events WHERE source_table = 'message' AND source_id = ? AND source_revision = ?",
    );

    for (const m of msgRows) {
      if (m.row_id > nextMsgCursor) {
        nextMsgCursor = m.row_id;
      }
      if (INFLIGHT_MESSAGE_STATUSES.has(m.status)) {
        nextPendingRowids.push(m.row_id);
        continue;
      }
      if (
        m.status !== "done" ||
        (m.kind !== "message" && m.kind !== "mention") ||
        (m.author !== "user" && m.author !== "agent") ||
        !m.text.trim()
      ) {
        continue;
      }
      const scope = convScopes.get(m.conversation_id);
      if (!scope) continue;
      // Skip external channel messages per memory.md boundary (fail-closed on malformed metadata).
      if (m.data && m.data !== "{}") {
        let parsed: unknown;
        try {
          parsed = JSON.parse(m.data);
        } catch {
          continue;
        }
        if (
          typeof parsed !== "object" ||
          parsed === null ||
          Array.isArray(parsed)
        ) {
          continue;
        }
        if ("channel" in parsed && Boolean(parsed.channel)) {
          continue;
        }
      }
      // Keep source_id stable so precheck can exclude all revisions of its trigger.
      if (msgExistsStmt.get(m.id, m.text_revision)) continue;
      const sessionId = `conv:${m.conversation_id}`;
      pushPending(sessionId, {
        ts: m.created_at,
        orderGroup: m.author === "user" ? 0 : 3,
        subOrder: m.seq,
        subIndex: 0,
        input: {
          sessionId,
          ts: m.created_at,
          role: m.author === "user" ? "user" : "assistant",
          kind: m.author === "user" ? "user_msg" : "assistant_msg",
          content: m.text,
          sourceTable: "message",
          sourceId: m.id,
          sourceRevision: m.text_revision,
        },
      });
    }

    if (nextPendingRowids.length > MAX_PENDING_MSG_ROWIDS) {
      const minPending = Math.min(...nextPendingRowids);
      nextMsgCursor = Math.min(nextMsgCursor, Math.max(0, minPending - 1));
      setMeta(this.#db, META_MSG_ROWID, String(nextMsgCursor));
      setMeta(this.#db, META_MSG_PENDING_ROWIDS, "[]");
    } else {
      setMeta(this.#db, META_MSG_ROWID, String(nextMsgCursor));
      setMeta(
        this.#db,
        META_MSG_PENDING_ROWIDS,
        JSON.stringify(nextPendingRowids),
      );
    }
  }

  #collectToolEvents(
    hostDb: DB,
    { convScopes, backfillConvIds }: ConversationPlan,
    pushPending: QueueEvent,
  ): void {
    type HostEntryRow = {
      row_id: number;
      rt_session_id: string;
      seq: number;
      entry_id: string;
      message: string;
      created_at: number;
      conversation_id: string | null;
      task_id: string | null;
      purpose: string | null;
    };

    const { cursor: entryCursor, rows: entryRows } =
      this.#sourceRows<HostEntryRow>(
        hostDb,
        "session_entry",
        `SELECT e.rowid AS row_id, e.session_id AS rt_session_id, e.seq,
                  e.entry_id, e.message, e.created_at, s.conversation_id,
                  s.task_id, s.purpose
           FROM session_entry e LEFT JOIN session s ON s.id = e.session_id`,
      );

    if (backfillConvIds.size > 0 && entryCursor > 0) {
      const seenEntryRowids = new Set(entryRows.map((row) => row.row_id));
      const convList = [...backfillConvIds];
      const convPlaceholders = convList.map(() => "?").join(", ");
      const backEntries = hostDb
        .prepare(
          `SELECT
              e.rowid AS row_id,
              e.session_id AS rt_session_id,
              e.seq,
              e.entry_id,
              e.message,
              e.created_at,
              s.conversation_id,
              s.task_id,
              s.purpose
            FROM session_entry e
            JOIN session s ON s.id = e.session_id
            WHERE s.conversation_id IN (${convPlaceholders})
              AND s.purpose IN ('chat', 'task')
              AND e.rowid <= ?
            ORDER BY e.rowid ASC`,
        )
        .all(...convList, entryCursor) as HostEntryRow[];
      for (const r of backEntries) {
        if (seenEntryRowids.has(r.row_id)) continue;
        seenEntryRowids.add(r.row_id);
        entryRows.push(r);
      }
    }

    const entryExistsStmt = this.#db.prepare(
      "SELECT id FROM events WHERE source_table = 'session_entry' AND source_id = ?",
    );

    for (const row of entryRows) {
      if (
        (row.purpose !== "chat" && row.purpose !== "task") ||
        !row.conversation_id
      ) {
        continue;
      }
      const scope = convScopes.get(row.conversation_id);
      if (!scope) continue;
      const extracted = extractSessionEntryEvents(row.message);
      const sessionId = `conv:${row.conversation_id}`;
      for (let idx = 0; idx < extracted.length; idx += 1) {
        const item = extracted[idx];
        if (!item) continue;
        // Only ingest tool calls and tool results from session_entry;
        // assistant text is already stored cleanly in `message`.
        if (item.kind === "assistant_msg") continue;
        const sourceId = `${row.rt_session_id}:${row.seq}:${idx}`;
        if (entryExistsStmt.get(sourceId)) continue;
        pushPending(sessionId, {
          ts: row.created_at,
          orderGroup: item.kind === "tool_call" ? 1 : 2,
          subOrder: row.seq,
          subIndex: idx,
          input: {
            sessionId,
            ts: row.created_at,
            role: item.role,
            kind: item.kind,
            toolName: item.toolName,
            filePath: item.filePath,
            isError: item.isError,
            content: item.content,
            sourceTable: "session_entry",
            sourceId,
          },
        });
      }
    }
  }

  #syncTasks(
    hostDb: DB,
    resolvers: HostSyncResolvers,
    projectNameSelect: string,
    append: Append,
  ): TaskPlan {
    const taskRows = hostDb
      .prepare(
        `SELECT
            t.id,
            t.project_id,
            t.title,
            t.description,
            t.archived_at,
            t.created_at,
            t.updated_at,
            ${projectNameSelect}
            p.kind AS project_kind,
            p.archived AS project_archived,
            p.deleted_at AS project_deleted_at
          FROM task t
          JOIN project p ON p.id = t.project_id`,
      )
      .all() as {
      id: string;
      project_id: string;
      title: string;
      description: string;
      archived_at: number | null;
      created_at: number;
      updated_at: number;
      project_name: string | null;
      project_kind: string;
      project_archived: number;
      project_deleted_at: number | null;
    }[];

    const localTasks = this.#syncedSessions("task");

    const taskScopes = new Map<string, string>();
    const backfillTaskIds = new Set<string>();
    const hostTaskSessionIds = new Set<string>();
    const descExistsStmt = this.#db.prepare(
      "SELECT id FROM events WHERE source_table = 'task' AND source_id = ?",
    );

    for (const t of taskRows) {
      const deleted = t.project_deleted_at !== null;
      const archived =
        t.archived_at !== null || t.project_archived === 1 || deleted;
      const scope = resolvers.taskScope({
        taskId: t.id,
        projectId: t.project_id,
        archived: archived ? 1 : 0,
        projectKind: t.project_kind,
        projectArchived: t.project_archived,
      });
      const sessionId = `task:${t.id}`;
      hostTaskSessionIds.add(sessionId);
      if (scope && !archived && !deleted) {
        taskScopes.set(t.id, scope);
        const prev = localTasks.get(sessionId);
        if (
          !prev ||
          prev.archived === 1 ||
          prev.deleted === 1 ||
          prev.scope !== scope
        ) {
          backfillTaskIds.add(t.id);
        }
        this.#syncVisibleSession(prev, {
          id: sessionId,
          scope,
          projectId: t.project_id,
          projectName: t.project_kind === "project" ? t.project_name : null,
          taskId: t.id,
          title: t.title,
          kind: "task",
          startedAt: t.created_at,
          updatedAt: t.updated_at,
          archived: false,
          deleted: false,
        });
        if (t.description.trim()) {
          const descSourceId = `desc:${t.id}`;
          if (!descExistsStmt.get(descSourceId)) {
            append({
              sessionId,
              ts: t.created_at,
              role: "user",
              kind: "task_activity",
              content: `[Task ${t.title}]\n${t.description}`,
              sourceTable: "task",
              sourceId: descSourceId,
            });
          }
        }
      } else {
        this.#hideSession(
          localTasks.get(sessionId),
          archived,
          deleted || !scope,
        );
      }
    }

    // Mark tasks hard-deleted from the host DB as deleted = 1.
    for (const [id, row] of localTasks) {
      if (!hostTaskSessionIds.has(id) && row.deleted === 0) {
        this.#db
          .prepare("UPDATE sessions SET deleted = 1 WHERE id = ?")
          .run(id);
      }
    }

    return { taskScopes, backfillTaskIds };
  }

  #syncActivity(
    hostDb: DB,
    { taskScopes, backfillTaskIds }: TaskPlan,
    append: Append,
  ): void {
    type HostActivityRow = {
      row_id: number;
      id: string;
      task_id: string;
      kind: string;
      actor: string;
      body: string | null;
      created_at: number;
    };

    const { cursor: actCursor, rows: activityRows } =
      this.#sourceRows<HostActivityRow>(
        hostDb,
        "task_activity",
        `SELECT e.rowid AS row_id, id, task_id, kind, actor, body, created_at
           FROM task_activity e`,
      );

    if (backfillTaskIds.size > 0 && actCursor > 0) {
      const seenActRowids = new Set(activityRows.map((row) => row.row_id));
      const taskList = [...backfillTaskIds];
      const taskPlaceholders = taskList.map(() => "?").join(", ");
      const backActivities = hostDb
        .prepare(
          `SELECT rowid AS row_id, id, task_id, kind, actor, body, created_at
             FROM task_activity
             WHERE task_id IN (${taskPlaceholders})
               AND rowid <= ?
               AND kind IN ('comment', 'run_completed', 'run_failed')
               AND body IS NOT NULL
               AND TRIM(body) <> ''
             ORDER BY rowid ASC`,
        )
        .all(...taskList, actCursor) as HostActivityRow[];
      for (const r of backActivities) {
        if (seenActRowids.has(r.row_id)) continue;
        seenActRowids.add(r.row_id);
        activityRows.push(r);
      }
    }

    const actExistsStmt = this.#db.prepare(
      "SELECT id FROM events WHERE source_table = 'task_activity' AND source_id = ?",
    );

    for (const act of activityRows) {
      if (
        (act.kind !== "comment" &&
          act.kind !== "run_completed" &&
          act.kind !== "run_failed") ||
        act.body === null ||
        !act.body.trim()
      ) {
        continue;
      }
      const scope = taskScopes.get(act.task_id);
      if (!scope) continue;
      if (actExistsStmt.get(act.id)) continue;
      const sessionId = `task:${act.task_id}`;
      append({
        sessionId,
        ts: act.created_at,
        role:
          act.actor === "user"
            ? "user"
            : act.actor === "agent"
              ? "assistant"
              : "system",
        kind: "task_activity",
        isError: act.kind === "run_failed",
        content: `[${act.kind}] ${act.body}`,
        sourceTable: "task_activity",
        sourceId: act.id,
      });
    }
  }
}
