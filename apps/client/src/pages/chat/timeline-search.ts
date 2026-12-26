import type { MessageView } from "@yuki/client-contracts";
import type { TextViewDocument, TextViewInline } from "nsh/base";
import { context } from "nsh";
import type { TextPlugin } from "../../components/editor/plugin";
import { swapInline } from "../../components/editor/view-source";

export interface MatchRange {
  start: number;
  end: number;
}

export interface TimelineSearchHit {
  /** Stable message id of the visible timeline row that owns this hit. */
  messageId: string;
  /** Index inside `ConversationTimeline`'s visible `rows` array. */
  rowIndex: number;
  /** Zero-based occurrence index inside this row. */
  occurrenceInRow: number;
  /** Total occurrences matched inside this row. */
  totalInRow: number;
}

export interface TimelineSearchResult {
  query: string;
  hits: TimelineSearchHit[];
  byRow: ReadonlyMap<string, number>;
}

/** Normalize search query for case-insensitive, Unicode-compatible matching. */
export function normalizeSearchQuery(raw: string): string {
  return raw.trim().normalize("NFKC").toLowerCase();
}

/**
 * Find non-overlapping case-insensitive match ranges in `text` for a raw or normalized query.
 * Handles ASCII, CJK, and mixed identifiers safely without regex escaping issues.
 */
export function findMatchRanges(text: string, rawQuery: string): MatchRange[] {
  const query = normalizeSearchQuery(rawQuery);
  if (!query || !text) return [];
  const lower = text.normalize("NFKC").toLowerCase();
  // When NFKC changes code-unit length (rare ligatures), fall back to direct lower-case indexing
  // so highlight slices never go out of bounds against the original string.
  const haystack = lower.length === text.length ? lower : text.toLowerCase();
  const needle =
    lower.length === text.length ? query : rawQuery.trim().toLowerCase();
  if (!needle) return [];
  const ranges: MatchRange[] = [];
  let cursor = 0;
  while (cursor <= haystack.length - needle.length) {
    const found = haystack.indexOf(needle, cursor);
    if (found === -1) break;
    ranges.push({ start: found, end: found + needle.length });
    cursor = found + needle.length;
  }
  return ranges;
}

/** Fast check used by the highlight plugin to skip non-matching rows on the direct path. */
export function hasSearchMatch(text: string, rawQuery: string): boolean {
  const query = normalizeSearchQuery(rawQuery);
  if (!query || !text) return false;
  return (
    text.normalize("NFKC").toLowerCase().includes(query) ||
    text.toLowerCase().includes(rawQuery.trim().toLowerCase())
  );
}

/** Extract searchable prose belonging to one visible timeline row (including folded inserts/progress). */
export function searchableTextOfRow(
  row: MessageView,
  extras?: {
    additions?: ReadonlyMap<string, readonly MessageView[]>;
    processInserts?: ReadonlyMap<string, readonly MessageView[]>;
    processProgress?: ReadonlyMap<string, readonly MessageView[]>;
  },
): string[] {
  const parts: string[] = [];
  if (row.text) parts.push(row.text);
  for (const list of [
    extras?.additions?.get(row.id),
    extras?.processInserts?.get(row.id),
    extras?.processProgress?.get(row.id),
  ]) {
    if (!list) continue;
    for (const child of list) {
      if (child.text) parts.push(child.text);
    }
  }
  return parts;
}

