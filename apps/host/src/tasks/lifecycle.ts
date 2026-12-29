/**
 * Pure task-run scheduling, recovery, and settlement rules.
 *
 * Consumes explicit state snapshots, dependency gate states, and machine
 * availability (`online | trying | down`) with zero Host, SQLite, SSH, or timer
 * dependencies. `TaskRunner` owns transactions, locks, session launches, and
 * post-commit event publishing.
 */
import {
  isExecutingRunStatus,
  type BoardTaskStatus,
  type TaskQueueReason,
  type TaskRunStatus,
} from "@yuki/client-contracts";
import { workspaceBusy } from "./bug-review-gate";
import { workable } from "./status";

export type MachineStanding = "online" | "trying" | "down";
export type TaskRunRole = "executor" | "reviewer" | "bug_review";
export type DependencyGateState = "resolved" | "waiting" | "broken";
export type RunStopKind = "closing" | "failed" | "interrupt";

export interface QueuedRunInput {
  readonly isExecutorLane: boolean;
  readonly derivesStatus: boolean;
  readonly waitsForDeps: boolean;
  readonly depGate: DependencyGateState;
  readonly laneBusy: boolean;
  readonly reviewGuarded: boolean;
  readonly cleanupTaking: boolean;
  readonly machineKnown: boolean;
  readonly isRemoteMachine: boolean;
  readonly machineStanding: MachineStanding;
}

export type QueuedRunDecision =
  | { readonly kind: "withdraw_plan" }
  | { readonly kind: "block_cancelled_dep" }
  | { readonly kind: "wait"; readonly reason: TaskQueueReason }
  | { readonly kind: "start" };

/**
 * Decide what `TaskRunner.#pass` does with a queued run.
 * Precedence: plan withdrawal > broken dependency > `task_busy` > `waiting_deps` > `machine_offline` > start.
 */
export function evaluateQueuedRun(input: QueuedRunInput): QueuedRunDecision {
  if (input.isExecutorLane && input.derivesStatus) {
    return { kind: "withdraw_plan" };
  }
  if (input.waitsForDeps && input.depGate === "broken") {
    return { kind: "block_cancelled_dep" };
  }
  if (workspaceBusy(input.laneBusy, input.reviewGuarded, input.cleanupTaking)) {
    return { kind: "wait", reason: "task_busy" };
  }
  if (input.waitsForDeps && input.depGate === "waiting") {
    return { kind: "wait", reason: "waiting_deps" };
  }
  if (
    !input.machineKnown ||
    (input.isRemoteMachine && input.machineStanding !== "online")
  ) {
    return { kind: "wait", reason: "machine_offline" };
  }
  return { kind: "start" };
}

export interface PendingStartInput {
  readonly hasOpenRunInLane: boolean;
  readonly taskExists: boolean;
  readonly taskArchived: boolean;
  readonly isReviewerLane: boolean;
  readonly derivesStatus: boolean;
  readonly taskStatus: BoardTaskStatus;
  readonly waitingForQuestion: boolean;
  readonly blockedByDependency: boolean;
  readonly depGate: DependencyGateState;
  readonly hasContinuationSession: boolean;
}

export type PendingStartDecision =
  | {
      readonly action: "hold";
      readonly reason:
        | "lane_open"
        | "task_later"
        | "waiting_question"
        | "blocked_by_dep"
        | "broken_dep_without_session";
    }
  | {
      readonly action: "discard";
      readonly reason:
        | "task_missing"
        | "task_archived"
        | "task_is_plan"
        | "task_not_workable";
    }
  | {
      readonly action: "start";
      readonly waitsForDeps: boolean;
    };

/**
 * Decide whether pending lane inputs hold, discard, or enqueue a run.
 * Only input continuing a real session bypasses first-start dependencies.
 */
