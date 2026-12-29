import {
  type MemoryRankCandidateInput,
  type MemoryRankHitInput,
  type MemoryRankTermInput,
  memoryBuildSnippet,
  memoryCountIndependentHits,
  memoryFilterMandatoryIdentifiers,
  memoryFindIdentifier,
  memoryFormatClues,
  memoryRankCandidates,
} from "@yuki/native";
import type { ExtractedTerm } from "./terms";

export const PRECHECK_MAX_TERM_DF = 5;
export const PRECHECK_ULTRA_RARE_MAX_DF = 2;
export const PRECHECK_DEFAULT_EXCLUDE_RECENT = 10;
export const PRECHECK_DEFAULT_MAX_CLUES = 3;
export const PRECHECK_DEFAULT_MAX_TOKENS = 400;
export const PRECHECK_MAX_SNIPPET_CHARS = 180;
export const PRECHECK_MIN_SNIPPET_CHARS = 24;

const PRECHECK_HEADER =
  "Historical clues (call memory_read with session_id + around_seq to read full original text if relevant):";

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

function kindTagFor(kind: string): 0 | 1 | 2 {
  if (kind === "user_msg" || kind === "assistant_msg") {
    return 2;
  }
  if (kind === "task_activity") {
    return 1;
  }
  return 0;
}

/**
 * Count the maximum number of non-overlapping UTF-16 query spans among matched rare terms.
 * Delegates deduplication and earliest-end interval scheduling to Blood (`yuki_mem_count_independent`).
 */
export function countIndependentHits(hits: readonly PrecheckTermHit[]): number {
  if (hits.length <= 1) {
    return hits.length;
  }
  const normIds = new Map<string, number>();
  const packed: { normId: number; start: number; end: number; df: number }[] =
    [];
  for (const hit of hits) {
    let normId = normIds.get(hit.term.normalized);
    if (normId === undefined) {
      normId = normIds.size;
      normIds.set(hit.term.normalized, normId);
    }
    packed.push({
      normId,
      start: hit.term.start,
      end: hit.term.end,
      df: hit.df,
    });
  }
  return memoryCountIndependentHits(packed);
}

/**
 * Extract concrete target identifiers (issue `#N`, `TASK-N`, dotted domains, file paths)
 * that Global Leader candidates must explicitly contain even when a recall cue is present.
 */
export function extractMandatoryIdentifiers(
  extracted: readonly ExtractedTerm[],
  globalLeader: boolean,
): ExtractedTerm[] {
  if (!globalLeader || extracted.length === 0) {
    return [];
  }
  const indices = memoryFilterMandatoryIdentifiers(
    extracted.map((term) => term.normalized),
  );
  const result: ExtractedTerm[] = [];
  for (const idx of indices) {
    const term = extracted[idx];
    if (term !== undefined) {
      result.push(term);
    }
  }
  return result;
}

/**
 * Find a boundary-safe occurrence of `lowerTerm` inside `lowerContent`.
 * Delegates boundary matching to Blood (`yuki_mem_find_identifier`).
 */
export function identifierIndex(
  lowerContent: string,
  lowerTerm: string,
): number {
  return memoryFindIdentifier(lowerContent, [lowerTerm])?.pos ?? -1;
}

/**
 * Qualify, score, deterministically rank, and cap candidate events returned by FTS5/LIKE lookups.
 * Blood executes batch qualification, overlap deduplication, scoring, and tie-breaking in a single
 * Wasm call (`yuki_mem_rank_candidates`), then confirms Global Leader mandatory identifier boundaries
 * via `yuki_mem_find_identifier` only on passing winners in score order.
 */
