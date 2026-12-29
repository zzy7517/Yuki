import type { RunFailure, TaskRunStore, RunRecord } from "./runs";
import { type Sessions, Unavailable } from "../sessions";
import type { BugReviews } from "./bug-review";
import type { TaskChats } from "./chats";
import type { Engine } from "../conversations/engine";
import type { TaskBoard } from "./board";
import { Refusal } from "@yuki/host-core/wire";
import { messageOf } from "@yuki/host-core/store";

export const THE_RUN_FAILED =
  "The run could not be carried out. Its own words are in the host's log.";
export interface Ended {
  status: "completed" | "failed" | "interrupted";
  /** Settled executor answer, only for a turn without a report or pending question. */
  reviewReplyId?: string | undefined;
  error?: string | undefined;
  failureSource?: "worktree";
  failure?: RunFailure | undefined;
}

function failureFromThrown(error: unknown): RunFailure | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }
  const code = error.code;
  if (typeof code !== "string") {
    return undefined;
  }
  if (code === "ENOENT") {
    return { code: "configuration_missing", retryable: false };
  }
  if (code === "EACCES" || code === "EPERM") {
    return { code: "permission", retryable: false };
  }
  return undefined;
}

export type RunSessions = Pick<
  Sessions,
  | "ensure"
  | "open"
  | "get"
  | "resumeTask"
  | "recoverUsage"
  | "runOver"
  | "detachRemote"
> &
  Partial<
    Pick<
      Sessions,
      "beginRun" | "endRun" | "flushDeferredRelease" | "ensureBloodSession"
    >
  >;

export interface TaskTurnDeps {
  reviews: BugReviews;
  chats: Pick<TaskChats, "reserveReply">;
  sessions: RunSessions;
  engine: Engine;
  board: TaskBoard;
  runs: TaskRunStore;
  runtimeLabel(id: string, machineId?: string | null): string;
  warn: (message: string) => void;
}

/**
 * A run whose session could not be opened, or whose turn could not be given, as the timeline
 * reads it. What the sessions say of a runtime that is not there is a sentence of the host's
 * own already; what they say of one that would not open a session carries the runtime's words,
 * which are for the host's log (`Unavailable`).
 */
export function failedTaskTurn(
  warn: (message: string) => void,
  error: unknown,
  run: RunRecord,
  label: string,
): Ended {
  // A refusal of the host's own (`machine_offline`) is a sentence already.
  const said =
    (error instanceof Unavailable && error.cause === undefined) ||
    error instanceof Refusal;
  if (!said) {
    warn(
      `[tasks] run ${run.id} of task ${run.taskId} could not run: ${error instanceof Error ? error.message : messageOf(error)}`,
    );
  }
  return {
    status: "failed",
    error: said
      ? messageOf(error)
      : `${label} could not open the session this run works in. Its own words are in the host's log.`,
    // Sorted as the runtime's failure is (not installed, not allowed), where it can be.
    failure: failureFromThrown(
      error instanceof Unavailable ? (error.cause ?? error) : error,
    ),
  };
}
