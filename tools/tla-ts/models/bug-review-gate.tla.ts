// One task, two rounds, arbitrary scheduling of cleanup, steer, stop, writes and verdicts.
// A stopping process still owns the lease until it drains and verifies the tree.
import {
  workspaceBusy,
  reviewPhase,
  BUG_REVIEW_TOOL,
} from "../../../apps/host/src/tasks/bug-review-gate.ts";

let executor = true;
let queued = false;
let reviewer = false;
let guarded = false;
let dirty = false;
let cleanup = false;
let round = 0;
let repair = false;
let steering = false;
let closing = false;
let closed = false;
let reported = false;
let terminal = false;
let escaped = false;
let verdict = "";
let stopping = false;

export const finishTask = () => {
  if (!executor || reported) {
    return;
  }
  reported = true;
  round += 1;
  queued = true;
};
// Reporting does not stop a process. It can still hold the checkout until exit.
export const executorExit = () => {
  if (!reported) {
    return;
  }
  executor = false;
  reported = false;
};
export const takeWorkspace = () => {
  if (!workspaceBusy(executor || reviewer, guarded, cleanup)) {
    cleanup = true;
  }
};
export const releaseWorkspace = () => {
  cleanup = false;
};
export const startReview = () => {
  if (!queued || workspaceBusy(executor || reviewer, guarded, cleanup)) {
    return;
  }
  queued = false;
  reviewer = true;
  guarded = true;
};
export const write = () => {
  if (reviewer) {
    dirty = true;
  }
};
export const call = (
  tool:
    | "submit_bug_review"
    | "ask_user"
    | "draft_task"
    | "create_subtask"
    | "report_to_leader"
    | "ask_leader"
    | "comment_task"
    | "message_worker"
    | "finish_task"
    | "update_task",
  clean: boolean,
) => {
  if (!reviewer || stopping || verdict !== "" || tool !== BUG_REVIEW_TOOL) {
    return;
  }
  if (tool !== "submit_bug_review") {
    escaped = true;
  }
  verdict = clean ? "clean" : "needs_fix";
};
export const drain = (failure: boolean) => {
  if (!reviewer) {
    return;
  }
  reviewer = false;
  if (failure) {
    verdict = "";
  }
};
export const steer = () => {
  if (closing || terminal || (executor && !reported)) {
    return;
  }
  steering = true;
  stopping = true;
  repair = false;
  queued = false;
  round = 0;
};
export const verify = () => {
  if (reviewer || !guarded) {
    return;
  }
  guarded = false;
  dirty = false;
  if (closing) {
    closed = true;
  }
  if (!stopping) {
    const phase = reviewPhase(round, 2, verdict, verdict === "");
    repair = phase === "waiting_fix";
    terminal = !repair;
  }
  verdict = "";
};
export const startExecutor = () => {
  if (
    (!steering && !repair) ||
    workspaceBusy(executor || reviewer, guarded, cleanup)
  ) {
    return;
  }
  executor = true;
  steering = false;
  stopping = false;
  repair = false;
};
export const timeout = () => {
  if (stopping || (!queued && !reviewer)) {
    return;
  }
  stopping = true;
  terminal = true;
  queued = false;
};
export const cancel = () => {
  closing = true;
  reported = false;
  stopping = true;
  queued = false;
  executor = false;
  repair = false;
  steering = false;
  if (!guarded) {
    closed = true;
  }
};
export const MutualExclusionOnWorktree = () =>
  !(executor && reviewer) && !(cleanup && (executor || reviewer || guarded));
export const BoundedPingPong = () =>
  round >= 0 && round <= 2 && (!repair || round < 2);
export const NoCrossLevelEscape = () => !escaped;
export const SnapshotIntegrity = () => !dirty || (guarded && !executor);
export const HumanSteerPreemption = () =>
  !(steering && executor && !reported) &&
  (!steering || (!queued && stopping)) &&
  !(executor && guarded);
export const NoOrphanReviewRun = () =>
  !(closed && (queued || reviewer || guarded)) &&
  (!closing || (stopping && !queued && !steering && !repair && !executor)) &&
  (!reviewer || guarded);
