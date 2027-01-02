import type {
  WorkspaceDiffHunk,
  WorkspaceDiffView,
} from "@yuki/client-contracts";
import { diffWordsWithSpace } from "diff";

/** Minimum width at which split diff view becomes available. */
export const splitAt = 520;

/** One row of a file, as it is drawn: where it is in the old and the new file, and its words. */
export interface DiffRow {
  old: number | null;
  new: number | null;
  sign: "" | "+" | "-";
  text: string;
  compare?: string;
  hunk?: number;
  row?: number;
}

/**
 * A hunk's rows with their line numbers counted: a row both files have moves both counts on, a
 * row that arrived only the new file's, one that left only the old file's.
 */
export function rowsOfHunk(hunk: WorkspaceDiffHunk): DiffRow[] {
  let old = hunk.oldStart;
  let fresh = hunk.newStart;
  return hunk.lines.map((line): DiffRow => {
    const row: DiffRow = {
      old: line.kind === "add" ? null : old,
      new: line.kind === "del" ? null : fresh,
      sign: line.kind === "context" ? "" : line.kind === "add" ? "+" : "-",
      text: line.text,
    };
    if (line.kind !== "add") {
      old += 1;
    }
    if (line.kind !== "del") {
      fresh += 1;
    }
    return row;
  });
}

/** The `@@` line git wrote for a hunk, with the words that followed it. */
export function hunkHeading(hunk: WorkspaceDiffHunk): string {
  return `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@ ${hunk.heading}`;
}

type InlineChangeList = ReturnType<typeof diffWordsWithSpace> | undefined;
const inlinePartsCache = new WeakMap<DiffRow, InlineChangeList>();

function computeInlineParts(line: DiffRow): InlineChangeList {
  if (
    line.compare === undefined ||
    line.compare === "" ||
    line.text.length + line.compare.length > 2000
  ) {
    return undefined;
  }
  const removed = line.sign === "-";
  const changes = diffWordsWithSpace(
    removed ? line.text : line.compare,
    removed ? line.compare : line.text,
    { maxEditLength: 256 },
  );
  if (
    changes === undefined ||
    !changes.some(
      (part) => !part.added && !part.removed && part.value.trim() !== "",
    )
  ) {
    return undefined;
  }
  return changes.filter((part) => (removed ? !part.added : !part.removed));
}

/** Word comparison runs only for visible, short pairs. Cached per immutable `DiffRow`. */
export function inlineParts(line: DiffRow): InlineChangeList {
  if (inlinePartsCache.has(line)) {
    return inlinePartsCache.get(line);
  }
  const result = computeInlineParts(line);
  inlinePartsCache.set(line, result);
  return result;
}

/** How wide a text is in the code's own columns: tabs advance to 8-column stops, CJK takes two. */
export function columnsOf(text: string): number {
  let columns = 0;
  for (const character of text) {
    if (character === "\t") {
      columns += 8 - (columns % 8);
    } else {
      columns += character >= "\u2E80" ? 2 : 1;
    }
  }
  return columns;
}

/** One pair of a diff as it is drawn: the line that left, the one that arrived, both, or neither. */
export type DiffPair = {
  left?: DiffRow;
  right?: DiffRow;
  target: number;
  stop: number;
  anchor: boolean;
  index: number;
};

/** Each run of additions/deletions is one navigation stop, even inside a single Git hunk. */
export function reviewRows(
  view: WorkspaceDiffView,
  split: boolean,
): { hunks: { heading: string; pairs: DiffPair[] }[]; count: number } {
  let stop = -1;
  let index = 0;
  const hunks = view.hunks.map((hunk, hunkIndex) => {
    const rows = rowsOfHunk(hunk).map(
      (one, rowIndex): DiffRow => ({ ...one, hunk: hunkIndex, row: rowIndex }),
    );
    const pairs: DiffPair[] = [];
    let next = Math.max(1, hunk.newStart);
    for (let i = 0; i < rows.length; ) {
      const first = rows[i]!;
      if (!first.sign) {
        pairs.push({
          left: first,
          right: first,
          target: first.new!,
          stop,
          anchor: false,
          index: index++,
        });
        next = first.new! + 1;
        i++;
        continue;
      }
      stop++;
      let end = i + 1;
      while (end < rows.length && rows[end].sign !== "") {
        end++;
      }
      const block = rows.slice(i, end);
      const old = block.filter((r) => r.sign === "-");
      const fresh = block.filter((r) => r.sign === "+");
      for (let j = 0; j < Math.min(old.length, fresh.length); j++) {
        const before = old[j],
          after = fresh[j];
        if (before && after) {
          before.compare = after.text;
          after.compare = before.text;
        }
      }
      const count = split ? Math.max(old.length, fresh.length) : block.length;
      for (let j = 0; j < count; j++) {
        const left = split ? old[j] : block[j];
        const right = split ? fresh[j] : undefined;
        pairs.push({
          ...(left ? { left } : {}),
          ...(right ? { right } : {}),
          target: right?.new ?? left?.new ?? next,
          stop,
          anchor: j === 0,
          index: index++,
        });
      }
      next += fresh.length;
      i = end;
    }
    return { heading: hunkHeading(hunk), pairs };
  });
  return { hunks, count: stop + 1 };
}

