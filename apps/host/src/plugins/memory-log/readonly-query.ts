import { constants, DatabaseSync } from "node:sqlite";
import type { ReadOnlyQueryResult } from "./types";

const DEFAULT_QUERY_MAX_ROWS = 100;
const MAX_QUERY_MAX_ROWS = 200;
const MAX_QUERY_BYTES = 32_000;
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

function sqlLiteral(value: string): string {
  return `'${value.replace(/'/gu, "''")}'`;
}

export function isBlankOrCommentTail(tail: string): boolean {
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

/**
 * Execute a single read-only SQL SELECT query strictly restricted to scope-filtered TEMP VIEWs
 * (`v_sessions`, `v_events`, `v_session_index`, `v_topic_pointers`, `v_hot_cache`) enforced by
 * SQLite `readOnly: true`, `enableDefensive(true)`, `setAuthorizer`, and `StatementSync.sourceSQL`.
 */
export function queryReadOnly(
  path: string,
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
  const reader = new DatabaseSync(path, { readOnly: true });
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
