/**
 * Independent task verification contracts and pure validity evaluation.
 *
 * Trusted checks are configured by the user on a project (`ProjectVerificationCheck`) and run by
 * the host on its own machine or via the remote daemon on an SSH host, never from Worker-supplied
 * command strings, exit codes, or summary prose. Both the client UI and downstream automation (P4)
 * consume `TaskVerificationEvaluation` and `evaluateTaskVerification`.
 */

export const MAX_PROJECT_CHECKS = 10;
export const MAX_CHECK_NAME_LENGTH = 80;
export const MAX_CHECK_COMMAND_LENGTH = 500;
export const DEFAULT_CHECK_TIMEOUT_MS = 300_000;
export const MAX_CHECK_TIMEOUT_MS = 1_800_000;

export const TASK_VERIFICATION_STATUSES = [
  "passed",
  "failed",
  "unverified",
  "stale",
  "self_reported",
] as const;
export type TaskVerificationStatus =
  (typeof TASK_VERIFICATION_STATUSES)[number];

export const TASK_VERIFICATION_REASONS = [
  "verified",
  "no_project",
  "no_checks_configured",
  "not_run",
  "worker_self_report",
  "check_failed",
  "check_timed_out",
  "check_missing",
  "check_error",
  "changed_during_check",
  "head_changed",
  "staged_changed",
  "unstaged_changed",
  "untracked_changed",
  "check_config_changed",
  "missing_required_check",
  "missing_workspace_check",
  "workspace_unversioned",
  "state_unconfirmable",
  "workspace_missing",
  "machine_offline",
  "remote_unsupported",
] as const;
export type TaskVerificationReason = (typeof TASK_VERIFICATION_REASONS)[number];

export const TASK_VERIFICATION_SOURCES = [
  "project_check",
  "worker_self_report",
] as const;
export type TaskVerificationSource = (typeof TASK_VERIFICATION_SOURCES)[number];

export const TASK_VERIFICATION_OUTCOMES = [
  "passed",
  "failed",
  "timed_out",
  "missing_program",
  "too_much_output",
  "error",
  "self_reported",
] as const;
export type TaskVerificationOutcome =
  (typeof TASK_VERIFICATION_OUTCOMES)[number];

export interface ProjectVerificationCheckInput {
  id?: string | undefined;
  name: string;
  command: string;
  enabled?: boolean | undefined;
  timeoutMs?: number | undefined;
}

export interface ProjectVerificationCheck {
  id: string;
  name: string;
  command: string;
  enabled: boolean;
  timeoutMs: number;
}

export interface VerificationDirtyCounts {
  staged: number;
  unstaged: number;
  untracked: number;
}

/**
 * Deterministic snapshot of a workspace directory's code state.
 * `stateDigest` is null whenever git could not confirm HEAD and every uncommitted file's bytes.
 */
export interface VerificationCodeSnapshot {
  isGit: boolean;
  head: string | null;
  branch: string | null;
  clean: boolean;
  dirty: VerificationDirtyCounts | null;
  stagedDigest: string | null;
  unstagedDigest: string | null;
  untrackedDigest: string | null;
  stateDigest: string | null;
}

export type WorkspaceObservationState =
  | "present"
  | "missing"
  | "offline"
  | "remote_unsupported"
  | "error";

export interface WorkspaceObservation {
  directoryId: string | null;
  path: string | null;
  state: WorkspaceObservationState;
  snapshot: VerificationCodeSnapshot | null;
}

export interface VerificationActorView {
  kind: "user" | "agent" | "system";
  agentId: string | null;
}

export interface TaskVerificationRecordView {
  id: string;
  batchId: string;
  taskId: string;
  runId: string | null;
  projectId: string | null;
  directoryId: string | null;
  machineId: string | null;
  workspacePath: string;
  source: TaskVerificationSource;
  checkId: string | null;
  checkName: string;
  checkCommand: string | null;
  projectChecksVersion: number | null;
  checkConfigDigest: string | null;
  actor: VerificationActorView;
  outcome: TaskVerificationOutcome;
  exitCode: number | null;
  changedDuringRun: boolean;
  before: VerificationCodeSnapshot | null;
  after: VerificationCodeSnapshot | null;
  summary: string;
  startedAt: number;
  finishedAt: number;
  durationMs: number;
}

