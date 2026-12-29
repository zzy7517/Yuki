import {
  compareTaskPinned,
  type BoardTaskStatus,
  type BoardTaskView,
} from "@yuki/client-contracts";
import { projectsOf } from "../../services/bindings";
import {
  classifyLeaderTask,
  describeLeaderTaskState,
  linearKindOf,
  type ClassifiedLeaderTask,
  type LeaderTaskQuestionIndex,
} from "../chat/leader-tasks-model";

export const stages = ["attention", "running", "queued", "today"] as const;
export type Stage = (typeof stages)[number];
export type OverviewFilter = "all" | Stage | BoardTaskStatus;

/** Both overview views distinguish a decision from a failed run. */
export function describeOverviewTask(
  entry: ClassifiedLeaderTask,
  lookup: Parameters<typeof describeLeaderTaskState>[1],
) {
  const state = describeLeaderTaskState(entry, lookup);
  const decision = entry.kind === "blocked_decision";
  return {
    ...state,
    iconKind: decision ? "question" : linearKindOf(entry.kind),
    iconTone:
      entry.kind === "done" ? "green" : decision ? "warning" : state.iconTone,
  } as const;
}

export function projectNames(
  task: BoardTaskView,
  names: ReadonlyMap<string, string>,
): string {
  return projectsOf(task)
    .map((id) => names.get(id))
    .filter(Boolean)
    .join(" · ");
}

/** A standalone #number is an identity, including when combined with project and title words. */
export function taskMatcher(query: string, names: ReadonlyMap<string, string>) {
  const words = query.trim().toLowerCase().split(/\s+/u).filter(Boolean);
  const exact = words
    .filter((word) => /^#\d+$/u.test(word))
    .map((word) => Number(word.slice(1)));
  const terms = words.filter((word) => !/^#\d+$/u.test(word));
  return (task: BoardTaskView): boolean => {
    if (exact.some((number) => number !== task.number)) {
      return false;
    }
    if (terms.length === 0) {
      return true;
    }
    const text =
      `${task.title} ${projectNames(task, names)} #${task.number}`.toLowerCase();
    return terms.every((word) => text.includes(word));
  };
}

export function localDay(at: number): number {
  return new Date(at).setHours(0, 0, 0, 0);
}

const order = { attention: 0, running: 1, queued: 2, history: 3 };

function compare(a: ClassifiedLeaderTask, b: ClassifiedLeaderTask): number {
  return (
    order[a.group] - order[b.group] ||
    compareTaskPinned(a.task, b.task) ||
    a.rank - b.rank ||
    (b.task.downstreamBlockCount ?? 0) - (a.task.downstreamBlockCount ?? 0) ||
    (b.task.completedAt ?? b.task.updatedAt) -
      (a.task.completedAt ?? a.task.updatedAt) ||
    b.task.number - a.task.number
  );
}

/** Scope counts before text/status filtering. Searching must never manufacture a cleared queue. */
export function overviewOf(
  items: readonly BoardTaskView[],
  archive: readonly BoardTaskView[],
  questions: LeaderTaskQuestionIndex,
  day: number,
  activeSwarmTaskIds?: ReadonlySet<string>,
) {
  const tomorrow = new Date(day);
  const end = tomorrow.setDate(tomorrow.getDate() + 1);
  const counts = { attention: 0, running: 0, queued: 0, today: 0 };
  const hours = Array.from({ length: 24 }, () => 0);
  const today: ClassifiedLeaderTask[] = [];
  const seen = new Set<string>();
  let missingTime = false;
  const board: ClassifiedLeaderTask[] = [];
  const archived: BoardTaskView[] = [];
  function record(task: BoardTaskView, stored: boolean): void {
    if (seen.has(task.id)) {
      return;
    }
    seen.add(task.id);
    const entry = stored
      ? undefined
      : classifyLeaderTask(task, questions, false, activeSwarmTaskIds);
    if (entry) {
      board.push(entry);
      if (entry.group !== "history") {
        counts[entry.group]++;
      }
    } else {
      archived.push(task);
    }
    if (task.status !== "done") {
      return;
    }
    if (task.completedAt === undefined) {
      missingTime = true;
      return;
    }
    if (task.completedAt < day || task.completedAt >= end) {
      return;
    }
    counts.today++;
    const hour = new Date(task.completedAt).getHours();
    hours[hour] = (hours[hour] ?? 0) + 1;
    today.push(entry ?? classifyLeaderTask(task, questions, true));
  }
  for (const task of items) {
    record(task, false);
  }
  for (const task of archive) {
    record(task, true);
  }
  board.sort(compare);
  today.sort(
    (a, b) =>
      (b.task.completedAt ?? 0) - (a.task.completedAt ?? 0) ||
      b.task.number - a.task.number,
  );

  function results(
    filter: OverviewFilter,
    query: string,
    names: ReadonlyMap<string, string>,
  ): ClassifiedLeaderTask[] {
    const matches = taskMatcher(query, names);
    if (filter === "today") {
      return today.filter((entry) => matches(entry.task));
    }
    const rows = board.filter(
      (entry) =>
        (filter === "all" ||
          filter === entry.group ||
          filter === entry.task.status) &&
        matches(entry.task),
    );
    if (query.trim()) {
      for (const task of archived) {
        if ((filter === "all" || filter === task.status) && matches(task)) {
          rows.push(classifyLeaderTask(task, questions, true));
        }
      }
    }
    return rows;
  }
  return { board, counts, hours, missingTime, results };
}
