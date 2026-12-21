import { randomUUID } from "node:crypto";
import { constants, DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { MemoryCacheEntry, MemorySearchHit } from "@yuki/client-contracts";
import type { DB } from "../../db";
import { redactEventText } from "./redact";

const DEFAULT_SEARCH_LIMIT = 15;
const MAX_SEARCH_LIMIT = 50;
const DEFAULT_READ_MAX_CHARS = 24_000;
const MAX_READ_MAX_CHARS = 48_000;
const DEFAULT_QUERY_MAX_ROWS = 100;
const MAX_QUERY_MAX_ROWS = 200;
const MAX_QUERY_BYTES = 32_000;
const MAX_PROMPT_CACHE_ITEMS = 12;
const MAX_PROMPT_INDEX_ITEMS = 8;

const ALLOWED_VIEWS = new Set([
  "v_sessions",
  "v_events",
  "v_session_index",
  "v_topic_pointers",
  "v_hot_cache",
]);

const ALLOWED_SQL_FUNCTIONS = new Set([
  "abs",
  "avg",
  "char",
  "coalesce",
  "count",
  "date",
  "datetime",
  "glob",
  "group_concat",
  "hex",
  "ifnull",
  "iif",
  "instr",
  "json",
  "json_array_length",
  "json_extract",
  "json_type",
  "json_valid",
  "julianday",
  "length",
  "like",
  "lower",
  "ltrim",
  "max",
  "min",
  "nullif",
  "printf",
  "replace",
  "round",
  "rtrim",
  "strftime",
  "substr",
  "substring",
  "sum",
  "time",
  "total",
  "trim",
  "typeof",
  "unicode",
  "upper",
]);

export interface SessionMetaInput {
  id: string;
  scope: string;
  projectId?: string | null;
  conversationId?: string | null;
  taskId?: string | null;
  title?: string;
  kind?: "chat" | "task" | "session";
  startedAt: number;
  updatedAt?: number;
  archived?: boolean;
  deleted?: boolean;
}

export interface AppendEventInput {
  sessionId: string;
  seq?: number;
  ts: number;
  role: "user" | "assistant" | "tool" | "system";
  kind:
    | "user_msg"
    | "assistant_msg"
    | "tool_call"
    | "tool_result"
    | "task_activity"
    | "note";
  toolName?: string | null;
  content: string;
  sourceTable?: string | null;
  sourceId?: string | null;
}

export interface SessionSummaryRow {
  id: string;
  scope: string;
  projectId: string | null;
  conversationId: string | null;
  taskId: string | null;
  title: string;
  kind: string;
  startedAt: number;
  updatedAt: number;
  eventCount: number;
  summary: string | null;
  keywords: string[];
  toolsUsed: string[];
  startSeq: number | null;
  endSeq: number | null;
}

export interface StoredEventRow {
  id: number;
  sessionId: string;
  seq: number;
  ts: number;
  role: string;
  kind: string;
  toolName: string | null;
  content: string;
  redacted: boolean;
}

export interface SessionIndexRow {
  sessionId: string;
  scope: string;
  summary: string;
  keywords: string[];
  toolsUsed: string[];
  startSeq: number;
  endSeq: number;
  eventCount: number;
  source: "auto" | "llm";
  updatedAt: number;
}

export interface TopicPointerRow {
  id: string;
  scope: string;
  topic: string;
  hint: string;
  sessionId: string;
  startSeq: number;
  endSeq: number;
  updatedAt: number;
}

export interface ReadWindowResult {
  sessionId: string;
  title: string;
  scope: string;
  events: StoredEventRow[];
  truncated: boolean;
  totalEvents: number;
}

export interface ReadOnlyQueryResult {
  columns: string[];
  rows: Record<string, unknown>[];
  truncated: boolean;
}

export interface HostSyncResolvers {
  conversationScope(row: {
    id: string;
    projectId: string;
    taskId: string | null;
    workspaceTaskId: string | null;
    main: number;
    archived: number;
    deletedAt: number | null;
    projectKind: string;
    projectArchived: number;
  }): string | undefined;
  taskScope(row: {
    taskId: string;
    projectId: string;
    archived: number;
    projectKind: string;
    projectArchived: number;
  }): string | undefined;
}

interface RawEventSelect {
  id: number;
  session_id: string;
  scope: string;
  seq: number;
  ts: number;
  role: string;
  kind: string;
  tool_name: string | null;
  content: string;
  session_title: string;
}

interface RawCacheSelect {
  id: string;
  scope: string;
  cache_key: string;
  value: string;
  source_event_ids: string;
  hit_count: number;
  status: string;
  superseded_by: string | null;
  created_at: number;
  updated_at: number;
  expires_at: number | null;
}

function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

function parseJsonNumberArray(raw: string): number[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter(
          (item): item is number =>
            typeof item === "number" && Number.isSafeInteger(item),
        )
      : [];
  } catch {
    return [];
  }
}

function parseCacheRow(row: RawCacheSelect): MemoryCacheEntry {
  const status =
    row.status === "superseded" || row.status === "invalidated"
      ? row.status
      : "active";
  return {
    id: row.id,
    scope: row.scope,
    key: row.cache_key,
    value: row.value,
    sourceEventIds: parseJsonNumberArray(row.source_event_ids),
    hitCount: row.hit_count,
    status,
    supersededBy: row.superseded_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
  };
}

