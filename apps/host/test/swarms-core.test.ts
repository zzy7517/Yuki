import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { isRecord, parseJson } from "@yuki/json";
import {
  systemNoticeOf,
  type BoardTaskStatus,
  type SwarmGetResult,
  type SwarmMemberState,
  type SwarmSnapshotView,
} from "@yuki/client-contracts";
import {
  clampWaitSeconds,
  clipLine,
  computeEdges,
  doneSummary,
  isDonePost,
  isSwarmDone,
  len16,
  parseMentions,
  parseRefs,
  postLine,
  resolveRecipients,
  sanitizePlan,
  slice16,
  stallTick,
  stripRuntimeModelPrefix,
  SWARM_COORDINATOR_SKILL,
  SWARM_LIMITS,
  SWARM_TIMINGS,
  SWARM_TOOLS_INSTRUCTIONS,
  SwarmError,
  SwarmService,
  SwarmStore,
  trimJS,
  truncate16,
  validateChannelName,
  validateLocalCwd,
  validateMemberName,
  validateModelName,
  workerIdentityHeader,
  type SwarmActor,
  type SwarmConversationInspection,
  type SwarmDeliveryPayload,
  type SwarmDoneEvent,
  type SwarmMemberProbe,
  type SwarmMonitorState,
  type SwarmRuntimeAdapter,
  type SwarmStartChatInput,
  type SwarmStartChatResult,
  type SwarmStateRecord,
  type SwarmWorkingCopyInput,
  type SwarmWorkingCopyResult,
} from "../src/swarms";
import {
  isActiveSwarmTask,
  resolveTaskExecutionCwd,
} from "../src/swarms/task-policy";

interface RecordedDelivery {
  readonly conversationId: string;
  readonly agentId: string;
  readonly payload: SwarmDeliveryPayload;
}

class FakeSwarmAdapter implements SwarmRuntimeAdapter {
  readonly eligible = new Set<string>(["coord-conv"]);
  readonly inspections = new Map<string, SwarmConversationInspection>();
  readonly probes = new Map<string, SwarmMemberProbe | null>();
  readonly deliveries: RecordedDelivery[] = [];
  readonly deliveryHadCommitCallback: boolean[] = [];
  readonly createdChats: SwarmStartChatInput[] = [];
  readonly stoppedChats: string[] = [];
  readonly archivedChats: string[] = [];
  readonly switchedModels: {
    conversationId: string;
    agentId: string;
    model: string;
  }[] = [];
  readonly workingCopies: SwarmWorkingCopyInput[] = [];
  readonly taskStatuses = new Map<string, BoardTaskStatus>();
  readonly reopenedTasks: string[] = [];

  nextChatIndex = 1;
  hostOffline = false;
  deliverBehavior:
    | ((
        conversationId: string,
        agentId: string,
        payload: SwarmDeliveryPayload,
        commitDelivery?: () => void,
      ) => boolean)
    | undefined = undefined;
  createChatHook: ((input: SwarmStartChatInput) => Promise<void>) | undefined =
    undefined;
  prepareWorkingCopyHook:
    | ((input: SwarmWorkingCopyInput) => Promise<void>)
    | undefined = undefined;
  stopChatHook: ((conversationId: string) => Promise<void>) | undefined =
    undefined;
  createChatFailureNames = new Set<string>();
  cleanupCount = 0;

  constructor() {
    this.inspections.set("coord-conv", {
      agentId: "agent-coord",
      runtime: "claude",
      model: "sonnet",
      machineId: "primary",
      cwd: "/repo",
      projectId: "proj-1",
      taskId: "task-1",
    });
    this.taskStatuses.set("task-1", "in_progress");
    this.probes.set("coord-conv", idleProbe());
  }

  canSwarm(conversationId: string): boolean {
    return this.eligible.has(conversationId);
  }

  taskStatus(taskId: string): BoardTaskStatus | undefined {
    return this.taskStatuses.get(taskId);
  }

  onSwarmReopened(taskId: string): void {
    this.reopenedTasks.push(taskId);
  }

  inspectConversation(
    conversationId: string,
  ): SwarmConversationInspection | undefined {
    return this.inspections.get(conversationId);
  }

  probeMember(
    conversationId: string,
    _agentId: string,
  ): SwarmMemberProbe | null {
    if (this.hostOffline) {
      return null;
    }
    const probe = this.probes.get(conversationId);
    if (probe === undefined) {
      return missingProbe();
    }
    return probe;
  }

  async createMemberChat(
    input: SwarmStartChatInput,
  ): Promise<SwarmStartChatResult> {
    this.createdChats.push(input);
    if (this.createChatHook !== undefined) {
      await this.createChatHook(input);
    }
    if (this.createChatFailureNames.has(input.memberName)) {
      throw new Error(`spawn failed for ${input.memberName}`);
    }
    const id = `conv-${String(this.nextChatIndex)}`;
    this.nextChatIndex += 1;
    const runtime = input.requestedRuntime ?? "claude";
    const model = input.requestedModel ?? "sonnet";
    const agentId = `agent-${input.memberName}`;
    this.eligible.add(id);
    this.inspections.set(id, {
      agentId,
      runtime,
      model,
      machineId: "primary",
      cwd: input.cwd,
      projectId: "proj-1",
    });
    this.probes.set(id, idleProbe());
    return {
      conversationId: id,
      agentId,
      runtime,
      model,
      machineId: "primary",
    };
  }

  deliverMessage(
    conversationId: string,
    agentId: string,
    payload: SwarmDeliveryPayload,
    commitDelivery?: () => void,
  ): boolean {
    this.deliveries.push({ conversationId, agentId, payload });
    this.deliveryHadCommitCallback.push(commitDelivery !== undefined);
    if (this.deliverBehavior !== undefined) {
      return this.deliverBehavior(
        conversationId,
        agentId,
        payload,
        commitDelivery,
      );
    }
    commitDelivery?.();
    return true;
  }

  async stopMemberChat(conversationId: string): Promise<void> {
    if (this.stopChatHook !== undefined) {
      await this.stopChatHook(conversationId);
    }
    this.stoppedChats.push(conversationId);
  }

  archiveMemberChat(conversationId: string): boolean {
    this.archivedChats.push(conversationId);
    this.probes.set(conversationId, missingProbe());
    return true;
  }

  async switchMemberModel(
    conversationId: string,
    agentId: string,
    model: string,
  ): Promise<{ readonly model: string }> {
    this.switchedModels.push({ conversationId, agentId, model });
    return { model };
  }

  async prepareWorkingCopy(
    input: SwarmWorkingCopyInput,
  ): Promise<SwarmWorkingCopyResult> {
    this.workingCopies.push(input);
    if (this.prepareWorkingCopyHook !== undefined) {
      await this.prepareWorkingCopyHook(input);
    }
    if (input.workspace === "inherit") {
      return { cwd: input.baseCwd };
    }
    const workdir = `/tmp/work/${input.swarmId}/${input.memberName}`;
    const branch = `swarm/${input.memberName}-${input.swarmId.slice(3, 9)}`;
    return {
      cwd: workdir,
      workdir,
      branch,
      promptBranch: `swarm/${input.memberName}`,
      cleanup: async () => {
        this.cleanupCount += 1;
      },
    };
  }
}

function idleProbe(activity?: string | null): SwarmMemberProbe {
  return {
    exists: true,
    archived: false,
    machineOnline: true,
    agentExists: true,
    laneBusy: false,
    hasActiveSession: true,
    hasCompletedTurn: true,
    status: "idle",
    ...(activity !== undefined ? { activity } : {}),
  };
}

function workingProbe(activity = "editing file"): SwarmMemberProbe {
  return {
    exists: true,
    archived: false,
    machineOnline: true,
    agentExists: true,
    laneBusy: true,
    hasActiveSession: true,
    hasCompletedTurn: true,
    status: "working",
    activity,
  };
}

function freshMissingProbe(): SwarmMemberProbe {
  return {
    exists: true,
    archived: false,
    machineOnline: true,
    agentExists: true,
    laneBusy: false,
    hasActiveSession: false,
    hasCompletedTurn: false,
    status: "missing",
  };
}

function blockedProbe(
  blockedKind?: SwarmMemberProbe["blockedKind"],
  laneBusy = false,
): SwarmMemberProbe {
  return {
    exists: true,
    archived: false,
    machineOnline: true,
    agentExists: true,
    laneBusy,
    hasActiveSession: true,
    hasCompletedTurn: true,
    status: "blocked",
    ...(blockedKind !== undefined ? { blockedKind } : {}),
  };
}

function missingProbe(machineOnline = true): SwarmMemberProbe {
  return {
    exists: false,
    archived: false,
    machineOnline,
    agentExists: true,
    laneBusy: false,
    hasActiveSession: false,
    hasCompletedTurn: false,
    status: "missing",
  };
}

const coordActor: SwarmActor = {
  kind: "conversation",
  conversationId: "coord-conv",
  agentId: "agent-coord",
};

const youActor: SwarmActor = { kind: "you" };

function memberActor(conversationId: string, agentId: string): SwarmActor {
  return { kind: "conversation", conversationId, agentId };
}

function expectSwarmError(fn: () => unknown, code: string, status?: number) {
  let caught: unknown = undefined;
  try {
    fn();
  } catch (error: unknown) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(SwarmError);
  if (caught instanceof SwarmError) {
    expect(caught.code).toBe(code);
    if (status !== undefined) {
      expect(caught.status).toBe(status);
    }
    return caught;
  }
  throw new Error("expected SwarmError");
}

async function expectSwarmErrorAsync(
  fn: () => Promise<unknown>,
  code: string,
  status?: number,
) {
  let caught: unknown = undefined;
  try {
    await fn();
  } catch (error: unknown) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(SwarmError);
  if (caught instanceof SwarmError) {
    expect(caught.code).toBe(code);
    if (status !== undefined) {
      expect(caught.status).toBe(status);
    }
    return caught;
  }
  throw new Error("expected SwarmError");
}

const tempDirs: string[] = [];
const services: SwarmService[] = [];

function requireSnapshot(res: SwarmGetResult): SwarmSnapshotView {
  if ("members" in res) {
    return res;
  }
  throw new Error("expected full swarm snapshot");
}

function createHarness(options?: {
  timer?: boolean;
  startNow?: number;
  adapter?: FakeSwarmAdapter;
}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "setsuna-swarm-core-"));
  tempDirs.push(dir);
  const adapter = options?.adapter ?? new FakeSwarmAdapter();
  let now = options?.startNow ?? Date.UTC(2026, 11, 29, 0, 0, 0);
  const warnings: string[] = [];
  const service = new SwarmService({
    dataDir: dir,
    adapter,
    now: () => now,
    warn: (msg) => {
      warnings.push(msg);
    },
    timer: options?.timer ?? false,
  });
  services.push(service);
  return {
    dir,
    adapter,
    service,
    warnings,
    getNow: () => now,
    advance: (ms: number) => {
      now += ms;
    },
    setNow: (ms: number) => {
      now = ms;
    },
  };
}