/** Scan loaded timeline rows and build an ordered list of search hits and per-row counts. */
export function searchTimelineRows(
  rows: readonly MessageView[],
  rawQuery: string,
  extras?: {
    additions?: ReadonlyMap<string, readonly MessageView[]>;
    processInserts?: ReadonlyMap<string, readonly MessageView[]>;
    processProgress?: ReadonlyMap<string, readonly MessageView[]>;
  },
): TimelineSearchResult {
  const query = normalizeSearchQuery(rawQuery);
  if (!query) {
    return { query: "", hits: [], byRow: new Map() };
  }
  const hits: TimelineSearchHit[] = [];
  const byRow = new Map<string, number>();
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
    const row = rows[rowIndex]!;
    const texts = searchableTextOfRow(row, extras);
    let totalInRow = 0;
    for (const text of texts) {
      totalInRow += findMatchRanges(text, query).length;
    }
    if (totalInRow === 0) continue;
    byRow.set(row.id, totalInRow);
    for (
      let occurrenceInRow = 0;
      occurrenceInRow < totalInRow;
      occurrenceInRow++
    ) {
      hits.push({
        messageId: row.id,
        rowIndex,
        occurrenceInRow,
        totalInRow,
      });
    }
  }
  return { query, hits, byRow };
}

/** Wrap-around navigation across matched hits (`delta = 1` for next, `-1` for previous). */
export function stepSearchIndex(
  current: number,
  total: number,
  delta: 1 | -1,
): number {
  if (total <= 0) return -1;
  if (current < 0 || current >= total) return delta > 0 ? 0 : total - 1;
  return (current + delta + total) % total;
}

/**
 * Keep the active hit pinned to the same message and occurrence when rows update (e.g. streaming
 * or paging older history), falling back to index 0 when the previous hit no longer matches.
 */
export function preserveActiveHitIndex(
  hits: readonly TimelineSearchHit[],
  previous:
    | Pick<TimelineSearchHit, "messageId" | "occurrenceInRow">
    | undefined,
): number {
  if (hits.length === 0) return -1;
  if (!previous) return 0;
  const exact = hits.findIndex(
    (hit) =>
      hit.messageId === previous.messageId &&
      hit.occurrenceInRow === previous.occurrenceInRow,
  );
  if (exact >= 0) return exact;
  const sameRow = hits.findIndex((hit) => hit.messageId === previous.messageId);
  return sameRow >= 0 ? sameRow : 0;
}

/**
 * Transform a `TextViewDocument` by wrapping matched text spans in native `{ type: "highlight" }`
 * inline nodes styled with the Tone UI `highlight` semantic color role.
 */
export function highlightTextViewDocument(
  document: TextViewDocument,
  rawQuery: string,
): TextViewDocument {
  const query = normalizeSearchQuery(rawQuery);
  if (!query) return document;
  return swapInline(document, (node) => {
    if (node.type !== "text") return undefined;
    const ranges = findMatchRanges(node.text, query);
    if (ranges.length === 0) return undefined;
    const pieces: TextViewInline[] = [];
    let cursor = 0;
    for (const range of ranges) {
      if (range.start > cursor) {
        pieces.push({
          type: "text",
          text: node.text.slice(cursor, range.start),
        });
      }
      pieces.push({
        type: "highlight",
        content: [
          { type: "text", text: node.text.slice(range.start, range.end) },
        ],
      });
      cursor = range.end;
    }
    if (cursor < node.text.length) {
      pieces.push({ type: "text", text: node.text.slice(cursor) });
    }
    return pieces;
  });
}

export interface TimelineSearchHighlightValue {
  /** Active search query (empty when search is closed). */
  query: () => string;
  /** Visible row id of the currently selected search hit, if any. */
  activeMessageId: () => string | undefined;
}

export const TimelineSearchHighlight = context<TimelineSearchHighlightValue>({
  query: () => "",
  activeMessageId: () => undefined,
});

/**
 * Stable view-only `TextPlugin` that highlights timeline search matches using Tone UI's
 * `highlight` color role while keeping the zero-cost direct Markdown path when search is closed.
 */
export function searchHighlightPlugin(): TextPlugin {
  return {
    name: "timeline-search-highlight",
    view: {
      shown: () => {
        const search = TimelineSearchHighlight();
        return {
          touches: ({ markdown }) => {
            const query = search.query();
            return Boolean(query) && hasSearchMatch(markdown, query);
          },
          document: (doc) => highlightTextViewDocument(doc, search.query()),
        };
      },
    },
  };
}
