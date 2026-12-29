/*
 * Pure unit tests for Track T task lifecycle state transitions and workspace cleanup
 * eligibility. Runs completely without Host, SQLite, SSH, or filesystem worktrees.
 */
import {
  DEFAULT_WORKSPACE_CLEANUP_SETTINGS,
  type WorkspaceCleanupSettings,
  type WorkspaceFactsView,
} from "@yuki/client-contracts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  anyRuleOn,
  evaluateManualLeftoverRemoval,
  evaluateManualTaskRemoval,
  nothingUncommitted,
  ownsTaskBranch,
  verdictOf,
  type VerdictInput,
} from "../src/tasks/cleanup-policy";
import {
  taskAwayDecision,
  taskPendingDecision,
  taskQueuedDecision,
  taskRecoveryDecision,
  type TaskAwayInput,
  type TaskPendingInput,
  type TaskQueuedInput,
  type TaskRecoveryInput,
} from "@yuki/native";
import {
  resolveRunSettlement,
  type RunSettlementInput,
} from "../src/tasks/lifecycle";

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;

const tasksDir = join(import.meta.dirname, "../src/tasks");

const baseQueued = (over: Partial<TaskQueuedInput> = {}): TaskQueuedInput => ({
  isExecutorLane: true,
  derivesStatus: false,
  waitsForDeps: true,
  depGate: "resolved",
  laneBusy: false,
  reviewGuarded: false,
  cleanupTaking: false,
  machineKnown: true,
  isRemoteMachine: false,
  machineStanding: "online",
  ...over,
});

const basePending = (
  over: Partial<TaskPendingInput> = {},
): TaskPendingInput => ({
  hasOpenRunInLane: false,
  taskExists: true,
  taskArchived: false,
  isReviewerLane: false,
  derivesStatus: false,
  taskStatus: "in_review",
  waitingForQuestion: false,
  blockedByDependency: false,
  depGate: "resolved",
  hasContinuationSession: true,
  ...over,
});

const baseRecovery = (
  over: Partial<TaskRecoveryInput> = {},
): TaskRecoveryInput => ({
  runStatus: "running",
  role: "executor",
  isExecutorLane: true,
  survivesRestart: true,
  isRemoteMachine: true,
  localDaemonOnline: false,
  localDaemonStanding: "down",
  hasSessionId: true,
  hasNativeSession: true,
  reported: false,
  asked: false,
  ...over,
});

const baseAway = (over: Partial<TaskAwayInput> = {}): TaskAwayInput => ({
  runStatus: "running",
  survivesRestart: true,
  isRemoteMachine: true,
  standing: "online",
  role: "executor",
  isExecutorLane: true,
  hasSessionId: true,
  reported: false,
  asked: false,
  ...over,
});

const baseSettlement = (
  over: Partial<RunSettlementInput> = {},
): RunSettlementInput => ({
  remote: false,
  opened: true,
  closing: false,
  stopped: undefined,
  endedStatus: "completed",
  hasEndedError: false,
  hasReviewVerifyError: false,
  reported: false,
  asked: false,
  inputStarted: true,
  resumedGone: false,
  role: "executor",
  isExecutorLane: true,
  runStatus: "running",
  ...over,
});

const cleanFacts = (
  over: Partial<WorkspaceFactsView> = {},
): WorkspaceFactsView => ({
  state: "present",
  branch: "yuki/task-1",
  changes: { staged: 0, unstaged: 0, untracked: 0 },
  ahead: 0,
  atRisk: { count: 0, samplePaths: [], complete: true },
  sizeBytes: 1024,
  ...over,
});

const baseSettings = (
  over: Partial<WorkspaceCleanupSettings> = {},
): WorkspaceCleanupSettings => ({
  ...DEFAULT_WORKSPACE_CLEANUP_SETTINGS,
  ...over,
});