export function rankPrecheckCandidates(
  candidates: readonly PrecheckCandidateInput[],
  options: RankPrecheckOptions,
): RankedPrecheckCandidate[] {
  if (candidates.length === 0 || options.maxClues <= 0) {
    return [];
  }
  const identifiers = extractMandatoryIdentifiers(
    options.extracted,
    options.globalLeader,
  );
  const identifierNorms = identifiers.map((term) => term.normalized);
  const normIds = new Map<string, number>();
  const termIds = new Map<ExtractedTerm, number>();
  const packedTerms: MemoryRankTermInput[] = [];
  const packedHits: MemoryRankHitInput[] = [];
  const packedCandidates: MemoryRankCandidateInput[] = [];

  for (const { event, hits } of candidates) {
    const hitOffset = packedHits.length;
    for (const hit of hits) {
      let termId = termIds.get(hit.term);
      if (termId === undefined) {
        let normId = normIds.get(hit.term.normalized);
        if (normId === undefined) {
          normId = normIds.size;
          normIds.set(hit.term.normalized, normId);
        }
        termId = packedTerms.length;
        termIds.set(hit.term, termId);
        packedTerms.push({
          normId,
          start: hit.term.start,
          end: hit.term.end,
          isEntity: hit.term.isEntity,
        });
      }
      packedHits.push({ termId, df: hit.df });
    }

    packedCandidates.push({
      hitOffset,
      hitCount: hits.length,
      kindTag: kindTagFor(event.kind),
      ts: event.ts,
      id: event.id,
    });
  }

  const winners = memoryRankCandidates({
    terms: packedTerms,
    hits: packedHits,
    candidates: packedCandidates,
    recallCue: options.recallCueDetected,
    maxDf: PRECHECK_MAX_TERM_DF,
    ultraDf: PRECHECK_ULTRA_RARE_MAX_DF,
    maxClues: identifierNorms.length > 0 ? candidates.length : options.maxClues,
  });

  const ranked: RankedPrecheckCandidate[] = [];
  for (const winner of winners) {
    const candidate = candidates[winner.index];
    if (candidate === undefined) {
      continue;
    }
    // A frequent identifier cannot retrieve or score a row on its own,
    // but it can still confirm a passing candidate found by another, rarer term.
    let focus: string | undefined = undefined;
    if (identifierNorms.length > 0) {
      const found = memoryFindIdentifier(
        candidate.event.content,
        identifierNorms,
        true,
      );
      if (found === null) {
        continue;
      }
      focus = identifierNorms[found.index];
    }
    const matchedTerms = [
      ...new Set(
        candidate.hits
          .toSorted(
            (a, b) => a.df - b.df || b.term.term.length - a.term.term.length,
          )
          .map((h) => h.term.term),
      ),
    ];
    ranked.push({
      event: candidate.event,
      matchedTerms,
      score: winner.score,
      ...(focus !== undefined ? { focus } : {}),
    });
    if (ranked.length >= options.maxClues) {
      break;
    }
  }
  return ranked;
}

/**
 * Build a single-line clue snippet centered on `focus` (or the earliest matched term),
 * tracking whether the text was truncated relative to `originalLength` or archived blob state.
 * Delegates whitespace collapsing, windowing, and truncation to Blood (`yuki_mem_build_snippet`).
 */
export function buildPrecheckSnippet(
  content: string,
  originalLength: number,
  hasFullText: boolean,
  matchedTerms: readonly string[],
  maxChars: number,
  focus?: string,
): { snippet: string; truncated: boolean } {
  return memoryBuildSnippet({
    content,
    originalLength,
    hasFullText,
    matchedTerms,
    maxChars,
    ...(focus !== undefined ? { focus } : {}),
  });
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
  return {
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
    ...(focus !== undefined && focus !== "" ? { focus } : {}),
  };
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

/**
 * Format ranked precheck clues within the strict approximate token budget (`maxTokens`).
 * Executes all token-budget checks and snippet shrinking in a single Blood batch call
 * (`yuki_mem_format_clues`), appending `（原文 N 字）` whenever a clue snippet is truncated.
 */
export function formatPrecheckClues(
  clues: readonly PrecheckClue[],
  maxTokens = PRECHECK_DEFAULT_MAX_TOKENS,
): { text: string; clues: PrecheckClue[]; estimatedTokens: number } {
  if (clues.length === 0 || maxTokens <= 0) {
    return { text: "", clues: [], estimatedTokens: 0 };
  }
  const metadata = clues.map((clue) => ({
    prefix: `- ${clue.sessionId} (${formatUtcTimestamp(clue.ts)}, seq ${clue.seq}): `,
    tail: `（原文 ${clue.originalLength} 字）`,
    snippet: clue.snippet,
    truncated: clue.truncated,
    matchedTerms: clue.matchedTerms,
    ...(clue.focus !== undefined ? { focus: clue.focus } : {}),
  }));

  const { entries, estimatedTokens } = memoryFormatClues({
    header: PRECHECK_HEADER,
    clues: metadata,
    maxTokens,
  });
  if (entries.length === 0) {
    return { text: "", clues: [], estimatedTokens: 0 };
  }

  const lines: string[] = [PRECHECK_HEADER];
  const kept: PrecheckClue[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const decision = entries[i];
    const clue = clues[i];
    const meta = metadata[i];
    if (decision === undefined || clue === undefined || meta === undefined) {
      continue;
    }
    const snippet = decision.changed ? decision.snippet : clue.snippet;
    const truncated = decision.changed ? true : clue.truncated;
    lines.push(`${meta.prefix}${snippet}${truncated ? meta.tail : ""}`);
    kept.push(
      snippet === clue.snippet && truncated === clue.truncated
        ? clue
        : { ...clue, snippet, truncated },
    );
  }
  return {
    text: lines.join("\n"),
    clues: kept,
    estimatedTokens,
  };
}
