// Scalar Wasm adapter for native/core/tasks.blood.
// All inputs are flat enums/booleans/f64 counts (zero heap allocations, zero string copies)
// and all unknown input enums or Wasm return codes fail closed with RangeError.

const TASK_STATUS = {
  backlog: 0,
  todo: 1,
  in_progress: 2,
  in_review: 3,
  later: 4,
  done: 5,
  blocked: 6,
  cancelled: 7,
};

const RUN_STATUS = {
  queued: 0,
  starting: 1,
  running: 2,
  completed: 3,
  failed: 4,
  interrupted: 5,
};

const RUN_ROLE = {
  executor: 0,
  reviewer: 1,
  bug_review: 2,
};

const DEP_GATE = {
  resolved: 0,
  waiting: 1,
  broken: 2,
};

const STANDING = {
  online: 0,
  trying: 1,
  down: 2,
};

const FACTS_STATE = {
  present: 1,
  missing: 2,
  unreadable: 3,
};

const QUEUED_DECISIONS = [
  { kind: "start" },
  { kind: "wait", reason: "task_busy" },
  { kind: "wait", reason: "waiting_deps" },
  { kind: "wait", reason: "machine_offline" },
  { kind: "block_cancelled_dep" },
  { kind: "withdraw_plan" },
];

const PENDING_DECISIONS = [
  { action: "start", waitsForDeps: false },
  { action: "start", waitsForDeps: true },
  { action: "hold", reason: "lane_open" },
  { action: "hold", reason: "task_later" },
  { action: "hold", reason: "waiting_question" },
  { action: "hold", reason: "blocked_by_dep" },
  { action: "hold", reason: "broken_dep_without_session" },
  { action: "discard", reason: "task_missing" },
  { action: "discard", reason: "task_archived" },
  { action: "discard", reason: "task_is_plan" },
  { action: "discard", reason: "task_not_workable" },
];

const RECOVERY_DECISIONS = [
  { action: "ignore" },
  { action: "track_away" },
  { action: "fail_restart", checkContinuation: false },
  { action: "fail_restart", checkContinuation: true },
];

const AWAY_DECISIONS = [
  { action: "drop" },
  { action: "wait" },
  { action: "resume" },
  { action: "interrupt_away", checkContinuation: false },
  { action: "interrupt_away", checkContinuation: true },
];

const VERDICT_SIMPLE = [
  { action: "remove", rule: "finished" },
  { action: "remove", rule: "merged" },
  { action: "remove", rule: "idle" },
  { action: "keep", cause: "machine-offline" },
  { action: "keep", cause: "missing" },
  { action: "keep", cause: "run-going" },
  { action: "keep", cause: "unreadable" },
  { action: "keep", cause: "leftover" },
  { action: "keep", cause: "rules-off" },
  { action: "keep", cause: "no-rule-matched" },
  { action: "keep", cause: "uncommitted", rule: "finished" },
  { action: "keep", cause: "uncommitted", rule: "merged" },
  { action: "keep", cause: "uncommitted", rule: "idle" },
  { action: "keep", cause: "ignored-files", rule: "finished" },
  { action: "keep", cause: "ignored-files", rule: "merged" },
  { action: "keep", cause: "ignored-files", rule: "idle" },
];

function codeOf(table, value, label) {
  const code = Object.hasOwn(table, value) ? table[value] : undefined;
  if (code === undefined) {
    throw new RangeError(`Unknown ${label}: ${String(value)}`);
  }
  return code;
}

function decode(table, code, label) {
  const value = table[code];
  if (value === undefined) {
    throw new RangeError(`Unknown ${label} code: ${String(code)}`);
  }
  return { ...value };
}

