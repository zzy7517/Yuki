import type { TaskActor, TaskRunView } from "@eta/client-contracts";

/** Two quiet runs fold. One stays a row. Failed and interrupted never fold. */
export const quietFoldAt = 2;

/** A run row shows this many steps, and the rest behind "earlier". */
export const earlierStepLimit = 12;

const commandNames = new Set([
  "bash",
  "shell",
  "exec",
  "terminal",
  "run_terminal_cmd",
]);

const fileNames = new Set([
  "write",
  "edit",
  "strreplace",
  "str_replace",
  "apply_patch",
  "multiedit",
  "search_replace",
]);

const unlistedKinds = new Set(["created", "run_queued"]);

export interface TimelineEntry {
  id: string;
  kind: string;
  createdAt: number;
  actor: TaskActor;
  runId?: string | null;
}

export type TimelinePiece<E> =
  | { kind: "entry"; entry: E }
  | { kind: "run"; run: TaskRunView }
  | { kind: "quiet"; runs: TaskRunView[] };

export interface StepLike {
  type: string;
  id?: string;
  name?: string;
  text?: string;
  input?: unknown;
  output?: string;
  status?: string;
}

/** What a scanned transcript can say. Null line counts mean the delta was not in the tools. */
export interface RunOutcome {
  files: number;
  added: number | null;
  removed: number | null;
  commands: number;
}

function publishes(
  run: TaskRunView,
  comment: TimelineEntry,
  executorAgentId: string | null,
): boolean {
  if (comment.kind !== "comment" || comment.actor.kind !== "agent")
    return false;
  const agentId = run.agentId ?? executorAgentId;
  if (agentId !== null && comment.actor.agentId !== agentId) return false;
  const start = run.startedAt ?? run.createdAt;
  const end = run.finishedAt ?? Number.POSITIVE_INFINITY;
  return comment.createdAt >= start && comment.createdAt <= end;
}

/**
 * The task page's timeline. A finished run with a comment in its window is that
 * comment's log, not a second row. Other runs are rows. Two or more completed
 * rows with nothing between them fold. Failed and interrupted always stay rows.
 */
export function pageTimeline<E extends TimelineEntry>(
  entries: readonly E[],
  runs: readonly TaskRunView[],
  executorAgentId: string | null,
): { pieces: TimelinePiece<E>[]; logOn: Map<string, TaskRunView> } {
  const known = new Set(runs.map((run) => run.id));
  const published = new Set<string>();
  const logOn = new Map<string, TaskRunView>();
  for (const run of runs) {
    if (run.status !== "completed") continue;
    let last: E | undefined;
    for (const entry of entries) {
      if (!publishes(run, entry, executorAgentId)) continue;
      if (!last || entry.createdAt >= last.createdAt) last = entry;
    }
    if (!last) continue;
    published.add(run.id);
    logOn.set(last.id, run);
  }

  const stamps: { at: number; order: number; piece: TimelinePiece<E> }[] = [];
  let order = 0;
  for (const entry of entries) {
    if (unlistedKinds.has(entry.kind)) continue;
    if (entry.kind.startsWith("run_") && entry.runId && known.has(entry.runId))
      continue;
    stamps.push({
      at: entry.createdAt,
      order: order++,
      piece: { kind: "entry", entry },
    });
  }
  for (const run of runs) {
    if (published.has(run.id)) continue;
    stamps.push({
      at: run.createdAt,
      order: order++,
      piece: { kind: "run", run },
    });
  }
  stamps.sort((a, b) => a.at - b.at || a.order - b.order);

  const pieces: TimelinePiece<E>[] = [];
  let quiet: TaskRunView[] = [];
  const flush = () => {
    if (quiet.length >= quietFoldAt)
      pieces.push({ kind: "quiet", runs: quiet });
    else for (const run of quiet) pieces.push({ kind: "run", run });
    quiet = [];
  };
  for (const stamp of stamps) {
    const piece = stamp.piece;
    if (piece.kind === "run" && piece.run.status === "completed") {
      quiet.push(piece.run);
      continue;
    }
    flush();
    pieces.push(piece);
  }
  flush();
  return { pieces, logOn };
}

function lineCount(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  if (value.length === 0) return 0;
  return value.split("\n").length;
}

function lineDelta(
  step: StepLike,
): { added: number; removed: number } | undefined {
  const input = step.input;
  if (input && typeof input === "object") {
    const record = input as Record<string, unknown>;
    const oldLines = lineCount(record.old_string ?? record.oldText);
    const newLines = lineCount(
      record.new_string ?? record.newText ?? record.new_str,
    );
    if (oldLines !== undefined || newLines !== undefined) {
      const before = oldLines ?? 0;
      const after = newLines ?? 0;
      return {
        added: Math.max(0, after - before),
        removed: Math.max(0, before - after),
      };
    }
    const written = lineCount(record.contents ?? record.content);
    if (
      written !== undefined &&
      (record.file_path || record.path || record.file)
    )
      return { added: written, removed: 0 };
  }
  if (!step.output) return undefined;
  let added = 0;
  let removed = 0;
  for (const line of step.output.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) added += 1;
    else if (line.startsWith("-")) removed += 1;
  }
  return added || removed ? { added, removed } : undefined;
}

/** File and command counts taken from tool calls. Line counts stay null when no tool said them. */
export function runOutcome(steps: readonly StepLike[]): RunOutcome {
  let files = 0;
  let commands = 0;
  let added = 0;
  let removed = 0;
  let known = false;
  for (const step of steps) {
    if (step.type !== "tool" || !step.name) continue;
    const name = step.name.toLowerCase();
    if (commandNames.has(name)) commands += 1;
    if (!fileNames.has(name)) continue;
    files += 1;
    const delta = lineDelta(step);
    if (!delta) continue;
    known = true;
    added += delta.added;
    removed += delta.removed;
  }
  return {
    files,
    commands,
    added: known ? added : null,
    removed: known ? removed : null,
  };
}

/** The current tool call, or the latest text or thought when nothing is still running. */
export function runningActivity(steps: readonly StepLike[]): string {
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const step = steps[index]!;
    if (step.type === "tool" && step.status === "running" && step.name)
      return step.name;
  }
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const step = steps[index]!;
    if ((step.type === "text" || step.type === "thinking") && step.text?.trim())
      return step.text.trim().replace(/\s+/g, " ");
  }
  return "";
}

/** Process steps: everything before the trailing answer text. */
export function runSteps<T extends StepLike>(blocks: readonly T[]): T[] {
  let end = blocks.length;
  while (end > 0 && blocks[end - 1]!.type === "text") end -= 1;
  return blocks
    .slice(0, end)
    .filter((block) => block.type !== "user" && block.type !== "summary");
}

/** The latest steps, unless `earlier` asks for the whole list. */
export function latestSteps<T>(
  steps: readonly T[],
  earlier: boolean,
): { shown: T[]; hidden: number } {
  if (earlier || steps.length <= earlierStepLimit)
    return { shown: [...steps], hidden: 0 };
  return {
    shown: steps.slice(steps.length - earlierStepLimit),
    hidden: steps.length - earlierStepLimit,
  };
}
