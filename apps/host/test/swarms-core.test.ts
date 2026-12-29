import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  systemNoticeOf,
  type SwarmGetResult,
  type SwarmMemberState,
  type SwarmSnapshotView,
} from "@yuki/client-contracts";
import {
  clampWaitSeconds,
  computeEdges,
  doneSummary,
  isDonePost,
  isSwarmDone,
  parseMentions,
  parseRefs,
  postLine,
  resolveRecipients,
  sanitizePlan,
  stallTick,
  SWARM_LIMITS,
  SWARM_TIMINGS,
  validateChannelName,
  validateMemberName,
  validateModelName,
} from "../src/swarms/core";
import {
  activeSwarmNote,
  SWARM_COORDINATOR_SKILL,
  SWARM_TOOLS_INSTRUCTIONS,
  workerIdentityHeader,
} from "../src/swarms/prompts";
import { SwarmService } from "../src/swarms/service";
import {
  SwarmError,
  type SwarmActor,
  type SwarmConversationInspection,
  type SwarmDeliveryPayload,
  type SwarmMemberProbe,
  type SwarmMonitorState,
  type SwarmRuntimeAdapter,
  type SwarmStartChatInput,
  type SwarmStartChatResult,
  type SwarmStateRecord,
  type SwarmWorkingCopyInput,
  type SwarmWorkingCopyResult,
} from "../src/swarms/types";
import {
  clipLine,
  len16,
  slice16,
  trimJS,
  truncate16,
} from "../src/swarms/utf16";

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
    });
    this.probes.set("coord-conv", idleProbe());
  }

  canSwarm(conversationId: string): boolean {
    return this.eligible.has(conversationId);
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
    expect(h.service.workers().get(parserConvId)).toBe("coord-conv");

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
    expect(activeSwarmNote(res.swarm, snap.swarm.title)).toBe(
      `[Active swarm: "Parser Rewrite" (id: ${res.swarm}); use swarm_status / swarm_read to inspect current state]`,
    );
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
    h.service.post(parserActor, { text: "@coordinator one tiny note" });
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
    expect(h.service.workers().size).toBe(0);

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
    const ended = h.service.end(youActor, { swarmId: added.swarm });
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

  test("TestRetire: only coordinator archive retires swarm, kills workers, prevents revival", async () => {
    const h = createHarness();
    const added = await h.service.add(coordActor, {
      name: "parser",
      brief: "work",
    });
    const parserConv = added.added[0]?.conversationId ?? "";

    // Empty, worker, and unknown conversation IDs do nothing.
    expect(await h.service.retireByCoordinatorConversation("")).toEqual([]);
    expect(await h.service.retireByCoordinatorConversation(parserConv)).toEqual(
      [],
    );
    expect(await h.service.retireByCoordinatorConversation("unknown")).toEqual(
      [],
    );

    // Coordinator archive retires swarm and archives live workers.
    const archived =
      await h.service.retireByCoordinatorConversation("coord-conv");
    expect(archived).toEqual([parserConv]);
    expect(h.adapter.archivedChats).toEqual([parserConv]);

    // Repeat retire returns empty.
    expect(
      await h.service.retireByCoordinatorConversation("coord-conv"),
    ).toEqual([]);

    // Future post by `you` naming @coordinator NEVER reopens a retired swarm,
    // and future post + 120s + sweep NEVER revives the killed worker.
    h.adapter.createdChats.length = 0;
    h.service.post(youActor, {
      swarmId: added.swarm,
      text: "@coordinator @parser wake up",
    });
    const afterRetiredPost = requireSnapshot(
      h.service.snapshot({ swarmId: added.swarm }),
    );
    expect(afterRetiredPost.swarm.done).not.toBeNull();
    h.advance(130_000);
    await h.service.sweep();
    expect(h.adapter.createdChats).toHaveLength(0);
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

    // Model switch succeeds when idle, refuses when working, refuses codex.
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
    await expectSwarmErrorAsync(
      async () => {
        await h.service.model(coordActor, { name: "codexer", model: "gpt-5" });
      },
      "unsupported",
      400,
    );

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

    // read() without `since` returns last 40 visible posts.
    const defaultRead = h.service.read(parserActor);
    expect(defaultRead.last).toBe(610);
    expect(defaultRead.text.split("\n\n")).toHaveLength(
      SWARM_LIMITS.readDefaultWindow,
    );

    // read({ mentions: true }) with 0 matching posts still advances lastReadSeq to head.
    h.service.post(coordActor, { text: "unaddressed #611" });
    const emptyMentions = h.service.read(parserActor, {
      since: 610,
      mentions: true,
    });
    expect(emptyMentions).toEqual({ text: "", last: 611 });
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

    // Deferred intro delivers once member settles for 4s.
    await h.service.sweep();
    h.advance(4000);
    await h.service.sweep();
    expect(h.adapter.deliveries).toHaveLength(2);
    expect(h.adapter.deliveries[1]?.conversationId).toBe(parserConv);
    expect(h.adapter.deliveries[1]?.payload.data.deliveryKind).toBe("intro");
    expect(h.adapter.deliveries[1]?.payload.text).toContain(
      "deferred intro brief",
    );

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
    h.service.end(youActor, { swarmId: added.swarm });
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

    // Done past 60m cutoff is skipped by sweep().
    h.service.end(youActor, { swarmId: added.swarm });
    h.advance(SWARM_TIMINGS.doneCutoffMs + 1000);
    h.service.post(parserActor, { text: "@coordinator late note" });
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
    h.service.end(youActor, { swarmId: goodRes.swarm, summary: "All done" });
    offEndWatch();
    expect(seenDoneStates).toEqual([true]);
  });
});
