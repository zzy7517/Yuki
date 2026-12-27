import type { LogEventRows } from "../../memory/log-event-rows";
import type { DatabaseSync } from "node:sqlite";
import type { LogConversation, MemoryLogSource } from "../../memory/log-source";
import {
  rowOf,
  sqlNullableText,
  sqlNumber,
  sqlText,
} from "@yuki/host-core/store";
import { isRecord, parseJson } from "@yuki/json";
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

const readSyncedSession = rowOf({
  id: sqlText,
  scope: sqlText,
  project_id: sqlNullableText,
  project_name: sqlNullableText,
  task_id: sqlNullableText,
  title: sqlText,
  updated_at: sqlNumber,
  archived: sqlNumber,
  deleted: sqlNumber,
  history_revision: sqlNumber,
});
type SyncedSession = ReturnType<typeof readSyncedSession>;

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
      .get(key);
    if (typeof row?.value !== "string") {
      return 0;
    }
    const parsed = Number(row.value);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
  }

  #getMetaNumberArray(key: string): number[] {
    const row = this.#db
      .prepare("SELECT value FROM meta WHERE key = ?")
      .get(key);
    if (typeof row?.value !== "string") {
      return [];
    }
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
    source: LogEventRows<T>,
    backfill: ReadonlySet<string>,
  ): T[] {
    const { table } = source;
    const key = `sync_cursor:${table}_rowid`;
    const cursor = this.#getMetaNumber(key);
    const tail = source.tail();
    const last = tail?.row_id ?? 0;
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
      const token = last === cursor ? tail?.token : source.tokenAt(cursor);
      if (!saved || saved.value !== token) {
        const changed = Math.min(last, cursor);
        if (through === 0) {
          through = changed;
        } else if (changed > through) {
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
      const page = source.page(through, limit);
      through = page.length === limit ? (page.at(-1)?.row_id ?? 1) - 1 : 0;
      rows.push(...page.reverse());
      if (replacement > 0) {
        const row = source.at(replacement);
        if (row) {
          rows.push(row);
        }
      }
      if (through === 0) {
        through = next;
        next = 0;
      }
    }
    if (last > cursor) {
      for (const row of source.appends(cursor, last)) {
        rows.push(row);
      }
    }
    const before = Math.min(last, cursor);
    if (backfill.size > 0 && before > 0) {
      const seen = new Set(rows.map((row) => row.row_id));
      for (const row of source.backfill([...backfill], before)) {
        if (!seen.has(row.row_id)) {
          rows.push(row);
          seen.add(row.row_id);
        }
      }
    }
    setMeta(this.#db, throughKey, String(through));
    setMeta(this.#db, nextKey, String(next));
    setMeta(this.#db, key, String(last));
    setMeta(this.#db, tokenKey, tail?.token ?? "");
    return rows;
  }

  #syncedSessions(prefix: "conv" | "task"): Map<string, SyncedSession> {
    const rows = this.#db
      .prepare(
        `SELECT id, scope, project_id, project_name, task_id, title, updated_at,
              archived, deleted, history_revision FROM sessions WHERE id LIKE ?`,
      )
      .all(`${prefix}:%`)
      .map((row) => readSyncedSession(row));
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
    ) {
      return;
    }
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
    ) {
      return;
    }
    this.#db
      .prepare("UPDATE sessions SET archived = ?, deleted = ? WHERE id = ?")
      .run(Number(archived), Number(deleted), prev.id);
  }

  /**
   * Incrementally sync Yuki's host database (`message`, `session_entry`, `task_activity`) into L2
   * using rowid cursors persisted in `meta`, and refresh L1 indexes for touched sessions.
   */
  syncFromHost(
    source: MemoryLogSource,
    resolvers: HostSyncResolvers,
  ): {
    syncedEvents: number;
    touchedSessions: string[];
  } {
    const touched = new Set<string>();
    let syncedEvents = 0;

    const convRows = source.conversations();
    const append: Append = (input) => {
      if (this.#log.appendEvent(input) === null) {
        return;
      }
      syncedEvents += 1;
      touched.add(input.sessionId);
    };
    this.#db.exec("BEGIN");
    try {
      const conversations = this.#syncConversations(convRows, resolvers);
      this.#syncTimeline(source, conversations, append);
      const tasks = this.#syncTasks(source, resolvers, append);
      this.#syncActivity(source, tasks, append);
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
    convRows: readonly LogConversation[],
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
        scope: c.scope,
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
      if (scope !== undefined && scope !== "" && !hidden) {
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
          kind: c.task_id !== null && c.task_id !== "" ? "task" : "chat",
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
          c.deleted_at !== null ||
            c.project_deleted_at !== null ||
            scope === undefined ||
            scope === "",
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
    source: MemoryLogSource,
    plan: ConversationPlan,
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

    this.#collectMessages(source, plan, pushPending);
    this.#collectToolEvents(source, plan, pushPending);
    // Merge-sort per-session messages and tool entries by timestamp before assigning seq.
    for (const events of pendingBySession.values()) {
      events.sort(
        (a, b) =>
          a.ts - b.ts ||
          a.orderGroup - b.orderGroup ||
          a.subOrder - b.subOrder ||
          a.subIndex - b.subIndex,
      );

      for (const event of events) {
        append(event.input);
      }
    }
  }

  #collectMessages(
    source: MemoryLogSource,
    { convScopes, backfillConvIds, replayMessages }: ConversationPlan,
    pushPending: QueueEvent,
  ): void {
    const maxHostMsgRowid = source.lastMessageId();
    const { hasHistoryRevision } = source;
    let msgCursor = this.#getMetaNumber(META_MSG_ROWID);
    let prevPendingRowids = this.#getMetaNumberArray(META_MSG_PENDING_ROWIDS);
    if (maxHostMsgRowid < msgCursor) {
      // Revision-aware hosts identify every chat that reused an old rowid.
      // Keep watching pending replies and continue from the shortened tail.
      msgCursor = hasHistoryRevision ? maxHostMsgRowid : 0;
      if (!hasHistoryRevision) {
        prevPendingRowids = [];
      }
    }

    const msgRows = source.messagesAfter(msgCursor, prevPendingRowids);

    for (const id of backfillConvIds) {
      replayMessages.add(id);
    }
    if (replayMessages.size > 0 && msgCursor > 0) {
      // A queued replacement can have an old rowid and no text yet. Track it until done.
      const seenMsgRowids = new Set(prevPendingRowids);
      const backRows = source.replayMessages([...replayMessages], msgCursor);
      for (const r of backRows) {
        if (seenMsgRowids.has(r.row_id)) {
          continue;
        }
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
      if (scope === undefined || scope === "") {
        continue;
      }
      // Skip external channel messages per memory.md boundary (fail-closed on malformed metadata).
      if (m.data && m.data !== "{}") {
        let parsed: unknown;
        try {
          parsed = parseJson(m.data);
        } catch {
          continue;
        }
        if (!isRecord(parsed) || Boolean(parsed.channel)) {
          continue;
        }
      }
      // Keep source_id stable so precheck can exclude all revisions of its trigger.
      if (msgExistsStmt.get(m.id, m.text_revision)) {
        continue;
      }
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
    source: MemoryLogSource,
    { convScopes, backfillConvIds }: ConversationPlan,
    pushPending: QueueEvent,
  ): void {
    const entryRows = this.#sourceRows(source.entries, backfillConvIds);
    const entryExistsStmt = this.#db.prepare(
      "SELECT id FROM events WHERE source_table = 'session_entry' AND source_id = ?",
    );

    for (const row of entryRows) {
      if (
        (row.purpose !== "chat" && row.purpose !== "task") ||
        row.conversation_id === null ||
        row.conversation_id === ""
      ) {
        continue;
      }
      const scope = convScopes.get(row.conversation_id);
      if (scope === undefined || scope === "") {
        continue;
      }
      const extracted = extractSessionEntryEvents(row.message);
      const sessionId = `conv:${row.conversation_id}`;
      for (let idx = 0; idx < extracted.length; idx += 1) {
        const item = extracted[idx];
        if (!item) {
          continue;
        }
        // Only ingest tool calls and tool results from session_entry;
        // assistant text is already stored cleanly in `message`.
        if (item.kind === "assistant_msg") {
          continue;
        }
        const sourceId = `${row.rt_session_id}:${row.seq}:${idx}`;
        if (entryExistsStmt.get(sourceId)) {
          continue;
        }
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
    source: MemoryLogSource,
    resolvers: HostSyncResolvers,
    append: Append,
  ): TaskPlan {
    const taskRows = source.tasks();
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
      if (scope !== undefined && scope !== "" && !archived) {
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
          deleted || scope === undefined || scope === "",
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
    source: MemoryLogSource,
    { taskScopes, backfillTaskIds }: TaskPlan,
    append: Append,
  ): void {
    const activityRows = this.#sourceRows(source.activities, backfillTaskIds);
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
      if (scope === undefined || scope === "") {
        continue;
      }
      if (actExistsStmt.get(act.id)) {
        continue;
      }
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
