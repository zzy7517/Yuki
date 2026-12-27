import {
  type ExtractedTerm,
  estimateTokens,
  hasRecallCue,
  extractPrecheckTerms,
} from "./terms";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";

export const PRECHECK_MAX_TERM_DF = 5;
export const PRECHECK_ULTRA_RARE_MAX_DF = 2;
export const PRECHECK_DEFAULT_EXCLUDE_RECENT = 10;
export const PRECHECK_DEFAULT_MAX_CLUES = 3;
export const PRECHECK_DEFAULT_MAX_TOKENS = 400;
const MAX_SNIPPET_CHARS = 180;
const MIN_SNIPPET_CHARS = 24;

const PRECHECK_HEADER =
  "Historical clues (call memory_read with session_id + around_seq to read full original text if relevant):";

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

export interface PrecheckClue {
  eventId: number;
  sessionId: string;
  scope: string;
  seq: number;
  ts: number;
  role: string;
  kind: string;
  sessionTitle: string;
  snippet: string;
  originalLength: number;
  truncated: boolean;
  matchedTerms: readonly string[];
  focus?: string;
  score: number;
}

export interface PrecheckResult {
  clues: readonly PrecheckClue[];
  text: string;
  estimatedTokens: number;
  recallCueDetected: boolean;
}

const EMPTY_RESULT: PrecheckResult = {
  clues: [],
  text: "",
  estimatedTokens: 0,
  recallCueDetected: false,
};

interface RawCandidateRow {
  id: number;
  session_id: string;
  scope: string;
  seq: number;
  ts: number;
  role: string;
  kind: string;
  content: string;
  has_full_text: number;
  session_title: string;
}

interface TermHit {
  term: ExtractedTerm;
  df: number;
}

function readNumberColumn(row: unknown, key: string): number | undefined {
  if (typeof row !== "object" || row === null || !(key in row)) {
    return undefined;
  }
  const value: unknown = Reflect.get(row, key);
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function parseCandidateRow(row: unknown): RawCandidateRow | null {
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
    session_id: sessionId,
    scope,
    seq,
    ts,
    role,
    kind,
    content,
    has_full_text: hasFullText,
    session_title: sessionTitle,
  };
}