afterEach(() => {
  for (const service of services.splice(0)) {
    service.dispose();
  }
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("UTF-16 helpers", () => {
  test("never splits surrogate pairs in slice16 and truncate16", () => {
    const emoji = "ab😀cd"; // a(1) b(1) 😀(2) c(1) d(1) = 6 UTF-16 units
    expect(len16(emoji)).toBe(6);
    expect(slice16(emoji, 3)).toBe("ab");
    expect(slice16(emoji, 4)).toBe("ab😀");
    expect(truncate16(emoji, 4)).toBe("ab…");
    expect(truncate16(emoji, 5)).toBe("ab😀…");
    expect(truncate16(emoji, 6)).toBe(emoji);
    expect(truncate16("hello", 1)).toBe("…");
    expect(truncate16("hello", 0)).toBe("");
    expect(trimJS("\u00A0\u3000 hi \uFEFF\n")).toBe("hi");
    expect(clipLine("  hello \n\t  world  ", 8)).toBe("hello w…");
  });
});

describe("Core parsing, validation, recipients, and stall monitor", () => {
  test("TestCoreParse: mentions, refs, [done], and name validation", () => {
    const mentions = parseMentions(
      "Hey @parser and @all check @#ui, ignore a@b.com, /@path, @@double, @parser-.",
    );
    expect(mentions.names).toEqual(["parser"]);
    expect(mentions.channels).toEqual(["ui"]);
    expect(mentions.all).toBe(true);

    expect(parseRefs("See #4 and #6 (ignore &#38;, foo#1, ##2, #4)")).toEqual([
      4, 6,
    ]);

    expect(isDonePost("@coordinator [done] fixed")).toBe(true);
    expect(isDonePost("@coordinator, @you: [DONE] fixed")).toBe(true);
    expect(isDonePost("[done] finished")).toBe(true);
    expect(isDonePost("almost [done] now")).toBe(false);

    expect(isSwarmDone("[done] parser rewritten")).toBe(true);
    expect(isSwarmDone("@parser [done] nope")).toBe(false);
    expect(doneSummary("  [DONE]  parser rewritten  ")).toBe(
      "parser rewritten",
    );

    expect(validateMemberName("  Parser ")).toBe("parser");
    expectSwarmError(() => validateMemberName("coordinator"), "bad_name", 400);
    expectSwarmError(() => validateMemberName("parser-2"), "bad_name", 400);
    expectSwarmError(() => validateMemberName("1bad"), "bad_name", 400);
    expect(validateChannelName(" #UI ")).toBe("ui");
    expect(validateModelName("claude-3.7/sonnet:latest")).toBe(
      "claude-3.7/sonnet:latest",
    );
    expectSwarmError(() => validateModelName("bad model!"), "bad_model", 400);
    expect(clampWaitSeconds(undefined)).toBe(240);
    expect(clampWaitSeconds(0)).toBe(240);
    expect(clampWaitSeconds(Number.NaN)).toBe(240);
    expect(clampWaitSeconds(2)).toBe(5);
    expect(clampWaitSeconds(500)).toBe(280);
  });

  test("TestCoreRecipients: group expansion, channel + @you, @all excluding writer and killed", () => {
    const state: SwarmStateRecord = {
      id: "sw_0123456789",
      title: "Test",
      createdAt: "2026-12-29T00:00:00.000Z",
      updatedAt: "2026-12-29T00:00:00.000Z",
      projectId: null,
      machineId: "primary",
      cwd: "/repo",
      members: new Map([
        [
          "coordinator",
          {
            name: "coordinator",
            role: "coordinator",
            conversationId: "c0",
            agentId: "a0",
            runtime: "claude",
            channels: ["main"],
            lastReadSeq: 0,
            joinedAt: "2026-12-29T00:00:00.000Z",
          },
        ],
        [
          "w-1",
          {
            name: "w-1",
            role: "worker",
            conversationId: "c1",
            agentId: "a1",
            runtime: "claude",
            group: "w",
            channels: ["main", "ui"],
            lastReadSeq: 0,
            joinedAt: "2026-12-29T00:00:00.000Z",
          },
        ],
        [
          "w-2",
          {
            name: "w-2",
            role: "worker",
            conversationId: "c2",
            agentId: "a2",
            runtime: "claude",
            group: "w",
            channels: ["main"],
            lastReadSeq: 0,
            joinedAt: "2026-12-29T00:00:00.000Z",
          },
        ],
        [
          "gone",
          {
            name: "gone",
            role: "worker",
            conversationId: "c3",
            agentId: "a3",
            runtime: "claude",
            channels: ["main", "ui"],
            killed: true,
            lastReadSeq: 0,
            joinedAt: "2026-12-29T00:00:00.000Z",
          },
        ],
      ]),
      channels: [{ name: "main" }, { name: "ui" }],
      monitor: { alerts: 0 },
      nextSeq: 1,
    };

    expect(resolveRecipients(state, "coordinator", "@w start")).toEqual({
      to: ["w-1", "w-2"],
      all: false,
    });
    expect(
      resolveRecipients(state, "coordinator", "check @#ui and @you"),
    ).toEqual({
      to: ["you", "w-1"],
      all: false,
    });
    expect(resolveRecipients(state, "w-1", "@all sync")).toEqual({
      to: ["coordinator", "w-2"],
      all: true,
    });
  });

  test("TestCoreStallMax: 3m silence, 10m repeat, max 3 consecutive, and working reset", () => {
    const states = new Map<string, SwarmMemberState>([
      ["coordinator", "waiting"],
      ["parser", "waiting"],
    ]);
    let monitor: SwarmMonitorState = { alerts: 0 };
    const alertTimes: number[] = [];
    let now = 1_000_000;

    for (let i = 0; i < 400; i += 1) {
      const pending = new Map<string, number>();
      const tick = stallTick({
        done: false,
        states,
        pending,
        monitor,
        now,
        silenceMs: SWARM_TIMINGS.stallSilenceMs,
        repeatMs: SWARM_TIMINGS.stallRepeatMs,
        maxAlerts: SWARM_TIMINGS.stallMax,
      });
      monitor = tick.monitor;
      if (tick.alert) {
        alertTimes.push(now);
        // Simulate next sweep seeing coordinator delivering the stall alert (clears quietSince, keeps alerts).
        const deliveringTick = stallTick({
          done: false,
          states,
          pending: new Map([["coordinator", 1]]),
          monitor,
          now: now + 5000,
          silenceMs: SWARM_TIMINGS.stallSilenceMs,
          repeatMs: SWARM_TIMINGS.stallRepeatMs,
          maxAlerts: SWARM_TIMINGS.stallMax,
        });
        monitor = deliveringTick.monitor;
        expect(deliveringTick.alert).toBe(false);
        expect(monitor.alerts).toBe(alertTimes.length);
      }
      now += 30_000;
    }

    expect(alertTimes).toHaveLength(SWARM_TIMINGS.stallMax);
    const first = alertTimes[0];
    const second = alertTimes[1];
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    if (first !== undefined && second !== undefined) {
      expect(second - first).toBeGreaterThanOrEqual(
        SWARM_TIMINGS.stallRepeatMs,
      );
      expect(SWARM_TIMINGS.stallRepeatMs).toBeGreaterThan(
        SWARM_TIMINGS.stallSilenceMs,
      );
    }

    // One working tick resets alerts to 0 while keeping lastAlertAt.
    const resetTick = stallTick({
      done: false,
      states: new Map([
        ["coordinator", "working"],
        ["parser", "waiting"],
      ]),
      pending: new Map(),
      monitor,
      now,
      silenceMs: SWARM_TIMINGS.stallSilenceMs,
      repeatMs: SWARM_TIMINGS.stallRepeatMs,
      maxAlerts: SWARM_TIMINGS.stallMax,
    });
    expect(resetTick.alert).toBe(false);
    expect(resetTick.monitor.alerts).toBe(0);
    expect(resetTick.monitor.quietSince).toBeUndefined();
    expect(resetTick.monitor.lastAlertAt).toBe(alertTimes.at(-1));
  });

  test("postLine, sanitizePlan caps, and computeEdges across all posts", () => {
    const line = postLine(
      {
        seq: 7,
        agent: "api",
        text: "x".repeat(50),
        time: "2026-12-29T00:00:00.000Z",
        to: ["web", "qa"],
        channel: "backend",
      },
      10,
    );
    expect(line).toBe("#7 api → @web @qa [#backend]: xxxxxxxxx…");

    const manyThreads = Array.from({ length: 15 }, (_, i) => ({
      title: `Thread ${String(i + 1)} ${"t".repeat(140)}`,
      goal: "g".repeat(450),
      tasks: ["Web", "  API "],
    }));
    const plan = sanitizePlan({
      goal: { title: "G".repeat(150), line: "L".repeat(450) },
      tasks: { Parser: "P".repeat(450) },
      threads: manyThreads,
    });
    expect(plan.goal?.title?.length).toBe(SWARM_LIMITS.planTitleMax);
    expect(plan.goal?.line?.length).toBe(SWARM_LIMITS.planTextMax);
    expect(plan.tasks?.parser?.length).toBe(SWARM_LIMITS.planTextMax);
    expect(plan.threads).toHaveLength(SWARM_LIMITS.planThreadsMax);
    expect(plan.threads?.[0]?.id).toBe("t1");
    expect(plan.threads?.[0]?.tasks).toEqual(["web", "api"]);

    const edges = computeEdges([
      {
        seq: 1,
        agent: "coordinator",
        text: "@api hi",
        time: "2026-12-29T00:00:00.000Z",
        to: ["api"],
      },
      {
        seq: 2,
        agent: "api",
        text: "@web #1",
        time: "2026-12-29T00:00:01.000Z",
        to: ["web"],
      },
      {
        seq: 3,
        agent: "coordinator",
        text: "@all sync",
        time: "2026-12-29T00:00:02.000Z",
        to: ["api", "web"],
        all: true,
      },
    ]);
    expect(edges).toEqual([
      { from: "coordinator", to: "api", count: 2, last: 3 },
      { from: "api", to: "web", count: 1, last: 2 },
      { from: "coordinator", to: "web", count: 1, last: 3 },
    ]);

    expect(SWARM_COORDINATOR_SKILL).toContain("swarm_post");
    expect(SWARM_TOOLS_INSTRUCTIONS).toContain("swarm_add");
  });
});

describe("SwarmService core behaviors & Alma parity", () => {
  test("TestAddCoordinatorAndBrief: creates swarm, persists to disk, and reloads cleanly", async () => {
    const h = createHarness();
    const res = await h.service.add(coordActor, {
      name: "parser",
      brief: "parse the AST cleanly",
      title: "Parser Rewrite",
    });

    expect(res.swarm).toMatch(/^sw_[0-9a-f]{10}$/u);
    expect(res.title).toBe("Parser Rewrite");
    expect(res.added).toHaveLength(1);
    expect(res.errors).toEqual([]);
    const parserConvId = res.added[0]?.conversationId ?? "";
    expect(parserConvId).not.toBe("");

    // Verify intro delivery payload is understood by client-contracts systemNoticeOf.
    expect(h.adapter.deliveries).toHaveLength(1);
    const intro = h.adapter.deliveries[0];
    expect(intro?.conversationId).toBe(parserConvId);
    expect(intro?.payload.data.deliveryKind).toBe("intro");
    expect(intro?.payload.text).toContain("parse the AST cleanly");
    if (intro !== undefined) {
      const notice = systemNoticeOf({
        data: intro.payload.data,
        text: intro.payload.text,
      });
      expect(notice.kind).toBe("swarmDelivery");
    }

    // Verify helper lookups.
    expect(h.service.roleOfConversation("coord-conv")).toBe("coordinator");
    expect(h.service.roleOfConversation(parserConvId)).toBe("worker");
    expect(h.service.isSwarmConversation(parserConvId)).toBe(true);
    const listedInitial = h.service.list();
    expect(listedInitial).toHaveLength(1);
    expect(listedInitial[0]?.coordinatorConversationId).toBe("coord-conv");
    expect(listedInitial[0]?.conversationIds).toEqual([
      "coord-conv",
      parserConvId,
    ]);
    expect("workers" in h.service).toBe(false);

    // Reload in a brand-new SwarmService instance from the same temp dataDir.
    const reloaded = new SwarmService({
      dataDir: h.dir,
      adapter: h.adapter,
      now: h.getNow,
      timer: false,
    });
    services.push(reloaded);
    reloaded.load();

    const snap = requireSnapshot(reloaded.snapshot({ swarmId: res.swarm }));
    expect(snap.swarm.title).toBe("Parser Rewrite");
    expect(snap.posts).toHaveLength(1);
    expect(snap.posts[0]?.kind).toBe("brief");
    expect(snap.posts[0]?.text).toBe("@parser parse the AST cleanly");
    expect(snap.posts[0]?.to).toEqual(["parser"]);
    expect(snap.members.map((m) => m.name)).toEqual(["coordinator", "parser"]);
    const parserMember = snap.members.find((m) => m.name === "parser");
    expect(parserMember?.brief).toBe("parse the AST cleanly");
    expect(workerIdentityHeader("parser", snap.swarm.title)).toBe(
      [
        'You are @parser in swarm "Parser Rewrite".',
        "Only you can reply here. Coordinate with your peers through the swarm board tools (`swarm_post`, `swarm_read`, `swarm_wait`, `swarm_status`), not task-board tools.",
        "This chat has its own independent context.",
      ].join("\n\n"),
    );
    expect(SWARM_COORDINATOR_SKILL).toContain(
      "This task is running in Swarm mode",
    );
    expect(SWARM_COORDINATOR_SKILL).not.toContain("/swarm");
    expect(SWARM_TOOLS_INSTRUCTIONS).not.toContain("/swarm");
  });

  test("TestWakesWaitingMemberOnce & TestHoldsPostForWorkingMember", async () => {
    const h = createHarness();
    const added = await h.service.add(coordActor, {
      name: "parser",
      brief: "start",
    });
    const parserConv = added.added[0]?.conversationId ?? "";
    const parserActor = memberActor(parserConv, "agent-parser");
    h.adapter.deliveries.length = 0;

    // Worker posts @coordinator while coordinator is idle.
    h.service.post(parserActor, { text: "@coordinator parser ready" });

    // First sweep arms stoppedAt; < 4s settle -> 0 deliveries.
    await h.service.sweep();
    expect(h.adapter.deliveries).toHaveLength(0);

    h.advance(3999);
    await h.service.sweep();
    expect(h.adapter.deliveries).toHaveLength(0);

    // At 4s settle -> wakes coordinator once.
    h.advance(1);
    await h.service.sweep();
    expect(h.adapter.deliveries).toHaveLength(1);
    expect(h.adapter.deliveries[0]?.conversationId).toBe("coord-conv");
    expect(h.adapter.deliveries[0]?.payload.text).toContain(
      "#2 parser → @coordinator: @coordinator parser ready",
    );

    // Subsequent idle + settle does NOT re-deliver.
    h.advance(10_000);
    await h.service.sweep();
    expect(h.adapter.deliveries).toHaveLength(1);

    // Now test holding posts while worker is working.
    h.adapter.probes.set(parserConv, workingProbe());
    h.service.post(coordActor, { text: "@parser handle edge cases" });
    await h.service.sweep();
    h.advance(10_000);
    await h.service.sweep();
    expect(h.adapter.deliveries).toHaveLength(1);

    // Once parser becomes idle and settles for 4s, it receives the held post once.
    h.adapter.probes.set(parserConv, idleProbe());
    await h.service.sweep();
    expect(h.adapter.deliveries).toHaveLength(1);
    h.advance(4000);
    await h.service.sweep();
    expect(h.adapter.deliveries).toHaveLength(2);
    expect(h.adapter.deliveries[1]?.conversationId).toBe(parserConv);
    expect(h.adapter.deliveries[1]?.payload.text).toContain(
      "handle edge cases",
    );
  });

  test("Peer-to-peer §2 #3-#5 exchange wakes only addressed peer without coordinator relay", async () => {
    const h = createHarness();
    const apiAdded = await h.service.add(coordActor, {
      name: "api",
      brief: "own api",
    });
    const webAdded = await h.service.add(coordActor, {
      name: "web",
      brief: "own web",
    });
    const apiConv = apiAdded.added[0]?.conversationId ?? "";
    const webConv = webAdded.added[0]?.conversationId ?? "";
    const apiActor = memberActor(apiConv, "agent-api");
    const webActor = memberActor(webConv, "agent-web");
    h.adapter.deliveries.length = 0;

    // Initial sweep establishes stoppedAt for all idle members.
    await h.service.sweep();
    h.advance(5000);

    // #3: api -> @web
    const p3 = h.service.post(apiActor, { text: "@web schema is v2" });
    expect(p3.post.seq).toBe(3);
    await h.service.sweep();
    expect(h.adapter.deliveries).toHaveLength(1);
    expect(h.adapter.deliveries[0]?.conversationId).toBe(webConv);

    // #4: web replies directly to @api #3 in same turn
    h.advance(5000);
    const p4 = h.service.post(webActor, {
      text: "@api #3 confirmed, consuming v2",
    });
    expect(p4.post.seq).toBe(4);
    expect(p4.post.refs).toEqual([3]);
    await h.service.sweep();
    expect(h.adapter.deliveries).toHaveLength(2);
    expect(h.adapter.deliveries[1]?.conversationId).toBe(apiConv);

    // #5: api replies directly to @web #4
    h.advance(5000);
    const p5 = h.service.post(apiActor, { text: "@web #4 shipped endpoint" });
    expect(p5.post.seq).toBe(5);
    await h.service.sweep();
    expect(h.adapter.deliveries).toHaveLength(3);
    expect(h.adapter.deliveries[2]?.conversationId).toBe(webConv);

    // Coordinator was NEVER woken during peer-to-peer exchange.
    expect(
      h.adapter.deliveries.some((d) => d.conversationId === "coord-conv"),
    ).toBe(false);
  });

  test("Batching >8 posts includes catch-up hint; send-failure rolls back and retries", async () => {
    const h = createHarness();
    const added = await h.service.add(coordActor, {
      name: "web",
      brief: "build UI",
    });
    const webConv = added.added[0]?.conversationId ?? "";
    h.adapter.deliveries.length = 0;

    // Hold while web is working and queue 10 mentions (#2..#11).
    h.adapter.probes.set(webConv, workingProbe());
    for (let i = 1; i <= 10; i += 1) {
      h.service.post(coordActor, { text: `@web item ${String(i)}` });
    }

    // Fail delivery on first attempt AFTER commitDelivery runs to prove rollback works.
    let failOnce = true;
    h.adapter.deliverBehavior = (_conv, _agent, _payload, commitDelivery) => {
      commitDelivery?.();
      if (failOnce) {
        failOnce = false;
        return false;
      }
      return true;
    };

    h.adapter.probes.set(webConv, idleProbe());
    await h.service.sweep();
    h.advance(4000);
    await h.service.sweep();

    // First attempt failed -> cursor rolled back, unread is still 10!
    expect(h.adapter.deliveries).toHaveLength(1);
    const snapAfterFail = h.service.snapshot({ swarmId: added.swarm });
    if ("members" in snapAfterFail) {
      expect(snapAfterFail.members.find((m) => m.name === "web")?.unread).toBe(
        10,
      );
    }

    // Retry on next sweep succeeds with latest 8 posts (#4..#11) + catch-up hint for 2 earlier posts.
    h.advance(5000);
    await h.service.sweep();
    expect(h.adapter.deliveries).toHaveLength(2);
    const text = h.adapter.deliveries[1]?.payload.text ?? "";
    expect(text).not.toContain("#2 coordinator");
    expect(text).not.toContain("#3 coordinator");
    expect(text).toContain("#4 coordinator");
    expect(text).toContain("#11 coordinator");
    expect(text).toContain("2 earlier posts for you");
    expect(text).toContain("since: 1");

    const snapAfterRetry = h.service.snapshot({ swarmId: added.swarm });
    if ("members" in snapAfterRetry) {
      expect(snapAfterRetry.members.find((m) => m.name === "web")?.unread).toBe(
        0,
      );
    }
  });

  test("Alma §4.3 self-post cursor quirk: self-post advances lastReadSeq past unread mentions", async () => {
    const h = createHarness();
    const apiAdded = await h.service.add(coordActor, {
      name: "api",
      brief: "api",
    });
    const webAdded = await h.service.add(coordActor, {
      name: "web",
      brief: "web",
    });
    const apiConv = apiAdded.added[0]?.conversationId ?? "";
    const webConv = webAdded.added[0]?.conversationId ?? "";
    const apiActor = memberActor(apiConv, "agent-api");
    const webActor = memberActor(webConv, "agent-web");
    h.adapter.deliveries.length = 0;

    // 1. web is busy working; api posts #3 mentioning @web.
    h.adapter.probes.set(webConv, workingProbe());
    const p3 = h.service.post(apiActor, { text: "@web breaking change" });
    expect(p3.post.seq).toBe(3);

    const beforeSelfPost = h.service.snapshot({ swarmId: apiAdded.swarm });
    if ("members" in beforeSelfPost) {
      expect(beforeSelfPost.members.find((m) => m.name === "web")?.unread).toBe(
        1,
      );
    }

    // 2. Before receiving #3, web posts #4 -> append() advances web.lastReadSeq to 4.
    const p4 = h.service.post(webActor, { text: "@coordinator halfway done" });
    expect(p4.post.seq).toBe(4);

    // 3. Pending unread for web drops to 0 and #3 is NOT auto-delivered on settle.
    const afterSelfPost = h.service.snapshot({ swarmId: apiAdded.swarm });
    if ("members" in afterSelfPost) {
      expect(afterSelfPost.members.find((m) => m.name === "web")?.unread).toBe(
        0,
      );
    }

    h.adapter.probes.set(webConv, idleProbe());
    await h.service.sweep();
    h.advance(5000);
    await h.service.sweep();
    expect(h.adapter.deliveries.some((d) => d.conversationId === webConv)).toBe(
      false,
    );

    // 4. Still recoverable explicitly via read({ since: 0, mentions: true }).
    const recovered = h.service.read(webActor, { since: 0, mentions: true });
    expect(recovered.text).toContain("#3 api → @web: @web breaking change");
  });

  test("TestNudgesSilentWorkerOnce: nudges once per woke seq and never duplicates", async () => {
    const h = createHarness();
    const added = await h.service.add(coordActor, {
      name: "parser",
      brief: "investigate bug",
    });
    const parserConv = added.added[0]?.conversationId ?? "";
    h.adapter.deliveries.length = 0;

    // Worker is seen working, then goes idle without posting.
    h.adapter.probes.set(parserConv, workingProbe());
    await h.service.sweep();

    h.adapter.probes.set(parserConv, idleProbe());
    await h.service.sweep();
    h.advance(4000);
    await h.service.sweep();

    expect(h.adapter.deliveries).toHaveLength(1);
    expect(h.adapter.deliveries[0]?.payload.data.deliveryKind).toBe("nudge");
    expect(h.adapter.deliveries[0]?.payload.text).toContain(
      "your turn ended with nothing on the board",
    );

    // Goes working then idle again without posting -> does NOT nudge a second time.
    h.advance(5000);
    h.adapter.probes.set(parserConv, workingProbe());
    await h.service.sweep();
    h.adapter.probes.set(parserConv, idleProbe());
    await h.service.sweep();
    h.advance(5000);
    await h.service.sweep();

    expect(h.adapter.deliveries).toHaveLength(1);
  });

  test("TestDonePostsAndQuietMonitor & reopen rules", async () => {
    const h = createHarness();
    const added = await h.service.add(coordActor, {
      name: "parser",
      brief: "rewrite parser",
    });
    const parserConv = added.added[0]?.conversationId ?? "";
    const parserActor = memberActor(parserConv, "agent-parser");

    // Worker marks [done] -> worker done = true, swarm still NOT auto-done.
    h.service.post(parserActor, { text: "@coordinator [done] fixed" });
    const midSnap = h.service.snapshot({ swarmId: added.swarm });
    if ("swarm" in midSnap && midSnap.swarm !== null) {
      expect(midSnap.swarm.done).toBeNull();
      expect(midSnap.swarm.counts.done).toBe(1);
      expect(midSnap.swarm.counts.workers).toBe(1);
    }

    // Coordinator posts [done] (no leading @) -> swarm done.
    h.service.post(coordActor, { text: "[done] parser rewritten" });
    const doneSnap = h.service.snapshot({ swarmId: added.swarm });
    if ("swarm" in doneSnap && doneSnap.swarm !== null) {
      expect(doneSnap.swarm.done?.summary).toBe("parser rewritten");
    }

    // 20 x 60s idle sweeps emit zero monitor posts.
    for (let i = 0; i < 20; i += 1) {
      h.advance(60_000);
      await h.service.sweep();
    }
    const afterQuiet = h.service.snapshot({ swarmId: added.swarm });
    if ("posts" in afterQuiet) {
      expect(afterQuiet.posts.some((p) => p.agent === "monitor")).toBe(false);
    }

    // Worker post does NOT reopen a done swarm; unaddressed coordinator post does NOT reopen.
    expect(() =>
      h.service.post(parserActor, { text: "@coordinator one tiny note" }),
    ).toThrow(/inactive/u);
    h.service.post(coordActor, { text: "just noting this" });
    const stillDone = h.service.snapshot({ swarmId: added.swarm });
    if ("swarm" in stillDone && stillDone.swarm !== null) {
      expect(stillDone.swarm.done).not.toBeNull();
    }

    // Directed non-done post by coordinator reopens BOTH swarm and done worker!
    h.service.post(coordActor, { text: "@parser actually fix one more edge" });
    const reopened = requireSnapshot(
      h.service.snapshot({ swarmId: added.swarm }),
    );
    expect(reopened.swarm.done).toBeNull();
    expect(reopened.members.find((m) => m.name === "parser")?.done).toBe(false);
  });

  test("TestStallTellsCoordinator: quiet swarm emits stall post naming @coordinator", async () => {
    const h = createHarness();
    const added = await h.service.add(coordActor, {
      name: "parser",
      brief: "work",
    });
    const parserConv = added.added[0]?.conversationId ?? "";
    const parserActor = memberActor(parserConv, "agent-parser");

    h.service.post(parserActor, { text: "@coordinator [done] finished" });
    // Deliver worker's done post to coordinator first so coordinator has no pending posts.
    await h.service.sweep();
    h.advance(4000);
    await h.service.sweep();

    // 10 x 30s idle sweeps (5 minutes total > 3m silence, < 10m repeat) -> exactly 1 stall post.
    for (let i = 0; i < 10; i += 1) {
      h.advance(30_000);
      await h.service.sweep();
    }

    const snap = h.service.snapshot({ swarmId: added.swarm });
    if ("posts" in snap) {
      const stalls = snap.posts.filter((p) => p.kind === "stall");
      expect(stalls).toHaveLength(1);
      expect(stalls[0]?.agent).toBe("monitor");
      expect(stalls[0]?.text.startsWith("@coordinator [stall]")).toBe(true);
    }
  });

  test("TestNumberedGroups: tasks[] expansion, group mention, name collision, group kill", async () => {
    const h = createHarness();
    const added = await h.service.add(coordActor, {
      name: "shard",
      brief: "index files",
      tasks: ["a-m", "n-z"],
    });
    expect(added.added.map((m) => m.name)).toEqual(["shard-1", "shard-2"]);
    expect(h.adapter.deliveries[1]?.payload.text).toContain(
      "Your own part (you are shard-2 of 2): n-z",
    );

    const postRes = h.service.post(coordActor, { text: "@shard status?" });
    expect(postRes.post.to).toEqual(["shard-1", "shard-2"]);

    // Re-adding `shard` fails with 409 name_taken.
    await expectSwarmErrorAsync(
      async () => {
        await h.service.add(coordActor, { name: "shard", brief: "again" });
      },
      "name_taken",
      409,
    );

    // `kill shard` kills both group members.
    const killed = await h.service.kill(coordActor, { name: "shard" });
    expect(killed.killed).toEqual(["shard-1", "shard-2"]);
    expect(h.adapter.stoppedChats).toHaveLength(2);
    const listedAfterKill = h.service.list();
    expect(listedAfterKill[0]?.counts.workers).toBe(0);
    expect(listedAfterKill[0]?.conversationIds).toEqual(["coord-conv"]);
    const snapAfterKill = requireSnapshot(
      h.service.snapshot({ swarmId: added.swarm }),
    );
    expect(
      snapAfterKill.members
        .filter((m) => m.role === "worker")
        .map((m) => m.state),
    ).toEqual(["killed", "killed"]);

    // Killed names cannot be reused.
    await expectSwarmErrorAsync(
      async () => {
        await h.service.add(coordActor, { name: "shard", brief: "reborn" });
      },
      "name_taken",
      409,
    );
  });

  test("TestHelpersManagedByTheirAdder: level-2 helpers, sibling kill denied, non-recursive kill", async () => {
    const h = createHarness();
    const p = await h.service.add(coordActor, {
      name: "parser",
      brief: "parse",
    });
    const d = await h.service.add(coordActor, {
      name: "docs",
      brief: "write docs",
    });
    const parserConv = p.added[0]?.conversationId ?? "";
    const docsConv = d.added[0]?.conversationId ?? "";
    const parserActor = memberActor(parserConv, "agent-parser");
    const docsActor = memberActor(docsConv, "agent-docs");

    // parser adds helper (level-2).
    const helper = await h.service.add(parserActor, {
      name: "helper",
      brief: "help parser",
    });
    expect(helper.swarm).toBe(p.swarm);
    expect(helper.added[0]?.name).toBe("helper");

    // Sibling `docs` cannot kill `helper`.
    await expectSwarmErrorAsync(
      async () => {
        await h.service.kill(docsActor, { name: "helper" });
      },
      "not_yours",
      403,
    );

    // Worker `parser` cannot rename swarm or edit plan.
    expectSwarmError(
      () => h.service.title(parserActor, { title: "hijack" }),
      "coordinator_only",
      403,
    );
    expectSwarmError(
      () => h.service.plan(parserActor, { goal: { title: "hijack" } }),
      "coordinator_only",
      403,
    );

    // `parser` CAN kill its own `helper`.
    const killedHelper = await h.service.kill(parserActor, { name: "helper" });
    expect(killedHelper.killed).toEqual(["helper"]);

    // Non-recursive kill check: add helper2 under parser, kill parser -> helper2 remains live.
    await h.service.add(parserActor, { name: "helper2", brief: "stay alive" });
    await h.service.kill(coordActor, { name: "parser" });
    const snap = h.service.snapshot({ swarmId: p.swarm });
    if ("members" in snap) {
      expect(snap.members.find((m) => m.name === "parser")?.state).toBe(
        "killed",
      );
      expect(snap.members.find((m) => m.name === "helper2")?.state).not.toBe(
        "killed",
      );
    }

    // Cannot kill coordinator.
    await expectSwarmErrorAsync(
      async () => {
        await h.service.kill(coordActor, { name: "coordinator" });
      },
      "coordinator",
      400,
    );
  });

  test("TestChannelTalkStaysInChannel & TestArchivedChannelDropped & mention penetration", async () => {
    const h = createHarness();
    const seedRes = await h.service.add(coordActor, {
      name: "seed",
      brief: "seed",
    });
    const seedActor = memberActor(
      seedRes.added[0]?.conversationId ?? "",
      "agent-seed",
    );

    // Create channel #ui (coordinator auto-subscribed).
    const chCreated = h.service.channel(coordActor, {
      action: "create",
      name: "#UI",
    });
    expect(chCreated.yours).toContain("ui");

    const uiRes = await h.service.add(coordActor, {
      name: "ui",
      brief: "ui work",
      channels: ["ui"],
    });
    const uiActor = memberActor(
      uiRes.added[0]?.conversationId ?? "",
      "agent-ui",
    );

    // Post in #ui without mentioning seed -> hidden from seed, visible to ui.
    h.service.post(coordActor, { text: "button polish", channel: "ui" });
    expect(h.service.read(seedActor, { since: 0 }).text).not.toContain(
      "button polish",
    );
    expect(h.service.read(uiActor, { since: 0 }).text).toContain(
      "button polish",
    );

    // Explicit mention inside #ui penetrates channel boundary for seed!
    h.service.post(uiActor, { text: "@seed please check #ui", channel: "ui" });
    expect(h.service.read(seedActor, { since: 0 }).text).toContain(
      "please check #ui",
    );

    // @#ui pings subscribers (coordinator + ui), excluding poster.
    const ping = h.service.post(seedActor, { text: "@#ui ready for review" });
    expect(ping.post.to).toEqual(["coordinator", "ui"]);

    // Archiving #ui drops it from status, snapshot member channels, and channel(list).yours.
    const archived = h.service.channel(coordActor, {
      action: "archive",
      name: "ui",
    });
    expect(archived.yours).not.toContain("ui");
    expect(h.service.status(coordActor).text).not.toContain("#ui");
    const snap = h.service.snapshot({ swarmId: seedRes.swarm });
    if ("members" in snap) {
      expect(snap.members.find((m) => m.name === "ui")?.channels).toEqual([
        "main",
      ]);
    }

    // Cannot archive/subscribe/unsubscribe #main.
    expectSwarmError(
      () => h.service.channel(coordActor, { action: "archive", name: "main" }),
      "main",
      400,
    );
    expectSwarmError(
      () =>
        h.service.channel(coordActor, { action: "subscribe", name: "main" }),
      "main",
      400,
    );
  });

  test("TestPersonPostsAndEnds & TestSnapshotEtag", async () => {
    const h = createHarness();
    const added = await h.service.add(coordActor, {
      name: "parser",
      brief: "work",
    });

    const firstSnap = h.service.snapshot({
      conversationId: "coord-conv",
    });
    expect("etag" in firstSnap).toBe(true);
    const etag1 = "etag" in firstSnap ? firstSnap.etag : "";

    // Matching etag returns { unchanged: true, etag }.
    const unchanged = h.service.snapshot({
      conversationId: "coord-conv",
      etag: etag1,
    });
    expect(unchanged).toEqual({ unchanged: true, etag: etag1 });

    // `you` posts on the board -> invalidates etag.
    h.advance(1000);
    const posted = h.service.post(youActor, {
      swarmId: added.swarm,
      text: "@coordinator ship it",
    });
    expect(posted.post.agent).toBe("you");
    expect(posted.etag).not.toBe(etag1);

    const refreshed = h.service.snapshot({
      conversationId: "coord-conv",
      etag: etag1,
    });
    expect("swarm" in refreshed && refreshed.swarm !== null).toBe(true);

    // `you` ends the swarm from panel -> list() reflects done and coordinatorConversationId.
    const ended = await h.service.end(youActor, { swarmId: added.swarm });
    expect(ended.done.summary).toBe("Ended from the swarm panel.");
    const listed = h.service.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.done?.summary).toBe("Ended from the swarm panel.");
    expect(listed[0]?.coordinatorConversationId).toBe("coord-conv");
  });

  test("TestWaitReturnsAtPostNamingCaller, abort signal, and timeout", async () => {
    vi.useFakeTimers();
    const h = createHarness();
    const added = await h.service.add(coordActor, {
      name: "parser",
      brief: "work",
    });
    const parserActor = memberActor(
      added.added[0]?.conversationId ?? "",
      "agent-parser",
    );

    // Start concurrent wait for coordinator; ignore coordinator's own post, resolve on @coordinator.
    const waitPromise = h.service.wait(coordActor, { since: 1, timeout: 60 });
    h.service.post(coordActor, { text: "thinking out loud" });
    h.service.post(parserActor, { text: "@coordinator ready" });

    const hit = await waitPromise;
    expect(hit.timedOut).toBe(false);
    expect(hit.last).toBe(3);
    expect(hit.text).toContain("@coordinator ready");

    // AbortSignal resolves wait cleanly.
    const ac = new AbortController();
    const abortedWait = h.service.wait(coordActor, {
      since: 3,
      timeout: 60,
      signal: ac.signal,
    });
    ac.abort();
    const abortedRes = await abortedWait;
    expect(abortedRes.timedOut).toBe(true);

    // Timeout resolves wait cleanly (clamped minimum 5s).
    const timedWait = h.service.wait(coordActor, { since: 3, timeout: 1 });
    await vi.advanceTimersByTimeAsync(5000);
    const timedRes = await timedWait;
    expect(timedRes.timedOut).toBe(true);
  });

  test("TestRetire: retireByTask retires swarm, kills workers, prevents revival", async () => {
    const h = createHarness();
    const info = h.service.ensureTaskSwarm({
      taskId: "task-retire",
      title: "Retire Me",
      executionConversationId: "coord-conv",
      projectId: "proj-1",
      cwd: "/repo",
      agentId: "agent-coord",
      runtime: "claude",
      model: "sonnet",
    });
    const added = await h.service.add(coordActor, {
      name: "parser",
      brief: "work",
    });
    expect(added.swarm).toBe(info.id);
    const parserConv = added.added[0]?.conversationId ?? "";

    // Empty and unknown task IDs do nothing.
    expect(await h.service.retireByTask("")).toEqual([]);
    expect(await h.service.retireByTask("unknown-task")).toEqual([]);

    // Task retire kills & archives live workers and marks swarm retired.
    const archived = await h.service.retireByTask(
      "task-retire",
      "Task was cancelled.",
    );
    expect(archived).toEqual([parserConv]);
    expect(h.adapter.archivedChats).toEqual([parserConv]);

    // Repeat retire returns empty.
    expect(await h.service.retireByTask("task-retire")).toEqual([]);

    // Future post by `you` naming @coordinator NEVER reopens a retired swarm,
    // and future post + 120s + sweep NEVER revives the killed worker.
    h.adapter.createdChats.length = 0;
    expect(() =>
      h.service.post(youActor, {
        swarmId: added.swarm,
        text: "@coordinator @parser wake up",
      }),
    ).toThrow(/inactive/u);
    const afterRetiredPost = requireSnapshot(
      h.service.snapshot({ swarmId: added.swarm }),
    );
    expect(afterRetiredPost.swarm.done?.summary).toBe("Task was cancelled.");
    h.advance(130_000);
    await h.service.sweep();
    expect(h.adapter.createdChats).toHaveLength(0);
  });

  test("a full stop drops existing work but preserves a later mention during shutdown", async () => {
    const h = createHarness();
    const { swarm } = await h.service.add(coordActor, {
      name: "api",
      brief: "work",
    });
    h.adapter.deliveries.length = 0;
    h.service.post(youActor, { swarmId: swarm, text: "@api stale" });
    const release = Promise.withResolvers<void>();
    h.adapter.stopChatHook = async () => {
      await release.promise;
    };
    const stop = h.service.stopAllByTask("task-1");
    const next = h.service.post(youActor, {
      swarmId: swarm,
      text: "@api next",
    });
    await h.service.sweep();
    h.advance(5000);
    await h.service.sweep();
    expect(h.adapter.deliveries).toHaveLength(0);
    release.resolve();
    await stop;
    h.service.load();
    await h.service.sweep();
    h.advance(5000);
    await h.service.sweep();
    expect(h.adapter.deliveries.map((d) => d.payload.data.postSeqs)).toEqual([
      [next.post.seq],
    ]);
  });

  test("a new human request during panel shutdown supersedes completion", async () => {
    const h = createHarness();
    const { swarm } = await h.service.add(coordActor, {
      name: "api",
      brief: "work",
    });
    const release = Promise.withResolvers<void>();
    h.adapter.stopChatHook = async () => {
      await release.promise;
    };
    const done = vi.fn();
    h.service.setOnSwarmDone(done);
    const ending = h.service.end(youActor, { swarmId: swarm });
    h.service.post(youActor, { swarmId: swarm, text: "@api one more thing" });
    release.resolve();
    await expect(ending).rejects.toMatchObject({ code: "swarm_inactive" });
    expect(done).not.toHaveBeenCalled();
    const state = requireSnapshot(h.service.snapshot({ swarmId: swarm }));
    expect(state.swarm.done).toBeNull();
    expect(state.members.find((m) => m.name === "api")?.unread).toBe(1);
  });

  test("the eager index keeps older tasks while explicit list requests remain bounded", () => {
    const h = createHarness();
    for (let i = 0; i < 51; i++) {
      h.service.ensureTaskSwarm({
        taskId: `task-${i}`,
        title: "Index",
        executionConversationId: `c-${i}`,
        projectId: "proj-1",
        cwd: "/repo",
        agentId: "agent-coord",
        runtime: "claude",
      });
      h.advance(1);
    }
    expect(h.service.list(51)).toHaveLength(50);
    expect(h.service.summaries().at(-1)?.taskId).toBe("task-0");
  });

  test("failed task submission leaves the board open for retry", async () => {
    const h = createHarness();
    const { swarm } = await h.service.add(coordActor, {
      name: "api",
      brief: "work",
    });
    h.service.setOnSwarmDone(() => {
      throw new Error("submission failed");
    });
    await expect(
      h.service.postAndWait(coordActor, { text: "[done] draft" }),
    ).rejects.toThrow("submission failed");
    expect(
      requireSnapshot(h.service.snapshot({ swarmId: swarm })).swarm.done,
    ).toBeNull();
  });

  test("exact member names win over trailing punctuation", async () => {
    const h = createHarness();
    await h.service.add(coordActor, { name: "api", brief: "work" });
    const added = await h.service.add(coordActor, {
      name: "api_",
      brief: "work",
    });
    expect(
      h.service.post(youActor, { swarmId: added.swarm, text: "@api_ check" })
        .post.to,
    ).toEqual(["api_"]);
  });

  test("TestRevivesStoppedWorker: revives vanished worker after 90s grace & enforces 2m cooldown", async () => {
    const h = createHarness();
    const added = await h.service.add(coordActor, {
      name: "parser",
      brief: "parse files",
    });
    const oldConv = added.added[0]?.conversationId ?? "";
    h.adapter.createdChats.length = 0;
    h.adapter.deliveries.length = 0;

    // Worker chat vanishes. Within 90s grace -> state is "starting", does NOT revive yet.
    h.adapter.probes.set(oldConv, missingProbe());
    h.service.post(coordActor, { text: "@parser one more case" });
    h.advance(60_000);
    await h.service.sweep();
    expect(h.adapter.createdChats).toHaveLength(0);

    // Past 90s grace (120s total) -> state is "stopped", revives into new conversation!
    h.adapter.deliveryHadCommitCallback.length = 0;
    h.advance(60_000);
    await h.service.sweep();
    expect(h.adapter.createdChats).toHaveLength(1);
    // Custom agent preservation: revive omits `requestedRuntime` and passes `parentAgentId`.
    expect(h.adapter.createdChats[0]?.requestedRuntime).toBeUndefined();
    expect(h.adapter.createdChats[0]?.parentAgentId).toBe("agent-parser");
    expect(h.adapter.deliveries).toHaveLength(1);
    // Postmortem #023 durability: revive passes transactional `commitDelivery`.
    expect(h.adapter.deliveryHadCommitCallback[0]).toBe(true);
    expect(h.adapter.deliveries[0]?.payload.data.deliveryKind).toBe("revive");
    expect(h.adapter.deliveries[0]?.payload.text).toContain("one more case");
    expect(h.adapter.deliveries[0]?.payload.text).toContain("parse files");

    const snap = h.service.snapshot({ swarmId: added.swarm });
    const newConv =
      "members" in snap
        ? (snap.members.find((m) => m.name === "parser")?.conversationId ?? "")
        : "";
    expect(newConv).not.toBe("");
    expect(newConv).not.toBe(oldConv);

    // Vanish again immediately -> 2-minute revive cooldown prevents rapid respawn.
    h.adapter.probes.set(newConv, missingProbe());
    h.service.post(coordActor, { text: "@parser second ping" });
    h.advance(100_000); // > 90s grace, < 120s cooldown
    await h.service.sweep();
    expect(h.adapter.createdChats).toHaveLength(1);

    // After 120s cooldown -> revives again.
    h.advance(25_000);
    await h.service.sweep();
    expect(h.adapter.createdChats).toHaveLength(2);
  });

  test("TestLoadSkipsTornLines & never overwrites corrupt swarm.json", async () => {
    const h = createHarness();
    const added = await h.service.add(coordActor, {
      name: "parser",
      brief: "initial brief",
    });
    h.service.post(coordActor, { text: "@parser second post" });

    // Append a torn JSONL line simulating a mid-write crash.
    const boardPath = path.join(h.dir, "swarms", added.swarm, "board.jsonl");
    appendFileSync(boardPath, '{"seq":3,"agent":"par', "utf8");

    // Also plant a corrupt sibling swarm directory to verify load skips without overwriting.
    const corruptDir = path.join(h.dir, "swarms", "sw_deadbeef00");
    mkdirSync(corruptDir, { recursive: true });
    const corruptBytes = '{"id":"sw_deadbeef00", broken json';
    writeFileSync(path.join(corruptDir, "swarm.json"), corruptBytes, "utf8");

    const reloaded = new SwarmService({
      dataDir: h.dir,
      adapter: h.adapter,
      now: h.getNow,
      warn: (msg) => {
        h.warnings.push(msg);
      },
      timer: false,
    });
    services.push(reloaded);
    reloaded.load();

    // Corrupt swarm.json was skipped and its exact bytes were preserved untouched.
    expect(readFileSync(path.join(corruptDir, "swarm.json"), "utf8")).toBe(
      corruptBytes,
    );
    expect(reloaded.snapshot({ swarmId: "sw_deadbeef00" })).toEqual({
      swarm: null,
    });

    // Next post on healthy swarm gets seq 3 (torn line skipped, monotonic seq preserved).
    const nextPost = reloaded.post(coordActor, {
      text: "@parser recovered post",
    });
    expect(nextPost.post.seq).toBe(3);

    // Second reload proves the torn tail WITHOUT trailing `\n` did NOT swallow post #3!
    const reloadedTwice = new SwarmService({
      dataDir: h.dir,
      adapter: h.adapter,
      now: h.getNow,
      warn: (msg) => {
        h.warnings.push(msg);
      },
      timer: false,
    });
    services.push(reloadedTwice);
    reloadedTwice.load();
    const secondSnap = requireSnapshot(
      reloadedTwice.snapshot({ swarmId: added.swarm }),
    );
    expect(secondSnap.posts.map((p) => p.seq)).toEqual([1, 2, 3]);
    expect(secondSnap.posts.at(-1)?.text).toBe("@parser recovered post");
  });

  test("Model switching, refusals, 40-member cap, 16k post truncation, and working copy cleanup", async () => {
    const h = createHarness();
    // Non-swarm conversation refused on post.
    expectSwarmError(
      () => h.service.post(coordActor, { text: "hello" }),
      "not_in_swarm",
      404,
    );
    // Missing brief refused.
    await expectSwarmErrorAsync(
      async () => {
        await h.service.add(coordActor, { name: "parser", brief: "   " });
      },
      "bad_brief",
      400,
    );
    // Ineligible chat refused.
    await expectSwarmErrorAsync(
      async () => {
        await h.service.add(memberActor("task-conv", "a1"), {
          name: "parser",
          brief: "work",
        });
      },
      "swarm_not_allowed",
      403,
    );

    const added = await h.service.add(coordActor, {
      name: "parser",
      brief: "work",
      workspace: "share",
    });
    const parserConv = added.added[0]?.conversationId ?? "";
    expect(h.service.locationOfConversation(parserConv)?.cwd).toContain(
      "/parser",
    );

    // Model switch succeeds when idle (including codex — Gap 4a!), refuses when working.
    const switched = await h.service.model(coordActor, {
      name: "parser",
      model: "opus",
    });
    expect(switched).toEqual({ ok: true, model: "opus" });

    h.adapter.probes.set(parserConv, workingProbe());
    await expectSwarmErrorAsync(
      async () => {
        await h.service.model(coordActor, { name: "parser", model: "sonnet" });
      },
      "busy",
      409,
    );

    await h.service.add(coordActor, {
      name: "codexer",
      brief: "run codex",
      runtime: "codex",
    });
    const switchedCodex = await h.service.model(coordActor, {
      name: "codexer",
      model: "gpt-5",
    });
    expect(switchedCodex).toEqual({ ok: true, model: "gpt-5" });

    // Partial spawn failure cleans up working copy.
    h.adapter.createChatFailureNames.add("broken");
    const failed = await h.service.add(coordActor, {
      name: "broken",
      brief: "will fail",
      workspace: "branch",
    });
    expect(failed.added).toEqual([]);
    expect(failed.errors).toHaveLength(1);
    expect(h.adapter.cleanupCount).toBe(1);

    // 16,000 UTF-16 post truncation happens BEFORE parsing mentions.
    const huge = `${"a".repeat(16_005)} @parser`;
    const bigPost = h.service.post(coordActor, { text: huge });
    expect(len16(bigPost.post.text)).toBe(SWARM_LIMITS.postTextMax);
    expect(bigPost.post.text.endsWith("…")).toBe(true);
    expect(bigPost.post.to).toEqual([]);

    // 40-member cap enforced (currently coordinator + parser + codexer = 3; add 37 -> 40 ok, 41st rejected).
    await h.service.add(coordActor, { name: "ga", brief: "batch", n: 12 });
    await h.service.add(coordActor, { name: "gb", brief: "batch", n: 12 });
    await h.service.add(coordActor, { name: "gc", brief: "batch", n: 12 });
    await h.service.add(coordActor, { name: "last", brief: "40th" });
    await expectSwarmErrorAsync(
      async () => {
        await h.service.add(coordActor, { name: "over", brief: "41st" });
      },
      "too_many",
      400,
    );
  });

  test("Snapshot 600-post cap preserves full-board edges; read() defaults to 40 and advances cursor on empty filter", async () => {
    const h = createHarness();
    const added = await h.service.add(coordActor, {
      name: "parser",
      brief: "work",
    });
    const parserConv = added.added[0]?.conversationId ?? "";
    const parserActor = memberActor(parserConv, "agent-parser");

    // Post #2 has a unique coordinator -> parser mention; followed by 608 unaddressed posts (#3..#610).
    h.service.post(coordActor, { text: "@parser early edge" });
    for (let i = 0; i < 608; i += 1) {
      h.service.post(coordActor, { text: `note ${String(i + 1)}` });
    }

    const snap = requireSnapshot(h.service.snapshot({ swarmId: added.swarm }));
    expect(snap.total).toBe(610);
    expect(snap.posts).toHaveLength(SWARM_LIMITS.snapshotPostsMax);
    expect(snap.posts[0]?.seq).toBe(11);
    // Edges are computed over ALL in-memory posts, including #1 and #2 outside the 600-post window.
    expect(snap.edges).toEqual([
      { from: "coordinator", to: "parser", count: 2, last: 2 },
    ]);

    // read() without `since` returns header + last 40 visible posts.
    const defaultRead = h.service.read(parserActor);
    expect(defaultRead.last).toBe(610);
    expect(
      defaultRead.text.startsWith('Swarm "Swarm" — you are @parser.\n'),
    ).toBe(true);
    const defaultBody = defaultRead.text.slice(
      'Swarm "Swarm" — you are @parser.\n'.length,
    );
    expect(defaultBody.split("\n\n")).toHaveLength(
      SWARM_LIMITS.readDefaultWindow,
    );

    // read({ mentions: true }) with 0 matching posts prints `(nothing new)` and still advances lastReadSeq to head.
    h.service.post(coordActor, { text: "unaddressed #611" });
    const emptyMentions = h.service.read(parserActor, {
      since: 610,
      mentions: true,
    });
    expect(emptyMentions).toEqual({
      text: 'Swarm "Swarm" — you are @parser.\n(nothing new)',
      last: 611,
    });
    const afterRead = requireSnapshot(
      h.service.snapshot({ swarmId: added.swarm }),
    );
    expect(afterRead.members.find((m) => m.name === "parser")?.unread).toBe(0);
  });

  test("Deferred member.intro retries after settle, channel unarchive/subscribe, n clamping vs tasks[], and you reopen", async () => {
    const h = createHarness();
    let failIntro = true;
    h.adapter.deliverBehavior = (_conv, _agent, _payload, commitDelivery) => {
      if (failIntro) {
        failIntro = false;
        return false;
      }
      commitDelivery?.();
      return true;
    };

    const added = await h.service.add(coordActor, {
      name: "parser",
      brief: "deferred intro brief",
    });
    const parserConv = added.added[0]?.conversationId ?? "";
    expect(h.adapter.deliveries).toHaveLength(1);

    // Realistic fresh worker chat probe (`exists: true, status: "missing"` -> rawState "starting" during 90s grace).
    h.adapter.probes.set(parserConv, freshMissingProbe());

    // Deferred intro delivers after 4s settle even while within startGraceMs (NOT stalled for 94s).
    await h.service.sweep();
    h.advance(4000);
    await h.service.sweep();
    expect(h.adapter.deliveries).toHaveLength(2);
    expect(h.adapter.deliveries[1]?.conversationId).toBe(parserConv);
    expect(h.adapter.deliveries[1]?.payload.data.deliveryKind).toBe("intro");
    expect(h.adapter.deliveries[1]?.payload.text).toContain(
      "deferred intro brief",
    );

    // Restore idle probe before adding more workers below.
    h.adapter.probes.set(parserConv, idleProbe());

    // n > 12 clamps to 12; tasks[] with 15 entries creates 15 members.
    const clamped = await h.service.add(coordActor, {
      name: "pool",
      brief: "work",
      n: 20,
    });
    expect(clamped.added).toHaveLength(SWARM_LIMITS.groupNMax);
    const byTasks = await h.service.add(coordActor, {
      name: "slice",
      brief: "work",
      tasks: Array.from({ length: 15 }, (_, i) => `part ${String(i + 1)}`),
    });
    expect(byTasks.added).toHaveLength(15);

    // Channel archive -> re-create unarchives; subscribe/unsubscribe work.
    h.service.channel(coordActor, { action: "create", name: "ops" });
    h.service.channel(coordActor, { action: "archive", name: "ops" });
    const unarchived = h.service.channel(coordActor, {
      action: "create",
      name: "ops",
    });
    expect(
      unarchived.channels.find((c) => c.name === "ops")?.archived,
    ).toBeUndefined();
    h.service.channel(coordActor, {
      action: "subscribe",
      name: "ops",
      member: "parser",
    });
    h.service.channel(coordActor, {
      action: "unsubscribe",
      name: "ops",
      member: "parser",
    });

    // `you` directed post reopens an ended swarm; unaddressed `you` post does not.
    await h.service.end(youActor, { swarmId: added.swarm });
    h.service.post(youActor, { swarmId: added.swarm, text: "thanks everyone" });
    expect(
      requireSnapshot(h.service.snapshot({ swarmId: added.swarm })).swarm.done,
    ).not.toBeNull();
    h.service.post(youActor, {
      swarmId: added.swarm,
      text: "@coordinator one more task",
    });
    expect(
      requireSnapshot(h.service.snapshot({ swarmId: added.swarm })).swarm.done,
    ).toBeNull();
  });

  test("recover() timers, host-offline skip, 60m done cutoff, onLaneSettled, and dispose()", async () => {
    vi.useFakeTimers();
    const h = createHarness({ timer: true });
    const events: string[] = [];
    const off = h.service.onChange((ev) => {
      events.push(ev.swarmId);
    });

    const added = await h.service.add(coordActor, {
      name: "parser",
      brief: "work",
    });
    const parserConv = added.added[0]?.conversationId ?? "";
    const parserActor = memberActor(parserConv, "agent-parser");
    h.adapter.deliveries.length = 0;

    h.service.recover();
    // Host offline skips sweep completely.
    h.adapter.hostOffline = true;
    h.service.post(parserActor, { text: "@coordinator ping while offline" });
    h.advance(10_000);
    await h.service.sweep();
    expect(h.adapter.deliveries).toHaveLength(0);

    // Back online + onLaneSettled + 4s settle + kick timer delivers once.
    h.adapter.hostOffline = false;
    h.service.onLaneSettled("coord-conv");
    h.advance(4000);
    await vi.advanceTimersByTimeAsync(SWARM_TIMINGS.kickDebounceMs);
    expect(h.adapter.deliveries).toHaveLength(1);
    expect(events.length).toBeGreaterThan(0);

    // Completion takes effect immediately.
    await h.service.end(youActor, { swarmId: added.swarm });
    expect(() =>
      h.service.post(parserActor, { text: "@coordinator late note" }),
    ).toThrow(/inactive/u);
    await h.service.sweep();
    expect(h.adapter.deliveries).toHaveLength(1);

    off();
    h.service.dispose();
    // Advancing timers after dispose triggers no further sweeps or throws.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.adapter.deliveries).toHaveLength(1);
  });

  test("Audit regressions: nudge failure rollback/retry, single-save end/deferred-intro, same-ms ETag, inherit cwd, plan-before-onChange, concurrent add/sweep safety", async () => {
    const h = createHarness();

    // 1. Concurrent `add()` failure does NOT delete a new swarm joined by a sibling `add()`.
    h.adapter.createChatFailureNames.add("bad");
    const goodGate = Promise.withResolvers<void>();
    h.adapter.createChatHook = async (input) => {
      if (input.memberName === "good") {
        await goodGate.promise;
      }
    };
    const pGood = h.service.add(coordActor, {
      name: "good",
      brief: "succeeds",
      workspace: "share",
    });
    const pBad = h.service.add(coordActor, {
      name: "bad",
      brief: "fails",
    });
    const badRes = await pBad;
    expect(badRes.added).toEqual([]);
    expect(badRes.errors).toHaveLength(1);
    goodGate.resolve();
    const goodRes = await pGood;
    h.adapter.createChatHook = undefined;
    expect(goodRes.added).toHaveLength(1);
    const goodConv = goodRes.added[0]?.conversationId ?? "";
    expect(h.service.isSwarmConversation(goodConv)).toBe(true);

    // 2. Helper spawned by a `share` worker with `workspace: "inherit"` inherits its parent's workdir
    // via persisted `member.cwd` (`locationOfConversation` returns it while snapshot `workdir` stays null).
    const goodActor = memberActor(goodConv, "agent-good");
    const helperRes = await h.service.add(goodActor, {
      name: "helper",
      brief: "help in same worktree",
    });
    const helperConv = helperRes.added[0]?.conversationId ?? "";
    const parentWorkdir = h.service.locationOfConversation(goodConv)?.cwd;
    expect(parentWorkdir).toBeDefined();
    expect(h.service.locationOfConversation(helperConv)?.cwd).toBe(
      parentWorkdir,
    );
    const helperSnap = requireSnapshot(
      h.service.snapshot({ swarmId: goodRes.swarm }),
    );
    expect(
      helperSnap.members.find((m) => m.name === "helper")?.workdir,
    ).toBeNull();
    // Custom `inherit` cwd persists across reload.
    const reloaded = new SwarmService({
      dataDir: h.dir,
      adapter: h.adapter,
      now: h.getNow,
      timer: false,
    });
    services.push(reloaded);
    reloaded.load();
    expect(reloaded.locationOfConversation(helperConv)?.cwd).toBe(
      parentWorkdir,
    );

    // 3. `tasks[]` updates `plan` BEFORE `#append` fires `onChange`.
    let sawTaskInOnChange = false;
    const offPlanWatch = h.service.onChange((ev) => {
      const snap = requireSnapshot(h.service.snapshot({ swarmId: ev.swarmId }));
      if (snap.plan?.tasks?.["batch-1"] === "slice one") {
        sawTaskInOnChange = true;
      }
    });
    await h.service.add(coordActor, {
      name: "batch",
      brief: "parallel slices",
      tasks: ["slice one"],
    });
    offPlanWatch();
    expect(sawTaskInOnChange).toBe(true);

    // 4. Same-millisecond ETag invalidation (no clock advance) on title/plan/channel/onUserChatMessage.
    const etag0 = requireSnapshot(
      h.service.snapshot({ swarmId: goodRes.swarm }),
    ).etag;
    h.service.title(coordActor, { title: "Updated Same MS" });
    const etag1 = requireSnapshot(
      h.service.snapshot({ swarmId: goodRes.swarm }),
    ).etag;
    expect(etag1).not.toBe(etag0);
    h.service.plan(coordActor, { goal: { title: "Same MS Plan" } });
    const etag2 = requireSnapshot(
      h.service.snapshot({ swarmId: goodRes.swarm }),
    ).etag;
    expect(etag2).not.toBe(etag1);
    h.service.channel(coordActor, { action: "create", name: "same-ms" });
    const etag3 = requireSnapshot(
      h.service.snapshot({ swarmId: goodRes.swarm }),
    ).etag;
    expect(etag3).not.toBe(etag2);

    // 5. Nudge failure rolls back `nudgedAt` and retries on next sweep (test on `helper`, which has not posted).
    h.adapter.deliveries.length = 0;
    h.adapter.probes.set(helperConv, workingProbe());
    await h.service.sweep();
    h.adapter.probes.set(helperConv, idleProbe());
    await h.service.sweep();
    h.advance(4000);

    let failNudgeOnce = true;
    h.adapter.deliverBehavior = (_conv, _agent, payload, commitDelivery) => {
      if (payload.data.deliveryKind === "nudge" && failNudgeOnce) {
        failNudgeOnce = false;
        commitDelivery?.();
        return false;
      }
      commitDelivery?.();
      return true;
    };
    await h.service.sweep();
    expect(
      h.adapter.deliveries.filter(
        (d) =>
          d.conversationId === helperConv &&
          d.payload.data.deliveryKind === "nudge",
      ),
    ).toHaveLength(1);
    // Retries on next sweep because first nudge rolled back `nudgedAt` and kept `working`!
    await h.service.sweep();
    expect(
      h.adapter.deliveries.filter(
        (d) =>
          d.conversationId === helperConv &&
          d.payload.data.deliveryKind === "nudge",
      ),
    ).toHaveLength(2);
    h.adapter.deliverBehavior = undefined;

    // 6. Concurrent `sweep()` calls coalesce and do not double-revive across async `createMemberChat`.
    const reviveGate = Promise.withResolvers<void>();
    h.adapter.createdChats.length = 0;
    h.adapter.createChatHook = async (input) => {
      if (input.memberName === "good") {
        await reviveGate.promise;
      }
    };
    h.adapter.probes.set(goodConv, missingProbe());
    h.service.post(coordActor, { text: "@good come back" });
    h.advance(100_000);
    const sweep1 = h.service.sweep();
    const sweep2 = h.service.sweep();
    reviveGate.resolve();
    await Promise.all([sweep1, sweep2]);
    h.adapter.createChatHook = undefined;
    expect(h.adapter.createdChats).toHaveLength(1);

    // 7. `end()` saves once and emits a single `swarm_changed` where `done` is already non-null.
    const seenDoneStates: boolean[] = [];
    const offEndWatch = h.service.onChange((ev) => {
      const snap = requireSnapshot(h.service.snapshot({ swarmId: ev.swarmId }));
      seenDoneStates.push(snap.swarm.done !== null);
    });
    await h.service.end(youActor, {
      swarmId: goodRes.swarm,
      summary: "All done",
    });
    offEndWatch();
    expect(seenDoneStates).toEqual([true]);
  });

  test("Red-team P0 #1: mid-swarm eligibility revocation blocks all conversation operations", async () => {
    const h = createHarness();
    const added = await h.service.add(coordActor, {
      name: "parser",
      brief: "work",
    });
    const parserConv = added.added[0]?.conversationId ?? "";
    const parserActor = memberActor(parserConv, "agent-parser");

    // Revoke coordinator eligibility mid-swarm (e.g. bound to external IM channel / archived / promoted to Leader).
    h.adapter.eligible.delete("coord-conv");
    await expectSwarmErrorAsync(
      async () => {
        await h.service.add(coordActor, { name: "extra", brief: "blocked" });
      },
      "swarm_not_allowed",
      403,
    );
    expectSwarmError(
      () => h.service.post(coordActor, { text: "hi" }),
      "swarm_not_allowed",
      403,
    );
    expectSwarmError(
      () => h.service.read(coordActor),
      "swarm_not_allowed",
      403,
    );
    await expectSwarmErrorAsync(
      async () => {
        await h.service.wait(coordActor, { timeout: 5 });
      },
      "swarm_not_allowed",
      403,
    );
    expectSwarmError(
      () => h.service.status(coordActor),
      "swarm_not_allowed",
      403,
    );
    expectSwarmError(
      () => h.service.title(coordActor, { title: "nope" }),
      "swarm_not_allowed",
      403,
    );
    expectSwarmError(
      () => h.service.plan(coordActor, { goal: { title: "nope" } }),
      "swarm_not_allowed",
      403,
    );
    expectSwarmError(
      () => h.service.channel(coordActor, { action: "list" }),
      "swarm_not_allowed",
      403,
    );
    await expectSwarmErrorAsync(
      async () => {
        await h.service.kill(coordActor, { name: "parser" });
      },
      "swarm_not_allowed",
      403,
    );
    await expectSwarmErrorAsync(
      async () => {
        await h.service.model(coordActor, { name: "parser", model: "opus" });
      },
      "swarm_not_allowed",
      403,
    );
    await expectSwarmErrorAsync(
      async () => {
        await h.service.end(coordActor);
      },
      "swarm_not_allowed",
      403,
    );

    // Revoking worker eligibility also blocks worker calls.
    h.adapter.eligible.delete(parserConv);
    expectSwarmError(
      () => h.service.post(parserActor, { text: "@coordinator hi" }),
      "swarm_not_allowed",
      403,
    );
    expect(h.service.isSwarmConversation("coord-conv")).toBe(true);
    expect(h.service.isSwarmConversation(parserConv)).toBe(true);
  });

  test("Red-team P0 #2: explicit input.cwd is canonicalized and strictly contained outside dataDir", async () => {
    const h = createHarness();
    const workspaceRoot = mkdtempSync(
      path.join(os.tmpdir(), "setsuna-swarm-cwd-"),
    );
    tempDirs.push(workspaceRoot);
    const repoDir = path.join(workspaceRoot, "repo");
    const subDir = path.join(repoDir, "packages", "api");
    const siblingDir = path.join(workspaceRoot, "repo-sibling");
    const outsideDir = path.join(workspaceRoot, "outside");
    const readmeFile = path.join(repoDir, "README.md");
    const dataSubDir = path.join(h.dir, "swarms");
    mkdirSync(subDir, { recursive: true });
    mkdirSync(siblingDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    mkdirSync(dataSubDir, { recursive: true });
    writeFileSync(readmeFile, "hello", "utf8");
    const linkOutside = path.join(repoDir, "link-outside");
    const linkData = path.join(repoDir, "link-data");
    symlinkSync(outsideDir, linkOutside);
    symlinkSync(h.dir, linkData);

    h.adapter.inspections.set("coord-conv", {
      agentId: "agent-coord",
      runtime: "claude",
      model: "sonnet",
      machineId: "primary",
      cwd: repoDir,
      projectId: "proj-1",
      taskId: "task-1",
    });

    // Reject NUL, non-existent, file, dataDir, symlink into dataDir, symlink outside, traversal, sibling prefix, outside.
    const badCwds = [
      `${subDir}\0evil`,
      path.join(repoDir, "does-not-exist"),
      readmeFile,
      h.dir,
      dataSubDir,
      linkData,
      linkOutside,
      "../outside",
      "../../../etc",
      siblingDir,
      outsideDir,
    ];
    for (const badCwd of badCwds) {
      await expectSwarmErrorAsync(
        async () => {
          await h.service.add(coordActor, {
            name: "leak",
            brief: "escape",
            cwd: badCwd,
          });
        },
        "bad_cwd",
        403,
      );
    }
    expect(h.adapter.workingCopies).toHaveLength(0);
    expect(h.adapter.createdChats).toHaveLength(0);
    expect(h.service.list()).toEqual([]);

    // Valid subdirectory with non-canonical segments succeeds and canonicalizes persisted member.cwd.
    const nonCanonicalSub = path.join(repoDir, "packages", ".", "api");
    const okRes = await h.service.add(coordActor, {
      name: "api",
      brief: "work in api subdir",
      cwd: nonCanonicalSub,
    });
    expect(okRes.added).toHaveLength(1);
    const apiConv = okRes.added[0]?.conversationId ?? "";
    const resolvedSub = h.service.locationOfConversation(apiConv)?.cwd;
    expect(resolvedSub).toBeDefined();
    expect(resolvedSub?.endsWith(path.join("packages", "api"))).toBe(true);
    expect(h.adapter.workingCopies[0]?.baseCwd).toBe(resolvedSub);
  });

  test("Red-team P0 #3: concurrent both-fail add leaves zero zombie swarm; retire/kill/dispose mid-add cleans up and refuses", async () => {
    // (a) Two concurrent add() calls on a fresh chat that BOTH fail leave zero zombie swarm.
    {
      const h = createHarness();
      const gateA = Promise.withResolvers<void>();
      const gateB = Promise.withResolvers<void>();
      h.adapter.createChatFailureNames.add("fail-a");
      h.adapter.createChatFailureNames.add("fail-b");
      h.adapter.createChatHook = async (input) => {
        if (input.memberName === "fail-a") {
          await gateA.promise;
        } else if (input.memberName === "fail-b") {
          await gateB.promise;
        }
      };

      const pA = h.service.add(coordActor, { name: "fail-a", brief: "a" });
      const pB = h.service.add(coordActor, { name: "fail-b", brief: "b" });
      gateA.resolve();
      const resA = await pA;
      gateB.resolve();
      const resB = await pB;

      expect(resA.added).toEqual([]);
      expect(resB.added).toEqual([]);
      expect(h.service.list()).toEqual([]);
      expect(h.service.snapshot({ conversationId: "coord-conv" })).toEqual({
        swarm: null,
      });
      expect(h.service.isSwarmConversation("coord-conv")).toBe(false);
    }

    // (b1) Retire during add() await stops created chats, cleans up working copies, and rejects with 409 swarm_inactive.
    {
      const h = createHarness();
      h.service.ensureTaskSwarm({
        taskId: "task-b1",
        title: "Race Retire",
        executionConversationId: "coord-conv",
        projectId: "proj-1",
        cwd: "/repo",
        agentId: "agent-coord",
        runtime: "claude",
      });
      const seeded = await h.service.add(coordActor, {
        name: "seed",
        brief: "seed",
      });
      h.adapter.deliveries.length = 0;
      h.adapter.stoppedChats.length = 0;
      h.adapter.cleanupCount = 0;

      const chatStarted = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      h.adapter.createChatHook = async (input) => {
        if (input.memberName === "late") {
          chatStarted.resolve();
          await gate.promise;
        }
      };
      const addPromise = h.service.add(coordActor, {
        name: "late",
        brief: "late worker",
        workspace: "share",
      });
      await chatStarted.promise;
      await h.service.retireByTask("task-b1", "Task cancelled mid-add.");
      gate.resolve();

      await expectSwarmErrorAsync(
        async () => {
          await addPromise;
        },
        "swarm_inactive",
        409,
      );
      expect(h.adapter.cleanupCount).toBe(1);
      expect(h.adapter.stoppedChats.length).toBeGreaterThanOrEqual(2);
      expect(h.adapter.deliveries).toHaveLength(0);
      const snap = requireSnapshot(
        h.service.snapshot({ swarmId: seeded.swarm }),
      );
      expect(snap.members.some((m) => m.name === "late")).toBe(false);
    }

    // (b2) kill(adder) during helper's add() await stops created chat, cleans up working copy, and refuses registration.
    {
      const h = createHarness();
      const seeded = await h.service.add(coordActor, {
        name: "parent",
        brief: "parent",
      });
      const parentConv = seeded.added[0]?.conversationId ?? "";
      const parentActor = memberActor(parentConv, "agent-parent");
      h.adapter.deliveries.length = 0;
      h.adapter.stoppedChats.length = 0;
      h.adapter.cleanupCount = 0;

      const chatStarted = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      h.adapter.createChatHook = async (input) => {
        if (input.memberName === "helper") {
          chatStarted.resolve();
          await gate.promise;
        }
      };
      const addPromise = h.service.add(parentActor, {
        name: "helper",
        brief: "help",
        workspace: "branch",
      });
      await chatStarted.promise;
      await h.service.kill(coordActor, { name: "parent" });
      gate.resolve();

      await expectSwarmErrorAsync(
        async () => {
          await addPromise;
        },
        "swarm_inactive",
        409,
      );
      expect(h.adapter.cleanupCount).toBe(1);
      expect(h.adapter.stoppedChats.length).toBeGreaterThanOrEqual(2);
      expect(h.adapter.deliveries).toHaveLength(0);
      const snap = requireSnapshot(
        h.service.snapshot({ swarmId: seeded.swarm }),
      );
      expect(snap.members.some((m) => m.name === "helper")).toBe(false);
    }

    // (b3) dispose() during add() await stops created chat, cleans up working copy, and refuses registration.
    {
      const h = createHarness();
      const chatStarted = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      h.adapter.createChatHook = async (input) => {
        if (input.memberName === "worker") {
          chatStarted.resolve();
          await gate.promise;
        }
      };
      const addPromise = h.service.add(coordActor, {
        name: "worker",
        brief: "work",
        workspace: "share",
      });
      await chatStarted.promise;
      h.service.dispose();
      gate.resolve();

      await expectSwarmErrorAsync(
        async () => {
          await addPromise;
        },
        "swarm_inactive",
        409,
      );
      expect(h.adapter.cleanupCount).toBe(1);
      expect(h.adapter.stoppedChats).toHaveLength(1);
      expect(h.adapter.deliveries).toHaveLength(0);
    }
  });

  test("Red-team P0 #4: retired swarms disappear from list() immediately and after reload", async () => {
    const h = createHarness();
    h.service.ensureTaskSwarm({
      taskId: "task-p0-4",
      title: "Archive Me",
      executionConversationId: "coord-conv",
      projectId: "proj-1",
      cwd: "/repo",
      agentId: "agent-coord",
      runtime: "claude",
    });
    const added = await h.service.add(coordActor, {
      name: "parser",
      brief: "work",
    });
    expect(h.service.list().map((s) => s.id)).toEqual([added.swarm]);

    await h.service.retireByTask("task-p0-4", "Archived");
    expect(h.service.list()).toEqual([]);

    const reloaded = new SwarmService({
      dataDir: h.dir,
      adapter: h.adapter,
      now: h.getNow,
      timer: false,
    });
    services.push(reloaded);
    reloaded.load();
    expect(reloaded.list()).toEqual([]);
  });

  test("Red-team P0 #5: plan/channel/tasks/waiter caps, channel authz, and store swarmId validation", async () => {
    // 1. sanitizePlan caps plan.tasks count (<=64), key & thread.id length (<=64), thread.tasks count (<=64) & entry length (<=64).
    const bigTasks: Record<string, string> = {};
    for (let i = 0; i < 80; i += 1) {
      bigTasks[
        `${"k".repeat(55)}_${String(i).padStart(3, "0")}_${"z".repeat(20)}`
      ] = `task ${String(i)}`;
    }
    const plan = sanitizePlan({
      tasks: bigTasks,
      threads: [
        {
          id: "i".repeat(90),
          title: "Thread",
          tasks: Array.from(
            { length: 80 },
            (_, i) => `${"t".repeat(70)}${String(i)}`,
          ),
        },
      ],
    });
    const taskKeys = Object.keys(plan.tasks ?? {});
    expect(taskKeys).toHaveLength(SWARM_LIMITS.planTasksMax);
    for (const key of taskKeys) {
      expect(len16(key)).toBeLessThanOrEqual(SWARM_LIMITS.planKeyMax);
    }
    expect(len16(plan.threads?.[0]?.id ?? "")).toBe(
      SWARM_LIMITS.planThreadIdMax,
    );
    expect(plan.threads?.[0]?.tasks).toHaveLength(
      SWARM_LIMITS.planThreadTasksMax,
    );
    for (const entry of plan.threads?.[0]?.tasks ?? []) {
      expect(len16(entry)).toBeLessThanOrEqual(SWARM_LIMITS.planKeyMax);
    }

    // 2. add() rejects input.tasks.length > membersMax upfront (even if entries are blank).
    const h = createHarness();
    await expectSwarmErrorAsync(
      async () => {
        await h.service.add(coordActor, {
          name: "flood",
          brief: "work",
          tasks: Array.from({ length: SWARM_LIMITS.membersMax + 1 }, () => ""),
        });
      },
      "too_many",
      400,
    );

    // 3. channel() caps total channels at 64 and enforces subscribe/unsubscribe/create.members/archive authz.
    const parserRes = await h.service.add(coordActor, {
      name: "parser",
      brief: "parse",
    });
    const docsRes = await h.service.add(coordActor, {
      name: "docs",
      brief: "docs",
    });
    const parserActor = memberActor(
      parserRes.added[0]?.conversationId ?? "",
      "agent-parser",
    );
    const docsActor = memberActor(
      docsRes.added[0]?.conversationId ?? "",
      "agent-docs",
    );
    const helperRes = await h.service.add(parserActor, {
      name: "helper",
      brief: "help",
    });
    const helperConv = helperRes.added[0]?.conversationId ?? "";
    expect(helperConv).not.toBe("");

    // Leaf worker cannot create channel subscribing unmanaged peers or coordinator (and channel is not created).
    expectSwarmError(
      () =>
        h.service.channel(docsActor, {
          action: "create",
          name: "hijack",
          members: ["coordinator"],
        }),
      "not_yours",
      403,
    );
    expect(
      h.service
        .channel(coordActor, { action: "list" })
        .channels.some((c) => c.name === "hijack"),
    ).toBe(false);

    // Worker can create a channel for itself + managed helper, and archive its own channel.
    h.service.channel(parserActor, {
      action: "create",
      name: "parse-ch",
      members: ["helper"],
    });
    // Sibling `docs` cannot subscribe/unsubscribe unmanaged members or archive `parse-ch`.
    expectSwarmError(
      () =>
        h.service.channel(docsActor, {
          action: "subscribe",
          name: "parse-ch",
          member: "coordinator",
        }),
      "not_yours",
      403,
    );
    expectSwarmError(
      () =>
        h.service.channel(docsActor, {
          action: "unsubscribe",
          name: "parse-ch",
          member: "parser",
        }),
      "not_yours",
      403,
    );
    expectSwarmError(
      () =>
        h.service.channel(docsActor, {
          action: "archive",
          name: "parse-ch",
        }),
      "not_yours",
      403,
    );
    // `docs` CAN subscribe/unsubscribe itself, and creator `parser` CAN archive `parse-ch`.
    h.service.channel(docsActor, { action: "subscribe", name: "parse-ch" });
    h.service.channel(docsActor, { action: "unsubscribe", name: "parse-ch" });
    h.service.channel(parserActor, { action: "archive", name: "parse-ch" });

    // Channel count cap (already have `main` + `parse-ch` = 2; add 62 more -> 64 total, 65th rejected).
    for (let i = 0; i < SWARM_LIMITS.channelsMax - 2; i += 1) {
      h.service.channel(coordActor, {
        action: "create",
        name: `ch_${String(i)}`,
      });
    }
    expectSwarmError(
      () =>
        h.service.channel(coordActor, {
          action: "create",
          name: "ch_overflow",
        }),
      "too_many_channels",
      400,
    );
    // Re-creating (unarchiving) existing channel at cap still succeeds.
    h.service.channel(coordActor, { action: "create", name: "parse-ch" });

    // 4. wait() caps concurrent waiters per member at 4 (5th throws 429 too_many_waiters).
    const controllers = Array.from(
      { length: SWARM_LIMITS.waitersPerMemberMax },
      () => new AbortController(),
    );
    const waits = controllers.map(async (ac) =>
      h.service.wait(coordActor, {
        since: 100,
        timeout: 60,
        signal: ac.signal,
      }),
    );
    await expectSwarmErrorAsync(
      async () => {
        await h.service.wait(coordActor, { since: 100, timeout: 60 });
      },
      "too_many_waiters",
      429,
    );
    // Another member still has its own quota.
    const otherAc = new AbortController();
    const otherWait = h.service.wait(parserActor, {
      since: 100,
      timeout: 60,
      signal: otherAc.signal,
    });
    // Aborting one waiter frees a slot.
    controllers[0]?.abort();
    await waits[0];
    const replacementAc = new AbortController();
    const replacementWait = h.service.wait(coordActor, {
      since: 100,
      timeout: 60,
      signal: replacementAc.signal,
    });
    for (const ac of controllers.slice(1)) {
      ac.abort();
    }
    otherAc.abort();
    replacementAc.abort();
    await Promise.all([...waits.slice(1), otherWait, replacementWait]);

    // 5. SwarmStore enforces /^sw_[0-9a-f]{10}$/ and state.id === basename(dir).
    const store = new SwarmStore(h.dir);
    expectSwarmError(() => store.swarmDir("../escape"), "bad_swarm_id", 400);
    expectSwarmError(() => store.swarmDir("sw_short"), "bad_swarm_id", 400);

    const badNameDir = path.join(h.dir, "swarms", "sw_nothexzzzz");
    mkdirSync(badNameDir, { recursive: true });
    writeFileSync(
      path.join(badNameDir, "swarm.json"),
      JSON.stringify({
        id: "sw_nothexzzzz",
        title: "Bad",
        createdAt: "2026-12-29T00:00:00.000Z",
        updatedAt: "2026-12-29T00:00:00.000Z",
        projectId: null,
        machineId: "primary",
        cwd: null,
        members: {},
        channels: [{ name: "main" }],
        monitor: { alerts: 0 },
        nextSeq: 1,
      }),
      "utf8",
    );
    const mismatchedDir = path.join(h.dir, "swarms", "sw_aaaaaaaaaa");
    mkdirSync(mismatchedDir, { recursive: true });
    writeFileSync(
      path.join(mismatchedDir, "swarm.json"),
      JSON.stringify({
        id: "sw_bbbbbbbbbb",
        title: "Mismatch",
        createdAt: "2026-12-29T00:00:00.000Z",
        updatedAt: "2026-12-29T00:00:00.000Z",
        projectId: null,
        machineId: "primary",
        cwd: null,
        members: {},
        channels: [{ name: "main" }],
        monitor: { alerts: 0 },
        nextSeq: 1,
      }),
      "utf8",
    );
    const loadedIds = store.loadAll().map((item) => item.state.id);
    expect(loadedIds).not.toContain("sw_nothexzzzz");
    expect(loadedIds).not.toContain("sw_aaaaaaaaaa");
    expect(loadedIds).not.toContain("sw_bbbbbbbbbb");
  });

  test("Red-team P1 #6: revive delivery failure restores wokeAt, persists member.intro, and recovers in 4s with full brief", async () => {
    const h = createHarness();
    const added = await h.service.add(coordActor, {
      name: "parser",
      brief: "parse the grammar",
    });
    const oldConv = added.added[0]?.conversationId ?? "";
    h.adapter.deliveries.length = 0;

    // Vanish worker past 90s grace and post mention.
    h.adapter.probes.set(oldConv, missingProbe());
    h.service.post(coordActor, { text: "@parser fix recursion" });
    h.advance(100_000);

    // Revive creates a fresh chat probing realistically with status "missing" (exists: true),
    // and first revive delivery commits then fails (simulating SQLite rollback).
    let failReviveOnce = true;
    h.adapter.deliverBehavior = (_conv, _agent, payload, commitDelivery) => {
      if (payload.data.deliveryKind === "revive" && failReviveOnce) {
        failReviveOnce = false;
        commitDelivery?.();
        return false;
      }
      commitDelivery?.();
      return true;
    };
    const origCreate = h.adapter.createMemberChat.bind(h.adapter);
    h.adapter.createMemberChat = async (input) => {
      const res = await origCreate(input);
      h.adapter.probes.set(res.conversationId, freshMissingProbe());
      return res;
    };

    await h.service.sweep();
    expect(h.adapter.deliveries).toHaveLength(1);
    expect(h.adapter.deliveries[0]?.payload.data.deliveryKind).toBe("revive");

    // Verify swarm.json persisted `member.intro` and restored `lastReadSeq` & `wokeAt` to 1.
    const savedParsed = parseJson(
      readFileSync(
        path.join(h.dir, "swarms", added.swarm, "swarm.json"),
        "utf8",
      ),
    );
    expect(isRecord(savedParsed)).toBe(true);
    const savedMembers =
      isRecord(savedParsed) && isRecord(savedParsed.members)
        ? savedParsed.members
        : undefined;
    const savedParser =
      savedMembers !== undefined && isRecord(savedMembers.parser)
        ? savedMembers.parser
        : undefined;
    expect(savedParser?.lastReadSeq).toBe(1);
    expect(savedParser?.wokeAt).toBe(1);
    expect(typeof savedParser?.intro).toBe("string");
    if (typeof savedParser?.intro === "string") {
      expect(savedParser.intro).toContain("parse the grammar");
      expect(savedParser.intro).toContain("fix recursion");
    }

    // 4s later (still well inside 90s startGraceMs!) sweep delivers deferred intro with full revive brief.
    await h.service.sweep();
    h.advance(4000);
    await h.service.sweep();
    expect(h.adapter.deliveries).toHaveLength(2);
    expect(h.adapter.deliveries[1]?.payload.data.deliveryKind).toBe("intro");
    expect(h.adapter.deliveries[1]?.payload.text).toContain(
      "parse the grammar",
    );
    expect(h.adapter.deliveries[1]?.payload.text).toContain("fix recursion");
  });

  test("Red-team P1 #7: deferred onChange after deliverMessage commit, zero pre-commit broadcast on rollback, safe onCommit save error", async () => {
    const h = createHarness();
    const added = await h.service.add(coordActor, {
      name: "parser",
      brief: "work",
    });
    const parserConv = added.added[0]?.conversationId ?? "";
    const parserActor = memberActor(parserConv, "agent-parser");
    h.adapter.deliveries.length = 0;

    const statePath = path.join(h.dir, "swarms", added.swarm, "swarm.json");
    let during = "";
    // 1. Successful wake delivery must NOT emit onChange inside commitDelivery; it fires right after deliverMessage returns true.
    h.service.post(parserActor, { text: "@coordinator ready for check" });
    await h.service.sweep();
    h.advance(4000);

    const before = readFileSync(statePath, "utf8");
    let eventsDuringCommit = 0;
    let totalEvents = 0;
    let insideCommit = false;
    const offWatch = h.service.onChange(() => {
      totalEvents += 1;
      if (insideCommit) {
        eventsDuringCommit += 1;
      }
    });
    h.adapter.deliverBehavior = (_conv, _agent, _payload, commitDelivery) => {
      insideCommit = true;
      commitDelivery?.();
      during = readFileSync(statePath, "utf8");
      insideCommit = false;
      expect(eventsDuringCommit).toBe(0);
      return true;
    };
    await h.service.sweep();
    expect(eventsDuringCommit).toBe(0);
    expect(totalEvents).toBe(1);
    expect(during).toBe(before);

    // 2. Rolled-back delivery (commitDelivery runs, then deliverMessage throws) emits ZERO onChange notifications.
    h.adapter.deliverBehavior = undefined;
    h.service.post(parserActor, { text: "@coordinator will rollback" });
    totalEvents = 0;
    h.advance(5000);
    await h.service.sweep();
    h.advance(4000);

    h.adapter.deliverBehavior = (_conv, _agent, _payload, commitDelivery) => {
      commitDelivery?.();
      throw new Error("simulated sqlite rollback");
    };
    await h.service.sweep();
    expect(totalEvents).toBe(0);
    expect(
      requireSnapshot(
        h.service.snapshot({ swarmId: added.swarm }),
      ).members.find((m) => m.name === "coordinator")?.unread,
    ).toBe(1);

    // After SQL commit a failed file save cannot roll back the delivery.
    const backup = readFileSync(statePath, "utf8");
    rmSync(statePath);
    mkdirSync(statePath); // renameSync onto a directory reliably fails with EISDIR.
    h.adapter.deliverBehavior = (_conv, _agent, _payload, commitDelivery) => {
      commitDelivery?.();
      return true;
    };
    try {
      await h.service.sweep();
      expect(totalEvents).toBe(1);
      expect(
        requireSnapshot(
          h.service.snapshot({ swarmId: added.swarm }),
        ).members.find((m) => m.name === "coordinator")?.unread,
      ).toBe(0);
    } finally {
      rmSync(statePath, { recursive: true, force: true });
      writeFileSync(statePath, backup, "utf8");
      offWatch();
    }

    // No duplicate delivery on the next sweep.
    h.adapter.deliverBehavior = undefined;
    await h.service.sweep();
    expect(
      requireSnapshot(
        h.service.snapshot({ swarmId: added.swarm }),
      ).members.find((m) => m.name === "coordinator")?.unread,
    ).toBe(0);
  });

  test("Red-team P1 #8/#10/#11 & P2 #14: model inheritance, busy-on-blocked model switch, retire cancels coordinator wait, group name cap, same-ms tie-break", async () => {
    const h = createHarness();
    h.adapter.inspections.set("coord-conv", {
      agentId: "agent-coord",
      runtime: "claude",
      model: "opus",
      machineId: "primary",
      cwd: "/repo",
      projectId: "proj-1",
      taskId: "task-1",
    });

    // P1 #8: Worker inherits adder.model ("opus") on same runtime when input.model omitted; different runtime does not inherit.
    const sameRt = await h.service.add(coordActor, {
      name: "same",
      brief: "work",
    });
    expect(sameRt.added[0]?.model).toBe("opus");
    expect(h.adapter.createdChats[0]?.requestedModel).toBe("opus");

    const diffRt = await h.service.add(coordActor, {
      name: "other",
      brief: "work",
      runtime: "codex",
    });
    expect(h.adapter.createdChats[1]?.requestedModel).toBeUndefined();
    expect(diffRt.added[0]?.runtime).toBe("codex");

    // P1 #11b: Expanded numbered-group member names > 24 chars rejected with 400 bad_name.
    await expectSwarmErrorAsync(
      async () => {
        await h.service.add(coordActor, {
          name: "a".repeat(23),
          brief: "too long",
          n: 2,
        });
      },
      "bad_name",
      400,
    );
    await expectSwarmErrorAsync(
      async () => {
        await h.service.add(coordActor, {
          name: "b".repeat(22),
          brief: "10th exceeds 24",
          n: 10,
        });
      },
      "bad_name",
      400,
    );
    const maxLenGroup = await h.service.add(coordActor, {
      name: "c".repeat(22),
      brief: "exactly 24",
      n: 2,
    });
    expect(maxLenGroup.added.map((m) => m.name)).toEqual([
      `${"c".repeat(22)}-1`,
      `${"c".repeat(22)}-2`,
    ]);

    // P1 #10c: model() rejects blocked(ask/approve) and laneBusy=true with 409 busy, allows usage_limit (remapped stopped).
    const sameConv = sameRt.added[0]?.conversationId ?? "";
    h.adapter.probes.set(sameConv, blockedProbe("approve", false));
    await expectSwarmErrorAsync(
      async () => {
        await h.service.model(coordActor, { name: "same", model: "sonnet" });
      },
      "busy",
      409,
    );
    h.adapter.probes.set(sameConv, {
      ...idleProbe(),
      laneBusy: true,
    });
    await expectSwarmErrorAsync(
      async () => {
        await h.service.model(coordActor, { name: "same", model: "sonnet" });
      },
      "busy",
      409,
    );
    h.adapter.probes.set(sameConv, blockedProbe("usage_limit", false));
    const recoveredModel = await h.service.model(coordActor, {
      name: "same",
      model: "sonnet",
    });
    expect(recoveredModel).toEqual({ ok: true, model: "sonnet" });
    h.adapter.probes.set(sameConv, idleProbe());

    // P1 #11a: retireByTask cancels coordinator's own pending wait immediately.
    const hRetire = createHarness();
    hRetire.service.ensureTaskSwarm({
      taskId: "task-p1-11a",
      title: "Cancel Wait",
      executionConversationId: "coord-conv",
      projectId: "proj-1",
      cwd: "/repo",
      agentId: "agent-coord",
      runtime: "claude",
    });
    const coordWait = hRetire.service.wait(coordActor, {
      since: 100,
      timeout: 240,
    });
    await hRetire.service.retireByTask("task-p1-11a", "Cancelled");
    const waitResult = await coordWait;
    expect(waitResult.timedOut).toBe(true);

    // P2 #14: #findLiveByConversation uses >= on createdAt so same-ms swarms pick the newest Map entry.
    const tieDir = mkdtempSync(path.join(os.tmpdir(), "setsuna-swarm-tie-"));
    tempDirs.push(tieDir);
    const sameCreatedAt = "2026-12-29T12:00:00.000Z";
    for (const id of ["sw_0000000001", "sw_0000000002", "sw_0000000003"]) {
      const sDir = path.join(tieDir, "swarms", id);
      mkdirSync(sDir, { recursive: true });
      writeFileSync(
        path.join(sDir, "swarm.json"),
        JSON.stringify({
          id,
          title: id,
          ...(id === "sw_0000000003" ? {} : { taskId: "task-tie" }),
          createdAt: sameCreatedAt,
          updatedAt: sameCreatedAt,
          projectId: "proj-1",
          machineId: "primary",
          cwd: "/repo",
          members: {
            coordinator: {
              name: "coordinator",
              role: "coordinator",
              conversationId: "coord-conv",
              agentId: "agent-coord",
              runtime: "claude",
              channels: ["main"],
              lastReadSeq: 0,
              joinedAt: sameCreatedAt,
            },
          },
          channels: [{ name: "main" }],
          monitor: { alerts: 0 },
          nextSeq: 1,
        }),
        "utf8",
      );
    }
    const tieService = new SwarmService({
      dataDir: tieDir,
      adapter: h.adapter,
      now: h.getNow,
      timer: false,
    });
    services.push(tieService);
    tieService.load();
    // A pre-task board cannot take over the same conversation.
    expect(tieService.list().some((s) => s.id === "sw_0000000003")).toBe(false);
    expect(tieService.memberByConversation("coord-conv")?.swarmId).toBe(
      "sw_0000000002",
    );
  });

  test("Task Swarm lifecycle (ADR-0014): eager ensureTaskSwarm, stallTick gating, Full Stop, onSwarmDone sync, inherit worktree cwd, trustedTaskWorkspaceRoots, and UX parity", async () => {
    const doneEvents: SwarmDoneEvent[] = [];
    const h = createHarness();
    h.service.setOnSwarmDone((ev) => {
      doneEvents.push(ev);
    });

    const taskWorktree = path.join(h.dir, "worktrees", "task-42");
    const siblingWorktree = path.join(h.dir, "worktrees", "task-99");
    const taskSubdir = path.join(taskWorktree, "packages", "api");
    mkdirSync(taskSubdir, { recursive: true });
    mkdirSync(siblingWorktree, { recursive: true });

    // 1. Eager ensureTaskSwarm creates 0-worker Swarm with taskId & coordinatorSkillInjected=false.
    const info = h.service.ensureTaskSwarm({
      taskId: "task-42",
      title: "Swarm",
      executionConversationId: "coord-conv",
      projectId: "proj-1",
      cwd: null,
      agentId: "agent-coord",
      runtime: "claude",
      model: "claude:sonnet",
    });
    expect(info.taskId).toBe("task-42");
    expect(info.counts.workers).toBe(0);
    expect(h.service.needsCoordinatorSkill("task-42")).toBe(true);
    h.service.markCoordinatorSkillInjected("task-42", true);
    expect(h.service.needsCoordinatorSkill("task-42")).toBe(false);
    expect(h.service.taskIdOfConversation("coord-conv")).toBe("task-42");

    // Failed add() on an eager 0-worker Task Swarm does NOT delete the Task Swarm.
    h.adapter.createChatFailureNames.add("broken");
    const failedAdd = await h.service.add(coordActor, {
      name: "broken",
      brief: "fails",
    });
    expect(failedAdd.added).toEqual([]);
    expect(h.service.list()).toHaveLength(1);
    expect(h.service.list()[0]?.taskId).toBe("task-42");

    // 2. syncTaskWorkspace & coordinator live cwd refresh:
    //    (a) relative explicit `cwd` resolves against the live task worktree even when
    //        `live.state.cwd` was null from eager backlog creation;
    //    (b) inherit worker persists & resolves task worktree cwd!
    h.adapter.inspections.set("coord-conv", {
      agentId: "agent-coord",
      runtime: "claude",
      model: "sonnet",
      machineId: "primary",
      cwd: taskWorktree,
      projectId: "proj-1",
      taskId: "task-42",
    });
    const relAdded = await h.service.add(coordActor, {
      name: "rel",
      brief: "check relative cwd against live worktree",
      cwd: "packages/api",
      workspace: "inherit",
    });
    expect(relAdded.errors).toEqual([]);
    const relConv = relAdded.added[0]?.conversationId ?? "";
    expect(h.service.locationOfConversation(relConv)?.cwd).toContain(
      path.join("task-42", "packages", "api"),
    );
    await h.service.kill(coordActor, { name: "rel" });

    h.service.syncTaskWorkspace("task-42", taskWorktree);
    const added = await h.service.add(coordActor, {
      name: "api",
      brief: "build api",
      workspace: "inherit",
    });
    const apiConv = added.added[0]?.conversationId ?? "";
    expect(h.service.locationOfConversation(apiConv)?.cwd).toBe(taskWorktree);
    expect(h.service.taskIdOfConversation(apiConv)).toBe("task-42");
    expect(h.service.isSwarmWorkerConversation(apiConv)).toBe(true);
    expect(h.service.isSwarmWorkerConversation("coord-conv")).toBe(false);

    // 3. trustedTaskWorkspaceRoots containment: own task worktree allowed, sibling & dataDir refused.
    expect(
      validateLocalCwd({
        rawCwd: taskSubdir,
        dataDir: h.dir,
        allowedRoots: [],
        trustedTaskWorkspaceRoots: [taskWorktree],
        anchorCwd: taskWorktree,
      }),
    ).toContain(path.join("task-42", "packages", "api"));
    expectSwarmError(
      () =>
        validateLocalCwd({
          rawCwd: siblingWorktree,
          dataDir: h.dir,
          allowedRoots: [],
          trustedTaskWorkspaceRoots: [taskWorktree],
          anchorCwd: taskWorktree,
        }),
      "bad_cwd",
      403,
    );

    // 4. Gap 4b: plan() auto-promotes default "Swarm" title from goal.title (does not overwrite custom title).
    h.service.plan(coordActor, {
      goal: { title: "Ship Billing API", line: "Stripe v2" },
      tasks: { api: "Implement webhook route" },
    });
    const afterPlan = requireSnapshot(h.service.snapshot({ swarmId: info.id }));
    expect(afterPlan.swarm.title).toBe("Ship Billing API");
    expect(afterPlan.swarm.taskId).toBe("task-42");
    h.service.plan(coordActor, {
      goal: { title: "Should Not Overwrite" },
      tasks: { api: "Implement webhook route" },
    });
    expect(
      requireSnapshot(h.service.snapshot({ swarmId: info.id })).swarm.title,
    ).toBe("Ship Billing API");

    // 5. Gap 1 & 4c: share worker exposes branch on Snapshot & enriched status()/read() formatting.
    const webRes = await h.service.add(coordActor, {
      name: "web",
      brief: "build ui",
      workspace: "share",
    });
    const webConv = webRes.added[0]?.conversationId ?? "";
    const webSnap = requireSnapshot(h.service.snapshot({ swarmId: info.id }));
    const webMember = webSnap.members.find((m) => m.name === "web");
    const expectedWebBranch = `swarm/web-${info.id.slice(3, 9)}`;
    expect(webMember?.branch).toBe(expectedWebBranch);
    const statusText = h.service.status(coordActor).text;
    expect(statusText).toContain("posts (last #");
    expect(statusText).toContain("Channels: #main");
    expect(statusText).toContain("@coordinator (you)");
    expect(statusText).toContain("helper of @coordinator");
    expect(statusText).toContain(`branch=${expectedWebBranch}`);
    expect(statusText).toContain(`workdir=/tmp/work/${info.id}/web`);
    expect(statusText).toContain("task: Implement webhook route");

    // 6. syncMemberModel strips runtime prefix and updates snapshot.
    h.service.syncMemberModel(apiConv, "claude:opus");
    expect(
      requireSnapshot(h.service.snapshot({ swarmId: info.id })).members.find(
        (m) => m.name === "api",
      )?.model,
    ).toBe("opus");

    // 7. stallTick gating: missing/deleted task (undefined status) & non-in_progress status
    //    both suppress stall alerts (fail closed); only in_progress fires.
    h.adapter.taskStatuses.delete("task-42");
    await h.service.sweep();
    h.advance(SWARM_TIMINGS.stallSilenceMs + 10_000);
    await h.service.sweep();
    expect(
      requireSnapshot(h.service.snapshot({ swarmId: info.id })).swarm.stalls,
    ).toBe(0);

    h.adapter.taskStatuses.set("task-42", "backlog");
    await h.service.sweep();
    h.advance(SWARM_TIMINGS.stallSilenceMs + 10_000);
    await h.service.sweep();
    expect(
      requireSnapshot(h.service.snapshot({ swarmId: info.id })).swarm.stalls,
    ).toBe(0);

    h.adapter.taskStatuses.set("task-42", "in_progress");
    await h.service.sweep();
    h.advance(SWARM_TIMINGS.stallSilenceMs + 10_000);
    await h.service.sweep();
    expect(
      requireSnapshot(h.service.snapshot({ swarmId: info.id })).swarm.stalls,
    ).toBe(1);

    // 7b. stripRuntimeModelPrefix shared helper.
    expect(stripRuntimeModelPrefix("claude", "claude:opus")).toBe("opus");
    expect(stripRuntimeModelPrefix("codex", "  gpt-5  ")).toBe("gpt-5");
    expect(stripRuntimeModelPrefix("claude", "   ")).toBeNull();
    expect(stripRuntimeModelPrefix("claude", null)).toBeNull();

    // 8. Full Stop (stopAllByTask): cancels waits + stops active workers WITHOUT killing them.
    h.adapter.probes.set(apiConv, workingProbe());
    h.adapter.probes.set(webConv, idleProbe());
    expect(h.service.hasActiveWorkers("task-42")).toBe(true);
    const waitPending = h.service.wait(coordActor, {
      since: 99,
      timeout: 240,
    });
    const stoppedNames = await h.service.stopAllByTask("task-42");
    expect(stoppedNames).toEqual(["api"]);
    const waitPendingResult = await waitPending;
    expect(waitPendingResult.timedOut).toBe(true);
    h.adapter.probes.set(apiConv, idleProbe());
    expect(h.service.hasActiveWorkers("task-42")).toBe(false);
    // Active workers stay unkilled and swarm stays open.
    expect(
      requireSnapshot(h.service.snapshot({ swarmId: info.id })).members.filter(
        (m) => (m.name === "api" || m.name === "web") && m.state === "killed",
      ),
    ).toHaveLength(0);

    // 9. markDoneByTask does NOT fire onSwarmDone; reopenByTask clears done; Coordinator [done] fires onSwarmDone.
    expect(
      h.service.markDoneByTask("task-42", "Finished via finish_task"),
    ).toBe(true);
    expect(h.service.markDoneByTask("task-42", "Idempotent")).toBe(false);
    expect(doneEvents).toEqual([]);
    expect(h.service.reopenByTask("task-42")).toBe(true);
    expect(h.service.reopenByTask("task-42")).toBe(false);

    h.service.post(coordActor, { text: "[done] All checks green" });
    await vi.waitFor(() => {
      expect(doneEvents).toEqual([
        {
          taskId: "task-42",
          swarmId: info.id,
          summary: "All checks green",
          source: "coordinator",
        },
      ]);
    });

    // 10. Panel end() re-opens -> ends -> invokes onSwarmDone with source "panel".
    expect(h.service.reopenByTask("task-42")).toBe(true);
    doneEvents.length = 0;
    await h.service.end(youActor, {
      swarmId: info.id,
      summary: "Ended by user",
    });
    expect(doneEvents).toEqual([
      {
        taskId: "task-42",
        swarmId: info.id,
        summary: "Ended by user",
        source: "panel",
      },
    ]);

    // 11. Reload persists taskId and coordinatorSkillInjected.
    const reloaded = new SwarmService({
      dataDir: h.dir,
      adapter: h.adapter,
      now: h.getNow,
      timer: false,
    });
    services.push(reloaded);
    reloaded.load();
    expect(reloaded.needsCoordinatorSkill("task-42")).toBe(false);
    reloaded.markCoordinatorSkillInjected("task-42", false);
    expect(reloaded.needsCoordinatorSkill("task-42")).toBe(true);
  });

  test("Red-team P1 #5: usage_limit/disconnected workers do not keep hasActiveWorkers true or over-report stoppedWorkers", async () => {
    const h = createHarness();
    h.service.ensureTaskSwarm({
      taskId: "task-p1-5",
      title: "Stopped Probes",
      executionConversationId: "coord-conv",
      projectId: "proj-1",
      cwd: "/repo",
      agentId: "agent-coord",
      runtime: "claude",
    });
    const w1 = await h.service.add(coordActor, { name: "quota", brief: "a" });
    const w2 = await h.service.add(coordActor, { name: "offline", brief: "b" });
    const w3 = await h.service.add(coordActor, { name: "asker", brief: "c" });
    const quotaConv = w1.added[0]?.conversationId ?? "";
    const offlineConv = w2.added[0]?.conversationId ?? "";
    const askerConv = w3.added[0]?.conversationId ?? "";

    // Quota & disconnected workers with laneBusy=false are stopped -> NOT active.
    h.adapter.probes.set(quotaConv, blockedProbe("usage_limit", false));
    h.adapter.probes.set(offlineConv, blockedProbe("disconnected", false));
    h.adapter.probes.set(askerConv, idleProbe());
    expect(h.service.hasActiveWorkers("task-p1-5")).toBe(false);
    expect(await h.service.stopAllByTask("task-p1-5")).toEqual([]);
    expect(await h.service.stopWorkersByTask("task-p1-5")).toBe(0);

    // Genuine waiting-on-user blocked (ask/approve) or laneBusy=true IS active.
    h.adapter.probes.set(askerConv, blockedProbe("ask", true));
    expect(h.service.hasActiveWorkers("task-p1-5")).toBe(true);
    expect(await h.service.stopAllByTask("task-p1-5")).toEqual(["asker"]);
    expect(await h.service.stopWorkersByTask("task-p1-5")).toBe(1);
  });

  test("Red-team P1 #6: Coordinator [done] stops active workers BEFORE invoking onSwarmDone without stopping Coordinator or killing workers", async () => {
    const h = createHarness();
    const events: string[] = [];
    const doneEvents: SwarmDoneEvent[] = [];
    h.service.setOnSwarmDone((ev) => {
      events.push("onSwarmDone");
      doneEvents.push(ev);
    });
    const info = h.service.ensureTaskSwarm({
      taskId: "task-p1-6",
      title: "Done Ordering",
      executionConversationId: "coord-conv",
      projectId: "proj-1",
      cwd: "/repo",
      agentId: "agent-coord",
      runtime: "claude",
    });
    const added = await h.service.add(coordActor, {
      name: "editor",
      brief: "edit shared worktree",
      workspace: "inherit",
    });
    const editorConv = added.added[0]?.conversationId ?? "";
    h.adapter.probes.set(editorConv, workingProbe());
    h.adapter.stoppedChats.length = 0;

    const stopGate = Promise.withResolvers<void>();
    h.adapter.stopChatHook = async (convId) => {
      events.push(`stop:start:${convId}`);
      await stopGate.promise;
      events.push(`stop:end:${convId}`);
    };

    const coordWait = h.service.wait(coordActor, { since: 100, timeout: 60 });
    h.service.post(coordActor, { text: "[done] Ready for Bug Review" });

    // Waiter cancelled immediately, worker stop started, onSwarmDone MUST wait for worker stop!
    const coordWaitResult = await coordWait;
    expect(coordWaitResult.timedOut).toBe(true);
    await vi.waitFor(() => {
      expect(events).toEqual([`stop:start:${editorConv}`]);
    });
    expect(doneEvents).toEqual([]);

    stopGate.resolve();
    await vi.waitFor(() => {
      expect(doneEvents).toHaveLength(1);
    });
    expect(events).toEqual([
      `stop:start:${editorConv}`,
      `stop:end:${editorConv}`,
      "onSwarmDone",
    ]);
    // Coordinator chat was NOT stopped and worker was NOT killed.
    expect(h.adapter.stoppedChats).toEqual([editorConv]);
    const snap = requireSnapshot(h.service.snapshot({ swarmId: info.id }));
    expect(snap.members.find((m) => m.name === "editor")?.state).not.toBe(
      "killed",
    );
  });

  test("Red-team P1 #8: syncMemberModel(id, null) restores base model from inspectConversation instead of deleting member.model", async () => {
    const h = createHarness();
    const info = h.service.ensureTaskSwarm({
      taskId: "task-p1-8",
      title: "Model Sync",
      executionConversationId: "coord-conv",
      projectId: "proj-1",
      cwd: "/repo",
      agentId: "agent-coord",
      runtime: "claude",
      model: "claude:opus",
    });
    expect(
      requireSnapshot(h.service.snapshot({ swarmId: info.id })).members.find(
        (m) => m.name === "coordinator",
      )?.model,
    ).toBe("opus");

    // Clearing override (null / empty) restores base model ("sonnet") via inspectConversation.
    h.adapter.inspections.set("coord-conv", {
      agentId: "agent-coord",
      runtime: "claude",
      model: "sonnet",
      machineId: "primary",
      cwd: "/repo",
      projectId: "proj-1",
      taskId: "task-p1-8",
    });
    h.service.syncMemberModel("coord-conv", null);
    expect(
      requireSnapshot(h.service.snapshot({ swarmId: info.id })).members.find(
        (m) => m.name === "coordinator",
      )?.model,
    ).toBe("sonnet");

    h.service.syncMemberModel("coord-conv", "claude:haiku");
    expect(
      requireSnapshot(h.service.snapshot({ swarmId: info.id })).members.find(
        (m) => m.name === "coordinator",
      )?.model,
    ).toBe("haiku");

    h.service.syncMemberModel("coord-conv", "   ");
    expect(
      requireSnapshot(h.service.snapshot({ swarmId: info.id })).members.find(
        (m) => m.name === "coordinator",
      )?.model,
    ).toBe("sonnet");

    // When agent truly has no base model (null), clearing override sets model to null.
    h.adapter.inspections.set("coord-conv", {
      agentId: "agent-coord",
      runtime: "claude",
      model: null,
      machineId: "primary",
      cwd: "/repo",
      projectId: "proj-1",
      taskId: "task-p1-8",
    });
    h.service.syncMemberModel("coord-conv", null);
    expect(
      requireSnapshot(h.service.snapshot({ swarmId: info.id })).members.find(
        (m) => m.name === "coordinator",
      )?.model,
    ).toBeNull();
  });

  test("Red-team P2 #9: lazy rebuild links inspection.taskId and rejects missing taskId with 400 swarm_task_required", async () => {
    // Missing taskId -> refuses with 400 swarm_task_required and leaves zero swarm.
    const hNoTask = createHarness();
    hNoTask.adapter.inspections.set("coord-conv", {
      agentId: "agent-coord",
      runtime: "claude",
      model: "sonnet",
      machineId: "primary",
      cwd: "/repo",
      projectId: "proj-1",
    });
    await expectSwarmErrorAsync(
      async () => {
        await hNoTask.service.add(coordActor, {
          name: "worker",
          brief: "should fail without task",
        });
      },
      "swarm_task_required",
      400,
    );
    expect(hNoTask.service.list()).toEqual([]);

    // Present taskId (e.g. missing swarm.json recovery) -> rebuilds linked to taskId & persists it.
    const hTask = createHarness();
    hTask.adapter.inspections.set("coord-conv", {
      agentId: "agent-coord",
      runtime: "claude",
      model: "sonnet",
      machineId: "primary",
      cwd: "/repo",
      projectId: "proj-1",
      taskId: "task-recovered",
    });
    hTask.adapter.taskStatuses.set("task-recovered", "in_progress");
    const rebuilt = await hTask.service.add(coordActor, {
      name: "worker",
      brief: "recover missing swarm.json",
    });
    expect(rebuilt.added).toHaveLength(1);
    const snap = requireSnapshot(
      hTask.service.snapshot({ swarmId: rebuilt.swarm }),
    );
    expect(snap.swarm.taskId).toBe("task-recovered");
    expect(hTask.service.taskIdOfConversation("coord-conv")).toBe(
      "task-recovered",
    );
  });

  test("Red-team P2 #10: stopEpoch aborts in-flight add() and Full Stop prevents late worker posts/nudges from re-waking Coordinator", async () => {
    // (a) Full Stop during createMemberChat aborts add(), rolls back chat & working copy, leaves zero new member.
    {
      const h = createHarness();
      const info = h.service.ensureTaskSwarm({
        taskId: "task-p2-10a",
        title: "Stop During Add",
        executionConversationId: "coord-conv",
        projectId: "proj-1",
        cwd: "/repo",
        agentId: "agent-coord",
        runtime: "claude",
      });
      const chatStarted = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      h.adapter.createChatHook = async () => {
        chatStarted.resolve();
        await gate.promise;
      };

      const addPromise = h.service.add(coordActor, {
        name: "spawning",
        brief: "work",
        workspace: "share",
      });
      await chatStarted.promise;
      await h.service.stopAllByTask("task-p2-10a");
      gate.resolve();

      await expectSwarmErrorAsync(
        async () => {
          await addPromise;
        },
        "swarm_inactive",
        409,
      );
      expect(h.adapter.cleanupCount).toBe(1);
      expect(h.adapter.stoppedChats).toHaveLength(1);
      expect(
        requireSnapshot(h.service.snapshot({ swarmId: info.id })).members.some(
          (m) => m.name === "spawning",
        ),
      ).toBe(false);
    }

    // (b) stopWorkersByTask during prepareWorkingCopy prevents createMemberChat from even running.
    {
      const h = createHarness();
      h.service.ensureTaskSwarm({
        taskId: "task-p2-10b",
        title: "Stop During Worktree",
        executionConversationId: "coord-conv",
        projectId: "proj-1",
        cwd: "/repo",
        agentId: "agent-coord",
        runtime: "claude",
      });
      const gate = Promise.withResolvers<void>();
      h.adapter.prepareWorkingCopyHook = async () => {
        await gate.promise;
      };

      const addPromise = h.service.add(coordActor, {
        name: "early",
        brief: "work",
        workspace: "branch",
      });
      await h.service.stopWorkersByTask("task-p2-10b");
      gate.resolve();

      await expectSwarmErrorAsync(
        async () => {
          await addPromise;
        },
        "swarm_inactive",
        409,
      );
      expect(h.adapter.createdChats).toHaveLength(0);
      expect(h.adapter.cleanupCount).toBe(1);
    }

    // (c) Late worker post during stopAllByTask + previously-working worker do NOT wake Coordinator or nudge worker on subsequent sweep.
    {
      const h = createHarness();
      h.service.ensureTaskSwarm({
        taskId: "task-p2-10c",
        title: "No Post-Stop Wake",
        executionConversationId: "coord-conv",
        projectId: "proj-1",
        cwd: "/repo",
        agentId: "agent-coord",
        runtime: "claude",
      });
      const added = await h.service.add(coordActor, {
        name: "runner",
        brief: "work",
      });
      const runnerConv = added.added[0]?.conversationId ?? "";
      const runnerActor = memberActor(runnerConv, "agent-runner");
      h.adapter.deliveries.length = 0;

      h.adapter.taskStatuses.set("task-p2-10c", "in_progress");
      // Mark runner as working so live.working has "runner".
      h.adapter.probes.set(runnerConv, workingProbe());
      await h.service.sweep();

      const stopping = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      h.adapter.stopChatHook = async (convId) => {
        if (convId === runnerConv) {
          stopping.resolve();
          await release.promise;
        }
      };
      const stop = h.service.stopAllByTask("task-p2-10c");
      await stopping.promise;
      expect(() =>
        h.service.post(runnerActor, {
          text: "@coordinator late post mid-stop",
        }),
      ).toThrow(/inactive/u);
      release.resolve();
      await stop;
      h.adapter.stopChatHook = undefined;
      h.adapter.probes.set(runnerConv, idleProbe());

      h.service.load();
      // A full stop survives restart and the stall timeout.
      await h.service.sweep();
      h.advance(SWARM_TIMINGS.stallSilenceMs + 1000);
      await h.service.sweep();
      expect(h.adapter.deliveries).toHaveLength(0);
    }
  });

  test("Red-team P2 #11: suppressStall resets monitor.alerts to 0 when task is parked or all workers are killed", async () => {
    const h = createHarness();
    const info = h.service.ensureTaskSwarm({
      taskId: "task-p2-11",
      title: "Stall Reset",
      executionConversationId: "coord-conv",
      projectId: "proj-1",
      cwd: "/repo",
      agentId: "agent-coord",
      runtime: "claude",
    });
    h.adapter.taskStatuses.set("task-p2-11", "in_progress");
    await h.service.add(coordActor, { name: "w1", brief: "work" });

    // Trigger stallMax consecutive stall alerts while in_progress.
    for (let i = 0; i < 12; i += 1) {
      await h.service.sweep();
      h.advance(SWARM_TIMINGS.stallRepeatMs + 1000);
      await h.service.sweep();
    }
    expect(
      requireSnapshot(h.service.snapshot({ swarmId: info.id })).swarm.stalls,
    ).toBe(SWARM_TIMINGS.stallMax);

    // Parking the task resets alerts to 0 (no ghost stall badge, not stuck at stallMax).
    h.adapter.taskStatuses.set("task-p2-11", "later");
    await h.service.sweep();
    expect(
      requireSnapshot(h.service.snapshot({ swarmId: info.id })).swarm.stalls,
    ).toBe(0);

    // Returning to in_progress can emit a fresh stall alert after repeatMs + silenceMs.
    h.adapter.taskStatuses.set("task-p2-11", "in_progress");
    h.advance(SWARM_TIMINGS.stallRepeatMs + 1000);
    await h.service.sweep();
    h.advance(SWARM_TIMINGS.stallSilenceMs + 1000);
    await h.service.sweep();
    expect(
      requireSnapshot(h.service.snapshot({ swarmId: info.id })).swarm.stalls,
    ).toBe(1);

    // Killing the last worker also resets alerts to 0.
    await h.service.kill(coordActor, { name: "w1" });
    await h.service.sweep();
    expect(
      requireSnapshot(h.service.snapshot({ swarmId: info.id })).swarm.stalls,
    ).toBe(0);
  });

  test("Red-team P2 #13: direct @worker post on a finished Task Swarm clears done and fires adapter.onSwarmReopened", async () => {
    const h = createHarness();
    const info = h.service.ensureTaskSwarm({
      taskId: "task-p2-13",
      title: "Direct Reopen",
      executionConversationId: "coord-conv",
      projectId: "proj-1",
      cwd: "/repo",
      agentId: "agent-coord",
      runtime: "claude",
    });
    await h.service.add(coordActor, { name: "api", brief: "build" });

    // Finish the swarm -> task enters in_review.
    expect(h.service.markDoneByTask("task-p2-13", "Ready for review")).toBe(
      true,
    );
    expect(
      requireSnapshot(h.service.snapshot({ swarmId: info.id })).swarm.done,
    ).not.toBeNull();
    expect(h.adapter.reopenedTasks).toEqual([]);

    // User directly posts @api on the finished Swarm -> clears done AND fires onSwarmReopened("task-p2-13").
    h.service.post(youActor, {
      swarmId: info.id,
      text: "@api please fix edge case",
    });
    expect(
      requireSnapshot(h.service.snapshot({ swarmId: info.id })).swarm.done,
    ).toBeNull();
    expect(h.adapter.reopenedTasks).toEqual(["task-p2-13"]);

    // Subsequent reopenByTask is a no-op and does NOT re-invoke onSwarmReopened.
    expect(h.service.reopenByTask("task-p2-13")).toBe(false);
    expect(h.adapter.reopenedTasks).toEqual(["task-p2-13"]);
  });

  test("task-policy shared helpers: isActiveSwarmTask and resolveTaskExecutionCwd", () => {
    expect(
      isActiveSwarmTask({
        executionMode: "swarm",
        status: "in_progress",
        archivedAt: null,
      }),
    ).toBe(true);
    expect(
      isActiveSwarmTask({
        executionMode: "swarm",
        status: "backlog",
      }),
    ).toBe(true);
    expect(
      isActiveSwarmTask({
        executionMode: "single",
        status: "in_progress",
        archivedAt: null,
      }),
    ).toBe(false);
    expect(
      isActiveSwarmTask({
        executionMode: "swarm",
        status: "done",
        archivedAt: null,
      }),
    ).toBe(false);
    expect(
      isActiveSwarmTask({
        executionMode: "swarm",
        status: "cancelled",
        archivedAt: null,
      }),
    ).toBe(false);
    expect(
      isActiveSwarmTask({
        executionMode: "swarm",
        status: "in_progress",
        archivedAt: 1234,
      }),
    ).toBe(false);

    expect(
      resolveTaskExecutionCwd(
        {
          id: "t-layer",
          layerMachineId: "primary",
          workspaces: [{ path: "/repo/wt" }],
        },
        "primary",
        "/data/yuki",
      ),
    ).toBe(path.join("/data/yuki", "layerfs-tasks", "t-layer"));
    expect(
      resolveTaskExecutionCwd(
        {
          id: "t-wt",
          workspaces: [{ path: null }, { path: "/repo/wt-2" }],
        },
        "primary",
        "/data/yuki",
      ),
    ).toBe("/repo/wt-2");
    expect(
      resolveTaskExecutionCwd(
        {
          id: "t-empty",
          workspaces: [{ path: null }, { path: "   " }],
        },
        "primary",
        "/data/yuki",
      ),
    ).toBeNull();
  });
});
