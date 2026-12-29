/*
 * Pure unit tests for Track T task lifecycle state transitions and workspace cleanup
 * eligibility. Runs completely without Host, SQLite, SSH, or filesystem worktrees.
 */
import {
  DEFAULT_WORKSPACE_CLEANUP_SETTINGS,
  type WorkspaceCleanupSettings,
  type WorkspaceFactsView,
} from "@yuki/client-contracts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { anyRuleOn, verdictOf, type VerdictInput } from "../src/tasks/cleanup";
import {
  taskAwayDecision,
  taskGraphCheckMutation,
  taskGraphDerive,
  taskGraphEdgeState,
  taskGraphGate,
  taskGraphPropagate,
  taskPendingDecision,
  taskQueuedDecision,
  taskRecoveryDecision,
  taskSettlementDecision,
  workspaceCleanupVerdict,
  workspaceManualVerdict,
  type TaskAwayInput,
  type TaskPendingInput,
  type TaskQueuedInput,
  type TaskRecoveryInput,
  type TaskSettlementInput,
  type WorkspaceManualVerdictInput,
  type WorkspaceVerdictRawInput,
} from "@yuki/native";
import { TaskGraph, type GraphEdge, type GraphTask } from "../src/tasks/graph";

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
  over: Partial<TaskSettlementInput> = {},
): TaskSettlementInput => ({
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
  it("keeps Track T collapsed without redundant lifecycle.ts or cleanup-policy.ts wrapper layers", () => {
    expect(existsSync(join(tasksDir, "lifecycle.ts"))).toBe(false);
    expect(existsSync(join(tasksDir, "cleanup-policy.ts"))).toBe(false);
  });

  it("ensures runner.ts consumes machine availability only via standing() and never imports ssh internals", () => {
    const runner = readFileSync(join(tasksDir, "runner.ts"), "utf8");
    expect(runner).not.toMatch(/from\s+["'][^"']*ssh\//u);
    expect(runner).toMatch(/standing\(machineId:\s*string\)/u);
  });

  it("keeps cleanup eligibility single-sourced in cleanup.ts via Blood workspaceCleanupVerdict & workspaceManualVerdict", () => {
    const cleanup = readFileSync(join(tasksDir, "cleanup.ts"), "utf8");
    expect(cleanup).toMatch(/workspaceCleanupVerdict/u);
    expect(cleanup).toMatch(/workspaceManualVerdict/u);
    expect(cleanup).not.toMatch(/cleanup-policy/u);
  });

  it("removes replaced TS branches from runner.ts, graph.ts, and status.ts", () => {
    const runner = readFileSync(join(tasksDir, "runner.ts"), "utf8");
    const graph = readFileSync(join(tasksDir, "graph.ts"), "utf8");
    const status = readFileSync(join(tasksDir, "status.ts"), "utf8");
    expect(runner).toMatch(/taskSettlementDecision/u);
    expect(runner).not.toMatch(/function\s+resolveRunSettlement/u);
    expect(graph).toMatch(/taskGraphCheckMutation/u);
    expect(graph).toMatch(/taskGraphDerive/u);
    expect(graph).toMatch(/taskGraphGate/u);
    expect(graph).toMatch(/taskGraphPropagate/u);
    expect(graph).not.toMatch(/const\s+DERIVATION\b/u);
    expect(graph).not.toMatch(/#waitsFor\(/u);
    expect(graph).not.toMatch(/#cycle\(/u);
    expect(status).not.toMatch(/reviewedOrDone/u);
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

describe("interleaved cancel vs completion (taskSettlementDecision)", () => {
  it("detaches opened remote runs untouched when host is closing", () => {
    expect(
      taskSettlementDecision(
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
      taskSettlementDecision(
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
      taskSettlementDecision(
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
      taskSettlementDecision(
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
      taskSettlementDecision(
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
      taskSettlementDecision(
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
      taskSettlementDecision(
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

  it("fails closed on non-finite, fractional, negative non-null, and out-of-i32 day values", () => {
    const baseRaw: WorkspaceVerdictRawInput = {
      isLeftover: false,
      machineOnline: true,
      factsState: "present",
      hasTask: true,
      taskStatus: "in_review",
      archived: false,
      hasChildren: false,
      running: false,
      finishedOn: false,
      mergedDays: 0,
      idleDays: null,
      keepIgnoredFiles: true,
      aheadZero: true,
      clean: true,
      ignoredAtRisk: false,
      quietDays: 0,
    };

    for (const quietDays of [
      Number.NaN,
      Number.NEGATIVE_INFINITY,
      Number.POSITIVE_INFINITY,
    ]) {
      expect(
        workspaceCleanupVerdict({ ...baseRaw, mergedDays: 0, quietDays }),
      ).toEqual({
        action: "keep",
        cause: "waiting",
        rule: "merged",
        waiting: { elapsedDays: quietDays, afterDays: 0 },
      });
      expect(
        workspaceCleanupVerdict({
          ...baseRaw,
          mergedDays: null,
          idleDays: 0,
          quietDays,
        }),
      ).toEqual({
        action: "keep",
        cause: "waiting",
        rule: "idle",
        waiting: { elapsedDays: quietDays, afterDays: 0 },
      });
    }

    for (const badThreshold of [
      Number.NaN,
      Number.NEGATIVE_INFINITY,
      Number.POSITIVE_INFINITY,
    ]) {
      expect(
        workspaceCleanupVerdict({
          ...baseRaw,
          mergedDays: badThreshold,
          quietDays: 0,
        }),
      ).toEqual({
        action: "keep",
        cause: "waiting",
        rule: "merged",
        waiting: { elapsedDays: 0, afterDays: badThreshold },
      });
    }

    expect(
      workspaceCleanupVerdict({ ...baseRaw, mergedDays: 3.5, quietDays: 3 }),
    ).toEqual({
      action: "keep",
      cause: "waiting",
      rule: "merged",
      waiting: { elapsedDays: 3, afterDays: 3.5 },
    });
    expect(
      workspaceCleanupVerdict({
        ...baseRaw,
        mergedDays: 3,
        quietDays: -2_147_483_649,
      }),
    ).toEqual({
      action: "keep",
      cause: "waiting",
      rule: "merged",
      waiting: { elapsedDays: -2_147_483_649, afterDays: 3 },
    });
    expect(
      workspaceCleanupVerdict({
        ...baseRaw,
        mergedDays: 2_147_483_648,
        quietDays: 7,
      }),
    ).toEqual({
      action: "keep",
      cause: "waiting",
      rule: "merged",
      waiting: { elapsedDays: 7, afterDays: 2_147_483_648 },
    });
    expect(
      workspaceCleanupVerdict({
        ...baseRaw,
        mergedDays: 3,
        quietDays: 2_147_483_648,
      }),
    ).toEqual({ action: "remove", rule: "merged" });
    expect(
      workspaceCleanupVerdict({ ...baseRaw, mergedDays: -1, quietDays: -2 }),
    ).toEqual({
      action: "keep",
      cause: "waiting",
      rule: "merged",
      waiting: { elapsedDays: -2, afterDays: -1 },
    });
    expect(
      workspaceCleanupVerdict({ ...baseRaw, mergedDays: -1, quietDays: 0 }),
    ).toEqual({ action: "remove", rule: "merged" });
  });
});

const baseManual = (
  over: Partial<WorkspaceManualVerdictInput> = {},
): WorkspaceManualVerdictInput => ({
  isLeftover: false,
  claimedNow: true,
  machineOnline: true,
  identityKnown: true,
  running: false,
  factsState: "present",
  clean: true,
  keepIgnoredFiles: true,
  ignoredAtRisk: false,
  discardChanges: false,
  discardIgnoredFiles: false,
  ...over,
});

const mkTask = (
  id: string,
  number: number,
  over: Partial<GraphTask> = {},
): GraphTask => ({
  id,
  number,
  title: `Task ${number}`,
  status: "todo",
  projectId: "proj",
  workspaceMode: "worktree",
  parentId: null,
  ...over,
});

describe("manual workspace cleanup eligibility (workspaceManualVerdict)", () => {
  it("keeps workspaces on offline, unknown identity, running, re-occupied leftover, or unreadable facts", () => {
    expect(
      workspaceManualVerdict(baseManual({ machineOnline: false })),
    ).toEqual({ action: "keep", cause: "machine-offline" });
    expect(
      workspaceManualVerdict(baseManual({ identityKnown: false })),
    ).toEqual({ action: "keep", cause: "missing" });
    expect(workspaceManualVerdict(baseManual({ running: true }))).toEqual({
      action: "keep",
      cause: "run-going",
    });
    expect(
      workspaceManualVerdict(
        baseManual({
          isLeftover: true,
          claimedNow: true,
          discardChanges: true,
          discardIgnoredFiles: true,
        }),
      ),
    ).toEqual({ action: "forget_reclaimed" });
    expect(
      workspaceManualVerdict(
        baseManual({ factsState: null, discardChanges: true }),
      ),
    ).toEqual({ action: "keep", cause: "unreadable" });
    expect(
      workspaceManualVerdict(
        baseManual({
          isLeftover: true,
          claimedNow: false,
          factsState: "unreadable",
          discardChanges: false,
        }),
      ),
    ).toEqual({ action: "keep", cause: "unreadable" });
    expect(
      workspaceManualVerdict(
        baseManual({
          isLeftover: true,
          claimedNow: false,
          factsState: "unreadable",
          discardChanges: true,
        }),
      ),
    ).toEqual({ action: "remove_dead" });
    expect(
      workspaceManualVerdict(
        baseManual({
          isLeftover: true,
          claimedNow: false,
          factsState: "missing",
        }),
      ),
    ).toEqual({ action: "forget_and_remove" });
    expect(
      workspaceManualVerdict(
        baseManual({ clean: false, discardChanges: false }),
      ),
    ).toEqual({ action: "keep", cause: "uncommitted" });
    expect(
      workspaceManualVerdict(
        baseManual({
          ignoredAtRisk: true,
          keepIgnoredFiles: true,
          discardIgnoredFiles: false,
        }),
      ),
    ).toEqual({ action: "keep", cause: "ignored-files" });
    expect(
      workspaceManualVerdict(
        baseManual({
          clean: false,
          ignoredAtRisk: true,
          discardChanges: true,
          discardIgnoredFiles: true,
        }),
      ),
    ).toEqual({ action: "remove" });
  });
});

describe("TaskGraph Blood algorithms (derive, propagate, gate, cycles)", () => {
  it("detects direct, multi-hop, plan-expanded, inherited, and V-58 cycles without cloning", () => {
    const tasks: GraphTask[] = [
      mkTask("a", 1),
      mkTask("b", 2),
      mkTask("c", 3),
      mkTask("p", 4),
      mkTask("s1", 5, { parentId: "p" }),
      mkTask("s2", 6, { parentId: "p" }),
    ];
    const edges: GraphEdge[] = [
      { taskId: "a", dependsOnId: "b", requireDone: false },
      { taskId: "b", dependsOnId: "c", requireDone: false },
      { taskId: "s1", dependsOnId: "a", requireDone: false },
    ];
    const graph = new TaskGraph(tasks, edges);
    expect(() => {
      graph.checkEdge("c", "a");
    }).toThrow(/that would close a cycle, #3 → #1 → #2 → #3$/u);
    // c waiting on plan p expands to s1 -> a -> b -> c!
    expect(() => {
      graph.checkEdge("c", "p");
    }).toThrow(/that would close a cycle, #3 → #5 → #1 → #2 → #3 \(a subtask/u);
    // s2 cannot wait on its parent p, and p cannot wait on its child s2.
    expect(() => {
      graph.checkEdge("s2", "p");
    }).toThrow(/it is part of it/u);
    expect(() => {
      graph.checkEdge("p", "s2");
    }).toThrow(/its own subtask/u);
    // Acyclic edge is permitted.
    expect(() => {
      graph.checkEdge("s2", "b");
    }).not.toThrow();
  });

  it("propagates multi-level plan statuses deepest-first while preserving cancelled and runsWithChildren parents", () => {
    const tasks: GraphTask[] = [
      mkTask("root", 1, { status: "backlog" }),
      mkTask("mid", 2, { parentId: "root", status: "todo" }),
      mkTask("leaf1", 3, { parentId: "mid", status: "done" }),
      mkTask("leaf2", 4, { parentId: "mid", status: "cancelled" }),
      mkTask("workerParent", 5, {
        status: "in_progress",
        runsWithChildren: true,
      }),
      mkTask("workerChild", 6, { parentId: "workerParent", status: "done" }),
      mkTask("cancelledParent", 7, { status: "cancelled" }),
      mkTask("cancelledChild", 8, {
        parentId: "cancelledParent",
        status: "done",
      }),
      mkTask("allCancelledParent", 9, { status: "todo" }),
      mkTask("goneChild", 10, {
        parentId: "allCancelledParent",
        status: "cancelled",
      }),
      mkTask("laterParent", 11, { status: "in_progress" }),
      mkTask("laterChild", 12, { parentId: "laterParent", status: "later" }),
    ];
    const graph = new TaskGraph(tasks, []);
    expect(graph.propagate()).toEqual([
      { id: "mid", status: "done", reason: "subtasks" },
      { id: "root", status: "done", reason: "subtasks" },
      { id: "allCancelledParent", status: "blocked", reason: "all_cancelled" },
    ]);
    expect(taskGraphEdgeState("in_review", false)).toBe("resolved");
    expect(taskGraphDerive(["in_review", "done"])).toEqual({
      status: "in_review",
      reason: "subtasks",
    });
    expect(
      taskGraphGate([
        {
          targetIndex: 0,
          targetStatus: "cancelled",
          requireDone: false,
          inherited: false,
        },
        {
          targetIndex: 1,
          targetStatus: "todo",
          requireDone: false,
          inherited: true,
        },
      ]),
    ).toEqual({
      state: "broken",
      edges: [
        { index: 0, requireDone: false, state: "cancelled" },
        { index: 1, requireDone: false, state: "waiting" },
      ],
    });
    expect(
      taskGraphPropagate([
        { parentIndex: null, status: "todo", runsWithChildren: false },
        { parentIndex: 0, status: "done", runsWithChildren: false },
      ]),
    ).toEqual([{ index: 0, status: "done", reason: "subtasks" }]);
    expect(
      taskGraphCheckMutation({
        nodes: [
          { parentIndex: null, runsWithChildren: false },
          { parentIndex: 0, runsWithChildren: false },
        ],
        edges: [],
        mode: "parent",
        subjectIndex: 0,
        targetIndex: 1,
      }),
    ).toEqual({ kind: "descendant" });
  });

  it("evaluates high-fan-in TaskGraph.gate() and heldBy() with O(E) dedup and V-51 requireDone merge", () => {
    const N = 200;
    const tasks: GraphTask[] = [
      mkTask("parent", 1, { status: "todo" }),
      mkTask("child", 2, { parentId: "parent", status: "todo" }),
    ];
    const edges: GraphEdge[] = [];
    for (let i = 0; i < N; i += 1) {
      const id = `dep-${i}`;
      const status = i === 50 ? "in_review" : "done";
      tasks.push(mkTask(id, i + 3, { status }));
      // Own edge on child (requireDone: false) + inherited edge on parent (requireDone: true on dep-50)
      edges.push(
        { taskId: "child", dependsOnId: id, requireDone: false },
        { taskId: "parent", dependsOnId: id, requireDone: i === 50 },
      );
    }
    const graph = new TaskGraph(tasks, edges);
    const gate = graph.gate("child");
    expect(gate.state).toBe("waiting");
    // V-51: dep-50 was first seen as own (requireDone: false), then inherited (requireDone: true)
    // and must be merged into a single waiting dependency with requireDone: true.
    if (gate.state !== "waiting") {
      throw new Error(`expected waiting gate, got ${gate.state}`);
    }
    expect(gate.waitingOn.map((t) => t.id)).toEqual(["dep-50"]);
    expect(graph.heldBy("child")).toHaveLength(N);
    expect(
      graph.heldBy("child").find((e) => e.dependsOnId === "dep-50"),
    ).toMatchObject({
      taskId: "child",
      dependsOnId: "dep-50",
      requireDone: true,
      inherited: false,
    });

    // Broken state & first-seen order preservation across high-fan-in dedup.
    tasks[2 + 10] = mkTask("dep-10", 13, { status: "todo" });
    tasks[2 + 150] = mkTask("dep-150", 153, { status: "cancelled" });
    const brokenGraph = new TaskGraph(tasks, edges);
    const brokenGate = brokenGraph.gate("child");
    if (brokenGate.state !== "broken") {
      throw new Error(`expected broken gate, got ${brokenGate.state}`);
    }
    expect(brokenGate.cancelled.map((t) => t.id)).toEqual(["dep-150"]);
    expect(brokenGate.waitingOn.map((t) => t.id)).toEqual(["dep-10", "dep-50"]);

    // When all 200 deps are done, gate() resolves cleanly via the packed fast path.
    tasks[2 + 10] = mkTask("dep-10", 13, { status: "done" });
    tasks[2 + 50] = mkTask("dep-50", 53, { status: "done" });
    tasks[2 + 150] = mkTask("dep-150", 153, { status: "done" });
    const resolvedGraph = new TaskGraph(tasks, edges);
    expect(resolvedGraph.gate("child")).toEqual({ state: "resolved" });
    expect(resolvedGraph.heldBy("child")).toHaveLength(N);
  });
});