export interface TaskVerificationBatchView {
  batchId: string;
  taskId: string;
  runId: string | null;
  source: TaskVerificationSource;
  actor: VerificationActorView;
  projectChecksVersion: number | null;
  startedAt: number;
  finishedAt: number;
  durationMs: number;
  records: TaskVerificationRecordView[];
}

export interface TaskCheckEvaluationItem {
  checkId: string;
  checkName: string;
  enabled: boolean;
  required: boolean;
  status: TaskVerificationStatus;
  reason: TaskVerificationReason;
  recordId: string | null;
  verifiedHead: string | null;
}

export interface TaskWorkspaceEvaluationItem {
  directoryId: string | null;
  path: string | null;
  state: WorkspaceObservationState;
  currentHead: string | null;
  clean: boolean | null;
  dirty: VerificationDirtyCounts | null;
}

export interface TaskVerificationEvaluation {
  status: TaskVerificationStatus;
  reason: TaskVerificationReason;
  /** True only when independent checks passed on confirmed snapshots that still match now (and are clean when `requireClean` is set). */
  valid: boolean;
  clean: boolean | null;
  verifiedHead: string | null;
  currentHead: string | null;
  dirty: VerificationDirtyCounts | null;
  passedChecks: number;
  totalChecks: number;
  latestBatchId: string | null;
  checkedAt: number | null;
  canRun: boolean;
  unavailableReason: TaskVerificationReason | null;
  checks: TaskCheckEvaluationItem[];
  workspaces: TaskWorkspaceEvaluationItem[];
}

export interface TaskVerificationBrief {
  status: TaskVerificationStatus;
  reason: TaskVerificationReason;
  valid: boolean;
  verifiedHead: string | null;
  currentHead: string | null;
  clean: boolean | null;
  passedChecks: number;
  totalChecks: number;
  checkedAt: number | null;
  verifying?: boolean | undefined;
}

export interface TaskVerificationSection {
  evaluation: TaskVerificationEvaluation;
  configuredChecks: ProjectVerificationCheck[];
  projectChecksVersion: number;
  verifying: boolean;
  history: TaskVerificationBatchView[];
}

export interface EvaluateVerificationInput {
  hasProject: boolean;
  checksCorrupted?: boolean | undefined;
  configuredChecks: readonly {
    check: ProjectVerificationCheck;
    configDigest: string;
  }[];
  workspaces: readonly WorkspaceObservation[];
  /** Newest record first. */
  records: readonly TaskVerificationRecordView[];
  runCapability: "ready" | "offline" | "remote_unsupported";
  requiredCheckIds?: readonly string[] | undefined;
  requireClean?: boolean | undefined;
}

export function sameVerificationSnapshot(
  left: VerificationCodeSnapshot | null | undefined,
  right: VerificationCodeSnapshot | null | undefined,
): boolean {
  if (!left || !right) return false;
  if (left.stateDigest === null || right.stateDigest === null) return false;
  return left.stateDigest === right.stateDigest;
}

function failureReasonOf(
  outcome: TaskVerificationOutcome,
): TaskVerificationReason {
  switch (outcome) {
    case "timed_out":
      return "check_timed_out";
    case "missing_program":
      return "check_missing";
    case "failed":
      return "check_failed";
    case "too_much_output":
    case "error":
      return "check_error";
    case "passed":
      return "verified";
    case "self_reported":
      return "worker_self_report";
  }
}

function diffReason(
  verified: VerificationCodeSnapshot,
  current: VerificationCodeSnapshot,
): TaskVerificationReason {
  if (current.head !== verified.head) return "head_changed";
  if (
    current.stagedDigest === null ||
    verified.stagedDigest === null ||
    current.unstagedDigest === null ||
    verified.unstagedDigest === null ||
    current.untrackedDigest === null ||
    verified.untrackedDigest === null
  ) {
    return "state_unconfirmable";
  }
  if (current.stagedDigest !== verified.stagedDigest) return "staged_changed";
  if (current.unstagedDigest !== verified.unstagedDigest)
    return "unstaged_changed";
  if (current.untrackedDigest !== verified.untrackedDigest)
    return "untracked_changed";
  return "state_unconfirmable";
}

