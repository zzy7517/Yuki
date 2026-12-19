import { describe, expect, it } from "vitest";
import {
  briefOfEvaluation,
  evaluateTaskVerification,
  sameVerificationSnapshot,
  type ProjectVerificationCheck,
  type TaskVerificationRecordView,
  type VerificationCodeSnapshot,
  type WorkspaceObservation,
} from "../src/index";

const HEAD_A = "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111";
const HEAD_B = "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222";

function cleanSnap(head: string): VerificationCodeSnapshot {
  return {
    isGit: true,
    head,
    branch: "yuki/task-1",
    clean: true,
    dirty: { staged: 0, unstaged: 0, untracked: 0 },
    stagedDigest: "",
    unstagedDigest: "",
    untrackedDigest: "",
    stateDigest: `digest:clean:${head}`,
  };
}

function dirtySnap(
  head: string,
  parts: {
    staged?: string;
    unstaged?: string;
    untracked?: string;
    counts?: { staged: number; unstaged: number; untracked: number };
  },
): VerificationCodeSnapshot {
  const staged = parts.staged ?? "";
  const unstaged = parts.unstaged ?? "";
  const untracked = parts.untracked ?? "";
  return {
    isGit: true,
    head,
    branch: "yuki/task-1",
    clean: false,
    dirty: parts.counts ?? {
      staged: staged ? 1 : 0,
      unstaged: unstaged ? 1 : 0,
      untracked: untracked ? 1 : 0,
    },
    stagedDigest: staged,
    unstagedDigest: unstaged,
    untrackedDigest: untracked,
    stateDigest: `digest:${head}:${staged}:${unstaged}:${untracked}`,
  };
}

const CHECK_GATE: ProjectVerificationCheck = {
  id: "c-gate",
  name: "Gate",
  command: "pnpm run check",
  enabled: true,
  timeoutMs: 60_000,
};

const CHECK_E2E: ProjectVerificationCheck = {
  id: "c-e2e",
  name: "E2E",
  command: "pnpm run test:e2e",
  enabled: true,
  timeoutMs: 60_000,
};

function makeRecord(
  overrides: Partial<TaskVerificationRecordView> = {},
): TaskVerificationRecordView {
  const snap = cleanSnap(HEAD_A);
  return {
    id: "rec-1",
    batchId: "batch-1",
    taskId: "t-1",
    runId: "run-1",
    projectId: "proj-1",
    directoryId: "dir-1",
    machineId: "m-local",
    workspacePath: "/tmp/worktrees/task-1",
    source: "project_check",
    checkId: CHECK_GATE.id,
    checkName: CHECK_GATE.name,
    checkCommand: CHECK_GATE.command,
    projectChecksVersion: 1,
    checkConfigDigest: "cfg-gate-v1",
    actor: { kind: "user", agentId: null },
    outcome: "passed",
    exitCode: 0,
    changedDuringRun: false,
    before: snap,
    after: snap,
    summary: "All checks green",
    startedAt: 1_000,
    finishedAt: 2_000,
    durationMs: 1_000,
    ...overrides,
  };
}

function presentWs(
  snapshot: VerificationCodeSnapshot | null,
  directoryId = "dir-1",
): WorkspaceObservation {
  return {
    directoryId,
    path: `/tmp/worktrees/${directoryId}`,
    state: "present",
    snapshot,
  };
}

