import {
  sqlText,
  sqlNullableText,
  sqlNumber,
  rowOf,
  optionalRow,
} from "@yuki/host-core/store";
import type { DatabaseSync } from "node:sqlite";
import type { SessionIndexRow } from "./types";

const readSession = rowOf({
  id: sqlText,
  scope: sqlText,
  project_name: sqlNullableText,
  task_id: sqlNullableText,
  title: sqlText,
  archived: sqlNumber,
  deleted: sqlNumber,
});
const readEvent = rowOf({
  seq: sqlNumber,
  ts: sqlNumber,
  role: sqlText,
  kind: sqlText,
  tool_name: sqlNullableText,
  content: sqlText,
});
const readSessionInfo = rowOf({
  keywords: sqlText,
  end_seq: sqlNumber,
  updated_at: sqlNumber,
});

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
    if (!matches) {
      continue;
    }
    for (const raw of matches) {
      const token = raw.replaceAll(/^`|`$/gu, "").trim();
      if (token.length < 2 || stop.has(token.toLowerCase())) {
        continue;
      }
      counts.set(token, (counts.get(token) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 12)
    .map(([token]) => token);
}

/**
 * Deterministically build or refresh L1 directory entry (`session_index`) for one session.
 * Preserves exact `[start_seq, end_seq]` pointers into L2 without requiring any LLM call.
 */
export function rebuildSessionIndex(
  db: DatabaseSync,
  sessionId: string,
): SessionIndexRow | null {
  const session = optionalRow(
    db
      .prepare(
        "SELECT id, scope, project_name, task_id, title, archived, deleted FROM sessions WHERE id = ?",
      )
      .get(sessionId),
    readSession,
  );
  if (!session || session.archived === 1 || session.deleted === 1) {
    return null;
  }

  const events = db
    .prepare(
      `SELECT seq, ts, role, kind, tool_name, content
         FROM events
         WHERE session_id = ?
         ORDER BY seq ASC`,
    )
    .all(sessionId)
    .map((row) => readEvent(row));
  if (events.length === 0) {
    return null;
  }

  const first = events[0];
  const last = events[events.length - 1];
  if (!first || !last) {
    return null;
  }

  const firstUser =
    events.find((e) => e.kind === "user_msg") ??
    events.find((e) => e.role === "user") ??
    first;
  const lastMeaningful =
    [...events]
      .reverse()
      .find((e) => e.kind === "assistant_msg" || e.kind === "user_msg") ?? last;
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
    .replaceAll(/\s+/gu, " ")
    .trim()
    .slice(0, 120);
  const closeSnippet = lastMeaningful.content
    .replaceAll(/\s+/gu, " ")
    .trim()
    .slice(0, 120);
  const summaryParts: string[] = [];
  if (session.title) {
    summaryParts.push(session.title);
  }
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

  db.prepare(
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
  ).run(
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
    session.scope === "personal" ? undefined : session.project_name?.trim();
  return {
    sessionId,
    scope: session.scope,
    ...(projectName !== undefined && projectName !== "" ? { projectName } : {}),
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

/** Replace an L1 session summary with an LLM-refined directory summary while preserving seq bounds. */
export function refineSessionIndex(
  db: DatabaseSync,
  sessionId: string,
  summary: string,
  keywords?: readonly string[],
  expectedEndSeq?: number,
): boolean {
  const existing = optionalRow(
    db
      .prepare(
        "SELECT keywords, end_seq, updated_at FROM session_index WHERE session_id = ?",
      )
      .get(sessionId),
    readSessionInfo,
  );
  if (!existing) {
    return false;
  }
  if (expectedEndSeq !== undefined && existing.end_seq !== expectedEndSeq) {
    return false;
  }
  const clean = summary.trim().slice(0, 600);
  if (!clean) {
    return false;
  }
  const serializedKeywords = keywords
    ? JSON.stringify(keywords.slice(0, 16))
    : existing.keywords;
  const result =
    expectedEndSeq === undefined
      ? db
          .prepare(
            `UPDATE session_index
               SET summary = ?, keywords = ?, source = 'llm', updated_at = ?
               WHERE session_id = ?`,
          )
          .run(clean, serializedKeywords, Date.now(), sessionId)
      : db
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
