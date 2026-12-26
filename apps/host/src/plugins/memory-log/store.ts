import { randomUUID } from "node:crypto";
import { constants, DatabaseSync, type SQLInputValue } from "node:sqlite";
import { deflateSync, inflateSync } from "node:zlib";
import type { MemoryCacheEntry, MemorySearchHit } from "@yuki/client-contracts";
import type { DB } from "../../db";
import {
  runPrecheck,
  type PrecheckOptions,
  type PrecheckResult,
} from "./precheck";
import { redactEventText } from "./redact";
import { queryReadOnly, isBlankOrCommentTail } from "./readonly-query";
import { normalizeFilePath } from "./event-data";
import { type HotCacheInput, HotCache } from "./hot-cache";
import { HostLogSync } from "./host-sync";
import { formatIsoDate, parseJsonStringArray, setMeta } from "./values";
import { type SearchOptions, makeSnippet, search } from "./search";
import { rebuildSessionIndex, refineSessionIndex } from "./session-index";
import type {
  SessionMetaInput,
  AppendEventInput,
  SessionSummaryRow,
  StoredEventRow,
  SessionIndexRow,
  TopicPointerRow,
  ReadWindowResult,
  ScopeStatsRow,
  EventFullSliceResult,
  FileHistoryHit,
  FailureHit,
  ReadOnlyQueryResult,
  PromptNoteOptions,
  HostSyncResolvers,
} from "./types";

export type * from "./types";

const DEFAULT_READ_MAX_CHARS = 24_000;
const MAX_READ_MAX_CHARS = 48_000;
const DEFAULT_AROUND_WINDOW = 3;
const MAX_AROUND_WINDOW = 50;
const DEFAULT_DIAGNOSTIC_LIMIT = 20;
const MAX_DIAGNOSTIC_LIMIT = 50;
const MAX_PROMPT_CACHE_ITEMS = 12;
const MAX_PROMPT_INDEX_ITEMS = 8;
const MAX_PROMPT_NOTE_CHARS = 4000;
const META_L1_NATURAL_MIGRATION = "migration:l1_natural_msg_v1";

/**
 * Dedicated SQLite store for Yuki's three-tier memory log plugin:
 * - L2: immutable raw event log (`sessions`, `events`) with dual FTS5 (`unicode61` + `trigram`)
 * - L1: high-scent session directory and topic pointers (`session_index`, `topic_pointers`)
 * - L0: zero-hop hot cache with source event traceability and superseding history (`hot_cache`)
 */
export class MemoryLogStore {
  readonly #path: string;
  readonly #db: DatabaseSync;
  readonly #sync: HostLogSync;
  readonly #cache: HotCache;
  #closed = false;
  #savepointSeq = 0;

  constructor(path: string) {
    this.#path = path;
    this.#db = new DatabaseSync(path);
    this.#db.exec("PRAGMA journal_mode = WAL");
    this.#db.exec("PRAGMA foreign_keys = ON");
    this.#db.exec("PRAGMA busy_timeout = 5000");
    this.#initSchema();
    this.#sync = new HostLogSync(this.#db, this);
    this.#cache = new HotCache(this.#db);
  }

  get path(): string {
    return this.#path;
  }