function parseCandidateRows(rows: readonly unknown[]): RawCandidateRow[] {
  const parsed: RawCandidateRow[] = [];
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
): RawCandidateRow[] {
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

/** Count maximum number of non-overlapping query spans among matched rare terms. */
function countIndependentHits(hits: readonly TermHit[]): number {
  if (hits.length <= 1) {
    return hits.length;
  }
  const uniqueByNorm = new Map<string, TermHit>();
  for (const hit of hits) {
    const prev = uniqueByNorm.get(hit.term.normalized);
    if (!prev || hit.df < prev.df) {
      uniqueByNorm.set(hit.term.normalized, hit);
    }
  }
  const sorted = [...uniqueByNorm.values()].toSorted(
    (a, b) => a.term.end - b.term.end || a.term.start - b.term.start,
  );
  let count = 0;
  let lastEnd = -1;
  for (const hit of sorted) {
    if (hit.term.start >= lastEnd) {
      count += 1;
      lastEnd = hit.term.end;
    }
  }
  return count;
}

function formatUtcTimestamp(ts: number): string {
  const date = new Date(Number.isFinite(ts) ? ts : 0);
  const year = String(date.getUTCFullYear()).padStart(4, "0");
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  const hour = String(date.getUTCHours()).padStart(2, "0");
  const minute = String(date.getUTCMinutes()).padStart(2, "0");
  return `${year}-${month}-${day} ${hour}:${minute}Z`;
}

// Keep punctuation literal and allow adjacent CJK prose, but do not match
// "p1.cn2" or "#4500" for a query about "p1.cn" or "#450".
function identifierIndex(lower: string, term: string): number {
  let index = lower.indexOf(term);
  while (index !== -1) {
    if (
      (term.startsWith("#") || !/[a-z0-9_.-]/u.test(lower.charAt(index - 1))) &&
      !/^(?:[a-z0-9_-]|\.[a-z0-9-])/u.test(
        lower.slice(index + term.length, index + term.length + 2),
      )
    ) {
      return index;
    }
    index = lower.indexOf(term, index + 1);
  }
  return -1;
}

function buildSnippet(
  content: string,
  originalLength: number,
  hasFullText: boolean,
  matchedTerms: readonly string[],
  maxChars: number,
  focus?: string,
): { snippet: string; truncated: boolean } {
  const clean = content.replaceAll(/\s+/gu, " ").trim();
  const cappedMax = Math.max(MIN_SNIPPET_CHARS, maxChars);
  if (clean.length <= cappedMax && !hasFullText) {
    return { snippet: clean, truncated: false };
  }
  const lower = clean.toLowerCase();
  let hitIdx =
    focus !== undefined && focus !== "" ? identifierIndex(lower, focus) : -1;
  if (hitIdx === -1) {
    for (const term of matchedTerms) {
      const idx = lower.indexOf(term.toLowerCase());
      if (idx !== -1 && (hitIdx === -1 || idx < hitIdx)) {
        hitIdx = idx;
      }
    }
  }
  const lead = Math.min(
    Math.floor(cappedMax / 3),
    Math.max(0, cappedMax - (focus?.length ?? 0)),
  );
  const start =
    hitIdx === -1
      ? 0
      : Math.max(
          0,
          Math.min(hitIdx - lead, Math.max(0, clean.length - cappedMax)),
        );
  const end = Math.min(clean.length, start + cappedMax);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < clean.length || hasFullText ? "…" : "";
  const snippet = `${prefix}${clean.slice(start, end).trim()}${suffix}`;
  const truncated =
    hasFullText ||
    start > 0 ||
    end < clean.length ||
    originalLength > clean.length;
  return { snippet, truncated };
}

function formatClueLine(
  clue: PrecheckClue,
  snippet: string,
  truncated: boolean,
): string {
  const time = formatUtcTimestamp(clue.ts);
  const tail = truncated ? `（原文 ${clue.originalLength} 字）` : "";
  return `- ${clue.sessionId} (${time}, seq ${clue.seq}): ${snippet}${tail}`;
}

/**
 * Format ranked precheck clues within the strict approximate token budget (`maxTokens`).
 * Appends `（原文 N 字）` whenever a clue snippet is truncated relative to its full text.
 */
export function formatPrecheckClues(
  clues: readonly PrecheckClue[],
  maxTokens = PRECHECK_DEFAULT_MAX_TOKENS,
): { text: string; clues: PrecheckClue[]; estimatedTokens: number } {
  if (clues.length === 0 || maxTokens <= 0) {
    return { text: "", clues: [], estimatedTokens: 0 };
  }
  const headerTokens = estimateTokens(PRECHECK_HEADER);
  if (headerTokens >= maxTokens) {
    return { text: "", clues: [], estimatedTokens: 0 };
  }

  const lines: string[] = [PRECHECK_HEADER];
  const kept: PrecheckClue[] = [];
  let currentText = PRECHECK_HEADER;

  for (const clue of clues) {
    let snippet = clue.snippet;
    let truncated = clue.truncated;
    let line = formatClueLine(clue, snippet, truncated);
    let candidate = `${currentText}\n${line}`;
    let tokens = estimateTokens(candidate);

    if (tokens > maxTokens) {
      // Shrink snippet to fit remaining token budget; if it cannot fit a minimal snippet, stop.
      const baseLine = formatClueLine(clue, "", true);
      const overheadTokens = estimateTokens(`${currentText}\n${baseLine}`);
      const remainingTokens = maxTokens - overheadTokens;
      if (remainingTokens < 16) {
        break;
      }
      let targetChars = Math.min(
        snippet.length,
        Math.max(MIN_SNIPPET_CHARS, Math.floor(remainingTokens * 1.4)),
      );
      let fitted = false;
      while (targetChars >= MIN_SNIPPET_CHARS) {
        if (
          clue.focus !== undefined &&
          clue.focus !== "" &&
          targetChars < clue.focus.length
        ) {
          break;
        }
        const shortened = buildSnippet(
          clue.snippet.replaceAll(/^…|…$/gu, ""),
          clue.originalLength,
          true,
          clue.matchedTerms,
          targetChars,
          clue.focus,
        );
        line = formatClueLine(clue, shortened.snippet, true);
        candidate = `${currentText}\n${line}`;
        tokens = estimateTokens(candidate);
        if (tokens <= maxTokens) {
          snippet = shortened.snippet;
          truncated = true;
          fitted = true;
          break;
        }
        targetChars = Math.floor(targetChars * 0.75);
      }
      if (!fitted) {
        break;
      }
    }

    lines.push(line);
    currentText = candidate;
    kept.push(
      snippet === clue.snippet && truncated === clue.truncated
        ? clue
        : { ...clue, snippet, truncated },
    );
  }

  if (kept.length === 0) {
    return { text: "", clues: [], estimatedTokens: 0 };
  }
  const text = lines.join("\n");
  return {
    text,
    clues: kept,
    estimatedTokens: estimateTokens(text),
  };
}

/**
 * Local 0-token rare-word historical precheck over `memory-log.db` FTS5 indexes.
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
    if (!query || query.length < 2 || query.startsWith("/")) {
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
      { row: RawCandidateRow; hits: TermHit[] }
    >();

    const recordTerm = (term: ExtractedTerm): boolean => {
      const rows = lookupTermRows(
        db,
        term,
        scopes,
        scopePlaceholders,
        exclusion,
        probeLimit,
      );
      if (rows.length === 0) {
        return false;
      }
      // High-frequency filter: discard terms occurring in more than 5 eligible historical events.
      if (rows.length > PRECHECK_MAX_TERM_DF) {
        return true;
      }
      const df = rows.length;
      for (const row of rows) {
        const existing = candidates.get(row.id);
        if (existing) {
          existing.hits.push({ term, df });
        } else {
          candidates.set(row.id, { row, hits: [{ term, df }] });
        }
      }
      return true;
    };

    for (const term of extracted) {
      const matchedAny = recordTerm(term);
      if (!matchedAny && term.subTerms && term.subTerms.length > 0) {
        for (const sub of term.subTerms) {
          recordTerm(sub);
        }
      }
    }

    if (candidates.size === 0) {
      return { ...EMPTY_RESULT, recallCueDetected };
    }

    // A phrase like “以前的 p1.cn” describes a concrete target. Even a recall
    // cue should not surface a row matching only a generic word such as “bot”.
    // Accept explicit task references, dotted names and file paths. Times,
    // version numbers and arbitrary punctuation are not mandatory matches.
    const identifiers = globalLeader
      ? extracted.filter(({ normalized }) =>
          /^(?:#\d+|task-\d+|[a-z0-9_./-]+\.[a-z][a-z0-9]*)$/u.test(normalized),
        )
      : [];
    const qualified: {
      row: RawCandidateRow;
      matchedTerms: string[];
      focus?: string;
      score: number;
    }[] = [];
    for (const { row, hits } of candidates.values()) {
      const hasUltraRareEntity = hits.some(
        (h) => h.term.isEntity && h.df <= PRECHECK_ULTRA_RARE_MAX_DF,
      );
      const independentCount = countIndependentHits(hits);
      const passes =
        hasUltraRareEntity ||
        independentCount >= 2 ||
        (recallCueDetected && independentCount >= 1);
      if (!passes) {
        continue;
      }

      // A frequent identifier cannot retrieve or score a row on its own,
      // but it can still confirm a candidate found by another, rarer term.
      const lower = identifiers.length > 0 ? row.content.toLowerCase() : "";
      const focus = identifiers.find(
        (term) => identifierIndex(lower, term.normalized) !== -1,
      );
      if (identifiers.length > 0 && !focus) {
        continue;
      }
      const matchedTerms = [
        ...new Set(
          hits
            .toSorted(
              (a, b) => a.df - b.df || b.term.term.length - a.term.term.length,
            )
            .map((h) => h.term.term),
        ),
      ];
      let score = independentCount * 10;
      for (const hit of hits) {
        score +=
          (PRECHECK_MAX_TERM_DF + 1 - hit.df) * (hit.term.isEntity ? 4 : 2);
      }
      if (hasUltraRareEntity) {
        score += 12;
      }
      if (row.kind === "user_msg" || row.kind === "assistant_msg") {
        score += 2;
      } else if (row.kind === "task_activity") {
        score += 1;
      }

      qualified.push({
        row,
        matchedTerms,
        score,
        ...(focus ? { focus: focus.normalized } : {}),
      });
    }

    if (qualified.length === 0) {
      return { ...EMPTY_RESULT, recallCueDetected };
    }

    const sortedQualified = qualified.toSorted(
      (a, b) => b.score - a.score || b.row.ts - a.row.ts || b.row.id - a.row.id,
    );
    const blobLenStmt = db.prepare(
      "SELECT char_length FROM event_blobs WHERE event_id = ?",
    );
    const top: PrecheckClue[] = sortedQualified
      .slice(0, maxClues)
      .map(({ row, matchedTerms, score, focus }) => {
        let originalLength = row.content.length;
        if (row.has_full_text === 1) {
          const blobLen = readNumberColumn(
            blobLenStmt.get(row.id),
            "char_length",
          );
          if (blobLen !== undefined) {
            originalLength = blobLen;
          }
        }
        const { snippet, truncated } = buildSnippet(
          row.content,
          originalLength,
          row.has_full_text === 1,
          matchedTerms,
          MAX_SNIPPET_CHARS,
          focus,
        );
        const clue: PrecheckClue = {
          eventId: row.id,
          sessionId: row.session_id,
          scope: row.scope,
          seq: row.seq,
          ts: row.ts,
          role: row.role,
          kind: row.kind,
          sessionTitle: row.session_title,
          snippet,
          originalLength,
          truncated,
          matchedTerms,
          score,
        };
        if (focus !== undefined && focus !== "") {
          clue.focus = focus;
        }
        return clue;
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
