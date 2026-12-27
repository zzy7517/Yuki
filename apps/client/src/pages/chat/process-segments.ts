import { control } from "../../ui";
import type { MessageView, RunBlock } from "@yuki/client-contracts";

import type { ReplyContent } from "./conversation-policy";

export const processRowHeight = control.md;

/** One thinking process of a reply: the steps since it began, or since the last insert or progress note. */
export interface ProcessSegment {
  /** Stable for the life of the segment: `"start"`, the steer that opened it, or the progress note after which it resumed. */
  id: string;
  steps: RunBlock[];
  note?: string;
}

/**
 * The thinking processes of one reply. An insert (a steer) ends the process underway and starts
 * another, so what follows is its own process rather than a mark inside the one already going.
 * A process with no steps yet is kept only when it is the one still open (`keepEmptyTail`): a
 * live reply shows that the new process has started, and a finished reply does not end on an
 * empty one.
 */
export function processSegments(
  steps: readonly RunBlock[],
  keepEmptyTail: boolean,
): ProcessSegment[] {
  const segments: ProcessSegment[] = [{ id: "start", steps: [] }];
  for (const step of steps) {
    if (step.type === "steer") {
      segments.push({ id: step.id, steps: [] });
      continue;
    }
    segments.at(-1)!.steps.push(step);
  }
  return segments.filter(
    (segment, index) =>
      segment.steps.length > 0 ||
      (keepEmptyTail && index === segments.length - 1),
  );
}

/** A process, or the insert that ended one and started the next. `index` counts steers in order. */
export type ProcessPiece =
  | { type: "segment"; segment: ProcessSegment }
  | { type: "insert"; index: number };

/**
 * The same processes as `processSegments`, with a place for each insert between them.
 * The Nth steer takes the Nth insert. An empty process an insert left behind is still dropped, and
 * the inserts that met there stay, in order. Inserts the run has not marked yet sit at the open
 * end: before the process when it has no steps, after it when it already has some.
 */
export function processPieces(
  steps: readonly RunBlock[],
  insertCount: number,
  keepEmptyTail: boolean,
): ProcessPiece[] {
  const pieces: ProcessPiece[] = [];
  let segment: ProcessSegment = { id: "start", steps: [] };
  let steerAt = 0;
  // The insert belongs to the steer that cut the process, so it is emitted there: after the
  // process it ended, and before the one it started. An empty process is not emitted, and the
  // inserts that met on it stay in that gap.
  const takeInsert = (): void => {
    if (steerAt < insertCount) {
      pieces.push({ type: "insert", index: steerAt });
    }
    steerAt += 1;
  };
  for (const step of steps) {
    if (step.type !== "steer") {
      segment.steps.push(step);
      continue;
    }
    if (segment.steps.length > 0) {
      pieces.push({ type: "segment", segment });
    }
    takeInsert();
    segment = { id: step.id, steps: [] };
  }
  if (segment.steps.length > 0 || keepEmptyTail) {
    pieces.push({ type: "segment", segment });
  }
  if (steerAt >= insertCount) {
    return pieces;
  }
  const extra: ProcessPiece[] = [];
  for (let index = steerAt; index < insertCount; index++) {
    extra.push({ type: "insert", index });
  }
  const last = pieces.at(-1);
  if (last?.type === "segment" && last.segment.steps.length === 0) {
    pieces.splice(pieces.length - 1, 0, ...extra);
  } else {
    pieces.push(...extra);
  }
  return pieces;
}

/** A process segment, a steered insert, or an executor mid-run progress report, in true event order. */
export type RunFlowPiece =
  | { type: "segment"; segment: ProcessSegment }
  | { type: "insert"; message: MessageView }
  | { type: "progress"; message: MessageView };

/** A merged log owns the fold positions of all runs it replaced. Text does not
 * consume a position. This keeps a reader's open log on its side of an insert
 * when an answer arrives or a saved row replaces the stream. */
export function processFoldKeys(pieces: readonly RunFlowPiece[]): number[][] {
  let ordinal = 0;
  return pieces.map((piece) => {
    const keys: number[] = [];
    if (
      piece.type !== "segment" ||
      (piece.segment.note !== undefined && piece.segment.note !== "")
    ) {
      return keys;
    }
    let start = true;
    for (const step of piece.segment.steps) {
      if (step.type === "text") {
        start = true;
      } else if (start) {
        keys.push(ordinal++);
        start = false;
      }
    }
    if (keys.length === 0) {
      keys.push(ordinal++);
    } // live, before the first step
    return keys;
  });
}

function isCommentTaskCall(step: RunBlock): boolean {
  if (step.type !== "tool" || step.status === "failed") {
    return false;
  }
  const bare = step.name.split("__").at(-1) ?? step.name;
  return bare === "comment_task";
}