function dirtyReason(
  snapshot: VerificationCodeSnapshot,
): TaskVerificationReason {
  if (!snapshot.dirty) return "state_unconfirmable";
  if (snapshot.dirty.staged > 0) return "staged_changed";
  if (snapshot.dirty.unstaged > 0) return "unstaged_changed";
  if (snapshot.dirty.untracked > 0) return "untracked_changed";
  return "state_unconfirmable";
}

function workspaceKey(directoryId: string | null, index: number): string {
  return directoryId ?? `__primary_${String(index)}`;
}

/**
 * Pure, side-effect-free validity evaluator shared by the host, client views, and P4 policies.
 * Read/parse/hash failures (`null` digests, missing workspaces, offline SSH) always fail closed.
 */
export function evaluateTaskVerification(
  input: EvaluateVerificationInput,
): TaskVerificationEvaluation {
  const workspaceItems: TaskWorkspaceEvaluationItem[] = input.workspaces.map(
    (ws) => ({
      directoryId: ws.directoryId,
      path: ws.path,
      state: ws.state,
      currentHead: ws.snapshot?.head ?? null,
      clean: ws.snapshot ? ws.snapshot.clean : null,
      dirty: ws.snapshot?.dirty ?? null,
    }),
  );

  const primary = input.workspaces[0];
  const currentHead = primary?.snapshot?.head ?? null;
  const primaryDirty = primary?.snapshot?.dirty ?? null;
  const allClean =
    input.workspaces.length > 0 &&
    input.workspaces.every(
      (ws) => ws.state === "present" && ws.snapshot?.clean === true,
    )
      ? true
      : input.workspaces.some(
            (ws) => ws.state === "present" && ws.snapshot?.clean === false,
          )
        ? false
        : null;

  let unavailableReason: TaskVerificationReason | null = null;
  if (!input.hasProject) {
    unavailableReason = "no_project";
  } else if (input.checksCorrupted === true) {
    unavailableReason = "state_unconfirmable";
  } else if (input.configuredChecks.length === 0) {
    unavailableReason = "no_checks_configured";
  } else if (input.runCapability === "offline") {
    unavailableReason = "machine_offline";
  } else if (input.runCapability === "remote_unsupported") {
    unavailableReason = "remote_unsupported";
  } else if (
    input.workspaces.length === 0 ||
    input.workspaces.some((ws) => ws.state === "missing" || ws.path === null)
  ) {
    unavailableReason = "workspace_missing";
  }
  const canRun = unavailableReason === null;

  const independent = input.records.filter(
    (record) => record.source === "project_check",
  );
  const selfReports = input.records.filter(
    (record) => record.source === "worker_self_report",
  );
  const latestIndependent = independent[0];
  const latestSelfReport = selfReports[0];

  const finish = (
    partial: Pick<
      TaskVerificationEvaluation,
      | "status"
      | "reason"
      | "verifiedHead"
      | "passedChecks"
      | "totalChecks"
      | "latestBatchId"
      | "checkedAt"
      | "checks"
    >,
  ): TaskVerificationEvaluation => ({
    ...partial,
    valid:
      partial.status === "passed" &&
      (input.requireClean !== true || allClean === true),
    clean: allClean,
    currentHead,
    dirty: primaryDirty,
    canRun,
    unavailableReason,
    workspaces: workspaceItems,
  });

  if (!input.hasProject) {
    if (latestSelfReport) {
      return finish({
        status: "self_reported",
        reason: "worker_self_report",
        verifiedHead: null,
        passedChecks: 0,
        totalChecks: 0,
        latestBatchId: latestSelfReport.batchId,
        checkedAt: latestSelfReport.finishedAt,
        checks: [],
      });
    }
    return finish({
      status: "unverified",
      reason: "no_project",
      verifiedHead: null,
      passedChecks: 0,
      totalChecks: 0,
      latestBatchId: null,
      checkedAt: null,
      checks: [],
    });
  }

  if (input.checksCorrupted === true) {
    return finish({
      status: latestIndependent ? "stale" : "unverified",
      reason: "state_unconfirmable",
      verifiedHead: latestIndependent?.after?.head ?? null,
      passedChecks: 0,
      totalChecks: 0,
      latestBatchId: latestIndependent?.batchId ?? null,
      checkedAt: latestIndependent?.finishedAt ?? null,
      checks: [],
    });
  }

  const byId = new Map(
    input.configuredChecks.map((entry) => [entry.check.id, entry]),
  );

  // Determine which checks are required for a full pass.
  let requiredIds: Set<string>;
  let missingConfiguredRequirement = false;
  if (input.requiredCheckIds !== undefined) {
    requiredIds = new Set(input.requiredCheckIds);
    for (const id of requiredIds) {
      if (!byId.has(id)) missingConfiguredRequirement = true;
    }
  } else {
    const enabled = input.configuredChecks.filter(
      (entry) => entry.check.enabled,
    );
    if (enabled.length > 0) {
      requiredIds = new Set(enabled.map((entry) => entry.check.id));
    } else if (input.configuredChecks.length > 0 && latestIndependent) {
      const latestBatchRecords = independent.filter(
        (r) => r.batchId === latestIndependent.batchId && r.checkId !== null,
      );
      const fromLatest = latestBatchRecords
        .map((r) => r.checkId)
        .filter((id): id is string => id !== null && byId.has(id));
      requiredIds = new Set(fromLatest);
    } else {
      requiredIds = new Set();
    }
  }

  if (input.configuredChecks.length === 0) {
    if (latestIndependent) {
      return finish({
        status: "stale",
        reason: "check_config_changed",
        verifiedHead: latestIndependent.after?.head ?? null,
        passedChecks: 0,
        totalChecks: 0,
        latestBatchId: latestIndependent.batchId,
        checkedAt: latestIndependent.finishedAt,
        checks: [],
      });
    }
    if (missingConfiguredRequirement) {
      return finish({
        status: "unverified",
        reason: "missing_required_check",
        verifiedHead: null,
        passedChecks: 0,
        totalChecks: input.requiredCheckIds?.length ?? 0,
        latestBatchId: null,
        checkedAt: null,
        checks: [],
      });
    }
    if (latestSelfReport) {
      return finish({
        status: "self_reported",
        reason: "worker_self_report",
        verifiedHead: null,
        passedChecks: 0,
        totalChecks: 0,
        latestBatchId: latestSelfReport.batchId,
        checkedAt: latestSelfReport.finishedAt,
        checks: [],
      });
    }
    return finish({
      status: "unverified",
      reason: "no_checks_configured",
      verifiedHead: null,
      passedChecks: 0,
      totalChecks: 0,
      latestBatchId: null,
      checkedAt: null,
      checks: [],
    });
  }

  if (independent.length === 0) {
    const emptyChecks: TaskCheckEvaluationItem[] = input.configuredChecks.map(
      ({ check }) => ({
        checkId: check.id,
        checkName: check.name,
        enabled: check.enabled,
        required: requiredIds.has(check.id),
        status: "unverified",
        reason: "not_run",
        recordId: null,
        verifiedHead: null,
      }),
    );
    if (latestSelfReport) {
      return finish({
        status: "self_reported",
        reason: "worker_self_report",
        verifiedHead: null,
        passedChecks: 0,
        totalChecks: requiredIds.size,
        latestBatchId: latestSelfReport.batchId,
        checkedAt: latestSelfReport.finishedAt,
        checks: emptyChecks,
      });
    }
    const initialReason: TaskVerificationReason =
      input.runCapability === "offline"
        ? "machine_offline"
        : input.runCapability === "remote_unsupported"
          ? "remote_unsupported"
          : missingConfiguredRequirement
            ? "missing_required_check"
            : "not_run";
    return finish({
      status: "unverified",
      reason: initialReason,
      verifiedHead: null,
      passedChecks: 0,
      totalChecks: Math.max(
        requiredIds.size,
        input.requiredCheckIds?.length ?? 0,
      ),
      latestBatchId: null,
      checkedAt: null,
      checks: emptyChecks,
    });
  }

  // Evaluate one configured check across every workspace of the task.
  const evaluateOneCheck = (entry: {
    check: ProjectVerificationCheck;
    configDigest: string;
  }): TaskCheckEvaluationItem => {
    const { check, configDigest } = entry;
    const required = requiredIds.has(check.id);
    const ofCheck = independent.filter((r) => r.checkId === check.id);
    const newest = ofCheck[0];
    if (!newest) {
      return {
        checkId: check.id,
        checkName: check.name,
        enabled: check.enabled,
        required,
        status: "unverified",
        reason: "not_run",
        recordId: null,
        verifiedHead: null,
      };
    }

    if (input.workspaces.length === 0) {
      if (newest.outcome !== "passed") {
        return {
          checkId: check.id,
          checkName: check.name,
          enabled: check.enabled,
          required,
          status: "failed",
          reason: failureReasonOf(newest.outcome),
          recordId: newest.id,
          verifiedHead: newest.after?.head ?? null,
        };
      }
      return {
        checkId: check.id,
        checkName: check.name,
        enabled: check.enabled,
        required,
        status: "stale",
        reason: "workspace_missing",
        recordId: newest.id,
        verifiedHead: newest.after?.head ?? null,
      };
    }

    let primaryVerifiedHead: string | null = null;
    for (const [index, ws] of input.workspaces.entries()) {
      const wsRecord =
        input.workspaces.length === 1 &&
        (ws.directoryId === null || newest.directoryId === null)
          ? newest
          : ofCheck.find(
              (r) =>
                workspaceKey(r.directoryId, index) ===
                workspaceKey(ws.directoryId, index),
            );
      if (!wsRecord) {
        return {
          checkId: check.id,
          checkName: check.name,
          enabled: check.enabled,
          required,
          status: "unverified",
          reason: "missing_workspace_check",
          recordId: newest.id,
          verifiedHead: primaryVerifiedHead,
        };
      }
      if (index === 0) primaryVerifiedHead = wsRecord.after?.head ?? null;

      if (wsRecord.outcome !== "passed") {
        return {
          checkId: check.id,
          checkName: check.name,
          enabled: check.enabled,
          required,
          status: "failed",
          reason: failureReasonOf(wsRecord.outcome),
          recordId: wsRecord.id,
          verifiedHead: primaryVerifiedHead,
        };
      }
      if (
        wsRecord.checkConfigDigest === null ||
        wsRecord.checkConfigDigest !== configDigest
      ) {
        return {
          checkId: check.id,
          checkName: check.name,
          enabled: check.enabled,
          required,
          status: "stale",
          reason: "check_config_changed",
          recordId: wsRecord.id,
          verifiedHead: primaryVerifiedHead,
        };
      }
      if (
        wsRecord.changedDuringRun ||
        (wsRecord.before !== null &&
          wsRecord.after !== null &&
          wsRecord.before.stateDigest !== null &&
          wsRecord.after.stateDigest !== null &&
          wsRecord.before.stateDigest !== wsRecord.after.stateDigest)
      ) {
        return {
          checkId: check.id,
          checkName: check.name,
          enabled: check.enabled,
          required,
          status: "stale",
          reason: "changed_during_check",
          recordId: wsRecord.id,
          verifiedHead: primaryVerifiedHead,
        };
      }
      if (
        wsRecord.before === null ||
        wsRecord.after === null ||
        !wsRecord.after.isGit ||
        wsRecord.after.head === null
      ) {
        return {
          checkId: check.id,
          checkName: check.name,
          enabled: check.enabled,
          required,
          status: "unverified",
          reason: "workspace_unversioned",
          recordId: wsRecord.id,
          verifiedHead: null,
        };
      }
      if (
        wsRecord.before.stateDigest === null ||
        wsRecord.after.stateDigest === null
      ) {
        return {
          checkId: check.id,
          checkName: check.name,
          enabled: check.enabled,
          required,
          status: "unverified",
          reason: "state_unconfirmable",
          recordId: wsRecord.id,
          verifiedHead: primaryVerifiedHead,
        };
      }
      if (ws.state === "offline" || input.runCapability === "offline") {
        return {
          checkId: check.id,
          checkName: check.name,
          enabled: check.enabled,
          required,
          status: "stale",
          reason: "machine_offline",
          recordId: wsRecord.id,
          verifiedHead: primaryVerifiedHead,
        };
      }
      if (ws.state === "remote_unsupported") {
        return {
          checkId: check.id,
          checkName: check.name,
          enabled: check.enabled,
          required,
          status: "stale",
          reason: "remote_unsupported",
          recordId: wsRecord.id,
          verifiedHead: primaryVerifiedHead,
        };
      }
      if (ws.state === "missing") {
        return {
          checkId: check.id,
          checkName: check.name,
          enabled: check.enabled,
          required,
          status: "stale",
          reason: "workspace_missing",
          recordId: wsRecord.id,
          verifiedHead: primaryVerifiedHead,
        };
      }
      if (
        ws.state === "error" ||
        ws.snapshot === null ||
        ws.snapshot.stateDigest === null
      ) {
        return {
          checkId: check.id,
          checkName: check.name,
          enabled: check.enabled,
          required,
          status: "stale",
          reason: "state_unconfirmable",
          recordId: wsRecord.id,
          verifiedHead: primaryVerifiedHead,
        };
      }
      if (!sameVerificationSnapshot(wsRecord.after, ws.snapshot)) {
        return {
          checkId: check.id,
          checkName: check.name,
          enabled: check.enabled,
          required,
          status: "stale",
          reason: diffReason(wsRecord.after, ws.snapshot),
          recordId: wsRecord.id,
          verifiedHead: primaryVerifiedHead,
        };
      }
      if (input.requireClean === true && !ws.snapshot.clean) {
        return {
          checkId: check.id,
          checkName: check.name,
          enabled: check.enabled,
          required,
          status: "stale",
          reason: dirtyReason(ws.snapshot),
          recordId: wsRecord.id,
          verifiedHead: primaryVerifiedHead,
        };
      }
    }

    return {
      checkId: check.id,
      checkName: check.name,
      enabled: check.enabled,
      required,
      status: "passed",
      reason: "verified",
      recordId: newest.id,
      verifiedHead: primaryVerifiedHead,
    };
  };

  const checkItems = input.configuredChecks.map(evaluateOneCheck);

  // Also check if the latest independent batch ran a check that was later removed from project config,
  // or failed on an optional check.
  if (latestIndependent) {
    const latestBatch = independent.filter(
      (r) => r.batchId === latestIndependent.batchId,
    );
    const failedInLatest = latestBatch.find((r) => r.outcome !== "passed");
    if (
      failedInLatest &&
      (failedInLatest.checkId === null || !byId.has(failedInLatest.checkId))
    ) {
      return finish({
        status: "failed",
        reason: failureReasonOf(failedInLatest.outcome),
        verifiedHead: failedInLatest.after?.head ?? null,
        passedChecks: checkItems.filter(
          (c) => c.required && c.status === "passed",
        ).length,
        totalChecks: Math.max(requiredIds.size, 1),
        latestBatchId: latestIndependent.batchId,
        checkedAt: latestIndependent.finishedAt,
        checks: checkItems,
      });
    }
    const removedCheckRecord = latestBatch.find(
      (r) => r.checkId !== null && !byId.has(r.checkId),
    );
    if (removedCheckRecord && requiredIds.size === 0) {
      return finish({
        status: "stale",
        reason: "check_config_changed",
        verifiedHead: removedCheckRecord.after?.head ?? null,
        passedChecks: 0,
        totalChecks: 0,
        latestBatchId: latestIndependent.batchId,
        checkedAt: latestIndependent.finishedAt,
        checks: checkItems,
      });
    }
  }

  const requiredItems = checkItems.filter((item) => item.required);
  const passedChecks = requiredItems.filter(
    (item) => item.status === "passed",
  ).length;
  const totalChecks =
    input.requiredCheckIds !== undefined
      ? input.requiredCheckIds.length
      : requiredItems.length;

  // Priority across evaluated checks:
  // 1. Any failed check in requiredItems (or in latestBatch if user ran an optional check that failed)
  const failedRequired = requiredItems.find((item) => item.status === "failed");
  if (failedRequired) {
    return finish({
      status: "failed",
      reason: failedRequired.reason,
      verifiedHead: failedRequired.verifiedHead,
      passedChecks,
      totalChecks,
      latestBatchId: latestIndependent?.batchId ?? null,
      checkedAt: latestIndependent?.finishedAt ?? null,
      checks: checkItems,
    });
  }
  const latestBatchIds = new Set(
    latestIndependent
      ? independent
          .filter((r) => r.batchId === latestIndependent.batchId)
          .map((r) => r.checkId)
      : [],
  );
  const failedOptionalLatest = checkItems.find(
    (item) => latestBatchIds.has(item.checkId) && item.status === "failed",
  );
  if (failedOptionalLatest) {
    return finish({
      status: "failed",
      reason: failedOptionalLatest.reason,
      verifiedHead: failedOptionalLatest.verifiedHead,
      passedChecks,
      totalChecks,
      latestBatchId: latestIndependent?.batchId ?? null,
      checkedAt: latestIndependent?.finishedAt ?? null,
      checks: checkItems,
    });
  }

  // 2. Any stale required check
  const staleRequired = requiredItems.find((item) => item.status === "stale");
  if (staleRequired) {
    return finish({
      status: "stale",
      reason: staleRequired.reason,
      verifiedHead: staleRequired.verifiedHead,
      passedChecks,
      totalChecks,
      latestBatchId: latestIndependent?.batchId ?? null,
      checkedAt: latestIndependent?.finishedAt ?? null,
      checks: checkItems,
    });
  }

  // 3. Missing configured required check id (e.g. P4 policy references a deleted check id)
  if (missingConfiguredRequirement) {
    return finish({
      status: "unverified",
      reason: "missing_required_check",
      verifiedHead: requiredItems[0]?.verifiedHead ?? null,
      passedChecks,
      totalChecks,
      latestBatchId: latestIndependent?.batchId ?? null,
      checkedAt: latestIndependent?.finishedAt ?? null,
      checks: checkItems,
    });
  }

  // 4. Unverified required check (not run yet, unversioned workspace, or missing workspace check)
  const unverifiedRequired = requiredItems.find(
    (item) => item.status === "unverified",
  );
  if (unverifiedRequired) {
    const reason: TaskVerificationReason =
      unverifiedRequired.reason === "not_run" && passedChecks > 0
        ? "missing_required_check"
        : unverifiedRequired.reason;
    return finish({
      status: "unverified",
      reason,
      verifiedHead:
        requiredItems.find((item) => item.verifiedHead !== null)
          ?.verifiedHead ?? null,
      passedChecks,
      totalChecks,
      latestBatchId: latestIndependent?.batchId ?? null,
      checkedAt: latestIndependent?.finishedAt ?? null,
      checks: checkItems,
    });
  }

  if (requiredItems.length === 0) {
    return finish({
      status: "unverified",
      reason: "not_run",
      verifiedHead: null,
      passedChecks: 0,
      totalChecks: 0,
      latestBatchId: latestIndependent?.batchId ?? null,
      checkedAt: latestIndependent?.finishedAt ?? null,
      checks: checkItems,
    });
  }

  return finish({
    status: "passed",
    reason: "verified",
    verifiedHead: requiredItems[0]?.verifiedHead ?? null,
    passedChecks,
    totalChecks,
    latestBatchId: latestIndependent?.batchId ?? null,
    checkedAt: latestIndependent?.finishedAt ?? null,
    checks: checkItems,
  });
}

export function briefOfEvaluation(
  evaluation: TaskVerificationEvaluation,
  verifying = false,
): TaskVerificationBrief {
  return {
    status: evaluation.status,
    reason: evaluation.reason,
    valid: evaluation.valid,
    verifiedHead: evaluation.verifiedHead,
    currentHead: evaluation.currentHead,
    clean: evaluation.clean,
    passedChecks: evaluation.passedChecks,
    totalChecks: evaluation.totalChecks,
    checkedAt: evaluation.checkedAt,
    ...(verifying ? { verifying: true } : {}),
  };
}
