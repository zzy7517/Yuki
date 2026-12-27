import { executorOf, isExecutingRunStatus } from "@yuki/client-contracts";
import type { ClassifiedLeaderTask } from "../chat/leader-tasks-model";
import { taskNeedsAttention } from "./status";

interface Interval {
  start: number;
  end: number;
  duration: number;
}

/** Never extend a stopped run to now or use a comment as a status transition. */
function taskTiming(entry: ClassifiedLeaderTask, now: number) {
  const { task, archived } = entry;
  function interval(start?: number | null, end?: number): Interval | undefined {
    if (
      start == null ||
      end == null ||
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      start < task.createdAt ||
      end < start ||
      end > now
    ) {
      return;
    }
    return { start, end, duration: end - start };
  }
  const live = archived !== true && task.archivedAt == null;
  const running =
    live &&
    isExecutingRunStatus(task.runStatus) &&
    (task.status === "in_progress" || task.status === "later");
  // Before the executor starts, runStartedAt is the time it was queued.
  const run =
    task.runStatus === "queued"
      ? undefined
      : interval(task.runStartedAt, running ? now : task.runFinishedAt);
  const pending =
    live && task.status === "in_review" && taskNeedsAttention(task);
  const waits: (Interval & { part: "wait" | "later" })[] = [];
  let reviewMs: number | undefined;
  let laterMs: number | undefined;
  for (const period of task.waitPeriods ?? []) {
    const end =
      period.end ?? (live && period.status === task.status ? now : undefined);
    const span = interval(period.start, end);
    if (!span || span.start < (waits.at(-1)?.end ?? task.createdAt)) {
      continue;
    }
    const later = period.status === "later";
    if (later) {
      laterMs = (laterMs ?? 0) + span.duration;
    } else if (period.status === "in_review") {
      reviewMs = (reviewMs ?? 0) + span.duration;
    } else {
      continue;
    }
    waits.push({ ...span, part: later ? "later" : "wait" });
  }
  return { run, waits, reviewMs, laterMs, pending };
}

function samples() {
  let total = 0;
  let count = 0;
  let longest = 0;
  return {
    add(duration: number): void {
      total += duration;
      count++;
      longest = Math.max(longest, duration);
    },
    result: () => ({
      count,
      mean: count ? total / count : undefined,
      longest: count ? longest : undefined,
    }),
  };
}

/** One observation per task on the board. Incomplete waits never enter the accepted average. */
export function timingStats(
  entries: readonly ClassifiedLeaderTask[],
  now: number,
) {
  const runs = samples();
  const waiting = samples();
  const accepted = samples();
  let pendingCount = 0;
  let laterCount = 0;
  let laterTotal: number | undefined;
  for (const entry of entries) {
    const { task } = entry;
    if (
      entry.archived === true ||
      task.archivedAt != null ||
      (task.subtasks?.total !== undefined &&
        Boolean(task.subtasks?.total) &&
        task.runsWithChildren !== true)
    ) {
      continue;
    }
    const { run, reviewMs, laterMs, pending } = taskTiming(entry, now);
    if (task.status === "later") {
      laterCount++;
    }
    if (laterMs !== undefined) {
      laterTotal = (laterTotal ?? 0) + laterMs;
    }
    if (pending) {
      pendingCount++;
    }
    if (
      run &&
      task.runStatus === "completed" &&
      (pending || entry.kind === "done")
    ) {
      runs.add(run.duration);
    }
    if (reviewMs !== undefined) {
      if (pending) {
        waiting.add(reviewMs);
      } else if (entry.kind === "done") {
        accepted.add(reviewMs);
      }
    }
  }
  return {
    pendingCount,
    laterCount,
    laterTotal,
    runs: runs.result(),
    waiting: waiting.result(),
    accepted: accepted.result(),
  };
}

export type TimingStats = ReturnType<typeof timingStats>;

const hour = 3_600_000;

/** Use one clock for all visible rows, with three equal divisions ending at now. */
export function timingRows(
  entries: readonly ClassifiedLeaderTask[],
  now: number,
  foldLater = false,
) {
  let earliest = now;
  const counts = { attention: 0, running: 0, queued: 0, later: 0, history: 0 };
  let laterRunning = 0;
  type Row = {
    entry: ClassifiedLeaderTask;
    timing: ReturnType<typeof taskTiming>;
    group: keyof typeof counts;
    first: boolean;
    folded: boolean;
  };
  const groups: Record<keyof typeof counts, Row[]> = {
    attention: [],
    running: [],
    queued: [],
    later: [],
    history: [],
  };
  const byExecutor = new Map<string, { total: number; count: number }>();
  let longestRun:
    | { task: ClassifiedLeaderTask["task"]; duration: number }
    | undefined;
  for (const entry of entries) {
    const timing = taskTiming(entry, now);
    const id = executorOf(entry.task);
    if (
      id !== null &&
      id !== "" &&
      timing.pending &&
      timing.reviewMs !== undefined
    ) {
      const group = byExecutor.get(id) ?? { total: 0, count: 0 };
      group.total += timing.reviewMs;
      group.count++;
      byExecutor.set(id, group);
    }
    const group =
      entry.archived === true || entry.task.archivedAt != null
        ? "history"
        : entry.task.status === "later"
          ? "later"
          : entry.group;
    if (group === "later" && entry.group === "running") {
      laterRunning++;
    }
    if (
      group === "running" &&
      timing.run &&
      (!longestRun || timing.run.duration > longestRun.duration)
    ) {
      longestRun = { task: entry.task, duration: timing.run.duration };
    }
    const first = counts[group]++ === 0;
    const folded = group === "later" && foldLater;
    if (folded && !first) {
      continue;
    }
    if (!folded) {
      for (const span of [timing.run, ...timing.waits]) {
        if (span) {
          earliest = Math.min(earliest, span.start);
        }
      }
    }
    groups[group].push({ entry, timing, group, first, folded });
  }
  const rows = Object.values(groups).flat();
  const hours = (now - earliest) / hour;
  const scale =
    [1, 3, 6, 12, 24, 72, 168].find((size) => hours <= size) ??
    Math.ceil(hours / 72) * 72;
  const ranking = Array.from(byExecutor, ([id, { total, count }]) => ({
    id,
    count,
    mean: total / count,
  })).sort((a, b) => b.mean - a.mean || a.id.localeCompare(b.id));
  return {
    rows,
    counts,
    laterRunning,
    span: scale * hour,
    ranking,
    longestRun,
  };
}
