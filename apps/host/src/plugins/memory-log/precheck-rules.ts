import { type ExtractedTerm, estimateTokens } from "./terms";

export const PRECHECK_MAX_TERM_DF = 5;
export const PRECHECK_ULTRA_RARE_MAX_DF = 2;
export const PRECHECK_DEFAULT_EXCLUDE_RECENT = 10;
export const PRECHECK_DEFAULT_MAX_CLUES = 3;
export const PRECHECK_DEFAULT_MAX_TOKENS = 400;
export const PRECHECK_MAX_SNIPPET_CHARS = 180;
export const PRECHECK_MIN_SNIPPET_CHARS = 24;

const PRECHECK_HEADER =
  "Historical clues (call memory_read with session_id + around_seq to read full original text if relevant):";

const MANDATORY_IDENTIFIER_PATTERN =
  /^(?:#\d+|task-\d+|[a-z0-9_./-]+\.[a-z][a-z0-9]*)$/u;

export interface PrecheckCandidateEvent {
  id: number;
  sessionId: string;
  scope: string;
  seq: number;
  ts: number;
  role: string;
  kind: string;
  content: string;
  hasFullText: boolean;
  sessionTitle: string;
}

export interface PrecheckTermHit {
  term: ExtractedTerm;
  df: number;
}

export interface PrecheckCandidateInput {
  event: PrecheckCandidateEvent;
  hits: readonly PrecheckTermHit[];
}

export interface RankPrecheckOptions {
  extracted: readonly ExtractedTerm[];
  globalLeader: boolean;
  recallCueDetected: boolean;
  maxClues: number;
}

export interface RankedPrecheckCandidate {
  event: PrecheckCandidateEvent;
  matchedTerms: readonly string[];
  score: number;
  focus?: string;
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

/**
 * Count the maximum number of non-overlapping UTF-16 query spans among matched rare terms.
 * Deduplicates by `term.normalized` (keeping the lowest `df`) and runs greedy earliest-end
 * interval scheduling on half-open `[start, end)` spans so overlapping CJK sub-terms never
 * double-count toward the multi-term confidence gate.
 */
export function countIndependentHits(hits: readonly PrecheckTermHit[]): number {
  if (hits.length <= 1) {
    return hits.length;
  }
  const uniqueByNorm = new Map<string, PrecheckTermHit>();
  for (const hit of hits) {
    const prev = uniqueByNorm.get(hit.term.normalized);
    if (prev === undefined || hit.df < prev.df) {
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

/**
 * Extract concrete target identifiers (issue `#N`, `TASK-N`, dotted domains, file paths)
 * that Global Leader candidates must explicitly contain even when a recall cue is present.
 */
export function extractMandatoryIdentifiers(
  extracted: readonly ExtractedTerm[],
  globalLeader: boolean,
): ExtractedTerm[] {
  if (!globalLeader) {
    return [];
  }
  return extracted.filter(({ normalized }) =>
    MANDATORY_IDENTIFIER_PATTERN.test(normalized),
  );
}

/**
 * Find a boundary-safe occurrence of `lowerTerm` inside `lowerContent`.
 * Keeps punctuation literal and allows adjacent CJK prose, while rejecting
 * false-positive extensions such as `p1.cn2`, `old-p1.cn`, `p1.cn.example.org`, or `#4500`.
 */
export function identifierIndex(
  lowerContent: string,
  lowerTerm: string,
): number {
  let index = lowerContent.indexOf(lowerTerm);
  while (index !== -1) {
    if (
      (lowerTerm.startsWith("#") ||
        !/[a-z0-9_.-]/u.test(lowerContent.charAt(index - 1))) &&
      !/^(?:[a-z0-9_-]|\.[a-z0-9-])/u.test(
        lowerContent.slice(
          index + lowerTerm.length,
          index + lowerTerm.length + 2,
        ),
      )
    ) {
      return index;
    }
    index = lowerContent.indexOf(lowerTerm, index + 1);
  }
  return -1;
}

/**
 * Qualify, score, deterministically rank, and cap candidate events returned by FTS5/LIKE lookups.
 * Pure decision layer with zero SQLite or Host I/O dependencies.
 */
export function rankPrecheckCandidates(
  candidates: readonly PrecheckCandidateInput[],
  options: RankPrecheckOptions,
): RankedPrecheckCandidate[] {
  if (candidates.length === 0) {
    return [];
  }
  const identifiers = extractMandatoryIdentifiers(
    options.extracted,
    options.globalLeader,
  );
  const qualified: RankedPrecheckCandidate[] = [];

  for (const { event, hits } of candidates) {
    const hasUltraRareEntity = hits.some(
      (h) => h.term.isEntity && h.df <= PRECHECK_ULTRA_RARE_MAX_DF,
    );
    const independentCount = countIndependentHits(hits);
    const passes =
      hasUltraRareEntity ||
      independentCount >= 2 ||
      (options.recallCueDetected && independentCount >= 1);
    if (!passes) {
      continue;
    }

    // A frequent identifier cannot retrieve or score a row on its own,
    // but it can still confirm a candidate found by another, rarer term.
    const lower = identifiers.length > 0 ? event.content.toLowerCase() : "";
    const focus = identifiers.find(
      (term) => identifierIndex(lower, term.normalized) !== -1,
    );
    if (identifiers.length > 0 && focus === undefined) {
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
    if (event.kind === "user_msg" || event.kind === "assistant_msg") {
      score += 2;
    } else if (event.kind === "task_activity") {
      score += 1;
    }

    qualified.push({
      event,
      matchedTerms,
      score,
      ...(focus !== undefined ? { focus: focus.normalized } : {}),
    });
  }

  if (qualified.length === 0) {
    return [];
  }

  return qualified
    .toSorted(
      (a, b) =>
        b.score - a.score || b.event.ts - a.event.ts || b.event.id - a.event.id,
    )
    .slice(0, options.maxClues);
}

/**
 * Build a single-line clue snippet centered on `focus` (or the earliest matched term),
 * tracking whether the text was truncated relative to `originalLength` or archived blob state.
 */
export function buildPrecheckSnippet(
  content: string,
  originalLength: number,
  hasFullText: boolean,
  matchedTerms: readonly string[],
  maxChars: number,
  focus?: string,
): { snippet: string; truncated: boolean } {
  const clean = content.replaceAll(/\s+/gu, " ").trim();
  const cappedMax = Math.max(PRECHECK_MIN_SNIPPET_CHARS, maxChars);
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

/** Materialize a ranked candidate and its resolved original length into a `PrecheckClue`. */
export function materializePrecheckClue(
  ranked: RankedPrecheckCandidate,
  originalLength: number,
): PrecheckClue {
  const { event, matchedTerms, score, focus } = ranked;
  const { snippet, truncated } = buildPrecheckSnippet(
    event.content,
    originalLength,
    event.hasFullText,
    matchedTerms,
    PRECHECK_MAX_SNIPPET_CHARS,
    focus,
  );
  const clue: PrecheckClue = {
    eventId: event.id,
    sessionId: event.sessionId,
    scope: event.scope,
    seq: event.seq,
    ts: event.ts,
    role: event.role,
    kind: event.kind,
    sessionTitle: event.sessionTitle,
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
        Math.max(PRECHECK_MIN_SNIPPET_CHARS, Math.floor(remainingTokens * 1.4)),
      );
      let fitted = false;
      while (targetChars >= PRECHECK_MIN_SNIPPET_CHARS) {
        if (
          clue.focus !== undefined &&
          clue.focus !== "" &&
          targetChars < clue.focus.length
        ) {
          break;
        }
        const shortened = buildPrecheckSnippet(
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
