/**
 * Unit tests for the TypeScript `TypeChecker`-backed runtime schema validator
 * (`./runtime-schema-validator.ts`).
 *
 * Proves zero-duplication contract verification over `OperationArgs`, `OperationResults`,
 * `StaticStateSectionPayloads`, and `DynamicStateSectionPayloads`: valid payloads pass and
 * missing required fields, wrong literal/enum values, wrong array/tuple item types,
 * discriminated-union mismatches, nullability errors, index-signature mismatches, and
 * cyclic object graphs are handled with crisp field-path error messages.
 */
import { describe, expect, it } from "vitest";
import type {
  AgentView,
  BoardTaskDetail,
  ConversationInfo,
  MachineView,
  ScheduleView,
  SessionLedgerView,
  SessionLiveFactsView,
  TaskUsageView,
} from "../src/index";
import {
  stateTargetPattern,
  validateExportedType,
  validateOperationArgs,
  validateOperationResult,
  validateStateSection,
  validateStateSnapshot,
} from "./runtime-schema-validator";

function sampleAgentView(overrides: Partial<AgentView> = {}): AgentView {
  return {
    id: "agent-1",
    name: "Kuro",
    instructions: "Be helpful",
    persona: "",
    runtime: "claude",
    model: null,
    thinkingLevel: null,
    machineId: "primary",
    profileId: null,
    plugins: [],
    skippedPlugins: [],
    systemRole: null,
    avatarSeed: "seed-1",
    avatarSeeds: ["seed-1"],
    home: "/tmp/agents/agent-1",
    homeProjectId: "proj-home-1",
    status: "idle",
    isDefault: true,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function sampleMachineView(overrides: Partial<MachineView> = {}): MachineView {
  return {
    id: "primary",
    kind: "primary",
    name: "local",
    status: "online",
    fingerprint: null,
    home: "/tmp/home",
    os: "linux",
    createdAt: 1_700_000_000_000,
    lastSeenAt: null,
    version: null,
    platform: "linux-x64",
    install: null,
    protocol: null,
    updateError: null,
    tailnetNode: null,
    build: null,
    ...overrides,
  };
}

function sampleScheduleView(
  overrides: Partial<ScheduleView> = {},
): ScheduleView {
  return {
    id: "sched-1",
    name: "Daily Sync",
    prompt: "Summarize repo status",
    projectId: "proj-1",
    directoryId: "dir-1",
    machineId: "primary",
    cwd: "/tmp/repo",
    agentId: "agent-1",
    runtimeId: "claude",
    model: null,
    thinkingLevel: null,
    cron: "0 9 * * *",
    timezone: "UTC",
    isolation: "local",
    archiveOnFinish: false,
    maxRuns: null,
    status: "active",
    nextRunAt: 1_700_003_600_000,
    lastRunAt: null,
    lastRunStatus: null,
    runCount: 0,
    pausedAt: null,
    lastError: null,
    remoteSyncedAt: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function sampleTaskDetail(): BoardTaskDetail {
  return {
    id: "task-1",
    number: 1,
    title: "Implement validator",
    description: "Use TypeChecker directly",
    status: "todo",
    createdBy: { kind: "user", agentId: null },
    assigneeAgentId: "agent-1",
    conversationId: null,
    originConversationId: null,
    projectId: "proj-1",
    parentId: null,
    directoryIds: ["dir-1"],
    workspaceMode: "worktree",
    workspace: {
      mode: "worktree",
      base: null,
      path: null,
      branch: null,
    },
    runStatus: null,
    runs: [],
    archivedAt: null,
    pinned: false,
    comments: 0,
    dependsOn: [],
    artifacts: [],
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  };
}

function sampleTaskUsage(): TaskUsageView {
  return {
    taskId: "task-1",
    includesSubtasks: false,
    taskIds: ["task-1"],
    totals: {
      tokens: null,
      runs: 0,
      runsWithoutData: 0,
    },
    models: [],
    runs: [],
  };
}

describe("stateTargetPattern", () => {
  it("resolves every dynamic target pattern and returns undefined for static or unknown targets", () => {
    expect(stateTargetPattern("agents")).toBeUndefined();
    expect(stateTargetPattern("tasks")).toBeUndefined();
    expect(stateTargetPattern("nonexistent")).toBeUndefined();
    expect(stateTargetPattern("artifacts.art_1")).toBe("artifacts.*");
    expect(stateTargetPattern("conversations.conv_1")).toBe("conversations.*");
    expect(stateTargetPattern("tasks.task_1")).toBe("tasks.*");
    expect(stateTargetPattern("sessions.sess_1")).toBe("sessions.*");
    expect(stateTargetPattern("sessions.sess_1.nativeChild.child_9")).toBe(
      "sessions.*.nativeChild.*",
    );
    expect(stateTargetPattern("taskWorkspace.terminals.term_1")).toBe(
      "taskWorkspace.terminals.*",
    );
    expect(stateTargetPattern("taskWorkspace.browsers.tab_1")).toBe(
      "taskWorkspace.browsers.*",
    );
    expect(stateTargetPattern("browserHost.commands.node_1")).toBe(
      "browserHost.commands.*",
    );
  });
});

describe("validateOperationArgs & validateOperationResult", () => {
  it("accepts valid canonical args and results across primitives, unions, intersections, and tuples", () => {
    expect(
      validateOperationArgs("agents", "create", {
        name: "Kuro",
        runtime: "claude",
        model: null,
        thinkingLevel: "high",
        plugins: ["yuki.code-review"],
      }),
    ).toEqual([]);

    expect(
      validateOperationResult("agents", "create", {
        agent: sampleAgentView(),
      }),
    ).toEqual([]);

    // Discriminated union in `inbox.review`
    expect(
      validateOperationArgs("inbox", "review", {
        taskId: "task-1",
        id: "interaction-1",
        decision: "accept",
      }),
    ).toEqual([]);
    expect(
      validateOperationArgs("inbox", "review", {
        taskId: "task-1",
        id: "interaction-1",
        decision: "return",
        feedback: "Please add a regression test",
      }),
    ).toEqual([]);

    // Tuple array `[number, number][]` in `conversations.editQueuedSave`
    expect(
      validateOperationArgs("conversations", "editQueuedSave", {
        conversationId: "conv-1",
        messageId: "msg-1",
        text: "Updated",
        blocks: [
          [0, 3],
          [4, 7],
        ],
      }),
    ).toEqual([]);

    // `Record<string, never>` empty args object
    expect(validateOperationArgs("workspaces", "scan", {})).toEqual([]);

    // `unknown` result type (`usage.refreshPricing`) is explicitly allowed
    expect(
      validateOperationResult("usage", "refreshPricing", {
        anything: [1, true, "ok"],
      }),
    ).toEqual([]);

    // Dynamically registered plugin op declared in `OperationResults`
    expect(
      validateOperationResult("marketWatch", "quotes", {
        quotes: [
          {
            symbol: "BTCUSDT",
            last: 100_000,
            change24h: 0.02,
            high24h: 101_000,
            low99: undefined,
            low24h: 98_000,
            asOf: 1_700_000_000_000,
          },
        ],
        updatedAt: 1_700_000_000_000,
      }),
    ).toEqual([]);

    // Schedules result
    expect(
      validateOperationResult("schedules", "create", {
        schedule: sampleScheduleView(),
      }),
    ).toEqual([]);
  });

  it("catches missing required fields, wrong literal unions, tuple errors, and unknown ops with crisp paths", () => {
    const missingName = validateOperationArgs("agents", "create", {
      runtime: "claude",
    });
    expect(missingName).toHaveLength(1);
    expect(missingName[0]?.path).toBe("agents.create.name");
    expect(missingName[0]?.message).toBe(
      "agents.create.name: expected string, got undefined",
    );

    // Discriminated union: missing required `feedback` when `decision: "return"`
    const missingFeedback = validateOperationArgs("inbox", "review", {
      taskId: "task-1",
      id: "i-1",
      decision: "return",
    });
    expect(missingFeedback.map((e) => e.path)).toEqual([
      "inbox.review.feedback",
    ]);
    expect(missingFeedback[0]?.message).toBe(
      "inbox.review.feedback: expected string, got undefined",
    );

    // Discriminated union: forbidden `feedback` (`feedback?: never`) when `decision: "accept"`
    const forbiddenFeedback = validateOperationArgs("inbox", "review", {
      taskId: "task-1",
      id: "i-1",
      decision: "accept",
      feedback: "not allowed",
    });
    expect(forbiddenFeedback.map((e) => e.path)).toEqual([
      "inbox.review.feedback",
    ]);
    expect(forbiddenFeedback[0]?.message).toBe(
      'inbox.review.feedback: expected undefined, got "not allowed"',
    );

    // Discriminated union: invalid discriminant value
    const badDecision = validateOperationArgs("inbox", "review", {
      taskId: "task-1",
      id: "i-1",
      decision: "maybe",
    });
    expect(badDecision[0]?.path).toBe("inbox.review.decision");
    expect(badDecision[0]?.message).toContain('"accept"');
    expect(badDecision[0]?.message).toContain('"return"');

    // Tuple element type mismatch & wrong length
    const badTupleElem = validateOperationArgs(
      "conversations",
      "editQueuedSave",
      {
        conversationId: "conv-1",
        messageId: "msg-1",
        text: "Updated",
        blocks: [[0, "bad"]],
      },
    );
    expect(badTupleElem[0]?.path).toBe(
      "conversations.editQueuedSave.blocks[0][1]",
    );
    expect(badTupleElem[0]?.message).toBe(
      'conversations.editQueuedSave.blocks[0][1]: expected number, got "bad"',
    );

    const shortTuple = validateOperationArgs(
      "conversations",
      "editQueuedSave",
      {
        conversationId: "conv-1",
        messageId: "msg-1",
        text: "Updated",
        blocks: [[0]],
      },
    );
    expect(shortTuple[0]?.path).toBe("conversations.editQueuedSave.blocks[0]");
    expect(shortTuple[0]?.message).toContain("at least 2 elements");

    // `Record<string, never>` rejects unexpected keys
    const nonEmptyRecordNever = validateOperationArgs("workspaces", "scan", {
      unexpected: true,
    });
    expect(nonEmptyRecordNever[0]?.path).toBe("workspaces.scan.unexpected");
    expect(nonEmptyRecordNever[0]?.message).toBe(
      "workspaces.scan.unexpected: expected never, got true",
    );

    // Unknown target and unknown action
    expect(
      validateOperationResult("ghostTarget", "ping", {})[0]?.message,
    ).toContain('unknown operation target "ghostTarget"');
    expect(
      validateOperationResult("agents", "nonexistent", {})[0]?.message,
    ).toContain('unknown action "nonexistent"');
  });
});

describe("validateStateSection & validateStateSnapshot", () => {
  it("validates static and dynamic sections including readonly structures and Record<K, V>", () => {
    expect(validateStateSection("agents", "list", [sampleAgentView()])).toEqual(
      [],
    );
    expect(validateStateSection("agents", "deleted", [])).toEqual([]);
    expect(validateStateSection("projects", "singleLeader", true)).toEqual([]);
    expect(
      validateStateSection("taskChats", "unread", { "task-1": 2, "task-2": 5 }),
    ).toEqual([]);

    // Dynamic `conversations.*` (both `null` and full object)
    expect(validateStateSection("conversations.c1", "info", null)).toEqual([]);
    const convInfo: ConversationInfo = {
      id: "c1",
      name: "General",
      goal: "",
      decided: "",
      stewardId: null,
      projectId: "proj-1",
      projectIds: ["proj-1"],
      directoryIds: ["dir-1"],
      kind: "group",
      archived: false,
      readSeq: 0,
      lastSeq: 0,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    };
    expect(validateStateSection("conversations.c1", "info", convInfo)).toEqual(
      [],
    );

    // Dynamic `sessions.*` with `readonly` nested properties & string literal union
    const ledger: SessionLedgerView = {
      usage: {
        total: { input: 10, output: 20, reasoning: 5 },
        byAgent: [
          {
            agentPath: ["root", "sub"],
            tokens: { input: 3, output: 4 },
          },
        ],
      },
      context: { tokens: 30, contextWindow: 200_000, percent: 0.015 },
      children: 1,
      canWithdraw: true,
    };
    const liveFacts: SessionLiveFactsView = {
      effort: "high",
      serviceTier: null,
      goals: true,
      attribution: "attributed",
      contextBreakdown: true,
    };
    expect(validateStateSection("sessions.s1", "ledger", ledger)).toEqual([]);
    expect(validateStateSection("sessions.s1", "liveFacts", liveFacts)).toEqual(
      [],
    );

    // Dynamic `sessions.*.nativeChild.*` (must NOT collide with `sessions.*`)
    expect(
      validateStateSection("sessions.s1.nativeChild.ch1", "committed", []),
    ).toEqual([]);

    // Dynamic `taskWorkspace.terminals.*`, `taskWorkspace.browsers.*`, `browserHost.commands.*`
    expect(
      validateStateSection("taskWorkspace.terminals.t1", "status", {
        open: true,
        code: null,
      }),
    ).toEqual([]);
    expect(
      validateStateSection("taskWorkspace.browsers.b1", "status", {
        open: true,
        viewerCount: 2,
      }),
    ).toEqual([]);
    expect(
      validateStateSection("browserHost.commands.node1", "status", {
        nodeId: "node1",
        active: true,
      }),
    ).toEqual([]);
  });

  it("reports crisp field-path errors for missing required fields, wrong enums, wrong array items, and nullability mismatches", () => {
    // Missing required `homeProjectId` inside `agents.list[0]`
    const { homeProjectId: _dropped, ...agentWithoutHome } = sampleAgentView();
    const missingFieldErrors = validateStateSection("agents", "list", [
      agentWithoutHome,
    ]);
    expect(missingFieldErrors).toHaveLength(1);
    expect(missingFieldErrors[0]?.message).toBe(
      "agents.list[0].homeProjectId: expected string, got undefined",
    );

    // Wrong enum literal on `agents.list[0].status`
    const badEnumErrors = validateStateSection("agents", "list", [
      { ...sampleAgentView(), status: "exploded" },
    ]);
    expect(badEnumErrors).toHaveLength(1);
    expect(badEnumErrors[0]?.path).toBe("agents.list[0].status");
    expect(badEnumErrors[0]?.message).toContain('"idle"');
    expect(badEnumErrors[0]?.message).toContain('"working"');
    expect(badEnumErrors[0]?.message).toContain('"exploded"');

    // Wrong array item type inside `agents.list[1]`
    const badItemErrors = validateStateSection("agents", "list", [
      sampleAgentView(),
      42,
    ]);
    expect(badItemErrors).toHaveLength(1);
    expect(badItemErrors[0]?.path).toBe("agents.list[1]");
    expect(badItemErrors[0]?.message).toContain("got 42");

    // Nullability mismatch: `null` for non-null `string`, and `undefined` for required `string | null`
    const nullForString = validateStateSection("agents", "list", [
      { ...sampleAgentView(), name: null },
    ]);
    expect(nullForString[0]?.message).toBe(
      "agents.list[0].name: expected string, got null",
    );

    const { model: _missingModel, ...agentMissingNullable } = sampleAgentView();
    const undefinedForNullable = validateStateSection("agents", "list", [
      agentMissingNullable,
    ]);
    expect(undefinedForNullable[0]?.path).toBe("agents.list[0].model");
    expect(undefinedForNullable[0]?.message).toBe(
      "agents.list[0].model: expected string | null, got undefined",
    );

    // Index signature value mismatch (`Record<string, number>`)
    const badIndexValue = validateStateSection("taskChats", "unread", {
      "task-1": "two",
    });
    expect(badIndexValue[0]?.message).toBe(
      'taskChats.unread["task-1"]: expected number, got "two"',
    );

    // Unknown target & unknown section
    expect(validateStateSection("runtimes", "items", [])[0]?.message).toContain(
      'unknown state target "runtimes"',
    );
    expect(validateStateSection("usage", "summary", {})[0]?.message).toContain(
      'unknown state section "summary"',
    );
  });

  it("validates full snapshots and respects allowPartialOptional on tasks.<id>", () => {
    expect(
      validateStateSnapshot("agents", {
        list: [sampleAgentView()],
        deleted: [],
      }),
    ).toEqual([]);

    expect(
      validateStateSnapshot("machines", {
        list: [sampleMachineView()],
      }),
    ).toEqual([]);

    // Catches Blood 0a373505 legacy extra section `defaultAgentId` AND missing `deleted`
    const legacyAgentSnapshotErrors = validateStateSnapshot("agents", {
      list: [],
      defaultAgentId: null,
    });
    expect(legacyAgentSnapshotErrors).toHaveLength(2);
    expect(new Set(legacyAgentSnapshotErrors.map((e) => e.path))).toEqual(
      new Set(["agents.defaultAgentId", "agents.deleted"]),
    );

    // Dynamic `tasks.<id>` optional sections (`timeline`, `activity`, `runStarts`)
    const partialTaskSnapshot = {
      task: sampleTaskDetail(),
      usage: sampleTaskUsage(),
    };
    expect(
      validateStateSnapshot("tasks.task-1", partialTaskSnapshot, {
        allowPartialOptional: true,
      }),
    ).toEqual([]);

    const strictTaskErrors = validateStateSnapshot(
      "tasks.task-1",
      partialTaskSnapshot,
      { allowPartialOptional: false },
    );
    expect(strictTaskErrors).toHaveLength(3);
    expect(new Set(strictTaskErrors.map((e) => e.path))).toEqual(
      new Set([
        "tasks.task-1.activity",
        "tasks.task-1.runStarts",
        "tasks.task-1.timeline",
      ]),
    );
  });

  it("terminates cleanly on cyclic object graphs without stack overflow", () => {
    // `OpenUiValue` is a genuinely recursive TypeScript union (`readonly OpenUiValue[] | Record<string, OpenUiValue>`).
    const cyclicMap: Record<string, unknown> = {
      title: "Root",
      nested: [1, true, null],
    };
    cyclicMap.self = cyclicMap;

    expect(validateExportedType("OpenUiValue", cyclicMap)).toEqual([]);

    // Cyclic `OpenUiElement` with an invalid field still reports the exact error path.
    const badCyclicElement: Record<string, unknown> = {
      kind: "element",
      type: 123,
      props: {},
      line: 1,
    };
    badCyclicElement.props = { child: badCyclicElement };
    const badErrors = validateExportedType("OpenUiElement", badCyclicElement);
    expect(badErrors).toHaveLength(1);
    expect(badErrors[0]?.path).toBe("OpenUiElement.type");
    expect(badErrors[0]?.message).toBe(
      "OpenUiElement.type: expected string, got 123",
    );
  });
});
