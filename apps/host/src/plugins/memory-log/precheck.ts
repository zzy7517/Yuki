import {
  type ExtractedTerm,
  hasRecallCue,
  extractPrecheckTerms,
} from "./terms";
import {
  type PrecheckCandidateEvent,
  type PrecheckResult,
  type PrecheckTermHit,
  PRECHECK_DEFAULT_EXCLUDE_RECENT,
  PRECHECK_DEFAULT_MAX_CLUES,
  PRECHECK_DEFAULT_MAX_TOKENS,
  PRECHECK_MAX_TERM_DF,
  formatPrecheckClues,
  materializePrecheckClue,
  rankPrecheckCandidates,
} from "./precheck-rules";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";

export interface PrecheckOptions {
  /** Authorized scopes already resolved and enforced by the host. */
  scopes: readonly string[];
  /** Current user turn text. */
  query: string;
  /** Current active conversation session ID (`conv:<id>`), if any. */
  currentSessionId?: string | null;
  /** Current trigger host message ID (`events.source_id` for `source_table = 'message'`). */
  excludeMessageId?: string | null;
  /** Number of most recent events in `currentSessionId` to exclude (default 10). */
  excludeRecent?: number;
  /** Maximum number of clues to emit (default 3). */
  maxClues?: number;
  /** Approximate token budget for the formatted output (default 400). */
  maxTokens?: number;
}

const EMPTY_RESULT: PrecheckResult = {
  clues: [],
  text: "",
  estimatedTokens: 0,
  recallCueDetected: false,
};

