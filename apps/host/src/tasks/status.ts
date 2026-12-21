/*
 * Ported from eta (`apps/eta/src/tasks/status.ts`), 0xfe-project/eta at the commit in `scripts/vendor/ETA_COMMIT`,
 * under the MIT license. Changed: dropped `isActive` and the `active` column; nothing read them.
 */
import type { BoardTaskStatus } from "@eta/client-contracts";

/**
 * What a task's status means, on the host. The words themselves are the board's (`TASK_STATUSES`
 * in client-contracts); this table is the host's reading of them, and the `Record` makes a new
 * status a compile error until it is given a row.
 */
interface Meaning {
  /** Satisfies a dependency that only needs a review. */
  reviewed: boolean;
  /** An executor may work a task in this status. */
  workable: boolean;
}

const MEANING: Record<BoardTaskStatus, Meaning> = {
  backlog: { reviewed: false, workable: false },
  todo: { reviewed: false, workable: true },
  in_progress: { reviewed: false, workable: true },
  in_review: { reviewed: true, workable: true },
  done: { reviewed: true, workable: false },
  blocked: { reviewed: false, workable: true },
  cancelled: { reviewed: false, workable: false },
};

export const reviewedOrDone = (status: BoardTaskStatus): boolean =>
  MEANING[status].reviewed;

/**
 * Whether a task in this status is one an executor works on. It answers two questions at once:
 * does a change to this task set a run going, and does a comment on it wake one. A task in the
 * backlog is not claimed yet, and one that is done or cancelled has nothing more to do with it:
 * those comments are recorded and read by whoever looks. (`runner.ts` is what answers.)
 */
export const workable = (status: BoardTaskStatus | string): boolean =>
  Object.entries(MEANING).some(
    ([name, meaning]) => name === status && meaning.workable,
  );

/** Done or cancelled: the statuses a task can be archived in by itself. */
export const FINISHED_STATUSES = [
  "done",
  "cancelled",
] as const satisfies readonly BoardTaskStatus[];

export const FINISHED_SQL = `'${FINISHED_STATUSES[0]}', '${FINISHED_STATUSES[1]}'`;

export const finished = (status: BoardTaskStatus | string): boolean =>
  status === "done" || status === "cancelled";