describe("Track T dependency boundaries", () => {
  it("keeps pure task lifecycle and cleanup-policy modules free of host/DB/SSH/Node I/O imports", () => {
    for (const file of ["lifecycle.ts", "cleanup-policy.ts"]) {
      const source = readFileSync(join(tasksDir, file), "utf8");
      expect(source).not.toMatch(/from\s+["'][^"']*ssh\//u);
      expect(source).not.toMatch(/from\s+["'][^"']*sessions\//u);
      expect(source).not.toMatch(/from\s+["'][^"']*conversations\//u);
      expect(source).not.toMatch(/from\s+["']@yuki\/host-core/u);
      expect(source).not.toMatch(/from\s+["']node:/u);
    }
  });

  it("ensures runner.ts consumes machine availability only via standing() and never imports ssh internals", () => {
    const runner = readFileSync(join(tasksDir, "runner.ts"), "utf8");
    expect(runner).not.toMatch(/from\s+["'][^"']*ssh\//u);
    expect(runner).toMatch(/standing\(machineId:\s*string\)/u);
  });

  it("keeps cleanup eligibility single-sourced in cleanup-policy.ts with no re-export shim in cleanup.ts", () => {
    const cleanup = readFileSync(join(tasksDir, "cleanup.ts"), "utf8");
    expect(cleanup).not.toMatch(/export\s+function\s+verdictOf\b/u);
    expect(cleanup).not.toMatch(/export\s+const\s+anyRuleOn\b/u);
    expect(cleanup).not.toMatch(/export\s*\{[^}]*\bverdictOf\b/u);
  });
});

describe("queued run eligibility (taskQueuedDecision)", () => {
  it("enforces offline wait strictly through machine standing without SSH internals", () => {
    expect(taskQueuedDecision(baseQueued())).toEqual({ kind: "start" });
    expect(
      taskQueuedDecision(
        baseQueued({ isRemoteMachine: true, machineStanding: "online" }),
      ),
    ).toEqual({ kind: "start" });
    expect(
      taskQueuedDecision(
        baseQueued({ isRemoteMachine: true, machineStanding: "down" }),
      ),
    ).toEqual({ kind: "wait", reason: "machine_offline" });
    expect(
      taskQueuedDecision(
        baseQueued({ isRemoteMachine: true, machineStanding: "trying" }),
      ),
    ).toEqual({ kind: "wait", reason: "machine_offline" });
    expect(taskQueuedDecision(baseQueued({ machineKnown: false }))).toEqual({
      kind: "wait",
      reason: "machine_offline",
    });
    expect(
      taskQueuedDecision(
        baseQueued({ isRemoteMachine: false, machineStanding: "down" }),
      ),
    ).toEqual({ kind: "start" });
  });

  it("enforces precedence: plan withdrawal > broken dep > task_busy > waiting_deps > machine_offline", () => {
    expect(
      taskQueuedDecision(
        baseQueued({
          isExecutorLane: true,
          derivesStatus: true,
          depGate: "broken",
          laneBusy: true,
          machineKnown: false,
        }),
      ),
    ).toEqual({ kind: "withdraw_plan" });

    expect(
      taskQueuedDecision(
        baseQueued({
          isExecutorLane: false,
          derivesStatus: true,
          waitsForDeps: false,
        }),
      ),
    ).toEqual({ kind: "start" });

    expect(
      taskQueuedDecision(
        baseQueued({
          depGate: "broken",
          laneBusy: true,
          machineKnown: false,
        }),
      ),
    ).toEqual({ kind: "block_cancelled_dep" });

    for (const busy of [
      { laneBusy: true },
      { reviewGuarded: true },
      { cleanupTaking: true },
    ]) {
      expect(
        taskQueuedDecision(
          baseQueued({
            ...busy,
            depGate: "waiting",
            isRemoteMachine: true,
            machineStanding: "down",
          }),
        ),
      ).toEqual({ kind: "wait", reason: "task_busy" });
    }

    expect(
      taskQueuedDecision(
        baseQueued({
          depGate: "waiting",
          isRemoteMachine: true,
          machineStanding: "down",
        }),
      ),
    ).toEqual({ kind: "wait", reason: "waiting_deps" });

    expect(
      taskQueuedDecision(
        baseQueued({ waitsForDeps: false, depGate: "broken" }),
      ),
    ).toEqual({ kind: "start" });
  });
});

describe("pending lane input wake (taskPendingDecision)", () => {
  it("holds inputs when lane is open, parked later, awaiting a question, or blocked by dependency", () => {
    expect(
      taskPendingDecision(basePending({ hasOpenRunInLane: true })),
    ).toEqual({ action: "hold", reason: "lane_open" });
    expect(taskPendingDecision(basePending({ taskStatus: "later" }))).toEqual({
      action: "hold",
      reason: "task_later",
    });
    expect(
      taskPendingDecision(basePending({ waitingForQuestion: true })),
    ).toEqual({ action: "hold", reason: "waiting_question" });
    expect(
      taskPendingDecision(basePending({ blockedByDependency: true })),
    ).toEqual({ action: "hold", reason: "blocked_by_dep" });
    expect(
      taskPendingDecision(
        basePending({
          taskStatus: "blocked",
          depGate: "broken",
          hasContinuationSession: false,
        }),
      ),
    ).toEqual({ action: "hold", reason: "broken_dep_without_session" });
  });

  it("discards inputs for missing, archived, plan, or non-workable tasks and distinguishes continuations", () => {
    expect(taskPendingDecision(basePending({ taskExists: false }))).toEqual({
      action: "discard",
      reason: "task_missing",
    });
    expect(taskPendingDecision(basePending({ taskArchived: true }))).toEqual({
      action: "discard",
      reason: "task_archived",
    });
    expect(taskPendingDecision(basePending({ derivesStatus: true }))).toEqual({
      action: "discard",
      reason: "task_is_plan",
    });
    for (const status of ["backlog", "done", "cancelled"] as const) {
      expect(taskPendingDecision(basePending({ taskStatus: status }))).toEqual({
        action: "discard",
        reason: "task_not_workable",
      });
    }
    expect(
      taskPendingDecision(basePending({ hasContinuationSession: true })),
    ).toEqual({ action: "start", waitsForDeps: false });
    expect(
      taskPendingDecision(
        basePending({ taskStatus: "todo", hasContinuationSession: false }),
      ),
    ).toEqual({ action: "start", waitsForDeps: true });
    expect(
      taskPendingDecision(
        basePending({
          isReviewerLane: true,
          taskStatus: "done",
          hasContinuationSession: false,
        }),
      ),
    ).toEqual({ action: "start", waitsForDeps: false });
  });
});

describe("restart recovery and remote resume (taskRecoveryDecision & taskAwayDecision)", () => {
  it("tracks surviving daemon/SSH runs, fails non-daemon or unopened starting runs, and gates crash continuation", () => {
    for (const status of [
      "queued",
      "completed",
      "failed",
      "interrupted",
    ] as const) {
      expect(taskRecoveryDecision(baseRecovery({ runStatus: status }))).toEqual(
        {
          action: "ignore",
        },
      );
    }
    expect(taskRecoveryDecision(baseRecovery())).toEqual({
      action: "track_away",
    });
    expect(
      taskRecoveryDecision(
        baseRecovery({ runStatus: "starting", hasNativeSession: true }),
      ),
    ).toEqual({ action: "track_away" });
    expect(
      taskRecoveryDecision(
        baseRecovery({ runStatus: "starting", hasNativeSession: false }),
      ),
    ).toEqual({ action: "fail_restart", checkContinuation: false });
    expect(
      taskRecoveryDecision(
        baseRecovery({ survivesRestart: false, isRemoteMachine: false }),
      ),
    ).toEqual({ action: "fail_restart", checkContinuation: false });

    expect(
      taskRecoveryDecision(
        baseRecovery({
          isRemoteMachine: false,
          localDaemonOnline: false,
          localDaemonStanding: "down",
        }),
      ),
    ).toEqual({ action: "fail_restart", checkContinuation: true });
    expect(
      taskRecoveryDecision(
        baseRecovery({
          isRemoteMachine: false,
          localDaemonOnline: false,
          localDaemonStanding: "trying",
        }),
      ),
    ).toEqual({ action: "track_away" });
    for (const disqualifier of [
      { reported: true },
      { asked: true },
      { role: "bug_review" as const },
      { isExecutorLane: false },
      { hasSessionId: false },
    ]) {
      expect(
        taskRecoveryDecision(
          baseRecovery({
            isRemoteMachine: false,
            localDaemonOnline: false,
            localDaemonStanding: "down",
            ...disqualifier,
          }),
        ),
      ).toEqual({ action: "fail_restart", checkContinuation: false });
    }
  });

  it("handles away standing transitions (trying -> wait, online -> resume, down -> interrupt)", () => {
    expect(taskAwayDecision(baseAway({ standing: "trying" }))).toEqual({
      action: "wait",
    });
    expect(taskAwayDecision(baseAway({ standing: "online" }))).toEqual({
      action: "resume",
    });
    expect(taskAwayDecision(baseAway({ standing: "down" }))).toEqual({
      action: "interrupt_away",
      checkContinuation: false,
    });
    expect(
      taskAwayDecision(baseAway({ isRemoteMachine: false, standing: "down" })),
    ).toEqual({ action: "interrupt_away", checkContinuation: true });
    expect(taskAwayDecision(baseAway({ runStatus: "interrupted" }))).toEqual({
      action: "drop",
    });
  });
});

describe("interleaved cancel vs completion (resolveRunSettlement)", () => {
  it("detaches opened remote runs untouched when host is closing", () => {
    expect(
      resolveRunSettlement(
        baseSettlement({
          remote: true,
          opened: true,
          closing: true,
          endedStatus: "interrupted",
          stopped: undefined,
        }),
      ),
    ).toEqual({ action: "detach_leave_running" });
  });

  it("lets completed win over interleaved user interrupt while overriding on closing or review verify error", () => {
    expect(
      resolveRunSettlement(
        baseSettlement({ stopped: "interrupt", endedStatus: "completed" }),
      ),
    ).toEqual({
      action: "finish",
      status: "completed",
      errorSource: "none",
      warnStoppedOutside: false,
      clearInputs: true,
      clearInputsAsInterrupt: true,
      checkResumedContinuation: false,
    });

    expect(
      resolveRunSettlement(
        baseSettlement({ stopped: "interrupt", endedStatus: "interrupted" }),
      ),
    ).toMatchObject({
      action: "finish",
      status: "interrupted",
      errorSource: "stop_interrupt",
      clearInputs: true,
      clearInputsAsInterrupt: true,
    });

    expect(
      resolveRunSettlement(
        baseSettlement({ stopped: "closing", endedStatus: "completed" }),
      ),
    ).toMatchObject({
      action: "finish",
      status: "failed",
      errorSource: "host_restart",
      clearInputs: false,
      clearInputsAsInterrupt: false,
    });

    expect(
      resolveRunSettlement(
        baseSettlement({
          role: "bug_review",
          hasReviewVerifyError: true,
          endedStatus: "completed",
        }),
      ),
    ).toMatchObject({
      action: "finish",
      status: "failed",
      errorSource: "review_verify",
      clearInputs: false,
    });

    expect(
      resolveRunSettlement(
        baseSettlement({
          endedStatus: "interrupted",
          hasEndedError: false,
          stopped: undefined,
        }),
      ),
    ).toMatchObject({
      action: "finish",
      status: "interrupted",
      errorSource: "stopped_outside",
      warnStoppedOutside: true,
    });

    expect(
      resolveRunSettlement(
        baseSettlement({
          endedStatus: "interrupted",
          hasEndedError: true,
          resumedGone: true,
        }),
      ),
    ).toMatchObject({
      action: "finish",
      checkResumedContinuation: true,
    });
  });
});

describe("cleanup eligibility preservation when evidence is missing or stale", () => {
  const verdictInput = (over: Partial<VerdictInput> = {}): VerdictInput => ({
    kind: "task",
    machineOnline: true,
    facts: cleanFacts(),
    task: {
      status: "done",
      archived: false,
      updatedAt: NOW - 10 * DAY,
      hasChildren: false,
      running: false,
    },
    settings: baseSettings(),
    ...over,
  });

  it("keeps the workspace whenever evidence is missing, unreadable, incomplete, or unknown", () => {
    expect(nothingUncommitted(null)).toBe(false);
    expect(anyRuleOn(baseSettings({ finished: false, merged: null }))).toBe(
      false,
    );

    const noFacts = verdictInput({ facts: null });
    expect(verdictOf(noFacts, NOW)).toEqual({
      action: "keep",
      cause: "unreadable",
    });

    const unreadable = verdictInput({
      facts: cleanFacts({ state: "unreadable" }),
    });
    expect(verdictOf(unreadable, NOW)).toEqual({
      action: "keep",
      cause: "unreadable",
    });

    const unknownChanges = verdictInput({
      facts: cleanFacts({ changes: null }),
    });
    expect(verdictOf(unknownChanges, NOW)).toEqual({
      action: "keep",
      cause: "uncommitted",
      rule: "finished",
    });

    const incompleteAtRisk = verdictInput({
      facts: cleanFacts({
        atRisk: { count: 0, samplePaths: [], complete: false },
      }),
    });
    expect(verdictOf(incompleteAtRisk, NOW)).toEqual({
      action: "keep",
      cause: "ignored-files",
      rule: "finished",
    });

    const unknownAhead = verdictInput({
      facts: cleanFacts({ ahead: null }),
      task: {
        status: "in_review",
        archived: false,
        updatedAt: NOW - 10 * DAY,
        hasChildren: false,
        running: false,
      },
      settings: baseSettings({ finished: false, merged: 1, idle: null }),
    });
    expect(verdictOf(unknownAhead, NOW)).toEqual({
      action: "keep",
      cause: "no-rule-matched",
    });
  });

  it("evaluates manual task removal, leftover removal, and branch ownership safety rules", () => {
    expect(
      evaluateManualTaskRemoval({
        machineOnline: true,
        running: false,
        facts: null,
        keepIgnoredFiles: true,
        discardChanges: true,
        discardIgnoredFiles: true,
      }),
    ).toEqual({ action: "keep", cause: "unreadable" });
    expect(
      evaluateManualTaskRemoval({
        machineOnline: true,
        running: true,
        facts: cleanFacts(),
        keepIgnoredFiles: false,
        discardChanges: true,
        discardIgnoredFiles: true,
      }),
    ).toEqual({ action: "keep", cause: "run-going" });

    expect(
      evaluateManualLeftoverRemoval({
        machineOnline: true,
        claimedByTask: true,
        facts: cleanFacts(),
        keepIgnoredFiles: false,
        discardChanges: true,
        discardIgnoredFiles: true,
      }),
    ).toEqual({ action: "keep", cause: "missing" });
    expect(
      evaluateManualLeftoverRemoval({
        machineOnline: true,
        claimedByTask: false,
        facts: cleanFacts({ state: "unreadable" }),
        keepIgnoredFiles: true,
        discardChanges: false,
        discardIgnoredFiles: false,
      }),
    ).toEqual({ action: "keep", cause: "unreadable" });
    expect(
      evaluateManualLeftoverRemoval({
        machineOnline: true,
        claimedByTask: false,
        facts: cleanFacts({ state: "unreadable" }),
        keepIgnoredFiles: true,
        discardChanges: true,
        discardIgnoredFiles: false,
      }),
    ).toEqual({ action: "remove_dead" });

    expect(
      ownsTaskBranch({
        branchChanged: false,
        branch: "yuki/fix-login",
        allocatedBranch: "yuki/fix-login",
        taskNumber: 1,
        directoryId: "p1",
        observedBranch: "yuki/fix-login",
      }),
    ).toBe(true);
    expect(
      ownsTaskBranch({
        branchChanged: false,
        branch: "yuki/fix-login",
        allocatedBranch: "yuki/fix-login",
        taskNumber: 1,
        directoryId: "p1",
        observedBranch: "feature/manual-rename",
      }),
    ).toBe(false);
    expect(
      ownsTaskBranch({
        branchChanged: true,
        branch: "yuki/fix-login",
        allocatedBranch: "yuki/fix-login",
        taskNumber: 1,
        directoryId: "p1",
        observedBranch: "yuki/fix-login",
      }),
    ).toBe(false);
  });
});
