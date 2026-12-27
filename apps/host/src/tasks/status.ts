import {
  type BoardTaskStatus,
  type TaskDraftStatus,
  draftStatus,
  TASK_STATUSES,
} from "@yuki/client-contracts";

export const DEFAULT_TASK_STATUS = draftStatus({});
export const STARTING_STATUSES = [
  "todo",
  "backlog",
] as const satisfies readonly TaskDraftStatus[];

export function checkedTaskStatus(value: string): BoardTaskStatus {
  const status = TASK_STATUSES.find((one) => one === value);
  if (status === undefined) {
    throw new Error(
      `status must be one of ${TASK_STATUSES.join(", ")}, not ${value}`,
    );
  }
  return status;
}

/** The board distinguishes unknown statuses from valid statuses reserved for updates.
 * Proposal tools advertise only the two starting statuses. */
export function startingStatus(
  value: string | undefined,
  source: "board" | "tool",
): TaskDraftStatus {
  if (value === undefined) {
    return DEFAULT_TASK_STATUS;
  }
  const status = STARTING_STATUSES.find((one) => one === value);
  if (status !== undefined) {
    return status;
  }
  if (source === "board") {
    checkedTaskStatus(value);
    throw new Error(`a new task starts in todo or backlog, not ${value}`);
  }
  throw new Error(`status is todo or backlog, not ${value}`);
}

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
  later: { reviewed: false, workable: false },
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