  #initSchema(): void {
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        project_id TEXT,
        project_name TEXT,
        conversation_id TEXT,
        task_id TEXT,
        title TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL DEFAULT 'chat',
        started_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        event_count INTEGER NOT NULL DEFAULT 0,
        history_revision INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0,
        deleted INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS sessions_scope_updated
        ON sessions (scope, archived, deleted, updated_at DESC);

      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        ts INTEGER NOT NULL,
        role TEXT NOT NULL,
        kind TEXT NOT NULL,
        tool_name TEXT,
        file_path TEXT,
        is_error INTEGER NOT NULL DEFAULT 0,
        content TEXT NOT NULL,
        source_table TEXT,
        source_id TEXT,
        source_revision INTEGER NOT NULL DEFAULT 0,
        redacted INTEGER NOT NULL DEFAULT 0,
        has_full_text INTEGER NOT NULL DEFAULT 0,
        UNIQUE (session_id, seq)
      );
      CREATE INDEX IF NOT EXISTS events_session_seq
        ON events (session_id, seq);
      CREATE TABLE IF NOT EXISTS event_blobs (
        event_id INTEGER PRIMARY KEY REFERENCES events (id) ON DELETE CASCADE,
        codec TEXT NOT NULL,
        char_length INTEGER NOT NULL,
        payload BLOB NOT NULL
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS events_fts_u61
        USING fts5(content, tool_name, tokenize='unicode61');
      CREATE VIRTUAL TABLE IF NOT EXISTS events_fts_tri
        USING fts5(content, tool_name, tokenize='trigram');

      CREATE TABLE IF NOT EXISTS session_index (
        session_id TEXT PRIMARY KEY REFERENCES sessions (id) ON DELETE CASCADE,
        scope TEXT NOT NULL,
        summary TEXT NOT NULL,
        keywords TEXT NOT NULL DEFAULT '[]',
        tools_used TEXT NOT NULL DEFAULT '[]',
        start_seq INTEGER NOT NULL,
        end_seq INTEGER NOT NULL,
        event_count INTEGER NOT NULL,
        source TEXT NOT NULL DEFAULT 'auto',
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS session_index_scope_updated
        ON session_index (scope, updated_at DESC);

      CREATE TABLE IF NOT EXISTS topic_pointers (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        topic TEXT NOT NULL,
        hint TEXT NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
        start_seq INTEGER NOT NULL,
        end_seq INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS topic_pointers_scope_updated
        ON topic_pointers (scope, updated_at DESC);
      DELETE FROM topic_pointers
      WHERE rowid NOT IN (
        SELECT MAX(rowid)
        FROM topic_pointers
        GROUP BY scope, topic, session_id
      );
      CREATE UNIQUE INDEX IF NOT EXISTS topic_pointers_scope_topic_session
        ON topic_pointers (scope, topic, session_id);

      CREATE TABLE IF NOT EXISTS hot_cache (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        cache_key TEXT NOT NULL,
        value TEXT NOT NULL,
        source_event_ids TEXT NOT NULL DEFAULT '[]',
        hit_count INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active'
          CHECK (status IN ('active', 'superseded', 'invalidated')),
        superseded_by TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS hot_cache_scope_status
        ON hot_cache (scope, status, hit_count DESC, updated_at DESC);
      CREATE INDEX IF NOT EXISTS hot_cache_scope_key
        ON hot_cache (scope, cache_key, status);
    `);

    const sessionCols = new Set(
      (
        this.#db.prepare("PRAGMA table_info(sessions)").all() as {
          name: string;
        }[]
      ).map((col) => col.name),
    );
    if (!sessionCols.has("project_name")) {
      this.#db.exec("ALTER TABLE sessions ADD COLUMN project_name TEXT");
    }
    if (!sessionCols.has("history_revision")) {
      this.#db.exec(
        "ALTER TABLE sessions ADD COLUMN history_revision INTEGER NOT NULL DEFAULT 0",
      );
    }

    const eventCols = new Set(
      (
        this.#db.prepare("PRAGMA table_info(events)").all() as {
          name: string;
        }[]
      ).map((col) => col.name),
    );
    if (!eventCols.has("file_path")) {
      this.#db.exec("ALTER TABLE events ADD COLUMN file_path TEXT");
    }
    if (!eventCols.has("is_error")) {
      this.#db.exec(
        "ALTER TABLE events ADD COLUMN is_error INTEGER NOT NULL DEFAULT 0",
      );
    }
    if (!eventCols.has("has_full_text")) {
      this.#db.exec(
        "ALTER TABLE events ADD COLUMN has_full_text INTEGER NOT NULL DEFAULT 0",
      );
    }
    if (!eventCols.has("source_revision")) {
      this.#db.exec(
        "ALTER TABLE events ADD COLUMN source_revision INTEGER NOT NULL DEFAULT 0",
      );
    }
    this.#db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS events_source_revision_unique
        ON events (source_table, source_id, source_revision)
        WHERE source_table IS NOT NULL AND source_id IS NOT NULL;
      DROP INDEX IF EXISTS events_source_unique;
      CREATE INDEX IF NOT EXISTS events_file_path
        ON events (file_path)
        WHERE file_path IS NOT NULL;
      CREATE INDEX IF NOT EXISTS events_is_error
        ON events (is_error, ts DESC)
        WHERE is_error = 1;
    `);

    const migratedL1 = this.#db
      .prepare("SELECT value FROM meta WHERE key = ?")
      .get(META_L1_NATURAL_MIGRATION) as { value: string } | undefined;
    if (migratedL1?.value !== "1") {
      const autoRows = this.#db
        .prepare(
          `SELECT s.id
           FROM sessions s
           LEFT JOIN session_index i ON i.session_id = s.id
           WHERE s.archived = 0
             AND s.deleted = 0
             AND s.event_count > 0
             AND (i.source IS NULL OR i.source = 'auto')`,
        )
        .all() as { id: string }[];
      this.#db.exec("BEGIN");
      try {
        for (const row of autoRows) {
          this.rebuildSessionIndex(row.id);
        }
        setMeta(this.#db, META_L1_NATURAL_MIGRATION, "1");
        this.#db.exec("COMMIT");
      } catch (error) {
        this.#db.exec("ROLLBACK");
        throw error;
      }
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }

  upsertSession(input: SessionMetaInput): void {
    const updatedAt = input.updatedAt ?? input.startedAt;
    const projectName =
      input.scope !== "personal" && input.projectName?.trim()
        ? input.projectName.trim()
        : null;
    this.#db
      .prepare(
        `INSERT INTO sessions (
          id, scope, project_id, project_name, conversation_id, task_id, title, kind,
          started_at, updated_at, archived, deleted
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          scope = excluded.scope,
          project_id = excluded.project_id,
          project_name = CASE
            WHEN excluded.scope = 'personal' THEN NULL
            WHEN excluded.project_name IS NOT NULL AND excluded.project_name <> ''
            THEN excluded.project_name
            WHEN excluded.project_id IS NULL THEN NULL
            ELSE sessions.project_name
          END,
          conversation_id = excluded.conversation_id,
          task_id = excluded.task_id,
          title = CASE WHEN excluded.title <> '' THEN excluded.title ELSE sessions.title END,
          updated_at = MAX(sessions.updated_at, excluded.updated_at),
          archived = excluded.archived,
          deleted = excluded.deleted`,
      )
      .run(
        input.id,
        input.scope,
        input.projectId ?? null,
        projectName,
        input.conversationId ?? null,
        input.taskId ?? null,
        input.title ?? "",
        input.kind ?? "chat",
        input.startedAt,
        updatedAt,
        input.archived ? 1 : 0,
        input.deleted ? 1 : 0,
      );
  }

  appendEvent(input: AppendEventInput): number | null {
    const { text, redacted, fullText } = redactEventText(input.content);
    if (!text.trim()) return null;

    if (input.sourceTable && input.sourceId) {
      const existing = this.#db
        .prepare(
          "SELECT id FROM events WHERE source_table = ? AND source_id = ? AND source_revision = ?",
        )
        .get(input.sourceTable, input.sourceId, input.sourceRevision ?? 0) as
        | { id: number }
        | undefined;
      if (existing) return existing.id;
    }

    const filePath = normalizeFilePath(input.filePath);
    const isError = input.isError === true ? 1 : 0;
    const hasFullText = fullText !== undefined ? 1 : 0;

    const savepoint = `sp_append_${(this.#savepointSeq += 1)}`;
    this.#db.exec(`SAVEPOINT ${savepoint}`);
    try {
      const seq =
        input.seq ??
        (
          this.#db
            .prepare(
              "SELECT COALESCE(MAX(seq), 0) AS max_seq FROM events WHERE session_id = ?",
            )
            .get(input.sessionId) as { max_seq: number }
        ).max_seq + 1;

      const inserted = this.#db
        .prepare(
          `INSERT INTO events (
            session_id, seq, ts, role, kind, tool_name, file_path, is_error,
            content, source_table, source_id, source_revision, redacted, has_full_text
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.sessionId,
          seq,
          input.ts,
          input.role,
          input.kind,
          input.toolName ?? null,
          filePath,
          isError,
          text,
          input.sourceTable ?? null,
          input.sourceId ?? null,
          input.sourceRevision ?? 0,
          redacted ? 1 : 0,
          hasFullText,
        );
      const eventId = Number(inserted.lastInsertRowid);
      if (fullText !== undefined) {
        const compressed = deflateSync(Buffer.from(fullText, "utf8"));
        this.#db
          .prepare(
            "INSERT INTO event_blobs (event_id, codec, char_length, payload) VALUES (?, 'deflate', ?, ?)",
          )
          .run(eventId, fullText.length, compressed);
      }
      this.#db
        .prepare(
          "INSERT INTO events_fts_u61 (rowid, content, tool_name) VALUES (?, ?, ?)",
        )
        .run(eventId, text, input.toolName ?? "");
      this.#db
        .prepare(
          "INSERT INTO events_fts_tri (rowid, content, tool_name) VALUES (?, ?, ?)",
        )
        .run(eventId, text, input.toolName ?? "");
      this.#db
        .prepare(
          `UPDATE sessions
           SET event_count = event_count + 1,
               updated_at = MAX(updated_at, ?)
           WHERE id = ?`,
        )
        .run(input.ts, input.sessionId);
      this.#db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      return eventId;
    } catch (error) {
      this.#db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      this.#db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      throw error;
    }
  }

  /**
   * Deterministically build or refresh L1 directory entry (`session_index`) for one session.
   * Preserves exact `[start_seq, end_seq]` pointers into L2 without requiring any LLM call.
   */
  rebuildSessionIndex(sessionId: string): SessionIndexRow | null {
    return rebuildSessionIndex(this.#db, sessionId);
  }
  getSessionScope(sessionId: string): string | null {
    const row = this.#db
      .prepare(
        "SELECT scope FROM sessions WHERE id = ? AND archived = 0 AND deleted = 0",
      )
      .get(sessionId) as { scope: string } | undefined;
    return row ? row.scope : null;
  }

  /** Replace an L1 session summary with an LLM-refined directory summary while preserving seq bounds. */
  refineSessionIndex(
    sessionId: string,
    summary: string,
    keywords?: readonly string[],
    expectedEndSeq?: number,
  ): boolean {
    return refineSessionIndex(
      this.#db,
      sessionId,
      summary,
      keywords,
      expectedEndSeq,
    );
  }
  repairPending(): boolean {
    return this.#sync.repairPending();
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
    return this.#sync.syncFromHost(hostDb, resolvers);
  }
  listSessions(
    scopes: readonly string[],
    options?: { limit?: number; sinceTs?: number; query?: string },
  ): SessionSummaryRow[] {
    if (scopes.length === 0) return [];
    const limit = Math.max(1, Math.min(options?.limit ?? 30, 100));
    const placeholders = scopes.map(() => "?").join(", ");
    const params: SQLInputValue[] = [...scopes];
    let where = `s.scope IN (${placeholders}) AND s.archived = 0 AND s.deleted = 0 AND s.event_count > 0`;
    if (options?.sinceTs !== undefined) {
      where += " AND s.updated_at >= ?";
      params.push(options.sinceTs);
    }
    if (options?.query?.trim()) {
      const escaped = options.query.trim().replace(/[%_\\]/gu, "\\$&");
      const pattern = `%${escaped}%`;
      where +=
        " AND (s.title LIKE ? ESCAPE '\\' OR COALESCE(i.summary, '') LIKE ? ESCAPE '\\')";
      params.push(pattern, pattern);
    }
    params.push(limit);

    const rows = this.#db
      .prepare(
        `SELECT
          s.id,
          s.scope,
          s.project_id,
          s.project_name,
          s.conversation_id,
          s.task_id,
          s.title,
          s.kind,
          s.started_at,
          s.updated_at,
          s.event_count,
          i.summary,
          i.keywords,
          i.tools_used,
          i.start_seq,
          i.end_seq
        FROM sessions s
        LEFT JOIN session_index i ON i.session_id = s.id
        WHERE ${where}
        ORDER BY s.updated_at DESC
        LIMIT ?`,
      )
      .all(...params) as {
      id: string;
      scope: string;
      project_id: string | null;
      project_name: string | null;
      conversation_id: string | null;
      task_id: string | null;
      title: string;
      kind: string;
      started_at: number;
      updated_at: number;
      event_count: number;
      summary: string | null;
      keywords: string | null;
      tools_used: string | null;
      start_seq: number | null;
      end_seq: number | null;
    }[];

    return rows.map((row) => {
      const projectName =
        row.scope !== "personal" ? row.project_name?.trim() : undefined;
      return {
        id: row.id,
        scope: row.scope,
        projectId: row.project_id,
        ...(projectName ? { projectName } : {}),
        conversationId: row.conversation_id,
        taskId: row.task_id,
        title: row.title,
        kind: row.kind,
        startedAt: row.started_at,
        updatedAt: row.updated_at,
        eventCount: row.event_count,
        summary: row.summary,
        keywords: row.keywords ? parseJsonStringArray(row.keywords) : [],
        toolsUsed: row.tools_used ? parseJsonStringArray(row.tools_used) : [],
        startSeq: row.start_seq,
        endSeq: row.end_seq,
      };
    });
  }

  /**
   * Dual-index FTS5 search (`unicode61` for code/English tokens + `trigram` for Chinese/substrings,
   * with safe parameterized `LIKE` fallback for 1-2 character CJK queries).
   */
  search(
    scopes: readonly string[],
    query: string,
    options?: SearchOptions,
  ): MemorySearchHit[] {
    return search(this.#db, scopes, query, options);
  }
  readWindow(
    scopes: readonly string[],
    sessionId: string,
    fromSeq = 1,
    toSeq?: number,
    maxChars = DEFAULT_READ_MAX_CHARS,
  ): ReadWindowResult | null {
    if (scopes.length === 0) return null;
    const placeholders = scopes.map(() => "?").join(", ");
    const session = this.#db
      .prepare(
        `SELECT id, scope, title, event_count
         FROM sessions
         WHERE id = ? AND scope IN (${placeholders}) AND archived = 0 AND deleted = 0`,
      )
      .get(sessionId, ...scopes) as
      | { id: string; scope: string; title: string; event_count: number }
      | undefined;
    if (!session) return null;

    const start = Math.max(1, Math.floor(fromSeq));
    const end =
      toSeq !== undefined ? Math.max(start, Math.floor(toSeq)) : start + 49;
    const budget = Math.max(1000, Math.min(maxChars, MAX_READ_MAX_CHARS));

    const rows = this.#db
      .prepare(
        `SELECT id, session_id, seq, ts, role, kind, tool_name, file_path, is_error,
                content, redacted, has_full_text
         FROM events
         WHERE session_id = ? AND seq >= ? AND seq <= ?
         ORDER BY seq ASC`,
      )
      .all(sessionId, start, end) as {
      id: number;
      session_id: string;
      seq: number;
      ts: number;
      role: string;
      kind: string;
      tool_name: string | null;
      file_path: string | null;
      is_error: number;
      content: string;
      redacted: number;
      has_full_text: number;
    }[];

    const events: StoredEventRow[] = [];
    let usedChars = 0;
    let truncated = false;
    for (const row of rows) {
      if (usedChars + row.content.length > budget && events.length > 0) {
        truncated = true;
        break;
      }
      events.push({
        id: row.id,
        sessionId: row.session_id,
        seq: row.seq,
        ts: row.ts,
        role: row.role,
        kind: row.kind,
        toolName: row.tool_name,
        filePath: row.file_path,
        isError: row.is_error === 1,
        content: row.content,
        redacted: row.redacted === 1,
        hasFullText: row.has_full_text === 1,
      });
      usedChars += row.content.length;
    }

    const lastSeq = events.length > 0 ? events[events.length - 1]!.seq : end;
    const hasMore =
      truncated ||
      this.#db
        .prepare(
          "SELECT 1 FROM events WHERE session_id = ? AND seq > ? LIMIT 1",
        )
        .get(sessionId, lastSeq) !== undefined;
    const nextFromSeq = hasMore ? lastSeq + 1 : null;

    return {
      sessionId: session.id,
      title: session.title,
      scope: session.scope,
      events,
      truncated,
      totalEvents: session.event_count,
      hasMore,
      nextFromSeq,
    };
  }

  /**
   * Read a bounded L2 window centered around a specific `aroundSeq` anchor.
   */
  readAround(
    scopes: readonly string[],
    sessionId: string,
    aroundSeq: number,
    options?: { before?: number; after?: number; maxChars?: number },
  ): ReadWindowResult | null {
    if (!Number.isFinite(aroundSeq)) return null;
    const anchor = Math.max(1, Math.floor(aroundSeq));
    const rawBefore = options?.before ?? DEFAULT_AROUND_WINDOW;
    const rawAfter = options?.after ?? DEFAULT_AROUND_WINDOW;
    const before = Number.isFinite(rawBefore)
      ? Math.max(0, Math.min(Math.floor(rawBefore), MAX_AROUND_WINDOW))
      : DEFAULT_AROUND_WINDOW;
    const after = Number.isFinite(rawAfter)
      ? Math.max(0, Math.min(Math.floor(rawAfter), MAX_AROUND_WINDOW))
      : DEFAULT_AROUND_WINDOW;
    const result = this.readWindow(
      scopes,
      sessionId,
      Math.max(1, anchor - before),
      anchor + after,
      options?.maxChars,
    );
    if (!result) return null;
    return { ...result, anchorSeq: anchor };
  }

  /**
   * Read untruncated slices for one or more L2 events in a single query, preserving requested ID order.
   * Strictly enforces scope visibility, non-archived/non-deleted status, and fails closed if an
   * archived full-text blob is missing or corrupt.
   */
  readEventsFull(
    scopes: readonly string[],
    eventIds: readonly number[],
    options?: { offset?: number; limit?: number },
  ): EventFullSliceResult[] {
    const uniqueIds = [
      ...new Set(eventIds.filter((id) => Number.isSafeInteger(id) && id >= 1)),
    ];
    if (scopes.length === 0 || uniqueIds.length === 0) {
      return [];
    }
    const rawOffset = options?.offset ?? 0;
    const rawLimit = options?.limit ?? DEFAULT_READ_MAX_CHARS;
    const offset = Number.isFinite(rawOffset)
      ? Math.max(0, Math.floor(rawOffset))
      : 0;
    const limit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(Math.floor(rawLimit), MAX_READ_MAX_CHARS))
      : DEFAULT_READ_MAX_CHARS;

    const idPlaceholders = uniqueIds.map(() => "?").join(", ");
    const scopePlaceholders = scopes.map(() => "?").join(", ");
    const rows = this.#db
      .prepare(
        `SELECT
          e.id,
          e.session_id,
          s.scope,
          e.seq,
          e.ts,
          e.role,
          e.kind,
          e.tool_name,
          e.file_path,
          e.is_error,
          e.content,
          e.redacted,
          e.has_full_text,
          b.codec AS blob_codec,
          b.payload AS blob_payload
        FROM events e
        JOIN sessions s ON s.id = e.session_id
        LEFT JOIN event_blobs b ON b.event_id = e.id
        WHERE e.id IN (${idPlaceholders})
          AND s.scope IN (${scopePlaceholders})
          AND s.archived = 0
          AND s.deleted = 0`,
      )
      .all(...uniqueIds, ...scopes) as {
      id: number;
      session_id: string;
      scope: string;
      seq: number;
      ts: number;
      role: string;
      kind: string;
      tool_name: string | null;
      file_path: string | null;
      is_error: number;
      content: string;
      redacted: number;
      has_full_text: number;
      blob_codec: string | null;
      blob_payload: Uint8Array | null;
    }[];

    const byId = new Map<number, EventFullSliceResult>();
    for (const row of rows) {
      let fullText = row.content;
      if (row.has_full_text === 1) {
        if (row.blob_payload === null || row.blob_codec !== "deflate") {
          throw new Error(
            `Archived full-text blob for event ${row.id} is missing or uses unsupported codec`,
          );
        }
        fullText = inflateSync(row.blob_payload).toString("utf8");
      }
      const text = fullText.slice(offset, offset + limit);
      byId.set(row.id, {
        eventId: row.id,
        sessionId: row.session_id,
        scope: row.scope,
        seq: row.seq,
        ts: row.ts,
        role: row.role,
        kind: row.kind,
        toolName: row.tool_name,
        filePath: row.file_path,
        isError: row.is_error === 1,
        redacted: row.redacted === 1,
        hasFullText: row.has_full_text === 1,
        text,
        totalLength: fullText.length,
        offset,
        limit,
        hasMore: offset + limit < fullText.length,
      });
    }

    const ordered: EventFullSliceResult[] = [];
    for (const id of uniqueIds) {
      const hit = byId.get(id);
      if (hit) ordered.push(hit);
    }
    return ordered;
  }

  /**
   * Read an untruncated slice of a single L2 event (inflating from `event_blobs` when archived).
   * Strictly enforces scope visibility and non-archived/non-deleted status.
   */
  readEventFull(
    scopes: readonly string[],
    eventId: number,
    options?: { offset?: number; limit?: number },
  ): EventFullSliceResult | null {
    return this.readEventsFull(scopes, [eventId], options)[0] ?? null;
  }

  /**
   * List historical tool calls touching a file path (exact or normalized suffix match)
   * within the authorized non-archived scopes.
   */
  fileHistory(
    scopes: readonly string[],
    filePath: string,
    options?: { limit?: number; sessionId?: string },
  ): FileHistoryHit[] {
    const normalized = normalizeFilePath(filePath);
    if (scopes.length === 0 || !normalized) return [];
    const limit = Math.max(
      1,
      Math.min(
        Math.floor(options?.limit ?? DEFAULT_DIAGNOSTIC_LIMIT),
        MAX_DIAGNOSTIC_LIMIT,
      ),
    );
    const placeholders = scopes.map(() => "?").join(", ");
    const escapedSuffix = normalized
      .replace(/^\/+/u, "")
      .replace(/[%_\\]/gu, "\\$&");
    const suffixPattern = `%/${escapedSuffix}`;
    const params: SQLInputValue[] = [normalized, suffixPattern, ...scopes];
    let sessionFilter = "";
    if (options?.sessionId) {
      sessionFilter = " AND e.session_id = ?";
      params.push(options.sessionId);
    }
    params.push(limit);

    const rows = this.#db
      .prepare(
        `SELECT
          e.id,
          e.session_id,
          s.scope,
          e.seq,
          e.ts,
          e.role,
          e.kind,
          e.tool_name,
          e.file_path,
          e.is_error,
          e.content,
          s.title AS session_title
        FROM events e
        JOIN sessions s ON s.id = e.session_id
        WHERE e.file_path IS NOT NULL
          AND (e.file_path = ? OR e.file_path LIKE ? ESCAPE '\\')
          AND s.scope IN (${placeholders})
          AND s.archived = 0
          AND s.deleted = 0
          ${sessionFilter}
        ORDER BY e.ts DESC, e.id DESC
        LIMIT ?`,
      )
      .all(...params) as {
      id: number;
      session_id: string;
      scope: string;
      seq: number;
      ts: number;
      role: string;
      kind: string;
      tool_name: string | null;
      file_path: string;
      is_error: number;
      content: string;
      session_title: string;
    }[];

    return rows.map((row) => ({
      eventId: row.id,
      sessionId: row.session_id,
      scope: row.scope,
      seq: row.seq,
      ts: row.ts,
      role: row.role,
      kind: row.kind,
      toolName: row.tool_name,
      filePath: row.file_path,
      isError: row.is_error === 1,
      sessionTitle: row.session_title,
      snippet: makeSnippet(row.content, normalized),
    }));
  }

  /**
   * List failed tool outputs and failed task runs (`is_error = 1`) within authorized scopes.
   */
  listFailures(
    scopes: readonly string[],
    options?: { limit?: number; sessionId?: string; toolName?: string },
  ): FailureHit[] {
    if (scopes.length === 0) return [];
    const limit = Math.max(
      1,
      Math.min(
        Math.floor(options?.limit ?? DEFAULT_DIAGNOSTIC_LIMIT),
        MAX_DIAGNOSTIC_LIMIT,
      ),
    );
    const placeholders = scopes.map(() => "?").join(", ");
    const params: SQLInputValue[] = [...scopes];
    let extra = "";
    if (options?.sessionId) {
      extra += " AND e.session_id = ?";
      params.push(options.sessionId);
    }
    if (options?.toolName) {
      extra += " AND e.tool_name = ?";
      params.push(options.toolName);
    }
    params.push(limit);

    const rows = this.#db
      .prepare(
        `SELECT
          e.id,
          e.session_id,
          s.scope,
          e.seq,
          e.ts,
          e.role,
          e.kind,
          e.tool_name,
          e.file_path,
          e.content,
          s.title AS session_title
        FROM events e
        JOIN sessions s ON s.id = e.session_id
        WHERE e.is_error = 1
          AND s.scope IN (${placeholders})
          AND s.archived = 0
          AND s.deleted = 0
          ${extra}
        ORDER BY e.ts DESC, e.id DESC
        LIMIT ?`,
      )
      .all(...params) as {
      id: number;
      session_id: string;
      scope: string;
      seq: number;
      ts: number;
      role: string;
      kind: string;
      tool_name: string | null;
      file_path: string | null;
      content: string;
      session_title: string;
    }[];

    return rows.map((row) => ({
      eventId: row.id,
      sessionId: row.session_id,
      scope: row.scope,
      seq: row.seq,
      ts: row.ts,
      role: row.role,
      kind: row.kind,
      toolName: row.tool_name,
      filePath: row.file_path,
      sessionTitle: row.session_title,
      snippet: makeSnippet(row.content, "error"),
    }));
  }

  queryReadOnly(
    scopes: readonly string[],
    sql: string,
    options?: { maxRows?: number },
  ): ReadOnlyQueryResult {
    return queryReadOnly(this.#path, scopes, sql, options);
  }

  scopeStats(
    scopes: readonly string[],
    now = Date.now(),
  ): Map<string, ScopeStatsRow> {
    const out = new Map<string, ScopeStatsRow>();
    if (scopes.length === 0) return out;
    for (const scope of scopes) {
      out.set(scope, { notesCount: 0, sessionsCount: 0, updatedAt: null });
    }
    const placeholders = scopes.map(() => "?").join(", ");

    const noteRows = this.#db
      .prepare(
        `SELECT scope, COUNT(*) AS cnt, MAX(updated_at) AS latest
         FROM hot_cache
         WHERE scope IN (${placeholders})
           AND status = 'active'
           AND (expires_at IS NULL OR expires_at > ?)
         GROUP BY scope`,
      )
      .all(...scopes, now) as {
      scope: string;
      cnt: number;
      latest: number | null;
    }[];
    for (const row of noteRows) {
      const entry = out.get(row.scope);
      if (!entry) continue;
      entry.notesCount = Number(row.cnt);
      if (row.latest !== null) {
        entry.updatedAt =
          entry.updatedAt === null
            ? Number(row.latest)
            : Math.max(entry.updatedAt, Number(row.latest));
      }
    }

    const sessionRows = this.#db
      .prepare(
        `SELECT scope, COUNT(*) AS cnt, MAX(updated_at) AS latest
         FROM sessions
         WHERE scope IN (${placeholders})
           AND archived = 0
           AND deleted = 0
           AND event_count > 0
         GROUP BY scope`,
      )
      .all(...scopes) as {
      scope: string;
      cnt: number;
      latest: number | null;
    }[];
    for (const row of sessionRows) {
      const entry = out.get(row.scope);
      if (!entry) continue;
      entry.sessionsCount = Number(row.cnt);
      if (row.latest !== null) {
        entry.updatedAt =
          entry.updatedAt === null
            ? Number(row.latest)
            : Math.max(entry.updatedAt, Number(row.latest));
      }
    }

    return out;
  }

  listHotCache(
    scopes: readonly string[],
    options?: { includeInactive?: boolean; now?: number },
  ): MemoryCacheEntry[] {
    return this.#cache.listHotCache(scopes, options);
  }

  setHotCache(scope: string, input: HotCacheInput): MemoryCacheEntry {
    return this.#cache.setHotCache(scope, input);
  }

  invalidateHotCache(scopes: readonly string[], id: string): boolean {
    return this.#cache.invalidateHotCache(scopes, id);
  }

  restoreHotCache(
    scopes: readonly string[],
    id: string,
    options?: { now?: number },
  ): MemoryCacheEntry | null {
    return this.#cache.restoreHotCache(scopes, id, options);
  }

  recordHotCacheHits(ids: readonly string[]): void {
    return this.#cache.recordHotCacheHits(ids);
  }

  upsertTopicPointer(
    scope: string,
    input: {
      topic: string;
      hint: string;
      sessionId: string;
      startSeq: number;
      endSeq: number;
    },
    allowedScopes?: readonly string[],
  ): TopicPointerRow {
    const topic = input.topic.trim().slice(0, 120);
    const hint = input.hint.trim().slice(0, 300);
    if (!topic || !hint) throw new Error("Topic and hint are required");
    if (
      !Number.isFinite(input.startSeq) ||
      !Number.isFinite(input.endSeq) ||
      Math.floor(input.startSeq) < 1 ||
      Math.floor(input.endSeq) < Math.floor(input.startSeq)
    ) {
      throw new Error(
        `Invalid seq range: startSeq (${input.startSeq}) must be >= 1 and endSeq (${input.endSeq}) must be >= startSeq`,
      );
    }
    const startSeq = Math.floor(input.startSeq);
    const endSeq = Math.floor(input.endSeq);
    const scopesToCheck =
      allowedScopes && allowedScopes.length > 0 ? allowedScopes : [scope];
    const placeholders = scopesToCheck.map(() => "?").join(", ");
    const session = this.#db
      .prepare(
        `SELECT id FROM sessions
         WHERE id = ? AND scope IN (${placeholders}) AND archived = 0 AND deleted = 0`,
      )
      .get(input.sessionId, ...scopesToCheck) as { id: string } | undefined;
    if (!session) {
      throw new Error(
        `Session not found or outside authorized scope: ${input.sessionId}`,
      );
    }

    const id = `tp_${randomUUID().slice(0, 12)}`;
    const now = Date.now();
    this.#db
      .prepare(
        `INSERT INTO topic_pointers (id, scope, topic, hint, session_id, start_seq, end_seq, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope, topic, session_id) DO UPDATE SET
           hint = excluded.hint,
           start_seq = excluded.start_seq,
           end_seq = excluded.end_seq,
           updated_at = excluded.updated_at`,
      )
      .run(id, scope, topic, hint, input.sessionId, startSeq, endSeq, now);
    const saved = this.#db
      .prepare(
        `SELECT id, scope, topic, hint, session_id, start_seq, end_seq, updated_at
         FROM topic_pointers
         WHERE scope = ? AND topic = ? AND session_id = ?`,
      )
      .get(scope, topic, input.sessionId) as {
      id: string;
      scope: string;
      topic: string;
      hint: string;
      session_id: string;
      start_seq: number;
      end_seq: number;
      updated_at: number;
    };
    return {
      id: saved.id,
      scope: saved.scope,
      topic: saved.topic,
      hint: saved.hint,
      sessionId: saved.session_id,
      startSeq: saved.start_seq,
      endSeq: saved.end_seq,
      updatedAt: saved.updated_at,
    };
  }

  listTopicPointers(scopes: readonly string[], limit = 20): TopicPointerRow[] {
    if (scopes.length === 0) return [];
    const placeholders = scopes.map(() => "?").join(", ");
    const rows = this.#db
      .prepare(
        `SELECT p.id, p.scope, s.project_name, p.topic, p.hint, p.session_id, p.start_seq, p.end_seq, p.updated_at
         FROM topic_pointers p
         JOIN sessions s ON s.id = p.session_id
         WHERE p.scope IN (${placeholders}) AND s.archived = 0 AND s.deleted = 0
         ORDER BY p.updated_at DESC
         LIMIT ?`,
      )
      .all(...scopes, limit) as {
      id: string;
      scope: string;
      project_name: string | null;
      topic: string;
      hint: string;
      session_id: string;
      start_seq: number;
      end_seq: number;
      updated_at: number;
    }[];
    return rows.map((row) => {
      const projectName =
        row.scope !== "personal" ? row.project_name?.trim() : undefined;
      return {
        id: row.id,
        scope: row.scope,
        ...(projectName ? { projectName } : {}),
        topic: row.topic,
        hint: row.hint,
        sessionId: row.session_id,
        startSeq: row.start_seq,
        endSeq: row.end_seq,
        updatedAt: row.updated_at,
      };
    });
  }

  listSessionIndex(
    scopes: readonly string[],
    limit = 20,
    excludeSessionId?: string | null,
  ): SessionIndexRow[] {
    if (scopes.length === 0) return [];
    const placeholders = scopes.map(() => "?").join(", ");
    const hasExclude =
      excludeSessionId !== undefined &&
      excludeSessionId !== null &&
      excludeSessionId !== "";
    const excludeClause = hasExclude ? " AND i.session_id != ?" : "";
    const params: SQLInputValue[] = hasExclude
      ? [...scopes, excludeSessionId, limit]
      : [...scopes, limit];
    const rows = this.#db
      .prepare(
        `SELECT i.session_id, i.scope, s.project_name, s.task_id, i.summary, i.keywords, i.tools_used,
                i.start_seq, i.end_seq, i.event_count, i.source, i.updated_at
         FROM session_index i
         JOIN sessions s ON s.id = i.session_id
         WHERE i.scope IN (${placeholders}) AND s.archived = 0 AND s.deleted = 0${excludeClause}
         ORDER BY i.updated_at DESC
         LIMIT ?`,
      )
      .all(...params) as {
      session_id: string;
      scope: string;
      project_name: string | null;
      task_id: string | null;
      summary: string;
      keywords: string;
      tools_used: string;
      start_seq: number;
      end_seq: number;
      event_count: number;
      source: string;
      updated_at: number;
    }[];
    return rows.map((row) => {
      const projectName =
        row.scope !== "personal" ? row.project_name?.trim() : undefined;
      return {
        sessionId: row.session_id,
        scope: row.scope,
        ...(projectName ? { projectName } : {}),
        taskId: row.task_id,
        summary: row.summary,
        keywords: parseJsonStringArray(row.keywords),
        toolsUsed: parseJsonStringArray(row.tools_used),
        startSeq: row.start_seq,
        endSeq: row.end_seq,
        eventCount: row.event_count,
        source: row.source === "llm" ? "llm" : "auto",
        updatedAt: row.updated_at,
      };
    });
  }

  overview(scopes: readonly string[]): {
    hotCache: MemoryCacheEntry[];
    sessionIndex: SessionIndexRow[];
    topicPointers: TopicPointerRow[];
    stats: { sessions: number; events: number };
  } {
    if (scopes.length === 0) {
      return {
        hotCache: [],
        sessionIndex: [],
        topicPointers: [],
        stats: { sessions: 0, events: 0 },
      };
    }
    const placeholders = scopes.map(() => "?").join(", ");
    const statsRow = this.#db
      .prepare(
        `SELECT COUNT(*) AS sessions, COALESCE(SUM(event_count), 0) AS events
         FROM sessions
         WHERE scope IN (${placeholders}) AND archived = 0 AND deleted = 0 AND event_count > 0`,
      )
      .get(...scopes) as { sessions: number; events: number };
    return {
      hotCache: this.listHotCache(scopes).slice(0, 20),
      sessionIndex: this.listSessionIndex(scopes, 15),
      topicPointers: this.listTopicPointers(scopes, 15),
      stats: {
        sessions: statsRow.sessions,
        events: statsRow.events,
      },
    };
  }

  /** Run local 0-token rare-word precheck over FTS5 indexes within authorized scopes. */
  precheck(
    scopes: readonly string[],
    query: string,
    options?: Omit<PrecheckOptions, "scopes" | "query">,
  ): PrecheckResult {
    if (this.#closed) {
      return {
        clues: [],
        text: "",
        estimatedTokens: 0,
        recallCueDetected: false,
      };
    }
    return runPrecheck(this.#db, {
      scopes,
      query,
      ...(options?.currentSessionId !== undefined
        ? { currentSessionId: options.currentSessionId }
        : {}),
      ...(options?.excludeMessageId !== undefined
        ? { excludeMessageId: options.excludeMessageId }
        : {}),
      ...(options?.excludeRecent !== undefined
        ? { excludeRecent: options.excludeRecent }
        : {}),
      ...(options?.maxClues !== undefined
        ? { maxClues: options.maxClues }
        : {}),
      ...(options?.maxTokens !== undefined
        ? { maxTokens: options.maxTokens }
        : {}),
    });
  }

  formatPromptNote(
    scopes: readonly string[],
    options?: PromptNoteOptions,
  ): string {
    let directoryNote = "";
    if (options?.includeDirectory !== false) {
      const hot = this.listHotCache(scopes).slice(0, MAX_PROMPT_CACHE_ITEMS);
      const rawIndex = this.listSessionIndex(
        scopes,
        MAX_PROMPT_INDEX_ITEMS * 4,
        options?.excludeSessionId,
      );
      const excludedTaskId =
        options?.excludeSessionId && options.excludeSessionId.trim()
          ? ((
              this.#db
                .prepare("SELECT task_id FROM sessions WHERE id = ?")
                .get(options.excludeSessionId) as
                | { task_id: string | null }
                | undefined
            )?.task_id?.trim() ?? "")
          : "";

      interface MergedPromptIndexItem {
        primary: SessionIndexRow;
        extraTask?: SessionIndexRow;
        latestTs: number;
      }

      const mergedIndex: MergedPromptIndexItem[] = [];
      const byTaskId = new Map<string, MergedPromptIndexItem>();
      for (const item of rawIndex) {
        const taskId = item.taskId?.trim() ?? "";
        if (!taskId) {
          mergedIndex.push({ primary: item, latestTs: item.updatedAt });
          continue;
        }
        const isTaskRow = item.sessionId.startsWith("task:");
        // Skip the active task's own `seq 1..1` description row when executing inside its conversation.
        if (
          excludedTaskId !== "" &&
          taskId === excludedTaskId &&
          isTaskRow &&
          item.eventCount <= 1
        ) {
          continue;
        }
        const existing = byTaskId.get(taskId);
        if (!existing) {
          const group: MergedPromptIndexItem = {
            primary: item,
            latestTs: item.updatedAt,
          };
          byTaskId.set(taskId, group);
          mergedIndex.push(group);
          continue;
        }
        existing.latestTs = Math.max(existing.latestTs, item.updatedAt);
        if (
          existing.primary.sessionId.startsWith("task:") &&
          item.sessionId.startsWith("conv:")
        ) {
          if (existing.primary.eventCount > 1) {
            existing.extraTask ??= existing.primary;
          }
          existing.primary = item;
        } else if (
          existing.primary.sessionId.startsWith("conv:") &&
          isTaskRow &&
          item.eventCount > 1
        ) {
          existing.extraTask ??= item;
        }
      }
      const index = mergedIndex.slice(0, MAX_PROMPT_INDEX_ITEMS);

      if (hot.length > 0 || index.length > 0) {
        const mainHeader =
          "[Long-term memory — SQLite three-tier log (background only; follow current user instructions and permissions. Anchor relative dates to original event dates; never treat past plans/promises as completed; never apply another project's conventions without checking current workspace files)]";
        const sections: { header: string; items: string[] }[] = [];
        if (hot.length > 0) {
          sections.push({
            header: "L0 Hot cache:",
            items: hot.map((item) => {
              const projPrefix = item.projectName
                ? `[project: ${item.projectName}] `
                : "";
              const datePart = item.sourceDate
                ? `source date: ${item.sourceDate}`
                : `recorded: ${formatIsoDate(item.updatedAt)}`;
              const eventsPart =
                item.sourceEventIds.length > 0
                  ? `, events: ${item.sourceEventIds.join(",")}`
                  : "";
              return `- ${projPrefix}${item.key}: ${item.value} (${datePart}${eventsPart})`;
            }),
          });
        }
        if (index.length > 0) {
          sections.push({
            header:
              "L1 Session index (use memory_search / memory_read / memory_query for exact L2 logs):",
            items: index.map(({ primary, extraTask, latestTs }) => {
              const dateLabel = formatIsoDate(latestTs);
              const metaTag = primary.projectName
                ? `[${dateLabel} | project: ${primary.projectName}]`
                : `[${dateLabel}]`;
              const extraPtr = extraTask
                ? ` (+ ${extraTask.sessionId} [seq ${extraTask.startSeq}..${extraTask.endSeq}])`
                : "";
              return `- ${metaTag} ${primary.sessionId} [seq ${primary.startSeq}..${primary.endSeq}]${extraPtr}: ${primary.summary}`;
            }),
          });
        }

        const keptLines: string[] = [mainHeader];
        let usedChars = mainHeader.length;
        let budgetExhausted = false;
        for (const section of sections) {
          const firstItem = section.items[0];
          if (!firstItem) continue;
          const neededForFirst =
            1 + section.header.length + 1 + firstItem.length;
          if (usedChars + neededForFirst > MAX_PROMPT_NOTE_CHARS) {
            budgetExhausted = true;
            break;
          }
          keptLines.push(section.header);
          usedChars += 1 + section.header.length;
          for (const itemLine of section.items) {
            if (usedChars + 1 + itemLine.length > MAX_PROMPT_NOTE_CHARS) {
              budgetExhausted = true;
              break;
            }
            keptLines.push(itemLine);
            usedChars += 1 + itemLine.length;
          }
          if (budgetExhausted) break;
        }
        directoryNote = keptLines.length > 1 ? keptLines.join("\n") : "";
      }
    }

    let precheckText = "";
    const precheckInput = options?.precheck;
    if (precheckInput && precheckInput.query.trim()) {
      try {
        const currentSessionId =
          precheckInput.currentSessionId !== undefined
            ? precheckInput.currentSessionId
            : options?.excludeSessionId;
        precheckText = this.precheck(scopes, precheckInput.query, {
          ...(currentSessionId !== undefined ? { currentSessionId } : {}),
          ...(precheckInput.excludeMessageId !== undefined
            ? { excludeMessageId: precheckInput.excludeMessageId }
            : {}),
          ...(precheckInput.excludeRecent !== undefined
            ? { excludeRecent: precheckInput.excludeRecent }
            : {}),
          ...(precheckInput.maxClues !== undefined
            ? { maxClues: precheckInput.maxClues }
            : {}),
          ...(precheckInput.maxTokens !== undefined
            ? { maxTokens: precheckInput.maxTokens }
            : {}),
        }).text;
      } catch {
        precheckText = "";
      }
    }

    if (!precheckText) return directoryNote;
    return directoryNote ? `${directoryNote}\n${precheckText}` : precheckText;
  }

  formatInspect(
    scopes: readonly string[],
    page = 1,
  ): { text: string; hasMore: boolean } {
    const pageSize = 10;
    const hot = page === 1 ? this.listHotCache(scopes).slice(0, 20) : [];
    const allIndex = this.listSessionIndex(scopes, page * pageSize + 1);
    const slice = allIndex.slice((page - 1) * pageSize, page * pageSize);
    const hasMore = allIndex.length > page * pageSize;
    if (hot.length === 0 && slice.length === 0) {
      return { text: "", hasMore: false };
    }
    const sections: string[] = [];
    if (hot.length > 0) {
      sections.push(
        [
          "L0 Hot Cache",
          ...hot.map((item) => {
            const ref =
              item.sourceEventIds.length > 0
                ? ` [events ${item.sourceEventIds.join(",")}]`
                : "";
            return `• ${item.key}: ${item.value}${ref}`;
          }),
        ].join("\n"),
      );
    }
    if (slice.length > 0) {
      sections.push(
        [
          "L1 Session Directory (L2 Raw Log Index)",
          ...slice.map(
            (item) =>
              `• ${item.sessionId} [seq ${item.startSeq}..${item.endSeq}, ${item.eventCount} events]: ${item.summary}`,
          ),
        ].join("\n"),
      );
    }
    return { text: sections.join("\n\n"), hasMore };
  }

  /**
   * Verify FTS5 (`unicode61` + `trigram`) insert/update/delete, read-only SQL authorizer,
   * `sourceSQL` multi-statement detection, and deflate blob round-trip via a clean `SAVEPOINT` probe.
   */
  selfTest(): boolean {
    const probe = new DatabaseSync(":memory:");
    try {
      probe.exec(
        "CREATE VIRTUAL TABLE t_u61 USING fts5(content, tokenize='unicode61')",
      );
      probe.exec(
        "CREATE VIRTUAL TABLE t_tri USING fts5(content, tokenize='trigram')",
      );
      probe.exec("SAVEPOINT sp_selftest");
      probe
        .prepare("INSERT INTO t_u61(rowid, content) VALUES (1, ?)")
        .run("cargo test --release");
      probe
        .prepare("INSERT INTO t_tri(rowid, content) VALUES (1, ?)")
        .run("内存泄漏复现命令");
      const h1 = probe
        .prepare("SELECT content FROM t_u61 WHERE t_u61 MATCH ?")
        .all('"cargo"');
      const h2 = probe
        .prepare("SELECT content FROM t_tri WHERE t_tri MATCH ?")
        .all('"内存泄漏"');
      probe
        .prepare("UPDATE t_u61 SET content = ? WHERE rowid = 1")
        .run("vitest run --silent");
      probe
        .prepare("UPDATE t_tri SET content = ? WHERE rowid = 1")
        .run("死锁排查手册");
      const u1Old = probe
        .prepare("SELECT content FROM t_u61 WHERE t_u61 MATCH ?")
        .all('"cargo"');
      const u1New = probe
        .prepare("SELECT content FROM t_u61 WHERE t_u61 MATCH ?")
        .all('"vitest"');
      const u2Old = probe
        .prepare("SELECT content FROM t_tri WHERE t_tri MATCH ?")
        .all('"内存泄漏"');
      const u2New = probe
        .prepare("SELECT content FROM t_tri WHERE t_tri MATCH ?")
        .all('"死锁排查"');
      probe.prepare("DELETE FROM t_u61 WHERE rowid = 1").run();
      probe.prepare("DELETE FROM t_tri WHERE rowid = 1").run();
      const d1 = probe
        .prepare("SELECT content FROM t_u61 WHERE t_u61 MATCH ?")
        .all('"vitest"');
      const d2 = probe
        .prepare("SELECT content FROM t_tri WHERE t_tri MATCH ?")
        .all('"死锁排查"');
      probe.exec("ROLLBACK TO SAVEPOINT sp_selftest");
      probe.exec("RELEASE SAVEPOINT sp_selftest");

      // Verify authorizer blocks direct table writes and sourceSQL detects a trailing statement.
      probe.exec("CREATE TABLE t_guard (id INTEGER PRIMARY KEY)");
      probe.setAuthorizer((action) =>
        action === constants.SQLITE_SELECT
          ? constants.SQLITE_OK
          : constants.SQLITE_DENY,
      );
      let writeBlocked = false;
      try {
        probe.prepare("INSERT INTO t_guard VALUES (1)");
      } catch {
        writeBlocked = true;
      }
      const multiSql = "SELECT 1; SELECT 2";
      const singleStmt = probe.prepare(multiSql);
      const multiDetected =
        typeof singleStmt.sourceSQL === "string" &&
        !isBlankOrCommentTail(multiSql.slice(singleStmt.sourceSQL.length));

      const sample = "yuki-memory-log-selftest-payload";
      const blobOk =
        inflateSync(deflateSync(Buffer.from(sample, "utf8"))).toString(
          "utf8",
        ) === sample;

      return (
        h1.length === 1 &&
        h2.length === 1 &&
        u1Old.length === 0 &&
        u1New.length === 1 &&
        u2Old.length === 0 &&
        u2New.length === 1 &&
        d1.length === 0 &&
        d2.length === 0 &&
        writeBlocked &&
        multiDetected &&
        blobOk
      );
    } finally {
      probe.close();
    }
  }
}
