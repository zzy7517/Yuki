import { randomUUID } from "node:crypto";
import { constants, DatabaseSync, type SQLInputValue } from "node:sqlite";
import { deflateSync, inflateSync } from "node:zlib";
import type {
  MemoryCacheEntry,
  MemoryEventEvidence,
  MemorySearchHit,
} from "@yuki/client-contracts";
import type { DB } from "../../db";
import {
  runPrecheck,
  type PrecheckOptions,
  type PrecheckResult,
} from "./precheck";
import { redactEventText } from "./redact";

const DEFAULT_SEARCH_LIMIT = 15;
const MAX_SEARCH_LIMIT = 50;
const DEFAULT_READ_MAX_CHARS = 24_000;
const MAX_READ_MAX_CHARS = 48_000;
const DEFAULT_AROUND_WINDOW = 3;
const MAX_AROUND_WINDOW = 50;
const DEFAULT_DIAGNOSTIC_LIMIT = 20;
const MAX_DIAGNOSTIC_LIMIT = 50;
const DEFAULT_QUERY_MAX_ROWS = 100;
const MAX_QUERY_MAX_ROWS = 200;
const MAX_QUERY_BYTES = 32_000;
const MAX_PROMPT_CACHE_ITEMS = 12;
const MAX_PROMPT_INDEX_ITEMS = 8;
const MAX_PROMPT_NOTE_CHARS = 4000;
const MAX_OR_QUERY_TERMS = 12;
const MAX_FILE_PATH_CHARS = 1024;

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

const META_MSG_ROWID = "sync_cursor:message_rowid";
const META_MSG_PENDING_ROWIDS = "sync_cursor:message_pending_rowids";
const REPAIR_PAGE_ROWS = 256;
const META_L1_NATURAL_MIGRATION = "migration:l1_natural_msg_v1";
const MAX_PENDING_MSG_ROWIDS = 500;
const INFLIGHT_MESSAGE_STATUSES = new Set([
  "queued",
  "working",
  "waiting_for_input",
  "stopping",
]);

export interface SessionMetaInput {
  id: string;
  scope: string;
  projectId?: string | null;
  projectName?: string | null;
  conversationId?: string | null;
  taskId?: string | null;
  title?: string;
  kind?: "chat" | "task" | "session";
  startedAt: number;
  updatedAt?: number;
  archived?: boolean;
  deleted?: boolean;
}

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
  filePath?: string | null;
  isError?: boolean;
  content: string;
  sourceTable?: string | null;
  sourceId?: string | null;
  sourceRevision?: number;
}

export interface SessionSummaryRow {
  id: string;
  scope: string;
  projectId: string | null;
  projectName?: string;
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
  filePath: string | null;
  isError: boolean;
  content: string;
  redacted: boolean;
  hasFullText: boolean;
}

export interface SessionIndexRow {
  sessionId: string;
  scope: string;
  projectName?: string;
  taskId?: string | null;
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
  projectName?: string;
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
  hasMore: boolean;
  nextFromSeq: number | null;
  anchorSeq?: number;
}

export interface ScopeStatsRow {
  notesCount: number;
  sessionsCount: number;
  updatedAt: number | null;
}

export type EventFullSliceResult = MemoryEventEvidence;

export interface FileHistoryHit {
  eventId: number;
  sessionId: string;
  scope: string;
  seq: number;
  ts: number;
  role: string;
  kind: string;
  toolName: string | null;
  filePath: string;
  isError: boolean;
  sessionTitle: string;
  snippet: string;
}

export interface FailureHit {
  eventId: number;
  sessionId: string;
  scope: string;
  seq: number;
  ts: number;
  role: string;
  kind: string;
  toolName: string | null;
  filePath: string | null;
  sessionTitle: string;
  snippet: string;
}

export interface ReadOnlyQueryResult {
  columns: string[];
  rows: Record<string, unknown>[];
  truncated: boolean;
}

export interface PromptNoteOptions {
  excludeSessionId?: string | null;
  /** Whether to include L0 hot cache + L1 session index (default true). */
  includeDirectory?: boolean;
  /** Optional 0-token rare-word precheck configuration for the current user turn. */
  precheck?: {
    query: string;
    currentSessionId?: string | null;
    excludeMessageId?: string | null;
    excludeRecent?: number;
    maxClues?: number;
    maxTokens?: number;
  };
}