describe("evaluateTaskVerification", () => {
  it("never treats null stateDigests as equal", () => {
    const unknownA: VerificationCodeSnapshot = {
      ...cleanSnap(HEAD_A),
      stateDigest: null,
    };
    const unknownB: VerificationCodeSnapshot = {
      ...cleanSnap(HEAD_A),
      stateDigest: null,
    };
    expect(sameVerificationSnapshot(unknownA, unknownB)).toBe(false);
    expect(sameVerificationSnapshot(null, null)).toBe(false);
  });

  it("distinguishes unconfigured projects, unrun checks, and worker self-reports", () => {
    const noChecks = evaluateTaskVerification({
      hasProject: true,
      configuredChecks: [],
      workspaces: [presentWs(cleanSnap(HEAD_A))],
      records: [],
      runCapability: "ready",
    });
    expect(noChecks.status).toBe("unverified");
    expect(noChecks.reason).toBe("no_checks_configured");
    expect(noChecks.valid).toBe(false);
    expect(noChecks.canRun).toBe(false);

    const notRun = evaluateTaskVerification({
      hasProject: true,
      configuredChecks: [{ check: CHECK_GATE, configDigest: "cfg-gate-v1" }],
      workspaces: [presentWs(cleanSnap(HEAD_A))],
      records: [],
      runCapability: "ready",
    });
    expect(notRun.status).toBe("unverified");
    expect(notRun.reason).toBe("not_run");
    expect(notRun.valid).toBe(false);
    expect(notRun.canRun).toBe(true);

    const selfReport = makeRecord({
      id: "rec-self",
      source: "worker_self_report",
      checkId: null,
      checkName: "Executor self-report",
      checkCommand: null,
      checkConfigDigest: null,
      outcome: "self_reported",
      exitCode: null,
    });
    const onlySelf = evaluateTaskVerification({
      hasProject: true,
      configuredChecks: [{ check: CHECK_GATE, configDigest: "cfg-gate-v1" }],
      workspaces: [presentWs(cleanSnap(HEAD_A))],
      records: [selfReport],
      runCapability: "ready",
    });
    expect(onlySelf.status).toBe("self_reported");
    expect(onlySelf.reason).toBe("worker_self_report");
    expect(onlySelf.valid).toBe(false);
  });

  it("reports passed when all enabled checks match the current clean snapshot", () => {
    const rec = makeRecord();
    const verdict = evaluateTaskVerification({
      hasProject: true,
      configuredChecks: [{ check: CHECK_GATE, configDigest: "cfg-gate-v1" }],
      workspaces: [presentWs(cleanSnap(HEAD_A))],
      records: [rec],
      runCapability: "ready",
    });
    expect(verdict.status).toBe("passed");
    expect(verdict.reason).toBe("verified");
    expect(verdict.valid).toBe(true);
    expect(verdict.clean).toBe(true);
    expect(verdict.verifiedHead).toBe(HEAD_A);
    expect(verdict.currentHead).toBe(HEAD_A);
    expect(briefOfEvaluation(verdict, true).verifying).toBe(true);
  });

  it("marks HEAD, staged, unstaged, untracked, and mid-run mutations as stale", () => {
    const rec = makeRecord();

    const headMoved = evaluateTaskVerification({
      hasProject: true,
      configuredChecks: [{ check: CHECK_GATE, configDigest: "cfg-gate-v1" }],
      workspaces: [presentWs(cleanSnap(HEAD_B))],
      records: [rec],
      runCapability: "ready",
    });
    expect(headMoved.status).toBe("stale");
    expect(headMoved.reason).toBe("head_changed");
    expect(headMoved.valid).toBe(false);

    const stagedChanged = evaluateTaskVerification({
      hasProject: true,
      configuredChecks: [{ check: CHECK_GATE, configDigest: "cfg-gate-v1" }],
      workspaces: [presentWs(dirtySnap(HEAD_A, { staged: "idx-v2" }))],
      records: [rec],
      runCapability: "ready",
    });
    expect(stagedChanged.status).toBe("stale");
    expect(stagedChanged.reason).toBe("staged_changed");

    const unstagedChanged = evaluateTaskVerification({
      hasProject: true,
      configuredChecks: [{ check: CHECK_GATE, configDigest: "cfg-gate-v1" }],
      workspaces: [presentWs(dirtySnap(HEAD_A, { unstaged: "wt-v2" }))],
      records: [rec],
      runCapability: "ready",
    });
    expect(unstagedChanged.status).toBe("stale");
    expect(unstagedChanged.reason).toBe("unstaged_changed");

    const untrackedChanged = evaluateTaskVerification({
      hasProject: true,
      configuredChecks: [{ check: CHECK_GATE, configDigest: "cfg-gate-v1" }],
      workspaces: [presentWs(dirtySnap(HEAD_A, { untracked: "new-file-v1" }))],
      records: [rec],
      runCapability: "ready",
    });
    expect(untrackedChanged.status).toBe("stale");
    expect(untrackedChanged.reason).toBe("untracked_changed");

    // Dirty file content modified from v1 to v2 while dirty count stays 1:
    const dirtyV1 = dirtySnap(HEAD_A, { unstaged: "wt-v1" });
    const dirtyV2 = dirtySnap(HEAD_A, { unstaged: "wt-v2" });
    const dirtyEdited = evaluateTaskVerification({
      hasProject: true,
      configuredChecks: [{ check: CHECK_GATE, configDigest: "cfg-gate-v1" }],
      workspaces: [presentWs(dirtyV2)],
      records: [makeRecord({ before: dirtyV1, after: dirtyV1 })],
      runCapability: "ready",
    });
    expect(dirtyEdited.status).toBe("stale");
    expect(dirtyEdited.reason).toBe("unstaged_changed");

    // requireClean option for P4 auto-merge rejects dirty working trees even when unchanged:
    const dirtySameForMerge = evaluateTaskVerification({
      hasProject: true,
      configuredChecks: [{ check: CHECK_GATE, configDigest: "cfg-gate-v1" }],
      workspaces: [presentWs(dirtyV1)],
      records: [makeRecord({ before: dirtyV1, after: dirtyV1 })],
      runCapability: "ready",
      requireClean: true,
    });
    expect(dirtySameForMerge.status).toBe("stale");
    expect(dirtySameForMerge.reason).toBe("unstaged_changed");
    expect(dirtySameForMerge.valid).toBe(false);

    // Mid-run change:
    const midRun = evaluateTaskVerification({
      hasProject: true,
      configuredChecks: [{ check: CHECK_GATE, configDigest: "cfg-gate-v1" }],
      workspaces: [presentWs(cleanSnap(HEAD_B))],
      records: [
        makeRecord({
          before: cleanSnap(HEAD_A),
          after: cleanSnap(HEAD_B),
          changedDuringRun: true,
        }),
      ],
      runCapability: "ready",
    });
    expect(midRun.status).toBe("stale");
    expect(midRun.reason).toBe("changed_during_check");
    expect(midRun.valid).toBe(false);
  });

  it("never lets a worker self-report mask an independent failure, and handles missing checks, multi-workspace, SSH offline, and remote_unsupported", () => {
    const failedRec = makeRecord({
      id: "rec-fail",
      outcome: "failed",
      exitCode: 1,
      startedAt: 1_000,
      finishedAt: 2_000,
    });
    const laterSelf = makeRecord({
      id: "rec-self",
      batchId: "batch-2",
      source: "worker_self_report",
      checkId: null,
      checkName: "Executor self-report",
      outcome: "self_reported",
      exitCode: null,
      startedAt: 3_000,
      finishedAt: 3_000,
    });
    const failedWithSelf = evaluateTaskVerification({
      hasProject: true,
      configuredChecks: [{ check: CHECK_GATE, configDigest: "cfg-gate-v1" }],
      workspaces: [presentWs(cleanSnap(HEAD_A))],
      records: [laterSelf, failedRec],
      runCapability: "ready",
    });
    expect(failedWithSelf.status).toBe("failed");
    expect(failedWithSelf.reason).toBe("check_failed");
    expect(failedWithSelf.valid).toBe(false);

    // Missing second enabled check -> unverified (missing_required_check)
    const partialChecks = evaluateTaskVerification({
      hasProject: true,
      configuredChecks: [
        { check: CHECK_GATE, configDigest: "cfg-gate-v1" },
        { check: CHECK_E2E, configDigest: "cfg-e2e-v1" },
      ],
      workspaces: [presentWs(cleanSnap(HEAD_A))],
      records: [makeRecord()],
      runCapability: "ready",
    });
    expect(partialChecks.status).toBe("unverified");
    expect(partialChecks.reason).toBe("missing_required_check");
    expect(partialChecks.passedChecks).toBe(1);
    expect(partialChecks.totalChecks).toBe(2);

    // Multi-workspace task where second directory was not verified:
    const multiWs = evaluateTaskVerification({
      hasProject: true,
      configuredChecks: [{ check: CHECK_GATE, configDigest: "cfg-gate-v1" }],
      workspaces: [
        presentWs(cleanSnap(HEAD_A), "dir-1"),
        presentWs(cleanSnap(HEAD_A), "dir-2"),
      ],
      records: [makeRecord({ directoryId: "dir-1" })],
      runCapability: "ready",
    });
    expect(multiWs.status).toBe("unverified");
    expect(multiWs.reason).toBe("missing_workspace_check");

    // SSH offline after a previous pass -> stale (machine_offline)
    const offlineAfterPass = evaluateTaskVerification({
      hasProject: true,
      configuredChecks: [{ check: CHECK_GATE, configDigest: "cfg-gate-v1" }],
      workspaces: [
        {
          directoryId: "dir-1",
          path: "/remote/wt",
          state: "offline",
          snapshot: null,
        },
      ],
      records: [makeRecord()],
      runCapability: "offline",
    });
    expect(offlineAfterPass.status).toBe("stale");
    expect(offlineAfterPass.reason).toBe("machine_offline");
    expect(offlineAfterPass.canRun).toBe(false);

    // Remote daemon version unsupported before any check -> unverified (remote_unsupported)
    const unsupported = evaluateTaskVerification({
      hasProject: true,
      configuredChecks: [{ check: CHECK_GATE, configDigest: "cfg-gate-v1" }],
      workspaces: [presentWs(cleanSnap(HEAD_A))],
      records: [],
      runCapability: "remote_unsupported",
    });
    expect(unsupported.status).toBe("unverified");
    expect(unsupported.reason).toBe("remote_unsupported");
    expect(unsupported.canRun).toBe(false);
    expect(unsupported.unavailableReason).toBe("remote_unsupported");
  });
});