export function evaluatePendingStart(
  input: PendingStartInput,
): PendingStartDecision {
  if (input.hasOpenRunInLane) {
    return { action: "hold", reason: "lane_open" };
  }
  if (!input.taskExists) {
    return { action: "discard", reason: "task_missing" };
  }
  if (input.taskArchived) {
    return { action: "discard", reason: "task_archived" };
  }
  if (input.isReviewerLane) {
    return { action: "start", waitsForDeps: false };
  }
  if (input.derivesStatus) {
    return { action: "discard", reason: "task_is_plan" };
  }
  if (input.taskStatus === "later") {
    return { action: "hold", reason: "task_later" };
  }
  if (!workable(input.taskStatus)) {
    return { action: "discard", reason: "task_not_workable" };
  }
  if (input.waitingForQuestion) {
    return { action: "hold", reason: "waiting_question" };
  }
  if (input.blockedByDependency) {
    return { action: "hold", reason: "blocked_by_dep" };
  }
  if (
    !input.hasContinuationSession &&
    input.taskStatus === "blocked" &&
    input.depGate === "broken"
  ) {
    return { action: "hold", reason: "broken_dep_without_session" };
  }
  return { action: "start", waitsForDeps: !input.hasContinuationSession };
}

export interface RecoveryInput {
  readonly runStatus: TaskRunStatus;
  readonly role: TaskRunRole;
  readonly isExecutorLane: boolean;
  readonly survivesRestart: boolean;
  readonly isRemoteMachine: boolean;
  readonly localDaemonOnline: boolean;
  readonly localDaemonStanding: MachineStanding;
  readonly hasSessionId: boolean;
  readonly hasNativeSession: boolean;
  readonly reported: boolean;
  readonly asked: boolean;
}

export type RecoveryDecision =
  | { readonly action: "ignore" }
  | { readonly action: "track_away" }
  | { readonly action: "fail_restart"; readonly checkContinuation: boolean };

/** Decide whether an executing run left open across a host restart can reattach or must fail. */
export function evaluateRecovery(input: RecoveryInput): RecoveryDecision {
  if (!isExecutingRunStatus(input.runStatus)) {
    return { action: "ignore" };
  }
  let goesOn = false;
  if (input.survivesRestart) {
    const localBrokerAvailable =
      input.isRemoteMachine ||
      input.localDaemonOnline ||
      input.localDaemonStanding === "trying";
    if (localBrokerAvailable) {
      if (input.runStatus === "running") {
        goesOn = true;
      } else if (
        input.runStatus === "starting" &&
        input.hasSessionId &&
        input.hasNativeSession
      ) {
        goesOn = true;
      }
    }
  }
  if (goesOn) {
    return { action: "track_away" };
  }
  const checkContinuation =
    input.survivesRestart &&
    input.runStatus === "running" &&
    input.role === "executor" &&
    input.isExecutorLane &&
    input.hasSessionId &&
    !input.reported &&
    !input.asked;
  return { action: "fail_restart", checkContinuation };
}

export interface AwayStandingInput {
  readonly runStatus: TaskRunStatus;
  readonly survivesRestart: boolean;
  readonly isRemoteMachine: boolean;
  readonly standing: MachineStanding;
  readonly role: TaskRunRole;
  readonly isExecutorLane: boolean;
  readonly hasSessionId: boolean;
  readonly reported: boolean;
  readonly asked: boolean;
}

export type AwayStandingDecision =
  | { readonly action: "drop" }
  | { readonly action: "wait" }
  | { readonly action: "interrupt_away"; readonly checkContinuation: boolean }
  | { readonly action: "resume" };

/** Decide how a tracked daemon/SSH run reacts when its machine standing changes. */
export function evaluateAwayStanding(
  input: AwayStandingInput,
): AwayStandingDecision {
  if (!isExecutingRunStatus(input.runStatus) || !input.survivesRestart) {
    return { action: "drop" };
  }
  if (input.standing === "trying") {
    return { action: "wait" };
  }
  if (input.standing === "down") {
    const checkContinuation =
      !input.isRemoteMachine &&
      input.runStatus === "running" &&
      input.role === "executor" &&
      input.isExecutorLane &&
      input.hasSessionId &&
      !input.reported &&
      !input.asked;
    return { action: "interrupt_away", checkContinuation };
  }
  return { action: "resume" };
}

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