export interface HostSyncResolvers {
  conversationScope(row: {
    id: string;
    scope?: string | null;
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
  project_name: string | null;
  seq: number;
  ts: number;
  role: string;
  kind: string;
  tool_name: string | null;
  content: string;
  session_title: string;
}

interface RawRankedEventSelect extends RawEventSelect {
  rank_bm25: number;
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

function isBlankOrCommentTail(tail: string): boolean {
  let i = 0;
  while (i < tail.length) {
    const ch = tail[i];
    if (
      ch === " " ||
      ch === "\t" ||
      ch === "\n" ||
      ch === "\r" ||
      ch === "\f" ||
      ch === "\v"
    ) {
      i += 1;
      continue;
    }
    if (ch === "-" && tail[i + 1] === "-") {
      const end = tail.indexOf("\n", i + 2);
      i = end === -1 ? tail.length : end + 1;
      continue;
    }
    if (ch === "/" && tail[i + 1] === "*") {
      const end = tail.indexOf("*/", i + 2);
      if (end === -1) return false;
      i = end + 2;
      continue;
    }
    return false;
  }
  return true;
}

function buildFtsMatchTokens(query: string): string {
  const parts = query
    .trim()
    .split(/\s+/u)
    .map((part) => part.replace(/"/gu, "").trim())
    .filter((part) => part.length > 0);
  return parts.map((part) => `"${part}"`).join(" ");
}

const SEARCH_OR_EN_STOPWORDS = new Set(
  "a an and are as at be been being but by can could did do does for from had has have help how if in into is it its may might not of on or our please should that the their them then there these they this those to was we were what when where which who whom why will with would you your".split(
    " ",
  ),
);

const SEARCH_OR_ZH_STOPWORDS = new Set(
  "的 了 吗 呢 啊 吧 呀 在 是 有 和 与 跟 或 把 被 给 让 从 到 对 向 于 我 你 他 她 它 我们 你们 他们 这个 那个 这些 那些 什么 怎么 怎么样 如何 为什么 哪里 哪儿 哪个 哪些 帮我 帮忙 请问 一下 看一下 查一下 找一下 看下 查下 找下 可以 能否 是不是 有没有".split(
    " ",
  ),
);

const SEARCH_OR_CJK_PARTICLE_SPLIT =
  /(?:帮我查一下|帮我看一下|帮我找一下|查一下|看一下|找一下|帮我|请问|为什么|怎么样|怎么|如何|什么|哪个|哪些|哪里|的|了|吗|呢|啊|吧|和|与|或|在|是|把|被)/gu;
const TRIM_TERM_PUNCT =
  /^[()[\]{}<>'`“”‘’?!？！.。:：]+|[()[\]{}<>'`“”‘’?!？！.。:：]+$/gu;

function formatIsoDate(ts: number): string {
  return new Date(Number.isFinite(ts) && ts >= 0 ? ts : 0)
    .toISOString()
    .slice(0, 10);
}

function extractSearchOrTerms(query: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of query
    .replace(/"/gu, "")
    .trim()
    .split(/[\s,，、;；|]+/u)) {
    const chunks = hasCjk(raw)
      ? (raw.match(
          /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+|[^\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+/gu,
        ) ?? [raw])
      : [raw];
    for (const chunk of chunks) {
      const cleaned = chunk.replace(TRIM_TERM_PUNCT, "").trim();
      const parts = hasCjk(cleaned)
        ? cleaned.split(SEARCH_OR_CJK_PARTICLE_SPLIT)
        : [cleaned];
      for (const part of parts) {
        const term = part.trim();
        if (!term || !/[\p{L}\p{N}]/u.test(term)) continue;
        const lower = term.toLowerCase();
        if (
          hasCjk(term)
            ? [...term].length < 2 || SEARCH_OR_ZH_STOPWORDS.has(term)
            : term.length < 2 || SEARCH_OR_EN_STOPWORDS.has(lower)
        ) {
          continue;
        }
        if (!seen.has(lower)) {
          seen.add(lower);
          out.push(term);
          if (out.length >= MAX_OR_QUERY_TERMS) return out;
        }
      }
    }
  }
  return out;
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
    .split(/[\s,，、;；|]+/u)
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

const TOOL_FILE_PATH_KEYS = [
  "file_path",
  "filePath",
  "path",
  "target_file",
  "targetFile",
  "filename",
  "file",
  "notebook_path",
] as const;

const PATCH_FILE_PATTERN = /^\*{3}\s+(?:Update|Add|Delete)\s+File:\s*(.+)$/mu;

const TOOL_ERROR_TEXT_PATTERN =
  /^(?:Error:|Command failed\b|Exit code [1-9]\d*\b|Process exited with code [1-9]\d*\b)|\b(?:Command|Process) exited with (?:exit )?code[:\s]+[1-9]\d*\b/iu;

function normalizeFilePath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let value = raw.trim();
  if (!value || value.length > MAX_FILE_PATH_CHARS || /[\r\n\0]/u.test(value)) {
    return null;
  }
  value = value.replace(/\\/gu, "/").replace(/\/{2,}/gu, "/");
  while (value.startsWith("./") && value.length > 2) {
    value = value.slice(2);
  }
  if (value.length > 1 && value.endsWith("/")) {
    value = value.slice(0, -1);
  }
  return value || null;
}

function extractToolFilePath(args: unknown): string | null {
  let obj: Record<string, unknown> | null = null;
  if (typeof args === "string") {
    try {
      const parsed: unknown = JSON.parse(args);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        !Array.isArray(parsed)
      ) {
        obj = parsed as Record<string, unknown>;
      }
    } catch {
      const patchMatch = PATCH_FILE_PATTERN.exec(args);
      if (patchMatch?.[1]) {
        return normalizeFilePath(patchMatch[1]);
      }
      return null;
    }
  } else if (
    typeof args === "object" &&
    args !== null &&
    !Array.isArray(args)
  ) {
    obj = args as Record<string, unknown>;
  }
  if (!obj) return null;
  for (const key of TOOL_FILE_PATH_KEYS) {
    const normalized = normalizeFilePath(obj[key]);
    if (normalized) return normalized;
  }
  for (const patchKey of ["patch", "input"] as const) {
    const patchText = obj[patchKey];
    if (typeof patchText === "string") {
      const patchMatch = PATCH_FILE_PATTERN.exec(patchText);
      if (patchMatch?.[1]) {
        return normalizeFilePath(patchMatch[1]);
      }
    }
  }
  return null;
}

function detectToolResultError(
  msg: Record<string, unknown>,
  text: string,
): boolean {
  if (msg.isError === true || msg.is_error === true || msg.error === true) {
    return true;
  }
  if (msg.isError === false || msg.is_error === false || msg.error === false) {
    return false;
  }
  return TOOL_ERROR_TEXT_PATTERN.test(text.trimStart());
}

function extractSessionEntryEvents(rawJson: string): {
  role: "assistant" | "tool";
  kind: "assistant_msg" | "tool_call" | "tool_result";
  toolName: string | null;
  filePath: string | null;
  isError: boolean;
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
    filePath: string | null;
    isError: boolean;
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
          filePath: extractToolFilePath(item.arguments),
          isError: false,
          content: `${item.name}(${args})`,
        });
      }
    }
    if (textParts.length > 0) {
      out.push({
        role: "assistant",
        kind: "assistant_msg",
        toolName: null,
        filePath: null,
        isError: false,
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
        filePath: null,
        isError: detectToolResultError(msg, text),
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
  #savepointSeq = 0;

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
        this.#setMeta(META_L1_NATURAL_MIGRATION, "1");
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
    const session = this.#db
      .prepare(
        "SELECT id, scope, project_name, task_id, title, archived, deleted FROM sessions WHERE id = ?",
      )
      .get(sessionId) as
      | {
          id: string;
          scope: string;
          project_name: string | null;
          task_id: string | null;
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

    const firstUser =
      events.find((e) => e.kind === "user_msg") ??
      events.find((e) => e.role === "user") ??
      first;
    const lastMeaningful =
      [...events]
        .reverse()
        .find((e) => e.kind === "assistant_msg" || e.kind === "user_msg") ??
      last;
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

    const projectName =
      session.scope !== "personal" && session.project_name?.trim()
        ? session.project_name.trim()
        : undefined;
    return {
      sessionId,
      scope: session.scope,
      ...(projectName ? { projectName } : {}),
      taskId: session.task_id,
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
    expectedEndSeq?: number,
  ): boolean {
    const existing = this.#db
      .prepare(
        "SELECT keywords, end_seq, updated_at FROM session_index WHERE session_id = ?",
      )
      .get(sessionId) as
      | { keywords: string; end_seq: number; updated_at: number }
      | undefined;
    if (!existing) return false;
    if (expectedEndSeq !== undefined && existing.end_seq !== expectedEndSeq) {
      return false;
    }
    const clean = summary.trim().slice(0, 600);
    if (!clean) return false;
    const serializedKeywords = keywords
      ? JSON.stringify(keywords.slice(0, 16))
      : existing.keywords;
    const result =
      expectedEndSeq === undefined
        ? this.#db
            .prepare(
              `UPDATE session_index
               SET summary = ?, keywords = ?, source = 'llm', updated_at = ?
               WHERE session_id = ?`,
            )
            .run(clean, serializedKeywords, Date.now(), sessionId)
        : this.#db
            .prepare(
              `UPDATE session_index
               SET summary = ?, keywords = ?, source = 'llm', updated_at = ?
               WHERE session_id = ? AND end_seq = ?`,
            )
            .run(
              clean,
              serializedKeywords,
              Date.now(),
              sessionId,
              expectedEndSeq,
            );
    return Number(result.changes) > 0;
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

  #setMeta(key: string, value: string): void {
    this.#db
      .prepare(
        `INSERT INTO meta (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value
         WHERE meta.value <> excluded.value`,
      )
      .run(key, value);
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
    this.#setMeta(throughKey, String(through));
    this.#setMeta(nextKey, String(next));
    this.#setMeta(key, String(last));
    this.#setMeta(tokenKey, String(tail?.token ?? ""));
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
    this.upsertSession(input);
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

  #enrichHotCache(
    entries: readonly MemoryCacheEntry[],
    scopes: readonly string[],
  ): MemoryCacheEntry[] {
    if (entries.length === 0) return [];
    const projectNames = new Map<string, string>();
    const nonPersonal = scopes.filter((s) => s !== "personal");
    if (nonPersonal.length > 0) {
      const placeholders = nonPersonal.map(() => "?").join(", ");
      const rows = this.#db
        .prepare(
          `SELECT scope, project_name
           FROM sessions
           WHERE scope IN (${placeholders})
             AND archived = 0
             AND deleted = 0
             AND project_name IS NOT NULL
             AND project_name <> ''
           ORDER BY updated_at DESC`,
        )
        .all(...nonPersonal) as { scope: string; project_name: string }[];
      for (const row of rows) {
        if (!projectNames.has(row.scope) && row.project_name.trim()) {
          projectNames.set(row.scope, row.project_name.trim());
        }
      }
    }
    const uniqueEventIds = [
      ...new Set(
        entries.flatMap((entry) =>
          entry.sourceEventIds.filter(
            (id) => Number.isSafeInteger(id) && id >= 1,
          ),
        ),
      ),
    ];
    const eventTsById = new Map<number, number>();
    if (uniqueEventIds.length > 0 && scopes.length > 0) {
      const idPlaceholders = uniqueEventIds.map(() => "?").join(", ");
      const scopePlaceholders = scopes.map(() => "?").join(", ");
      const rows = this.#db
        .prepare(
          `SELECT e.id, e.ts
           FROM events e
           JOIN sessions s ON s.id = e.session_id
           WHERE e.id IN (${idPlaceholders})
             AND s.scope IN (${scopePlaceholders})
             AND s.archived = 0
             AND s.deleted = 0`,
        )
        .all(...uniqueEventIds, ...scopes) as { id: number; ts: number }[];
      for (const row of rows) {
        eventTsById.set(row.id, row.ts);
      }
    }

    return entries.map((entry) => {
      const projectName =
        entry.scope !== "personal" ? projectNames.get(entry.scope) : undefined;
      const timestamps = entry.sourceEventIds
        .map((id) => eventTsById.get(id))
        .filter((ts): ts is number => ts !== undefined)
        .sort((a, b) => a - b);
      const uniqueDates = [...new Set(timestamps.map(formatIsoDate))];
      const sourceDate =
        uniqueDates.length === 1
          ? uniqueDates[0]
          : uniqueDates.length > 1
            ? `${uniqueDates[0]}..${uniqueDates[uniqueDates.length - 1]}`
            : undefined;
      if (!projectName && !sourceDate) {
        return entry;
      }
      return {
        ...entry,
        ...(projectName ? { projectName } : {}),
        ...(sourceDate ? { sourceDate } : {}),
      };
    });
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

    // 1. Reconcile conversation metadata (including project names and archive/delete/revoked visibility).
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

    const convScopes = new Map<string, string>();
    const backfillConvIds = new Set<string>();
    const replayMessages = new Set<string>();
    const hostConvSessionIds = new Set<string>();

    this.#db.exec("BEGIN");
    try {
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

      // 2. Incrementally fetch messages & session_entry rows, then merge-sort per session by timestamp.
      interface PendingSessionEvent {
        ts: number;
        orderGroup: number;
        subOrder: number;
        subIndex: number;
        input: AppendEventInput;
      }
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
        this.#setMeta(META_MSG_ROWID, String(nextMsgCursor));
        this.#setMeta(META_MSG_PENDING_ROWIDS, "[]");
      } else {
        this.#setMeta(META_MSG_ROWID, String(nextMsgCursor));
        this.#setMeta(
          META_MSG_PENDING_ROWIDS,
          JSON.stringify(nextPendingRowids),
        );
      }

      // 3. Incrementally fetch tool calls and tool outputs from `session_entry`.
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

      // Merge-sort per-session messages and tool entries by timestamp before assigning seq.
      for (const [sessionId, events] of pendingBySession) {
        events.sort(
          (a, b) =>
            a.ts - b.ts ||
            a.orderGroup - b.orderGroup ||
            a.subOrder - b.subOrder ||
            a.subIndex - b.subIndex,
        );
        for (const ev of events) {
          const id = this.appendEvent(ev.input);
          if (id !== null) {
            syncedEvents += 1;
            touched.add(sessionId);
          }
        }
      }

      // 4. Sync task metadata & incremental task_activity for project tasks.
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
          isError: act.kind === "run_failed",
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
        const projectName =
          row.scope !== "personal" ? row.project_name?.trim() : undefined;
        hits.set(row.id, {
          eventId: row.id,
          sessionId: row.session_id,
          scope: row.scope,
          ...(projectName ? { projectName } : {}),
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

    const eventCols = `e.id, e.session_id, s.scope, s.project_name, e.seq, e.ts,
      e.role, e.kind, e.tool_name, e.content, s.title AS session_title`;
    const baseWhere = `s.scope IN (${scopePlaceholders}) AND s.archived = 0 AND s.deleted = 0${extraSql}`;

    const queryFts = (
      table: "events_fts_u61" | "events_fts_tri",
      matchExpr: string,
      rowLimit: number,
    ): RawRankedEventSelect[] => {
      if (!matchExpr) return [];
      try {
        return this.#db
          .prepare(
            `SELECT ${eventCols}, bm25(${table}) AS rank_bm25
             FROM ${table} f
             JOIN events e ON e.id = f.rowid
             JOIN sessions s ON s.id = e.session_id
             WHERE ${table} MATCH ? AND ${baseWhere}
             ORDER BY rank_bm25 ASC, e.ts DESC
             LIMIT ?`,
          )
          .all(
            matchExpr,
            ...scopes,
            ...extraParams,
            rowLimit,
          ) as unknown as RawRankedEventSelect[];
      } catch {
        return [];
      }
    };

    const queryLike = (
      terms: readonly string[],
      rowLimit: number,
    ): RawEventSelect[] => {
      if (terms.length === 0) return [];
      const clauses = terms
        .map(
          () =>
            "(e.content LIKE ? ESCAPE '\\' OR COALESCE(e.tool_name, '') LIKE ? ESCAPE '\\')",
        )
        .join(" OR ");
      const likeParams = terms.flatMap((term) => {
        const pat = `%${term.replace(/[%_\\]/gu, "\\$&")}%`;
        return [pat, pat];
      });
      return this.#db
        .prepare(
          `SELECT ${eventCols}
           FROM events e
           JOIN sessions s ON s.id = e.session_id
           WHERE (${clauses}) AND ${baseWhere}
           ORDER BY e.ts DESC
           LIMIT ?`,
        )
        .all(
          ...likeParams,
          ...scopes,
          ...extraParams,
          rowLimit,
        ) as unknown as RawEventSelect[];
    };

    const ftsQuery = buildFtsMatchTokens(trimmed);
    addRows(queryFts("events_fts_u61", ftsQuery, limit));
    if (trimmed.length >= 3 && hits.size < limit) {
      addRows(queryFts("events_fts_tri", ftsQuery, limit));
    }

    // Multi-word FTS5 OR fallback when strict AND returns fewer than `limit` hits:
    // filter stopwords, run OR across u61 + trigram (+ bounded 2-char CJK LIKE), and re-rank.
    const orTerms = hits.size < limit ? extractSearchOrTerms(trimmed) : [];
    if (orTerms.length >= 2) {
      const candidateLimit = Math.min(Math.max(limit * 4, 40), 200);
      const orCandidates = new Map<
        number,
        { row: RawEventSelect; bestBm25: number }
      >();
      const collect = (
        rows: readonly (RawEventSelect & { rank_bm25?: number })[],
      ): void => {
        for (const row of rows) {
          if (hits.has(row.id)) continue;
          const bm25Value =
            typeof row.rank_bm25 === "number" && Number.isFinite(row.rank_bm25)
              ? row.rank_bm25
              : 0;
          const prev = orCandidates.get(row.id);
          if (!prev) {
            orCandidates.set(row.id, { row, bestBm25: bm25Value });
          } else if (bm25Value < prev.bestBm25) {
            prev.bestBm25 = bm25Value;
          }
        }
      };

      collect(
        queryFts(
          "events_fts_u61",
          orTerms.map((t) => `"${t}"`).join(" OR "),
          candidateLimit,
        ),
      );
      const triTerms = orTerms.filter((t) => [...t].length >= 3);
      if (triTerms.length > 0) {
        collect(
          queryFts(
            "events_fts_tri",
            triTerms.map((t) => `"${t}"`).join(" OR "),
            candidateLimit,
          ),
        );
      }
      collect(
        queryLike(
          orTerms.filter((t) => hasCjk(t) && [...t].length === 2).slice(0, 4),
          candidateLimit,
        ),
      );

      if (orCandidates.size > 0) {
        const lowerTerms = orTerms.map((t) => t.toLowerCase());
        let maxTs = 0;
        for (const { row } of orCandidates.values()) {
          if (row.ts > maxTs) maxTs = row.ts;
        }
        const scored: { row: RawEventSelect; score: number }[] = [];
        for (const { row, bestBm25 } of orCandidates.values()) {
          const haystack =
            `${row.content}\n${row.tool_name ?? ""}`.toLowerCase();
          let matched = 0;
          for (const term of lowerTerms) {
            if (haystack.includes(term)) matched += 1;
          }
          const rawBm25 = Math.max(0, -bestBm25);
          const bm25Norm = rawBm25 / (rawBm25 + 5);
          const ageDays = Math.max(0, (maxTs - row.ts) / 86_400_000);
          const freshnessNorm = 1 / (1 + ageDays / 30);
          scored.push({
            row,
            score:
              Math.max(1, matched) * 100 + bm25Norm * 30 + freshnessNorm * 15,
          });
        }
        scored.sort(
          (a, b) =>
            b.score - a.score || b.row.ts - a.row.ts || b.row.id - a.row.id,
        );
        addRows(
          scored
            .slice(0, Math.max(0, limit - hits.size))
            .map((item) => item.row),
        );
      }
    }

    // Short CJK queries (<3 chars) or partial identifier matches need LIKE fallback.
    if (hits.size < limit && (hasCjk(trimmed) || hits.size === 0)) {
      addRows(queryLike([trimmed], limit));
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

  /**
   * Execute a single read-only SQL SELECT query strictly restricted to scope-filtered TEMP VIEWs
   * (`v_sessions`, `v_events`, `v_session_index`, `v_topic_pointers`, `v_hot_cache`) enforced by
   * SQLite `readOnly: true`, `enableDefensive(true)`, `setAuthorizer`, and `StatementSync.sourceSQL`.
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
    const maxRows = Math.max(
      1,
      Math.min(options?.maxRows ?? DEFAULT_QUERY_MAX_ROWS, MAX_QUERY_MAX_ROWS),
    );
    const scopeIn = scopes.map(sqlLiteral).join(", ");
    const reader = new DatabaseSync(this.#path, { readOnly: true });
    try {
      reader.exec("PRAGMA busy_timeout = 2000");
      reader.enableDefensive(true);
      reader.exec(`
        CREATE TEMP VIEW v_sessions AS
          SELECT id, scope, project_id, project_name, conversation_id, task_id, title, kind, started_at, updated_at, event_count
          FROM main.sessions
          WHERE scope IN (${scopeIn}) AND archived = 0 AND deleted = 0;
        CREATE TEMP VIEW v_events AS
          SELECT e.id, e.session_id, s.scope, e.seq, e.ts, e.role, e.kind, e.tool_name, e.file_path, e.is_error, e.content, e.redacted, e.has_full_text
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
        if (action === constants.SQLITE_SELECT) {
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
      if (
        typeof stmt.sourceSQL !== "string" ||
        !isBlankOrCommentTail(trimmed.slice(stmt.sourceSQL.length))
      ) {
        throw new Error("Only a single SELECT statement is allowed");
      }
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
    return this.#enrichHotCache(rows.map(parseCacheRow), scopes);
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
    const parsed = parseCacheRow(row);
    return this.#enrichHotCache([parsed], [scope])[0] ?? parsed;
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

  restoreHotCache(
    scopes: readonly string[],
    id: string,
    options?: { now?: number },
  ): MemoryCacheEntry | null {
    const cleanId = id.trim();
    if (scopes.length === 0 || !cleanId) return null;
    const now = options?.now ?? Date.now();
    const placeholders = scopes.map(() => "?").join(", ");

    this.#db.exec("BEGIN");
    try {
      const target = this.#db
        .prepare(
          `SELECT id, scope, cache_key, value, source_event_ids, hit_count,
                  status, superseded_by, created_at, updated_at, expires_at
           FROM hot_cache
           WHERE id = ? AND scope IN (${placeholders})`,
        )
        .get(cleanId, ...scopes) as unknown as RawCacheSelect | undefined;

      if (
        !target ||
        (target.status !== "invalidated" && target.status !== "superseded")
      ) {
        this.#db.exec("ROLLBACK");
        return null;
      }

      this.#db
        .prepare(
          `UPDATE hot_cache
           SET status = 'superseded', superseded_by = ?, updated_at = ?
           WHERE scope = ? AND cache_key = ? AND status = 'active' AND id != ?`,
        )
        .run(target.id, now, target.scope, target.cache_key, target.id);

      this.#db
        .prepare(
          `UPDATE hot_cache
           SET status = 'active',
               superseded_by = NULL,
               expires_at = CASE
                 WHEN expires_at IS NOT NULL AND expires_at <= ? THEN NULL
                 ELSE expires_at
               END,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(now, now, target.id);

      this.#db.exec("COMMIT");
      const updated = this.#db
        .prepare(
          `SELECT id, scope, cache_key, value, source_event_ids, hit_count,
                  status, superseded_by, created_at, updated_at, expires_at
           FROM hot_cache WHERE id = ?`,
        )
        .get(target.id) as unknown as RawCacheSelect;
      return this.#enrichHotCache([parseCacheRow(updated)], scopes)[0] ?? null;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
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