/**
 * Interleave a reply's process steps with steered inserts and mid-run executor progress notes
 * (`comment_task`) in strict chronological `(seq, id)` order.
 *
 * - Each `steer` boundary emits the next steer insert (first flushing any earlier progress notes
 *   whose `comment_task` tool call was missing or truncated from the step list).
 * - Each non-failed `comment_task` tool call closes its segment and emits the next progress note,
 *   opening a new segment for whatever the executor runs afterwards.
 * - Every insert and progress note is emitted exactly once in strict timeline order.
 * - While the reply is active (`keepEmptyTail`), a trailing live segment stays at the bottom after
 *   any progress note so active progress and Stop stay visible where work continues.
 */
export function runFlowPieces(
  reply: ReplyContent,
  inserts: readonly MessageView[],
  progress: readonly MessageView[],
  keepEmptyTail: boolean,
): RunFlowPiece[] {
  const { steps, answer, reportStep } = reply;
  const hasAnswer = Boolean(answer?.trim());
  const events: (
    | { type: "insert"; message: MessageView }
    | { type: "progress"; message: MessageView }
  )[] = [
    ...inserts.map((message) => ({ type: "insert" as const, message })),
    ...progress.map((message) => ({ type: "progress" as const, message })),
  ].sort(
    (a, b) =>
      a.message.seq - b.message.seq ||
      (a.message.id < b.message.id ? -1 : a.message.id > b.message.id ? 1 : 0),
  );

  const pieces: RunFlowPiece[] = [];
  let segment: ProcessSegment = { id: "start", steps: [] };
  let eventAt = 0;

  // Keep the current progress visible until an answer starts. Moving a note
  // into a different log on each new command would also move a reader's scroll
  // position. Completed sections before an insert can already be summarized.
  const flushSegment = (live = false): void => {
    const fold = hasAnswer || (keepEmptyTail && !live);
    if (fold && segment.steps.some((step) => step.type === "tool")) {
      pieces.push({ type: "segment", segment });
      return;
    }
    // No tools, or no answer after an interruption: keep public notes in place.
    let group: ProcessSegment = { id: segment.id, steps: [] };
    for (const step of segment.steps) {
      if (step.type !== "text") {
        group.steps.push(step);
        continue;
      }
      // A leading note does not change the log's key. A tool card already
      // open in a live subagent tab then survives the first answer text.
      if (group.steps.length) {
        pieces.push({ type: "segment", segment: group });
        group = { id: `after-note-${step.id}`, steps: [] };
      }
      pieces.push({
        type: "segment",
        segment: { id: `note-${step.id}`, note: step.text, steps: [] },
      });
    }
    if (group.steps.length > 0 || live) {
      pieces.push({ type: "segment", segment: group });
    }
  };

  for (const step of steps) {
    if (step.type === "text") {
      if (!step.text.trim()) {
        continue;
      }
      // A task report is public even if a different answer follows finish_task.
      if (step === reportStep) {
        flushSegment();
        pieces.push({
          type: "segment",
          segment: { id: `note-${step.id}`, note: step.text, steps: [] },
        });
        segment = { id: `after-note-${step.id}`, steps: [] };
        continue;
      }
    }
    if (step.type === "steer") {
      // Never let a steer leap ahead of an earlier progress note (lower seq).
      while (eventAt < events.length && events[eventAt]!.type === "progress") {
        flushSegment();
        const note = events[eventAt++]!;
        pieces.push(note);
        segment = { id: `after-progress-${note.message.id}`, steps: [] };
      }
      flushSegment();
      if (eventAt < events.length && events[eventAt]!.type === "insert") {
        pieces.push(events[eventAt++]!);
      }
      segment = { id: step.id, steps: [] };
      continue;
    }
    segment.steps.push(step);
    if (
      isCommentTaskCall(step) &&
      eventAt < events.length &&
      events[eventAt]!.type === "progress"
    ) {
      flushSegment();
      const note = events[eventAt++]!;
      pieces.push(note);
      segment = { id: `after-progress-${note.message.id}`, steps: [] };
    }
  }

  if (eventAt >= events.length) {
    flushSegment(keepEmptyTail);
    return pieces;
  }

  const extra = events.slice(eventAt);
  const lastExtra = extra.at(-1);
  if (segment.steps.length > 0) {
    flushSegment(keepEmptyTail && lastExtra?.type !== "progress");
    pieces.push(...extra);
    if (keepEmptyTail && lastExtra?.type === "progress") {
      pieces.push({
        type: "segment",
        segment: { id: `after-progress-${lastExtra.message.id}`, steps: [] },
      });
    }
  } else {
    pieces.push(...extra);
    if (keepEmptyTail) {
      pieces.push({
        type: "segment",
        segment:
          lastExtra?.type === "progress"
            ? { id: `after-progress-${lastExtra.message.id}`, steps: [] }
            : segment,
      });
    }
  }
  return pieces;
}