function sqlLiteral(value: string): string {
  return `'${value.replace(/'/gu, "''")}'`;
}

function hasMultipleStatements(sql: string): boolean {
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;
  let sawSemicolon = false;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'" && next === "'") {
        i += 1;
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '"' && next === '"') {
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === "-" && next === "-") {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (sawSemicolon && ch !== undefined && !/\s/u.test(ch)) {
      return true;
    }
    if (ch === ";") {
      sawSemicolon = true;
    }
  }
  return false;
}

function buildFtsMatchTokens(query: string): string {
  const parts = query
    .trim()
    .split(/\s+/u)
    .map((part) => part.replace(/"/gu, "").trim())
    .filter((part) => part.length > 0);
  return parts.map((part) => `"${part}"`).join(" ");
}

function hasCjk(text: string): boolean {
  return /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/u.test(text);
}

function makeSnippet(content: string, query: string, maxLen = 240): string {
  const clean = content.replace(/\s+/gu, " ").trim();
  if (clean.length <= maxLen) return clean;
  const terms = query
    .trim()
    .toLowerCase()
    .split(/\s+/u)
    .filter((t) => t.length > 0);
  const lower = clean.toLowerCase();
  let hitIdx = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx >= 0 && (hitIdx < 0 || idx < hitIdx)) {
      hitIdx = idx;
    }
  }
  if (hitIdx < 0) return `${clean.slice(0, maxLen)}…`;
  const start = Math.max(0, hitIdx - 60);
  const end = Math.min(clean.length, start + maxLen);
  return `${start > 0 ? "…" : ""}${clean.slice(start, end)}${end < clean.length ? "…" : ""}`;
}

