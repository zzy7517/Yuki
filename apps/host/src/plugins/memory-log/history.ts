import {
  sqlText,
  sqlNullableText,
  sqlNumber,
  sqlNullableNumber,
  rowOf,
  optionalRow,
} from "@yuki/host-core/store";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type {
  SessionSummaryRow,
  ReadWindowResult,
  StoredEventRow,
  EventFullSliceResult,
  FileHistoryHit,
  FailureHit,
  ReadOnlyQueryResult,
  ScopeStatsRow,
} from "./types";
import { parseJsonStringArray } from "./values";
import { type SearchOptions, search, makeSnippet } from "./search";
import type { MemorySearchHit } from "@yuki/client-contracts";
import { inflateSync } from "node:zlib";
import { normalizeFilePath } from "./event-data";
import { queryReadOnly } from "./readonly-query";

const readSummary = rowOf({
  id: sqlText,
  scope: sqlText,
  project_id: sqlNullableText,
  project_name: sqlNullableText,
  conversation_id: sqlNullableText,
  task_id: sqlNullableText,
  title: sqlText,
  kind: sqlText,
  started_at: sqlNumber,
  updated_at: sqlNumber,
  event_count: sqlNumber,
  summary: sqlNullableText,
  keywords: sqlNullableText,
  tools_used: sqlNullableText,
  start_seq: sqlNullableNumber,
  end_seq: sqlNullableNumber,
});
const readSession = rowOf({
  id: sqlText,
  scope: sqlText,
  title: sqlText,
  event_count: sqlNumber,
});
const readEvent = rowOf({
  id: sqlNumber,
  session_id: sqlText,
  seq: sqlNumber,
  ts: sqlNumber,
  role: sqlText,
  kind: sqlText,
  tool_name: sqlNullableText,
  file_path: sqlNullableText,
  is_error: sqlNumber,
  content: sqlText,
  redacted: sqlNumber,
  has_full_text: sqlNumber,
});
const readFullEvent = rowOf({
  id: sqlNumber,
  session_id: sqlText,
  scope: sqlText,
  seq: sqlNumber,
  ts: sqlNumber,
  role: sqlText,
  kind: sqlText,
  tool_name: sqlNullableText,
  file_path: sqlNullableText,
  is_error: sqlNumber,
  content: sqlText,
  redacted: sqlNumber,
  has_full_text: sqlNumber,
  blob_codec: sqlNullableText,
  blob_payload: (value: unknown): value is Uint8Array | null =>
    value === null || value instanceof Uint8Array,
});
const readFileEvent = rowOf({
  id: sqlNumber,
  session_id: sqlText,
  scope: sqlText,
  seq: sqlNumber,
  ts: sqlNumber,
  role: sqlText,
  kind: sqlText,
  tool_name: sqlNullableText,
  file_path: sqlText,
  is_error: sqlNumber,
  content: sqlText,
  session_title: sqlText,
});
const readFailure = rowOf({
  id: sqlNumber,
  session_id: sqlText,
  scope: sqlText,
  seq: sqlNumber,
  ts: sqlNumber,
  role: sqlText,
  kind: sqlText,
  tool_name: sqlNullableText,
  file_path: sqlNullableText,
  content: sqlText,
  session_title: sqlText,
});
const readScopeNote = rowOf({
  scope: sqlText,
  cnt: sqlNumber,
  latest: sqlNullableNumber,
});

const DEFAULT_READ_MAX_CHARS = 24_000;
const MAX_READ_MAX_CHARS = 48_000;
const DEFAULT_AROUND_WINDOW = 3;
const MAX_AROUND_WINDOW = 50;
const DEFAULT_DIAGNOSTIC_LIMIT = 20;
const MAX_DIAGNOSTIC_LIMIT = 50;