function readNumberColumn(row: unknown, key: string): number | undefined {
  if (typeof row !== "object" || row === null || !(key in row)) {
    return undefined;
  }
  const value: unknown = Reflect.get(row, key);
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function parseCandidateRow(row: unknown): PrecheckCandidateEvent | null {
  if (typeof row !== "object" || row === null) {
    return null;
  }
  const id: unknown = Reflect.get(row, "id");
  const sessionId: unknown = Reflect.get(row, "session_id");
  const scope: unknown = Reflect.get(row, "scope");
  const seq: unknown = Reflect.get(row, "seq");
  const ts: unknown = Reflect.get(row, "ts");
  const role: unknown = Reflect.get(row, "role");
  const kind: unknown = Reflect.get(row, "kind");
  const content: unknown = Reflect.get(row, "content");
  const hasFullText: unknown = Reflect.get(row, "has_full_text");
  const sessionTitle: unknown = Reflect.get(row, "session_title");
  if (
    typeof id !== "number" ||
    typeof sessionId !== "string" ||
    typeof scope !== "string" ||
    typeof seq !== "number" ||
    typeof ts !== "number" ||
    typeof role !== "string" ||
    typeof kind !== "string" ||
    typeof content !== "string" ||
    typeof hasFullText !== "number" ||
    typeof sessionTitle !== "string"
  ) {
    return null;
  }
  return {
    id,
    sessionId,
    scope,
    seq,
    ts,
    role,
    kind,
    content,
    hasFullText: hasFullText === 1,
    sessionTitle,
  };
}

function parseCandidateRows(
  rows: readonly unknown[],
): PrecheckCandidateEvent[] {
  const parsed: PrecheckCandidateEvent[] = [];
  for (const row of rows) {
    const item = parseCandidateRow(row);
    if (item !== null) {
      parsed.push(item);
    }
  }
  return parsed;
}

function buildFtsLiteral(term: string): string {
  return `"${term.replaceAll('"', '""')}"`;
}

function resolveSessionExclusion(
  db: DatabaseSync,
  currentSessionId: string | null,
  excludeMessageId: string | null,
  excludeRecent: number,
): { sql: string; params: SQLInputValue[] } {
  const clauses: string[] = [];
  const params: SQLInputValue[] = [];

  if (excludeMessageId !== null) {
    // Null-safe inequality so events with NULL source_table/source_id are preserved.
    clauses.push("(e.source_table IS NOT 'message' OR e.source_id IS NOT ?)");
    params.push(excludeMessageId);
  }

  if (currentSessionId !== null && excludeRecent > 0) {
    const offset = excludeRecent - 1;
    const triggerClause =
      excludeMessageId !== null
        ? " AND (source_table IS NOT 'message' OR source_id IS NOT ?)"
        : "";
    const baseParams: SQLInputValue[] =
      excludeMessageId !== null
        ? [currentSessionId, excludeMessageId]
        : [currentSessionId];

    // Prefer counting recent chat messages (`user_msg`/`assistant_msg`) so tool bursts
    // within recent turns never push the previous turn's messages outside the exclusion window.
    const hasChatMessages =
      db
        .prepare(
          `SELECT 1 AS ok
           FROM events
           WHERE session_id = ?
             AND kind IN ('user_msg', 'assistant_msg')${triggerClause}
           LIMIT 1`,
        )
        .get(...baseParams) !== undefined;

    const kindClause = hasChatMessages
      ? " AND kind IN ('user_msg', 'assistant_msg')"
      : "";

    const cutoffRow: unknown = db
      .prepare(
        `SELECT seq
         FROM events
         WHERE session_id = ?${kindClause}${triggerClause}
         ORDER BY seq DESC
         LIMIT 1 OFFSET ?`,
      )
      .get(...baseParams, offset);
    const cutoffSeq = readNumberColumn(cutoffRow, "seq");

    if (cutoffSeq === undefined) {
      clauses.push("e.session_id != ?");
      params.push(currentSessionId);
    } else {
      clauses.push("NOT (e.session_id = ? AND e.seq >= ?)");
      params.push(currentSessionId, cutoffSeq);
    }
  }

  return {
    sql: clauses.length > 0 ? ` AND ${clauses.join(" AND ")}` : "",
    params,
  };
}

function lookupTermRows(
  db: DatabaseSync,
  term: ExtractedTerm,
  scopes: readonly string[],
  scopePlaceholders: string,
  exclusion: ReturnType<typeof resolveSessionExclusion>,
  limit: number,
): PrecheckCandidateEvent[] {
  // Intentionally omit ORDER BY so SQLite short-circuits immediately at LIMIT (df > 5);
  // terms passing the df <= 5 gate return all matching rows and are ranked in memory.
  if (term.mode === "like") {
    const pattern = `%${term.term.replaceAll(/[%_\\]/gu, String.raw`\$&`)}%`;
    const rows = db
      .prepare(
        `SELECT
          e.id,
          e.session_id,
          s.scope,
          e.seq,
          e.ts,
          e.role,
          e.kind,
          e.content,
          e.has_full_text,
          s.title AS session_title
        FROM events e
        JOIN sessions s ON s.id = e.session_id
        WHERE e.content LIKE ? ESCAPE '\\'
          AND s.scope IN (${scopePlaceholders})
          AND s.archived = 0
          AND s.deleted = 0
          ${exclusion.sql}
        LIMIT ?`,
      )
      .all(pattern, ...scopes, ...exclusion.params, limit);
    return parseCandidateRows(rows);
  }

  const table = term.mode === "tri" ? "events_fts_tri" : "events_fts_u61";
  const matchExpr = buildFtsLiteral(term.term);
  try {
    const rows = db
      .prepare(
        `SELECT
          e.id,
          e.session_id,
          s.scope,
          e.seq,
          e.ts,
          e.role,
          e.kind,
          e.content,
          e.has_full_text,
          s.title AS session_title
        FROM ${table} f
        JOIN events e ON e.id = f.rowid
        JOIN sessions s ON s.id = e.session_id
        WHERE ${table} MATCH ?
          AND s.scope IN (${scopePlaceholders})
          AND s.archived = 0
          AND s.deleted = 0
          ${exclusion.sql}
        LIMIT ?`,
      )
      .all(matchExpr, ...scopes, ...exclusion.params, limit);
    return parseCandidateRows(rows);
  } catch {
    return [];
  }
}

/**
 * Local 0-token rare-word historical precheck over `memory-log.db` FTS5 indexes.
 * SQLite enforces authorized scopes, archive/delete visibility, and session exclusion;
 * pure ranking, independent-hit deduplication, and token-budget formatting live in `precheck-rules.ts`.
 * Silently returns an empty result on any error or when no candidate passes the high-confidence gate.
 */
export function runPrecheck(
  db: DatabaseSync,
  options: PrecheckOptions,
): PrecheckResult {
  try {
    const scopes = options.scopes;
    if (scopes.length === 0) {
      return EMPTY_RESULT;
    }
    const query = options.query.trim();
    if (query === "" || query.length < 2 || query.startsWith("/")) {
      return EMPTY_RESULT;
    }

    const recallCueDetected = hasRecallCue(query);
    // Only the global Leader searches personal and project history together.
    const globalLeader = scopes.includes("personal");
    const extracted = extractPrecheckTerms(query, globalLeader);
    if (extracted.length === 0) {
      return { ...EMPTY_RESULT, recallCueDetected };
    }

    const maxClues = Math.max(
      1,
      Math.min(Math.floor(options.maxClues ?? PRECHECK_DEFAULT_MAX_CLUES), 10),
    );
    const maxTokens = Math.max(
      1,
      Math.floor(options.maxTokens ?? PRECHECK_DEFAULT_MAX_TOKENS),
    );
    const rawExcludeRecent =
      options.excludeRecent ?? PRECHECK_DEFAULT_EXCLUDE_RECENT;
    const excludeRecent = Number.isFinite(rawExcludeRecent)
      ? Math.max(0, Math.floor(rawExcludeRecent))
      : PRECHECK_DEFAULT_EXCLUDE_RECENT;
    const trimmedSessionId = options.currentSessionId?.trim() ?? "";
    const currentSessionId = trimmedSessionId !== "" ? trimmedSessionId : null;
    const trimmedMessageId = options.excludeMessageId?.trim() ?? "";
    const excludeMessageId = trimmedMessageId !== "" ? trimmedMessageId : null;

    const scopePlaceholders = scopes.map(() => "?").join(", ");
    const exclusion = resolveSessionExclusion(
      db,
      currentSessionId,
      excludeMessageId,
      excludeRecent,
    );
    const probeLimit = PRECHECK_MAX_TERM_DF + 1;

    const candidates = new Map<
      number,
      { event: PrecheckCandidateEvent; hits: PrecheckTermHit[] }
    >();

    const recordTerm = (term: ExtractedTerm): boolean => {
      const events = lookupTermRows(
        db,
        term,
        scopes,
        scopePlaceholders,
        exclusion,
        probeLimit,
      );
      if (events.length === 0) {
        return false;
      }
      // High-frequency filter: discard terms occurring in more than 5 eligible historical events.
      if (events.length > PRECHECK_MAX_TERM_DF) {
        return true;
      }
      const df = events.length;
      for (const event of events) {
        const existing = candidates.get(event.id);
        if (existing !== undefined) {
          existing.hits.push({ term, df });
        } else {
          candidates.set(event.id, { event, hits: [{ term, df }] });
        }
      }
      return true;
    };

    for (const term of extracted) {
      const matchedAny = recordTerm(term);
      if (
        !matchedAny &&
        term.subTerms !== undefined &&
        term.subTerms.length > 0
      ) {
        for (const sub of term.subTerms) {
          recordTerm(sub);
        }
      }
    }

    if (candidates.size === 0) {
      return { ...EMPTY_RESULT, recallCueDetected };
    }

    const topRanked = rankPrecheckCandidates([...candidates.values()], {
      extracted,
      globalLeader,
      recallCueDetected,
      maxClues,
    });
    if (topRanked.length === 0) {
      return { ...EMPTY_RESULT, recallCueDetected };
    }

    const blobLenStmt = db.prepare(
      "SELECT char_length FROM event_blobs WHERE event_id = ?",
    );
    const top = topRanked.map((ranked) => {
      let originalLength = ranked.event.content.length;
      if (ranked.event.hasFullText) {
        const blobLen = readNumberColumn(
          blobLenStmt.get(ranked.event.id),
          "char_length",
        );
        if (blobLen !== undefined) {
          originalLength = blobLen;
        }
      }
      return materializePrecheckClue(ranked, originalLength);
    });

    const formatted = formatPrecheckClues(top, maxTokens);
    return {
      clues: formatted.clues,
      text: formatted.text,
      estimatedTokens: formatted.estimatedTokens,
      recallCueDetected,
    };
  } catch {
    return EMPTY_RESULT;
  }
}