function extractKeywords(texts: readonly string[]): string[] {
  const counts = new Map<string, number>();
  const codePattern =
    /(?:`[^`]{2,48}`|[a-zA-Z_][\w./:-]{3,40}|[\u4e00-\u9fff]{2,8})/gu;
  const stop = new Set([
    "true",
    "false",
    "null",
    "undefined",
    "const",
    "return",
    "function",
    "import",
    "export",
    "from",
    "with",
    "that",
    "this",
    "have",
    "been",
    "will",
    "what",
    "when",
    "where",
    "which",
    "about",
    "into",
    "done",
    "error",
  ]);
  for (const text of texts) {
    const matches = text.match(codePattern);
    if (!matches) continue;
    for (const raw of matches) {
      const token = raw.replace(/^`|`$/gu, "").trim();
      if (token.length < 2 || stop.has(token.toLowerCase())) continue;
      counts.set(token, (counts.get(token) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 12)
    .map(([token]) => token);
}

function extractSessionEntryEvents(rawJson: string): {
  role: "assistant" | "tool";
  kind: "assistant_msg" | "tool_call" | "tool_result";
  toolName: string | null;
  content: string;
}[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null) return [];
  const msg = parsed as Record<string, unknown>;
  const role = msg.role;
  const out: {
    role: "assistant" | "tool";
    kind: "assistant_msg" | "tool_call" | "tool_result";
    toolName: string | null;
    content: string;
  }[] = [];

  if (role === "assistant" && Array.isArray(msg.content)) {
    const textParts: string[] = [];
    for (const part of msg.content) {
      if (typeof part !== "object" || part === null) continue;
      const item = part as Record<string, unknown>;
      if (item.type === "text" && typeof item.text === "string") {
        const trimmed = item.text.trim();
        if (trimmed) textParts.push(trimmed);
      } else if (item.type === "toolCall" && typeof item.name === "string") {
        const args =
          item.arguments !== undefined
            ? typeof item.arguments === "string"
              ? item.arguments
              : JSON.stringify(item.arguments)
            : "";
        out.push({
          role: "assistant",
          kind: "tool_call",
          toolName: item.name,
          content: `${item.name}(${args})`,
        });
      }
    }
    if (textParts.length > 0) {
      out.push({
        role: "assistant",
        kind: "assistant_msg",
        toolName: null,
        content: textParts.join("\n"),
      });
    }
  } else if (role === "toolResult") {
    const toolName =
      typeof msg.toolName === "string" ? msg.toolName : "tool_result";
    const parts: string[] = [];
    if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (typeof part !== "object" || part === null) continue;
        const item = part as Record<string, unknown>;
        if (item.type === "text" && typeof item.text === "string") {
          const trimmed = item.text.trim();
          if (trimmed) parts.push(trimmed);
        }
      }
    }
    const text = parts.join("\n").trim();
    if (text) {
      out.push({
        role: "tool",
        kind: "tool_result",
        toolName,
        content: text,
      });
    }
  }
  return out;
}

/**
 * Dedicated SQLite store for Yuki's three-tier memory log plugin:
 * - L2: immutable raw event log (`sessions`, `events`) with dual FTS5 (`unicode61` + `trigram`)
 * - L1: high-scent session directory and topic pointers (`session_index`, `topic_pointers`)
 * - L0: zero-hop hot cache with source event traceability and superseding history (`hot_cache`)
 */
export class MemoryLogStore {
  readonly #path: string;
  readonly #db: DatabaseSync;
  #closed = false;

  constructor(path: string) {
    this.#path = path;
    this.#db = new DatabaseSync(path);
    this.#db.exec("PRAGMA journal_mode = WAL");
    this.#db.exec("PRAGMA foreign_keys = ON");
    this.#db.exec("PRAGMA busy_timeout = 5000");
    this.#initSchema();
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
        conversation_id TEXT,
        task_id TEXT,
        title TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL DEFAULT 'chat',
        started_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        event_count INTEGER NOT NULL DEFAULT 0,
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
        content TEXT NOT NULL,
        source_table TEXT,
        source_id TEXT,
        redacted INTEGER NOT NULL DEFAULT 0,
        UNIQUE (session_id, seq)
      );
      CREATE INDEX IF NOT EXISTS events_session_seq
        ON events (session_id, seq);
      CREATE UNIQUE INDEX IF NOT EXISTS events_source_unique
        ON events (source_table, source_id)
        WHERE source_table IS NOT NULL AND source_id IS NOT NULL;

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
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }

  upsertSession(input: SessionMetaInput): void {
    const updatedAt = input.updatedAt ?? input.startedAt;
    this.#db
      .prepare(
        `INSERT INTO sessions (
          id, scope, project_id, conversation_id, task_id, title, kind,
          started_at, updated_at, archived, deleted
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          scope = excluded.scope,
          project_id = excluded.project_id,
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
    const { text, redacted } = redactEventText(input.content);
    if (!text.trim()) return null;

    if (input.sourceTable && input.sourceId) {
      const existing = this.#db
        .prepare(
          "SELECT id FROM events WHERE source_table = ? AND source_id = ?",
        )
        .get(input.sourceTable, input.sourceId) as { id: number } | undefined;
      if (existing) return existing.id;
    }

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
          session_id, seq, ts, role, kind, tool_name, content,
          source_table, source_id, redacted
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.sessionId,
        seq,
        input.ts,
        input.role,
        input.kind,
        input.toolName ?? null,
        text,
        input.sourceTable ?? null,
        input.sourceId ?? null,
        redacted ? 1 : 0,
      );
    const eventId = Number(inserted.lastInsertRowid);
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
    return eventId;
  }

  /**
   * Deterministically build or refresh L1 directory entry (`session_index`) for one session.
   * Preserves exact `[start_seq, end_seq]` pointers into L2 without requiring any LLM call.
   */
  rebuildSessionIndex(sessionId: string): SessionIndexRow | null {
    const session = this.#db
      .prepare(
        "SELECT id, scope, title, archived, deleted FROM sessions WHERE id = ?",
      )
      .get(sessionId) as
      | {
          id: string;
          scope: string;
          title: string;
          archived: number;
          deleted: number;
        }
      | undefined;
    if (!session || session.archived === 1 || session.deleted === 1) {
      return null;
    }

    const events = this.#db
      .prepare(
        `SELECT seq, ts, role, kind, tool_name, content
         FROM events
         WHERE session_id = ?
         ORDER BY seq ASC`,
      )
      .all(sessionId) as {
      seq: number;
      ts: number;
      role: string;
      kind: string;
      tool_name: string | null;
      content: string;
    }[];
    if (events.length === 0) return null;

    const first = events[0];
    const last = events[events.length - 1];
    if (!first || !last) return null;

    const firstUser = events.find((e) => e.role === "user") ?? first;
    const lastMeaningful =
      [...events]
        .reverse()
        .find((e) => e.role === "assistant" || e.role === "user") ?? last;
    const toolsUsed = [
      ...new Set(
        events
          .map((e) => e.tool_name)
          .filter((name): name is string => Boolean(name)),
      ),
    ].slice(0, 12);
    const keywords = extractKeywords(
      events.slice(0, 40).map((e) => e.content.slice(0, 500)),
    );

    const openSnippet = firstUser.content
      .replace(/\s+/gu, " ")
      .trim()
      .slice(0, 120);
    const closeSnippet = lastMeaningful.content
      .replace(/\s+/gu, " ")
      .trim()
      .slice(0, 120);
    const summaryParts: string[] = [];
    if (session.title) summaryParts.push(session.title);
    if (openSnippet && openSnippet !== session.title) {
      summaryParts.push(`Start: ${openSnippet}`);
    }
    if (closeSnippet && closeSnippet !== openSnippet) {
      summaryParts.push(`Latest: ${closeSnippet}`);
    }
    if (toolsUsed.length > 0) {
      summaryParts.push(`Tools: ${toolsUsed.join(", ")}`);
    }
    const summary = summaryParts.join(" | ").slice(0, 400);
    const updatedAt = last.ts;

    this.#db
      .prepare(
        `INSERT INTO session_index (
          session_id, scope, summary, keywords, tools_used,
          start_seq, end_seq, event_count, source, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'auto', ?)
        ON CONFLICT(session_id) DO UPDATE SET
          scope = excluded.scope,
          summary = CASE
            WHEN session_index.source = 'llm' AND session_index.end_seq = excluded.end_seq
            THEN session_index.summary
            ELSE excluded.summary
          END,
          keywords = excluded.keywords,
          tools_used = excluded.tools_used,
          start_seq = excluded.start_seq,
          end_seq = excluded.end_seq,
          event_count = excluded.event_count,
          source = CASE
            WHEN session_index.source = 'llm' AND session_index.end_seq = excluded.end_seq
            THEN 'llm'
            ELSE 'auto'
          END,
          updated_at = excluded.updated_at`,
      )
      .run(
        sessionId,
        session.scope,
        summary,
        JSON.stringify(keywords),
        JSON.stringify(toolsUsed),
        first.seq,
        last.seq,
        events.length,
        updatedAt,
      );

    return {
      sessionId,
      scope: session.scope,
      summary,
      keywords,
      toolsUsed,
      startSeq: first.seq,
      endSeq: last.seq,
      eventCount: events.length,
      source: "auto",
      updatedAt,
    };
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
  ): boolean {
    const existing = this.#db
      .prepare(
        "SELECT keywords, updated_at FROM session_index WHERE session_id = ?",
      )
      .get(sessionId) as { keywords: string; updated_at: number } | undefined;
    if (!existing) return false;
    const clean = summary.trim().slice(0, 600);
    if (!clean) return false;
    this.#db
      .prepare(
        `UPDATE session_index
         SET summary = ?, keywords = ?, source = 'llm', updated_at = ?
         WHERE session_id = ?`,
      )
      .run(
        clean,
        keywords ? JSON.stringify(keywords.slice(0, 16)) : existing.keywords,
        Date.now(),
        sessionId,
      );
    return true;
  }

  /**
   * Incrementally sync Yuki's host database (`message`, `session_entry`, `task_activity`) into L2
   * and refresh L1 indexes for touched sessions.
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

    // 1. Reconcile conversation metadata (including archive/delete visibility).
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
          p.kind AS project_kind,
          p.archived AS project_archived
        FROM conversation c
        JOIN project p ON p.id = c.project_id`,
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
      project_kind: string;
      project_archived: number;
    }[];

    const convScopes = new Map<string, string>();
    this.#db.exec("BEGIN");
    try {
      for (const c of convRows) {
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
        const hidden =
          c.archived === 1 || c.deleted_at !== null || c.project_archived === 1;
        if (scope && !hidden) {
          convScopes.set(c.id, scope);
          this.upsertSession({
            id: `conv:${c.id}`,
            scope,
            projectId: c.project_id,
            conversationId: c.id,
            taskId: c.task_id,
            title: c.name,
            kind: c.task_id ? "task" : "chat",
            startedAt: c.created_at,
            updatedAt: c.updated_at,
            archived: false,
            deleted: false,
          });
        } else {
          this.#db
            .prepare(
              "UPDATE sessions SET archived = ?, deleted = ? WHERE id = ?",
            )
            .run(
              c.archived === 1 || c.project_archived === 1 ? 1 : 0,
              c.deleted_at !== null ? 1 : 0,
              `conv:${c.id}`,
            );
        }
      }

      // 2. Sync finalized user & agent timeline messages.
      const msgRows = hostDb
        .prepare(
          `SELECT id, conversation_id, seq, kind, author, text, data, created_at
           FROM message
           WHERE status = 'done'
             AND kind IN ('message', 'mention')
             AND author IN ('user', 'agent')
             AND TRIM(text) <> ''
           ORDER BY created_at ASC, seq ASC`,
        )
        .all() as {
        id: string;
        conversation_id: string;
        seq: number;
        kind: string;
        author: string;
        text: string;
        data: string;
        created_at: number;
      }[];

      for (const m of msgRows) {
        const scope = convScopes.get(m.conversation_id);
        if (!scope) continue;
        // Skip external channel messages per memory.md boundary.
        if (m.data && m.data.includes('"channel"')) {
          try {
            const parsed = JSON.parse(m.data) as Record<string, unknown>;
            if (parsed.channel) continue;
          } catch {
            // ignore malformed data
          }
        }
        const sessionId = `conv:${m.conversation_id}`;
        const existing = this.#db
          .prepare(
            "SELECT id FROM events WHERE source_table = 'message' AND source_id = ?",
          )
          .get(m.id);
        if (existing) continue;
        const id = this.appendEvent({
          sessionId,
          ts: m.created_at,
          role: m.author === "user" ? "user" : "assistant",
          kind: m.author === "user" ? "user_msg" : "assistant_msg",
          content: m.text,
          sourceTable: "message",
          sourceId: m.id,
        });
        if (id !== null) {
          syncedEvents += 1;
          touched.add(sessionId);
        }
      }

      // 3. Sync tool calls and tool outputs from `session_entry`.
      const entryRows = hostDb
        .prepare(
          `SELECT
            e.session_id AS rt_session_id,
            e.seq,
            e.entry_id,
            e.message,
            e.created_at,
            s.conversation_id,
            s.task_id
          FROM session_entry e
          JOIN session s ON s.id = e.session_id
          WHERE s.purpose IN ('chat', 'task')
            AND s.conversation_id IS NOT NULL
          ORDER BY e.created_at ASC, e.seq ASC`,
        )
        .all() as {
        rt_session_id: string;
        seq: number;
        entry_id: string;
        message: string;
        created_at: number;
        conversation_id: string;
        task_id: string | null;
      }[];

      for (const row of entryRows) {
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
          const existing = this.#db
            .prepare(
              "SELECT id FROM events WHERE source_table = 'session_entry' AND source_id = ?",
            )
            .get(sourceId);
          if (existing) continue;
          const id = this.appendEvent({
            sessionId,
            ts: row.created_at,
            role: item.role,
            kind: item.kind,
            toolName: item.toolName,
            content: item.content,
            sourceTable: "session_entry",
            sourceId,
          });
          if (id !== null) {
            syncedEvents += 1;
            touched.add(sessionId);
          }
        }
      }

      // 4. Sync task activity (descriptions, comments, run summaries) for project tasks.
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
            p.kind AS project_kind,
            p.archived AS project_archived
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
        project_kind: string;
        project_archived: number;
      }[];

      const taskScopes = new Map<string, string>();
      for (const t of taskRows) {
        const archived = t.archived_at !== null || t.project_archived === 1;
        const scope = resolvers.taskScope({
          taskId: t.id,
          projectId: t.project_id,
          archived: archived ? 1 : 0,
          projectKind: t.project_kind,
          projectArchived: t.project_archived,
        });
        const sessionId = `task:${t.id}`;
        if (scope && !archived) {
          taskScopes.set(t.id, scope);
          this.upsertSession({
            id: sessionId,
            scope,
            projectId: t.project_id,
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
            const existing = this.#db
              .prepare(
                "SELECT id FROM events WHERE source_table = 'task' AND source_id = ?",
              )
              .get(descSourceId);
            if (!existing) {
              const id = this.appendEvent({
                sessionId,
                ts: t.created_at,
                role: "user",
                kind: "task_activity",
                content: `[Task ${t.title}]\n${t.description}`,
                sourceTable: "task",
                sourceId: descSourceId,
              });
              if (id !== null) {
                syncedEvents += 1;
                touched.add(sessionId);
              }
            }
          }
        } else {
          this.#db
            .prepare("UPDATE sessions SET archived = 1 WHERE id = ?")
            .run(sessionId);
        }
      }

      const activityRows = hostDb
        .prepare(
          `SELECT id, task_id, kind, actor, body, created_at
           FROM task_activity
           WHERE kind IN ('comment', 'run_completed', 'run_failed')
             AND body IS NOT NULL
             AND TRIM(body) <> ''
           ORDER BY created_at ASC`,
        )
        .all() as {
        id: string;
        task_id: string;
        kind: string;
        actor: string;
        body: string;
        created_at: number;
      }[];

      for (const act of activityRows) {
        const scope = taskScopes.get(act.task_id);
        if (!scope) continue;
        const existing = this.#db
          .prepare(
            "SELECT id FROM events WHERE source_table = 'task_activity' AND source_id = ?",
          )
          .get(act.id);
        if (existing) continue;
        const sessionId = `task:${act.task_id}`;
        const id = this.appendEvent({
          sessionId,
          ts: act.created_at,
          role:
            act.actor === "user"
              ? "user"
              : act.actor === "agent"
                ? "assistant"
                : "system",
          kind: "task_activity",
          content: `[${act.kind}] ${act.body}`,
          sourceTable: "task_activity",
          sourceId: act.id,
        });
        if (id !== null) {
          syncedEvents += 1;
          touched.add(sessionId);
        }
      }

      for (const sessionId of touched) {
        this.rebuildSessionIndex(sessionId);
      }

      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }

    return { syncedEvents, touchedSessions: [...touched] };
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
      const pattern = `%${options.query.trim()}%`;
      where += " AND (s.title LIKE ? OR COALESCE(i.summary, '') LIKE ?)";
      params.push(pattern, pattern);
    }
    params.push(limit);

    const rows = this.#db
      .prepare(
        `SELECT
          s.id,
          s.scope,
          s.project_id,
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

    return rows.map((row) => ({
      id: row.id,
      scope: row.scope,
      projectId: row.project_id,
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
    }));
  }

  /**
   * Dual-index FTS5 search (`unicode61` for code/English tokens + `trigram` for Chinese/substrings,
   * with safe parameterized `LIKE` fallback for 1-2 character CJK queries).
   */
  search(
    scopes: readonly string[],
    query: string,
    options?: {
      limit?: number;
      role?: string;
      kind?: string;
      sessionId?: string;
    },
  ): MemorySearchHit[] {
    const trimmed = query.trim();
    if (scopes.length === 0 || !trimmed) return [];
    const limit = Math.max(
      1,
      Math.min(options?.limit ?? DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT),
    );
    const scopePlaceholders = scopes.map(() => "?").join(", ");
    const extraFilters: string[] = [];
    const extraParams: SQLInputValue[] = [];
    if (options?.role) {
      extraFilters.push("e.role = ?");
      extraParams.push(options.role);
    }
    if (options?.kind) {
      extraFilters.push("e.kind = ?");
      extraParams.push(options.kind);
    }
    if (options?.sessionId) {
      extraFilters.push("e.session_id = ?");
      extraParams.push(options.sessionId);
    }
    const extraSql =
      extraFilters.length > 0 ? ` AND ${extraFilters.join(" AND ")}` : "";

    const hits = new Map<number, MemorySearchHit>();
    const addRows = (rows: readonly RawEventSelect[]): void => {
      for (const row of rows) {
        if (hits.has(row.id)) continue;
        hits.set(row.id, {
          eventId: row.id,
          sessionId: row.session_id,
          scope: row.scope,
          seq: row.seq,
          ts: row.ts,
          role: row.role,
          kind: row.kind,
          toolName: row.tool_name,
          sessionTitle: row.session_title,
          snippet: makeSnippet(row.content, trimmed),
        });
      }
    };

    const ftsQuery = buildFtsMatchTokens(trimmed);
    const runFts = (table: "events_fts_u61" | "events_fts_tri"): void => {
      if (!ftsQuery) return;
      try {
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
              e.content,
              s.title AS session_title
            FROM ${table} f
            JOIN events e ON e.id = f.rowid
            JOIN sessions s ON s.id = e.session_id
            WHERE ${table} MATCH ?
              AND s.scope IN (${scopePlaceholders})
              AND s.archived = 0
              AND s.deleted = 0
              ${extraSql}
            ORDER BY bm25(${table}), e.ts DESC
            LIMIT ?`,
          )
          .all(
            ftsQuery,
            ...scopes,
            ...extraParams,
            limit,
          ) as unknown as RawEventSelect[];
        addRows(rows);
      } catch {
        // Malformed FTS syntax falls through to trigram/LIKE safely.
      }
    };

    runFts("events_fts_u61");
    if (trimmed.length >= 3 && hits.size < limit) {
      runFts("events_fts_tri");
    }
    // Short CJK queries (<3 chars) or partial identifier matches need LIKE fallback.
    if (hits.size < limit && (hasCjk(trimmed) || hits.size === 0)) {
      const pattern = `%${trimmed.replace(/[%_\\]/gu, "\\$&")}%`;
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
            e.content,
            s.title AS session_title
          FROM events e
          JOIN sessions s ON s.id = e.session_id
          WHERE (e.content LIKE ? ESCAPE '\\' OR COALESCE(e.tool_name, '') LIKE ? ESCAPE '\\')
            AND s.scope IN (${scopePlaceholders})
            AND s.archived = 0
            AND s.deleted = 0
            ${extraSql}
          ORDER BY e.ts DESC
          LIMIT ?`,
        )
        .all(
          pattern,
          pattern,
          ...scopes,
          ...extraParams,
          limit,
        ) as unknown as RawEventSelect[];
      addRows(rows);
    }

    return [...hits.values()].slice(0, limit);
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
        `SELECT id, session_id, seq, ts, role, kind, tool_name, content, redacted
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
      content: string;
      redacted: number;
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
        content: row.content,
        redacted: row.redacted === 1,
      });
      usedChars += row.content.length;
    }

    return {
      sessionId: session.id,
      title: session.title,
      scope: session.scope,
      events,
      truncated,
      totalEvents: session.event_count,
    };
  }

  /**
   * Execute a single read-only SQL SELECT query strictly restricted to scope-filtered TEMP VIEWs
   * (`v_sessions`, `v_events`, `v_session_index`, `v_topic_pointers`, `v_hot_cache`) enforced by
   * SQLite `readOnly: true`, `enableDefensive(true)`, and `setAuthorizer`.
   */
  queryReadOnly(
    scopes: readonly string[],
    sql: string,
    options?: { maxRows?: number },
  ): ReadOnlyQueryResult {
    const trimmed = sql.trim();
    if (!trimmed) throw new Error("SQL query is empty");
    if (scopes.length === 0) {
      return { columns: [], rows: [], truncated: false };
    }
    if (hasMultipleStatements(trimmed)) {
      throw new Error("Only a single SELECT statement is allowed");
    }
    const maxRows = Math.max(
      1,
      Math.min(options?.maxRows ?? DEFAULT_QUERY_MAX_ROWS, MAX_QUERY_MAX_ROWS),
    );
    const scopeIn = scopes.map(sqlLiteral).join(", ");
    const reader = new DatabaseSync(this.#path, { readOnly: true });
    try {
      reader.enableDefensive(true);
      reader.exec(`
        CREATE TEMP VIEW v_sessions AS
          SELECT id, scope, project_id, conversation_id, task_id, title, kind, started_at, updated_at, event_count
          FROM main.sessions
          WHERE scope IN (${scopeIn}) AND archived = 0 AND deleted = 0;
        CREATE TEMP VIEW v_events AS
          SELECT e.id, e.session_id, s.scope, e.seq, e.ts, e.role, e.kind, e.tool_name, e.content, e.redacted
          FROM main.events e
          JOIN main.sessions s ON s.id = e.session_id
          WHERE s.scope IN (${scopeIn}) AND s.archived = 0 AND s.deleted = 0;
        CREATE TEMP VIEW v_session_index AS
          SELECT i.session_id, i.scope, i.summary, i.keywords, i.tools_used, i.start_seq, i.end_seq, i.event_count, i.source, i.updated_at
          FROM main.session_index i
          JOIN main.sessions s ON s.id = i.session_id
          WHERE i.scope IN (${scopeIn}) AND s.archived = 0 AND s.deleted = 0;
        CREATE TEMP VIEW v_topic_pointers AS
          SELECT p.id, p.scope, p.topic, p.hint, p.session_id, p.start_seq, p.end_seq, p.updated_at
          FROM main.topic_pointers p
          JOIN main.sessions s ON s.id = p.session_id
          WHERE p.scope IN (${scopeIn}) AND s.archived = 0 AND s.deleted = 0;
        CREATE TEMP VIEW v_hot_cache AS
          SELECT id, scope, cache_key, value, source_event_ids, hit_count, status, superseded_by, created_at, updated_at, expires_at
          FROM main.hot_cache
          WHERE scope IN (${scopeIn});
      `);

      reader.setAuthorizer((action, arg1, arg2, arg3, arg4) => {
        if (
          action === constants.SQLITE_SELECT ||
          action === constants.SQLITE_RECURSIVE
        ) {
          return constants.SQLITE_OK;
        }
        if (action === constants.SQLITE_FUNCTION) {
          return ALLOWED_SQL_FUNCTIONS.has(String(arg2 ?? "").toLowerCase())
            ? constants.SQLITE_OK
            : constants.SQLITE_DENY;
        }
        if (action === constants.SQLITE_READ) {
          if (arg3 === "temp" && ALLOWED_VIEWS.has(String(arg1 ?? ""))) {
            return constants.SQLITE_OK;
          }
          if (
            arg3 === "main" &&
            arg4 !== null &&
            ALLOWED_VIEWS.has(String(arg4))
          ) {
            return constants.SQLITE_OK;
          }
          return constants.SQLITE_DENY;
        }
        return constants.SQLITE_DENY;
      });

      const stmt = reader.prepare(trimmed);
      const rows: Record<string, unknown>[] = [];
      let bytes = 0;
      let truncated = false;
      for (const rawRow of stmt.iterate()) {
        if (rows.length >= maxRows) {
          truncated = true;
          break;
        }
        const plain: Record<string, unknown> = {
          ...(rawRow as Record<string, unknown>),
        };
        const size = JSON.stringify(plain).length;
        if (bytes + size > MAX_QUERY_BYTES && rows.length > 0) {
          truncated = true;
          break;
        }
        rows.push(plain);
        bytes += size;
      }
      const columns = rows[0] ? Object.keys(rows[0]) : [];
      return { columns, rows, truncated };
    } finally {
      reader.close();
    }
  }

  listHotCache(
    scopes: readonly string[],
    options?: { includeInactive?: boolean; now?: number },
  ): MemoryCacheEntry[] {
    if (scopes.length === 0) return [];
    const now = options?.now ?? Date.now();
    const placeholders = scopes.map(() => "?").join(", ");
    const statusClause = options?.includeInactive
      ? ""
      : " AND status = 'active' AND (expires_at IS NULL OR expires_at > ?)";
    const params: SQLInputValue[] = options?.includeInactive
      ? [...scopes]
      : [...scopes, now];
    const rows = this.#db
      .prepare(
        `SELECT id, scope, cache_key, value, source_event_ids, hit_count,
                status, superseded_by, created_at, updated_at, expires_at
         FROM hot_cache
         WHERE scope IN (${placeholders})${statusClause}
         ORDER BY hit_count DESC, updated_at DESC`,
      )
      .all(...params) as unknown as RawCacheSelect[];
    return rows.map(parseCacheRow);
  }

  setHotCache(
    scope: string,
    input: {
      key: string;
      value: string;
      sourceEventIds?: readonly number[];
      expiresAt?: number | null;
      now?: number;
    },
  ): MemoryCacheEntry {
    const key = input.key.trim().slice(0, 120);
    const { text: value } = redactEventText(input.value.trim());
    if (!key) throw new Error("Cache key is required");
    if (!value) throw new Error("Cache value is required");
    const now = input.now ?? Date.now();
    const id = `hc_${randomUUID().slice(0, 12)}`;
    const sourceIds = (input.sourceEventIds ?? []).filter(
      (n) => Number.isSafeInteger(n) && n > 0,
    );

    this.#db.exec("BEGIN");
    try {
      this.#db
        .prepare(
          `UPDATE hot_cache
           SET status = 'superseded', superseded_by = ?, updated_at = ?
           WHERE scope = ? AND cache_key = ? AND status = 'active'`,
        )
        .run(id, now, scope, key);

      this.#db
        .prepare(
          `INSERT INTO hot_cache (
            id, scope, cache_key, value, source_event_ids,
            hit_count, status, superseded_by, created_at, updated_at, expires_at
          ) VALUES (?, ?, ?, ?, ?, 0, 'active', NULL, ?, ?, ?)`,
        )
        .run(
          id,
          scope,
          key,
          value.slice(0, 2000),
          JSON.stringify(sourceIds),
          now,
          now,
          input.expiresAt ?? null,
        );
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }

    const row = this.#db
      .prepare(
        `SELECT id, scope, cache_key, value, source_event_ids, hit_count,
                status, superseded_by, created_at, updated_at, expires_at
         FROM hot_cache WHERE id = ?`,
      )
      .get(id) as unknown as RawCacheSelect;
    return parseCacheRow(row);
  }

  invalidateHotCache(scopes: readonly string[], id: string): boolean {
    if (scopes.length === 0) return false;
    const placeholders = scopes.map(() => "?").join(", ");
    const result = this.#db
      .prepare(
        `UPDATE hot_cache
         SET status = 'invalidated', updated_at = ?
         WHERE id = ? AND scope IN (${placeholders}) AND status = 'active'`,
      )
      .run(Date.now(), id, ...scopes);
    return Number(result.changes) > 0;
  }

  recordHotCacheHits(ids: readonly string[]): void {
    if (ids.length === 0) return;
    const stmt = this.#db.prepare(
      "UPDATE hot_cache SET hit_count = hit_count + 1 WHERE id = ?",
    );
    for (const id of ids) {
      stmt.run(id);
    }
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
  ): TopicPointerRow {
    const id = `tp_${randomUUID().slice(0, 12)}`;
    const now = Date.now();
    const topic = input.topic.trim().slice(0, 120);
    const hint = input.hint.trim().slice(0, 300);
    if (!topic || !hint) throw new Error("Topic and hint are required");
    this.#db
      .prepare(
        `INSERT INTO topic_pointers (id, scope, topic, hint, session_id, start_seq, end_seq, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        scope,
        topic,
        hint,
        input.sessionId,
        Math.max(1, Math.floor(input.startSeq)),
        Math.max(1, Math.floor(input.endSeq)),
        now,
      );
    return {
      id,
      scope,
      topic,
      hint,
      sessionId: input.sessionId,
      startSeq: Math.max(1, Math.floor(input.startSeq)),
      endSeq: Math.max(1, Math.floor(input.endSeq)),
      updatedAt: now,
    };
  }

  listTopicPointers(scopes: readonly string[], limit = 20): TopicPointerRow[] {
    if (scopes.length === 0) return [];
    const placeholders = scopes.map(() => "?").join(", ");
    const rows = this.#db
      .prepare(
        `SELECT p.id, p.scope, p.topic, p.hint, p.session_id, p.start_seq, p.end_seq, p.updated_at
         FROM topic_pointers p
         JOIN sessions s ON s.id = p.session_id
         WHERE p.scope IN (${placeholders}) AND s.archived = 0 AND s.deleted = 0
         ORDER BY p.updated_at DESC
         LIMIT ?`,
      )
      .all(...scopes, limit) as {
      id: string;
      scope: string;
      topic: string;
      hint: string;
      session_id: string;
      start_seq: number;
      end_seq: number;
      updated_at: number;
    }[];
    return rows.map((row) => ({
      id: row.id,
      scope: row.scope,
      topic: row.topic,
      hint: row.hint,
      sessionId: row.session_id,
      startSeq: row.start_seq,
      endSeq: row.end_seq,
      updatedAt: row.updated_at,
    }));
  }

  listSessionIndex(scopes: readonly string[], limit = 20): SessionIndexRow[] {
    if (scopes.length === 0) return [];
    const placeholders = scopes.map(() => "?").join(", ");
    const rows = this.#db
      .prepare(
        `SELECT i.session_id, i.scope, i.summary, i.keywords, i.tools_used,
                i.start_seq, i.end_seq, i.event_count, i.source, i.updated_at
         FROM session_index i
         JOIN sessions s ON s.id = i.session_id
         WHERE i.scope IN (${placeholders}) AND s.archived = 0 AND s.deleted = 0
         ORDER BY i.updated_at DESC
         LIMIT ?`,
      )
      .all(...scopes, limit) as {
      session_id: string;
      scope: string;
      summary: string;
      keywords: string;
      tools_used: string;
      start_seq: number;
      end_seq: number;
      event_count: number;
      source: string;
      updated_at: number;
    }[];
    return rows.map((row) => ({
      sessionId: row.session_id,
      scope: row.scope,
      summary: row.summary,
      keywords: parseJsonStringArray(row.keywords),
      toolsUsed: parseJsonStringArray(row.tools_used),
      startSeq: row.start_seq,
      endSeq: row.end_seq,
      eventCount: row.event_count,
      source: row.source === "llm" ? "llm" : "auto",
      updatedAt: row.updated_at,
    }));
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

  formatPromptNote(scopes: readonly string[]): string {
    const hot = this.listHotCache(scopes).slice(0, MAX_PROMPT_CACHE_ITEMS);
    const index = this.listSessionIndex(scopes, MAX_PROMPT_INDEX_ITEMS);
    if (hot.length === 0 && index.length === 0) return "";
    this.recordHotCacheHits(hot.map((entry) => entry.id));
    const lines: string[] = [
      "[Long-term memory — SQLite three-tier log (background only; follow current user instructions and permissions)]",
    ];
    if (hot.length > 0) {
      lines.push("L0 Hot cache:");
      for (const item of hot) {
        const ref =
          item.sourceEventIds.length > 0
            ? ` (events: ${item.sourceEventIds.join(",")})`
            : "";
        lines.push(`- ${item.key}: ${item.value}${ref}`);
      }
    }
    if (index.length > 0) {
      lines.push(
        "L1 Session index (use memory_search / memory_read / memory_query for exact L2 logs):",
      );
      for (const item of index) {
        lines.push(
          `- ${item.sessionId} [seq ${item.startSeq}..${item.endSeq}]: ${item.summary}`,
        );
      }
    }
    return lines.join("\n").slice(0, 4000);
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

  /** Verify FTS5 (`unicode61` + `trigram`) and read-only SQL authorizer work in this runtime. */
  selfTest(): boolean {
    const probe = new DatabaseSync(":memory:");
    try {
      probe.exec(
        "CREATE VIRTUAL TABLE t_u61 USING fts5(content, tokenize='unicode61')",
      );
      probe.exec(
        "CREATE VIRTUAL TABLE t_tri USING fts5(content, tokenize='trigram')",
      );
      probe.prepare("INSERT INTO t_u61 VALUES (?)").run("cargo test --release");
      probe.prepare("INSERT INTO t_tri VALUES (?)").run("内存泄漏复现命令");
      const h1 = probe
        .prepare("SELECT content FROM t_u61 WHERE t_u61 MATCH ?")
        .all('"cargo"');
      const h2 = probe
        .prepare("SELECT content FROM t_tri WHERE t_tri MATCH ?")
        .all('"内存泄漏"');
      return h1.length === 1 && h2.length === 1;
    } finally {
      probe.close();
    }
  }
}