export class MemoryLogHistory {
  readonly #db: DatabaseSync;
  readonly #path: string;
  constructor(db: DatabaseSync, path: string) {
    this.#db = db;
    this.#path = path;
  }
  listSessions(
    scopes: readonly string[],
    options?: { limit?: number; sinceTs?: number; query?: string },
  ): SessionSummaryRow[] {
    if (scopes.length === 0) {
      return [];
    }
    const limit = Math.max(1, Math.min(options?.limit ?? 30, 100));
    const placeholders = scopes.map(() => "?").join(", ");
    const params: SQLInputValue[] = [...scopes];
    let where = `s.scope IN (${placeholders}) AND s.archived = 0 AND s.deleted = 0 AND s.event_count > 0`;
    if (options?.sinceTs !== undefined) {
      where += " AND s.updated_at >= ?";
      params.push(options.sinceTs);
    }
    const query = options?.query?.trim() ?? "";
    if (query !== "") {
      const escaped = query.replaceAll(/[%_\\]/gu, String.raw`\$&`);
      const pattern = `%${escaped}%`;
      where += String.raw` AND (s.title LIKE ? ESCAPE '\' OR COALESCE(i.summary, '') LIKE ? ESCAPE '\')`;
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
      .all(...params)
      .map((row) => readSummary(row));

    return rows.map((row) => {
      const projectName =
        row.scope !== "personal" ? row.project_name?.trim() : undefined;
      return {
        id: row.id,
        scope: row.scope,
        projectId: row.project_id,
        ...(projectName !== undefined && projectName !== ""
          ? { projectName }
          : {}),
        conversationId: row.conversation_id,
        taskId: row.task_id,
        title: row.title,
        kind: row.kind,
        startedAt: row.started_at,
        updatedAt: row.updated_at,
        eventCount: row.event_count,
        summary: row.summary,
        keywords:
          row.keywords !== null && row.keywords !== ""
            ? parseJsonStringArray(row.keywords)
            : [],
        toolsUsed:
          row.tools_used !== null && row.tools_used !== ""
            ? parseJsonStringArray(row.tools_used)
            : [],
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
    if (scopes.length === 0) {
      return null;
    }
    const placeholders = scopes.map(() => "?").join(", ");
    const session = optionalRow(
      this.#db
        .prepare(
          `SELECT id, scope, title, event_count
         FROM sessions
         WHERE id = ? AND scope IN (${placeholders}) AND archived = 0 AND deleted = 0`,
        )
        .get(sessionId, ...scopes),
      readSession,
    );
    if (!session) {
      return null;
    }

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
      .all(sessionId, start, end)
      .map((row) => readEvent(row));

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
    if (!Number.isFinite(aroundSeq)) {
      return null;
    }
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
    if (!result) {
      return null;
    }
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
      .all(...uniqueIds, ...scopes)
      .map((row) => readFullEvent(row));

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
      if (hit) {
        ordered.push(hit);
      }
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
    if (scopes.length === 0 || normalized === null || normalized === "") {
      return [];
    }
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
      .replaceAll(/[%_\\]/gu, String.raw`\$&`);
    const suffixPattern = `%/${escapedSuffix}`;
    const params: SQLInputValue[] = [normalized, suffixPattern, ...scopes];
    let sessionFilter = "";
    if (options?.sessionId !== undefined && options?.sessionId !== "") {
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
      .all(...params)
      .map((row) => readFileEvent(row));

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
    if (scopes.length === 0) {
      return [];
    }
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
    if (options?.sessionId !== undefined && options?.sessionId !== "") {
      extra += " AND e.session_id = ?";
      params.push(options.sessionId);
    }
    if (options?.toolName !== undefined && options?.toolName !== "") {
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
      .all(...params)
      .map((row) => readFailure(row));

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
    if (scopes.length === 0) {
      return out;
    }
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
      .all(...scopes, now)
      .map((row) => readScopeNote(row));
    for (const row of noteRows) {
      const entry = out.get(row.scope);
      if (!entry) {
        continue;
      }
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
      .all(...scopes)
      .map((row) => readScopeNote(row));
    for (const row of sessionRows) {
      const entry = out.get(row.scope);
      if (!entry) {
        continue;
      }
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
}