export function createTaskRules(api) {
  return {
    taskQueuedDecision(input) {
      const code = api.yuki_task_queued(
        Number(input.isExecutorLane),
        Number(input.derivesStatus),
        Number(input.waitsForDeps),
        codeOf(DEP_GATE, input.depGate, "depGate"),
        Number(input.laneBusy),
        Number(input.reviewGuarded),
        Number(input.cleanupTaking),
        Number(input.machineKnown),
        Number(input.isRemoteMachine),
        codeOf(STANDING, input.machineStanding, "machineStanding"),
      );
      return decode(QUEUED_DECISIONS, code, "taskQueuedDecision");
    },

    taskPendingDecision(input) {
      const code = api.yuki_task_pending(
        Number(input.hasOpenRunInLane),
        Number(input.taskExists),
        Number(input.taskArchived),
        Number(input.isReviewerLane),
        Number(input.derivesStatus),
        codeOf(TASK_STATUS, input.taskStatus, "taskStatus"),
        Number(input.waitingForQuestion),
        Number(input.blockedByDependency),
        codeOf(DEP_GATE, input.depGate, "depGate"),
        Number(input.hasContinuationSession),
      );
      return decode(PENDING_DECISIONS, code, "taskPendingDecision");
    },

    taskRecoveryDecision(input) {
      const code = api.yuki_task_recovery(
        codeOf(RUN_STATUS, input.runStatus, "runStatus"),
        codeOf(RUN_ROLE, input.role, "role"),
        Number(input.isExecutorLane),
        Number(input.survivesRestart),
        Number(input.isRemoteMachine),
        Number(input.localDaemonOnline),
        codeOf(STANDING, input.localDaemonStanding, "localDaemonStanding"),
        Number(input.hasSessionId),
        Number(input.hasNativeSession),
        Number(input.reported),
        Number(input.asked),
      );
      return decode(RECOVERY_DECISIONS, code, "taskRecoveryDecision");
    },

    taskAwayDecision(input) {
      const code = api.yuki_task_away(
        codeOf(RUN_STATUS, input.runStatus, "runStatus"),
        Number(input.survivesRestart),
        Number(input.isRemoteMachine),
        codeOf(STANDING, input.standing, "standing"),
        codeOf(RUN_ROLE, input.role, "role"),
        Number(input.isExecutorLane),
        Number(input.hasSessionId),
        Number(input.reported),
        Number(input.asked),
      );
      return decode(AWAY_DECISIONS, code, "taskAwayDecision");
    },

    workspaceCleanupVerdict(input) {
      const factsState =
        input.factsState === null
          ? 0
          : codeOf(FACTS_STATE, input.factsState, "factsState");
      const taskStatus =
        input.taskStatus === null
          ? 0
          : codeOf(TASK_STATUS, input.taskStatus, "taskStatus");
      const hasMerged = input.mergedDays !== null;
      const hasIdle = input.idleDays !== null;
      const mergedDays = hasMerged ? input.mergedDays : 0;
      const idleDays = hasIdle ? input.idleDays : 0;
      const code = api.yuki_workspace_verdict(
        Number(input.isLeftover),
        Number(input.machineOnline),
        factsState,
        Number(input.hasTask),
        taskStatus,
        Number(input.archived),
        Number(input.hasChildren),
        Number(input.running),
        Number(input.finishedOn),
        Number(hasMerged),
        mergedDays,
        Number(hasIdle),
        idleDays,
        Number(input.keepIgnoredFiles),
        Number(input.aheadZero),
        Number(input.clean),
        Number(input.ignoredAtRisk),
        input.quietDays,
      );
      if (code === 16) {
        return {
          action: "keep",
          cause: "waiting",
          rule: "merged",
          waiting: { elapsedDays: input.quietDays, afterDays: mergedDays },
        };
      }
      if (code === 17) {
        return {
          action: "keep",
          cause: "waiting",
          rule: "idle",
          waiting: { elapsedDays: input.quietDays, afterDays: idleDays },
        };
      }
      return decode(VERDICT_SIMPLE, code, "workspaceCleanupVerdict");
    },
  };
}
