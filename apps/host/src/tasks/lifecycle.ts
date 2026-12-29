/**
 * Pure task-run settlement rule kept in TypeScript.
 *
 * Queued-run precedence, pending-input wake, restart recovery, and away-standing
 * rules live in Blood (`native/core/tasks.blood` via `@yuki/native`). Settlement
 * stays here because it returns 6 independent fields once per completed turn,
 * where bit-packing/scratch-buffer FFI glue would add complexity with no gain.
 */
import type { TaskRunStatus } from "@yuki/client-contracts";

export type TaskRunRole = "executor" | "reviewer" | "bug_review";
export type RunStopKind = "closing" | "failed" | "interrupt";

export interface RunSettlementInput {
  readonly remote: boolean;
  readonly opened: boolean;
  readonly closing: boolean;
  readonly stopped: RunStopKind | undefined;
  readonly endedStatus: "completed" | "failed" | "interrupted";
  readonly hasEndedError: boolean;
  readonly hasReviewVerifyError: boolean;
  readonly reported: boolean;
  readonly asked: boolean;
  readonly inputStarted: boolean;
  readonly resumedGone: boolean;
  readonly role: TaskRunRole;
  readonly isExecutorLane: boolean;
  readonly runStatus: TaskRunStatus;
}

export type SettlementErrorSource =
  | "review_verify"
  | "host_restart"
  | "stop_failed"
  | "stop_interrupt"
  | "stopped_outside"
  | "ended"
  | "none";

export type RunSettlementDecision =
  | { readonly action: "detach_leave_running" }
  | {
      readonly action: "finish";
      readonly status: "completed" | "failed" | "interrupted";
      readonly errorSource: SettlementErrorSource;
      readonly warnStoppedOutside: boolean;
      readonly clearInputs: boolean;
      readonly clearInputsAsInterrupt: boolean;
      readonly checkResumedContinuation: boolean;
    };

/**
 * Resolve interleaved stop, host-closing, and review-verification outcomes
 * against natural turn completion (`TaskRunner.#end`).
 */
export function resolveRunSettlement(
  input: RunSettlementInput,
): RunSettlementDecision {
  if (
    input.remote &&
    input.opened &&
    input.endedStatus === "interrupted" &&
    input.stopped === undefined &&
    input.closing
  ) {
    return { action: "detach_leave_running" };
  }

  let status: "completed" | "failed" | "interrupted" = input.endedStatus;
  let errorSource: SettlementErrorSource = input.hasEndedError
    ? "ended"
    : "none";

  if (input.hasReviewVerifyError) {
    status = "failed";
    errorSource = "review_verify";
  }

  if (input.stopped === "closing") {
    status = "failed";
    errorSource = "host_restart";
  } else if (input.stopped === "failed" && status !== "completed") {
    status = "failed";
    errorSource = "stop_failed";
  } else if (input.stopped === "interrupt" && status !== "completed") {
    status = "interrupted";
    errorSource = "stop_interrupt";
  }

  const warnStoppedOutside = status === "interrupted" && errorSource === "none";
  if (warnStoppedOutside) {
    errorSource = "stopped_outside";
  }

  const clearInputs =
    input.role !== "bug_review" &&
    input.stopped !== "closing" &&
    (input.stopped !== undefined || !input.inputStarted);

  const checkResumedContinuation =
    input.resumedGone &&
    input.stopped === undefined &&
    !input.closing &&
    !input.reported &&
    !input.asked &&
    input.role === "executor" &&
    input.isExecutorLane &&
    input.runStatus === "running";

  return {
    action: "finish",
    status,
    errorSource,
    warnStoppedOutside,
    clearInputs,
    clearInputsAsInterrupt: input.stopped === "interrupt",
    checkResumedContinuation,
  };
}
