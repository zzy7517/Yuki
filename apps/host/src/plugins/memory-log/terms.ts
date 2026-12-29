import {
  type MemoryExtractedTerm,
  memoryExtractTerms,
  memoryHasRecallCue,
} from "@yuki/native";

export const MAX_QUERY_SCAN_CHARS = 2000;
export const MAX_CANDIDATE_TERMS = 16;
export const MAX_SHORT_CJK_TERMS = 2;

export type ExtractedTerm = MemoryExtractedTerm;

/** Detect whether the user query contains explicit historical recall cues. */
export function hasRecallCue(query: string): boolean {
  const trimmed = query.trim();
  if (trimmed === "") {
    return false;
  }
  return memoryHasRecallCue(trimmed);
}

/**
 * Prepare the exact UTF-16 scan string that all `ExtractedTerm.start` / `end`
 * spans index into:
 * 1. Trim leading/trailing whitespace; reject strings < 2 UTF-16 code units or `/` commands.
 * 2. Cap to `MAX_QUERY_SCAN_CHARS` (2000) UTF-16 code units.
 * 3. When `globalLeader` is true, rewrite `http(s)://<host>[:port][/]` to `<host> `
 *    so links match historical mentions of bare hostnames.
 */
export function preparePrecheckQuery(
  query: string,
  globalLeader = false,
): string {
  const trimmed = query.trim();
  if (trimmed === "" || trimmed.length < 2 || trimmed.startsWith("/")) {
    return "";
  }
  const scanned = trimmed.slice(0, MAX_QUERY_SCAN_CHARS);
  // Match a link against a historical mention of its bare hostname.
  return globalLeader
    ? scanned.replaceAll(/https?:\/\/([a-z0-9.-]+)(?::\d+)?\/?/giu, "$1 ")
    : scanned;
}

/**
 * Extract high-distinctiveness entities and candidate rare terms from a user turn.
 * Delegates deterministic UTF-16 scanning, stopword filtering, entity classification,
 * CJK segmentation, and sub-term windowing to Blood (`yuki_mem_extract_terms`).
 */
export function extractPrecheckTerms(
  query: string,
  globalLeader = false,
): ExtractedTerm[] {
  const text = preparePrecheckQuery(query, globalLeader);
  if (text === "") {
    return [];
  }
  return memoryExtractTerms(text, globalLeader);
}