/** One row the panel draws: a hunk's heading, or one pair of lines. */
export interface DiffDrawn {
  key: string;
  heading?: string;
  pair?: DiffPair;
  hidden?: number;
}

/**
 * What one view and one mode draw: the rows, where each stop is among them, and the widest
 * line (the width the code needs when it does not wrap). Worked out once per view: a diff of
 * 2500 rows is worth more than once a frame, and its rows keep their identity as it scrolls.
 */
export interface DiffDrawing {
  count: number;
  rows: DiffDrawn[];
  stops: number[];
  widest: string;
  folds: Map<number, number>;
}

const drawings = new WeakMap<
  WorkspaceDiffView,
  { normal?: DiffDrawing; split?: DiffDrawing }
>();

export function diffDrawingOf(
  view: WorkspaceDiffView,
  split: boolean,
): DiffDrawing {
  let both = drawings.get(view);
  if (!both) {
    both = {};
    drawings.set(view, both);
  }
  if (split) {
    return (both.split ??= draw(view, true));
  }
  return (both.normal ??= draw(view, false));
}

function draw(view: WorkspaceDiffView, split: boolean): DiffDrawing {
  const { hunks, count } = reviewRows(view, split);
  const rows: DiffDrawn[] = [];
  const stops: number[] = [];
  let widest = "";
  let wide = 0;
  const consider = (text: string): void => {
    const columns = columnsOf(text);
    if (columns > wide) {
      wide = columns;
      widest = text;
    }
  };
  for (const hunk of hunks) {
    consider(hunk.heading);
    rows.push({ key: `h${rows.length}`, heading: hunk.heading });
    for (const pair of hunk.pairs) {
      if (pair.anchor) {
        stops[pair.stop] = rows.length;
      }
      const text = split ? (pair.left ?? pair.right)?.text : pair.left?.text;
      if (text !== undefined) {
        consider(text);
      }
      rows.push({ key: `r${rows.length}`, pair });
    }
  }
  const folds = new Map<number, number>();
  for (let i = 0; i < rows.length; ) {
    if (rows[i]?.pair?.left?.sign !== "") {
      i++;
      continue;
    }
    const start = i;
    while (rows[i]?.pair?.left?.sign === "") {
      i++;
    }
    if (i - start < 6) {
      continue;
    }
    const head = rows[start - 1]?.heading !== undefined ? start : start + 2;
    const tail =
      i === rows.length || rows[i]?.heading !== undefined ? i : i - 2;
    folds.set(head, tail - head);
  }
  return { count, rows, stops, widest, folds };
}

/** Map a visible row index between unified and split drawings of the same diff. */
export function mapRow(
  fromDrawing: DiffDrawing,
  fromIndex: number,
  toDrawing: DiffDrawing,
): number {
  if (fromDrawing.rows.length === 0 || toDrawing.rows.length === 0) {
    return 0;
  }
  const clamped = Math.max(0, Math.min(fromIndex, fromDrawing.rows.length - 1));
  const at = fromDrawing.rows.at(clamped);
  if (!at) {
    return 0;
  }
  if (at.heading !== undefined) {
    let ordinal = 0;
    for (let i = 0; i < clamped; i++) {
      if (fromDrawing.rows[i]?.heading !== undefined) ordinal++;
    }
    let seen = 0;
    for (let i = 0; i < toDrawing.rows.length; i++) {
      if (toDrawing.rows[i]?.heading !== undefined) {
        if (seen === ordinal) {
          return i;
        }
        seen++;
      }
    }
    return 0;
  }
  const pair = at.pair;
  if (!pair) {
    return 0;
  }
  for (let i = 0; i < toDrawing.rows.length; i++) {
    const candidate = toDrawing.rows[i]?.pair;
    if (!candidate) {
      continue;
    }
    if (candidate.target >= pair.target && candidate.stop >= pair.stop) {
      return i;
    }
  }
  return Math.max(0, toDrawing.rows.length - 1);
}
