import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import type { HostTool, HostToolResult } from "@botiverse/oar/mcp";
import type { ServerFrame } from "@yuki/client-wire-proto";
import { createWire } from "@yuki/host-core/pipe/wire-service";
import { isRecord, parseJson } from "@yuki/json";
import { PathRules } from "@yuki/places";
import { afterEach, describe, expect, test } from "vitest";
import {
  registerSwarmWire,
  SetsunaSwarmAdapter,
  SWARM_LIMITS,
  SwarmError,
  SwarmService,
  swarmTools,
  type SetsunaSwarmAdapterDeps,
  type SwarmAdapterMachine,
  type SwarmAdapterPlaceOp,
  type SwarmAdapterTaskRecord,
  type SwarmConversationInspection,
  type SwarmDeliveryPayload,
  type SwarmMemberProbe,
  type SwarmRuntimeAdapter,
  type SwarmStartChatInput,
  type SwarmStartChatResult,
  type SwarmWorkingCopyInput,
  type SwarmWorkingCopyResult,
} from "../src/swarms";

class ToolTestAdapter implements SwarmRuntimeAdapter {
  readonly eligible = new Set<string>(["coord-conv"]);
  readonly inspections = new Map<string, SwarmConversationInspection>();
  readonly probes = new Map<string, SwarmMemberProbe>();
  readonly deliveries: {
    conversationId: string;
    payload: SwarmDeliveryPayload;
  }[] = [];
  readonly stopped: string[] = [];
  readonly switched: {
    conversationId: string;
    agentId: string;
    model: string;
  }[] = [];
  nextChat = 1;
  stopChatHook: ((conversationId: string) => Promise<void>) | undefined =
    undefined;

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

  probeMember(conversationId: string): SwarmMemberProbe {
    return this.probes.get(conversationId) ?? idleProbe();
  }

  async createMemberChat(
    input: SwarmStartChatInput,
  ): Promise<SwarmStartChatResult> {
    const id = `conv-${String(this.nextChat)}`;
    this.nextChat += 1;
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
    _agentId: string,
    payload: SwarmDeliveryPayload,
    commitDelivery?: () => void,
  ): boolean {
    this.deliveries.push({ conversationId, payload });
    commitDelivery?.();
    return true;
  }

  async stopMemberChat(conversationId: string): Promise<void> {
    if (this.stopChatHook !== undefined) {
      await this.stopChatHook(conversationId);
    }
    this.stopped.push(conversationId);
  }

  archiveMemberChat(): boolean {
    return true;
  }

  async switchMemberModel(
    conversationId: string,
    agentId: string,
    model: string,
  ): Promise<{ readonly model: string }> {
    this.switched.push({ conversationId, agentId, model });
    return { model };
  }

  async prepareWorkingCopy(
    input: SwarmWorkingCopyInput,
  ): Promise<SwarmWorkingCopyResult> {
    return { cwd: input.baseCwd };
  }
}

function idleProbe(): SwarmMemberProbe {
  return {
    exists: true,
    archived: false,
    machineOnline: true,
    agentExists: true,
    laneBusy: false,
    hasActiveSession: true,
    hasCompletedTurn: true,
    status: "idle",
  };
}

function findTool(tools: readonly HostTool[], name: string): HostTool {
  const found = tools.find((tool) => tool.name === name);
  if (found === undefined) {
    throw new Error(`missing tool ${name}`);
  }
  return found;
}

function textOfResult(result: HostToolResult): {
  readonly text: string;
  readonly isError: boolean;
} {
  if (typeof result === "string") {
    return { text: result, isError: false };
  }
  const first = result.content[0];
  const text = first !== undefined && first.type === "text" ? first.text : "";
  return { text, isError: result.isError === true };
}

async function callTool(
  tools: readonly HostTool[],
  name: string,
  input: Readonly<Record<string, unknown>>,
  signal?: AbortSignal,
): Promise<{ readonly text: string; readonly isError: boolean }> {
  const tool = findTool(tools, name);
  const controller = new AbortController();
  const res = await tool.handler(input, {
    signal: signal ?? controller.signal,
  });
  return textOfResult(res);
}

function parseJsonObject(text: string): Record<string, unknown> {
  const parsed = parseJson(text);
  if (!isRecord(parsed)) {
    throw new Error(`expected JSON object, got: ${text}`);
  }
  return parsed;
}

const tempDirs: string[] = [];
const disposers: (() => void)[] = [];

function createTestService() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "setsuna-swarm-tools-"));
  tempDirs.push(dir);
  const adapter = new ToolTestAdapter();
  let now = Date.UTC(2026, 11, 29, 0, 0, 0);
  const service = new SwarmService({
    dataDir: dir,
    adapter,
    now: () => now,
    timer: false,
  });
  disposers.push(() => {
    service.dispose();
  });
  return {
    dir,
    adapter,
    service,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

afterEach(() => {
  for (const dispose of disposers.splice(0)) {
    dispose();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("swarmTools (yuki MCP server)", () => {
  test("exposes all 10 closed-schema tools without spoofable identity parameters", () => {
    const { service } = createTestService();
    const tools = swarmTools(service, {
      conversationId: "coord-conv",
      agentId: "agent-coord",
    });
    expect(tools.map((tool) => tool.name)).toEqual([
      "swarm_add",
      "swarm_post",
      "swarm_read",
      "swarm_wait",
      "swarm_status",
      "swarm_title",
      "swarm_plan",
      "swarm_channel",
      "swarm_kill",
      "swarm_model",
    ]);

    const forbidden = ["conversationId", "pane", "as", "sender"];
    for (const tool of tools) {
      expect(tool.inputSchema.additionalProperties).toBe(false);
      const props = tool.inputSchema.properties;
      if (isRecord(props)) {
        for (const key of forbidden) {
          expect(Object.hasOwn(props, key)).toBe(false);
        }
      }
    }

    const modelTool = tools.find((tool) => tool.name === "swarm_model");
    expect(modelTool?.description).toBeTruthy();
    expect((modelTool?.description ?? "").toLowerCase()).not.toContain("codex");
  });

  test("rejects spoofed extra fields and enforces host-closure caller identity", async () => {
    const { service } = createTestService();
    const coordTools = swarmTools(service, {
      conversationId: "coord-conv",
      agentId: "agent-coord",
    });

    // Extra spoofed fields rejected at runtime even if OAR does not validate JSON Schema.
    const spoofedAdd = await callTool(coordTools, "swarm_add", {
      name: "parser",
      brief: "work",
      conversationId: "other-conv",
    });
    expect(spoofedAdd.isError).toBe(true);
    expect(spoofedAdd.text).toContain('unexpected field "conversationId"');

    const addedRes = await callTool(coordTools, "swarm_add", {
      name: "parser",
      brief: "parse AST",
      title: "Initial Title",
    });
    expect(addedRes.isError).toBe(false);
    const addedJson = parseJsonObject(addedRes.text);
    const addedList = Array.isArray(addedJson.added) ? addedJson.added : [];
    const firstMember = isRecord(addedList[0]) ? addedList[0] : undefined;
    const parserConv =
      typeof firstMember?.conversationId === "string"
        ? firstMember.conversationId
        : "";
    expect(parserConv).not.toBe("");

    // Dynamic closure returning null is refused cleanly.
    const emptyClosureTools = swarmTools(service, {
      conversationId: () => null,
      agentId: "agent-coord",
    });
    const noConv = await callTool(emptyClosureTools, "swarm_status", {});
    expect(noConv.isError).toBe(true);
    expect(noConv.text).toContain("missing conversation identity");

    // Spoofing `as` on swarm_post is rejected.
    const spoofedPost = await callTool(coordTools, "swarm_post", {
      text: "hello",
      as: "you",
    });
    expect(spoofedPost.isError).toBe(true);
    expect(spoofedPost.text).toContain('unexpected field "as"');

    // Worker closure cannot invoke coordinator-only tools (`swarm_title`, `swarm_plan`).
    const parserTools = swarmTools(service, {
      conversationId: parserConv,
      agentId: "agent-parser",
    });
    const workerTitle = await callTool(parserTools, "swarm_title", {
      title: "Hijack",
    });
    expect(workerTitle.isError).toBe(true);
    expect(workerTitle.text).toContain("coordinator");

    const workerPlan = await callTool(parserTools, "swarm_plan", {
      goal: { title: "Hijack" },
    });
    expect(workerPlan.isError).toBe(true);
    expect(workerPlan.text).toContain("coordinator");
  });

  test("executes all 10 tools end-to-end including swarm_wait hit & AbortSignal", async () => {
    const { service } = createTestService();
    const coordTools = swarmTools(service, {
      conversationId: "coord-conv",
      agentId: "agent-coord",
    });

    // 1. swarm_add
    const addOut = await callTool(coordTools, "swarm_add", {
      name: "parser",
      brief: "implement parser",
      title: "Swarm Demo",
    });
    expect(addOut.isError).toBe(false);
    const addedObj = parseJsonObject(addOut.text);
    const addedMembers = Array.isArray(addedObj.added) ? addedObj.added : [];
    const parserInfo = isRecord(addedMembers[0]) ? addedMembers[0] : undefined;
    const parserConv =
      typeof parserInfo?.conversationId === "string"
        ? parserInfo.conversationId
        : "";
    const parserTools = swarmTools(service, {
      conversationId: parserConv,
      agentId: "agent-parser",
    });

    // 2. swarm_title
    const titleOut = await callTool(coordTools, "swarm_title", {
      title: "Swarm Demo v2",
    });
    expect(titleOut.isError).toBe(false);
    expect(parseJsonObject(titleOut.text).title).toBe("Swarm Demo v2");

    // 3. swarm_plan
    const planOut = await callTool(coordTools, "swarm_plan", {
      goal: { title: "Ship parser", line: "Full parity" },
      tasks: { parser: "AST + tests" },
      threads: [{ title: "Core", tasks: ["parser"] }],
    });
    expect(planOut.isError).toBe(false);
    expect(parseJsonObject(planOut.text).ok).toBe(true);

    // 4. swarm_channel
    const chanCreate = await callTool(coordTools, "swarm_channel", {
      action: "create",
      name: "ui",
      members: ["parser"],
    });
    expect(chanCreate.isError).toBe(false);
    expect(parseJsonObject(chanCreate.text).yours).toEqual(["main", "ui"]);

    // 5. swarm_post + 6. swarm_read
    const postOut = await callTool(parserTools, "swarm_post", {
      text: "@coordinator parser ready",
      channel: "ui",
    });
    expect(postOut.isError).toBe(false);

    const readOut = await callTool(coordTools, "swarm_read", {
      since: 0,
      mentions: true,
    });
    expect(readOut.isError).toBe(false);
    expect(parseJsonObject(readOut.text).text).toContain("parser ready");

    // 7. swarm_status
    const statusOut = await callTool(coordTools, "swarm_status", {});
    expect(statusOut.isError).toBe(false);
    expect(statusOut.text).toContain('Swarm "Swarm Demo v2"');
    expect(statusOut.text).toContain("@parser");

    // 8. swarm_wait: hit on matching post & abort signal cancellation.
    const waitPromise = callTool(coordTools, "swarm_wait", {
      since: 2,
      timeout: 30,
    });
    await callTool(parserTools, "swarm_post", {
      text: "@coordinator ping from wait test",
    });
    const waitHit = await waitPromise;
    expect(waitHit.isError).toBe(false);
    const hitJson = parseJsonObject(waitHit.text);
    expect(hitJson.timedOut).toBe(false);
    expect(hitJson.text).toContain("ping from wait test");

    const ac = new AbortController();
    const abortedPromise = callTool(
      coordTools,
      "swarm_wait",
      { since: 3, all: true, timeout: 60 },
      ac.signal,
    );
    ac.abort();
    const aborted = await abortedPromise;
    expect(aborted.isError).toBe(false);
    expect(parseJsonObject(aborted.text).timedOut).toBe(true);

    // 9. swarm_model
    const modelOut = await callTool(coordTools, "swarm_model", {
      name: "parser",
      model: "opus",
    });
    expect(modelOut.isError).toBe(false);
    expect(parseJsonObject(modelOut.text)).toEqual({ ok: true, model: "opus" });

    // 10. swarm_kill
    const killOut = await callTool(coordTools, "swarm_kill", {
      name: "parser",
    });
    expect(killOut.isError).toBe(false);
    expect(parseJsonObject(killOut.text).killed).toEqual(["parser"]);

    // Oversized tasks[] rejected upfront before iterating.
    const tooManyTasks = await callTool(coordTools, "swarm_add", {
      name: "flood",
      brief: "work",
      tasks: Array.from({ length: SWARM_LIMITS.membersMax + 1 }, () => "x"),
    });
    expect(tooManyTasks.isError).toBe(true);
    expect(tooManyTasks.text).toContain("at most 40 members");
  });

  test("swarm_post [done] awaits async worker stop and onSwarmDone before resolving, without deadlocking concurrent worker posts", async () => {
    const { service, adapter } = createTestService();
    const events: string[] = [];
    const stopGate = Promise.withResolvers<void>();
    const stopStarted = Promise.withResolvers<void>();
    const doneGate = Promise.withResolvers<void>();
    const doneStarted = Promise.withResolvers<void>();

    service.setOnSwarmDone(async () => {
      events.push("onSwarmDone:start");
      doneStarted.resolve();
      await doneGate.promise;
      events.push("onSwarmDone:end");
    });

    const coordTools = swarmTools(service, {
      conversationId: "coord-conv",
      agentId: "agent-coord",
    });
    const addOut = await callTool(coordTools, "swarm_add", {
      name: "editor",
      brief: "edit task workspace",
    });
    expect(addOut.isError).toBe(false);
    const addedObj = parseJsonObject(addOut.text);
    const addedMembers = Array.isArray(addedObj.added) ? addedObj.added : [];
    const firstMember = isRecord(addedMembers[0]) ? addedMembers[0] : undefined;
    const editorConv =
      typeof firstMember?.conversationId === "string"
        ? firstMember.conversationId
        : "";
    expect(editorConv).not.toBe("");

    adapter.probes.set(editorConv, {
      ...idleProbe(),
      status: "working",
      laneBusy: true,
    });
    adapter.stopChatHook = async (convId) => {
      events.push(`stop:start:${convId}`);
      stopStarted.resolve();
      await stopGate.promise;
      events.push(`stop:end:${convId}`);
    };

    let postResolved = false;
    const donePromise = (async () => {
      const res = await callTool(coordTools, "swarm_post", {
        text: "[done] Ready for Bug Review",
      });
      postResolved = true;
      events.push("tool:resolved");
      return res;
    })();

    // While worker stop is still pending, neither onSwarmDone nor swarm_post has resolved.
    await stopStarted.promise;
    expect(postResolved).toBe(false);
    expect(events).toEqual([`stop:start:${editorConv}`]);

    // A concurrent worker swarm_post while Coordinator's [done] is stopping workers must NOT deadlock.
    const workerTools = swarmTools(service, {
      conversationId: editorConv,
      agentId: "agent-editor",
    });
    const concurrentWorkerPost = await callTool(workerTools, "swarm_post", {
      text: "@coordinator final log",
    });
    expect(concurrentWorkerPost.isError).toBe(true);
    expect(concurrentWorkerPost.text).toContain("inactive");
    expect(postResolved).toBe(false);

    // Finish worker stop -> onSwarmDone starts, swarm_post STILL waits for onSwarmDone to finish.
    stopGate.resolve();
    await doneStarted.promise;
    expect(postResolved).toBe(false);
    expect(events).toEqual([
      `stop:start:${editorConv}`,
      `stop:end:${editorConv}`,
      "onSwarmDone:start",
    ]);

    // Finish onSwarmDone -> swarm_post resolves ONLY now, with workers stopped & Bug Review submitted.
    doneGate.resolve();
    const doneRes = await donePromise;
    expect(doneRes.isError).toBe(false);
    expect(events).toEqual([
      `stop:start:${editorConv}`,
      `stop:end:${editorConv}`,
      "onSwarmDone:start",
      "onSwarmDone:end",
      "tool:resolved",
    ]);
    expect(adapter.stopped).toEqual([editorConv]);
  });
});

describe("registerSwarmWire (Wire RPC, eager target, non-retained events)", () => {
  test("serves all 5 ops, enforces as:'you', pushes eager state, and emits non-retained swarm_changed", async () => {
    const { service, advance } = createTestService();
    const wire = createWire();
    const sent: {
      frame: ServerFrame;
      socketId?: number | undefined;
      target?: string | undefined;
    }[] = [];
    wire.attachSink((addressed) => {
      sent.push(addressed);
    });
    const offWire = registerSwarmWire(wire, service);
    disposers.push(() => {
      offWire();
      wire.dispose();
    });

    // Eager state target registered with exact `list` section.
    expect(wire.eagerTargets()).toContain("swarms");
    wire.subscribe(1, "swarms");
    const initialState = wire.snapshot("swarms");
    expect(initialState?.sections.list).toEqual([]);

    // Create a swarm via coordinator.
    const added = await service.add(
      { kind: "conversation", conversationId: "coord-conv", agentId: "a0" },
      { name: "parser", brief: "work", title: "Wire Test" },
    );

    // Non-retained `swarm_changed` event delivered live, NOT retained in ring!
    expect(wire.ringOf("swarms")).toEqual([]);
    const changedEvents = sent.filter(
      (item) =>
        item.frame.type === "event" &&
        item.frame.target === "swarms" &&
        item.frame.name === "swarm_changed",
    );
    expect(changedEvents.length).toBeGreaterThan(0);

    const ctx = { socketId: 1, reply: () => {} };

    // 1. swarms.list
    const listOutcome = await wire.dispatch(
      {
        op: "call",
        requestId: "c1",
        target: "swarms",
        action: "list",
        args: {},
      },
      ctx,
    );
    expect(isRecord(listOutcome.result)).toBe(true);
    if (isRecord(listOutcome.result)) {
      const swarms = Array.isArray(listOutcome.result.swarms)
        ? listOutcome.result.swarms
        : [];
      expect(swarms).toHaveLength(1);
    }

    // 2. swarms.get (full snapshot, then unchanged etag match)
    const getOutcome = await wire.dispatch(
      {
        op: "call",
        requestId: "c2",
        target: "swarms",
        action: "get",
        args: { conversationId: "coord-conv" },
      },
      ctx,
    );
    const etag =
      isRecord(getOutcome.result) && typeof getOutcome.result.etag === "string"
        ? getOutcome.result.etag
        : "";
    expect(etag).not.toBe("");

    const unchangedOutcome = await wire.dispatch(
      {
        op: "call",
        requestId: "c3",
        target: "swarms",
        action: "get",
        args: { conversationId: "coord-conv", etag },
      },
      ctx,
    );
    expect(unchangedOutcome.result).toEqual({ unchanged: true, etag });

    // 3. swarms.post ALWAYS uses actor `{ kind: "you" }` even if client tries to pass `as`.
    advance(1000);
    const postOutcome = await wire.dispatch(
      {
        op: "call",
        requestId: "c4",
        target: "swarms",
        action: "post",
        args: {
          swarmId: added.swarm,
          text: "@parser hello from UI",
          as: "coordinator",
        },
      },
      ctx,
    );
    expect(isRecord(postOutcome.result)).toBe(true);
    if (isRecord(postOutcome.result) && isRecord(postOutcome.result.post)) {
      expect(postOutcome.result.post.agent).toBe("you");
    }

    // 4. swarms.kill (as `you`)
    const killOutcome = await wire.dispatch(
      {
        op: "call",
        requestId: "c5",
        target: "swarms",
        action: "kill",
        args: { swarmId: added.swarm, name: "parser" },
      },
      ctx,
    );
    expect(isRecord(killOutcome.result)).toBe(true);
    if (isRecord(killOutcome.result)) {
      expect(killOutcome.result.killed).toEqual(["parser"]);
    }

    // 5. swarms.end (as `you`)
    const endOutcome = await wire.dispatch(
      {
        op: "call",
        requestId: "c6",
        target: "swarms",
        action: "end",
        args: { swarmId: added.swarm, summary: "Done from test" },
      },
      ctx,
    );
    expect(isRecord(endOutcome.result)).toBe(true);
    if (isRecord(endOutcome.result) && isRecord(endOutcome.result.done)) {
      expect(endOutcome.result.done.summary).toBe("Done from test");
    }
  });
});

type FakePlaceMkdirOp = Extract<SwarmAdapterPlaceOp, { op: "mkdir" }>;
type FakePlaceResolveOp = Extract<SwarmAdapterPlaceOp, { op: "resolve" }>;
interface FakePlaceMkdirResult {
  path: string;
  display: string;
}
interface FakePlaceResolveResult {
  path: string;
  display: string;
  exists: boolean;
  directory: boolean;
}

function defaultFakePlace(op: FakePlaceMkdirOp): Promise<FakePlaceMkdirResult>;
function defaultFakePlace(
  op: FakePlaceResolveOp,
): Promise<FakePlaceResolveResult>;
async function defaultFakePlace(
  op: SwarmAdapterPlaceOp,
): Promise<FakePlaceMkdirResult | FakePlaceResolveResult> {
  if (op.op === "resolve") {
    return {
      path: op.path,
      display: op.path,
      exists: true,
      directory: true,
    };
  }
  return {
    path: "/home/remote/.yuki-remote",
    display: "~/.yuki-remote",
  };
}

describe("SetsunaSwarmAdapter", () => {
  type AdapterConv = NonNullable<
    ReturnType<SetsunaSwarmAdapterDeps["conversations"]["get"]>
  >;
  type AdapterPart = NonNullable<
    ReturnType<SetsunaSwarmAdapterDeps["conversations"]["participant"]>
  >;
  type AdapterMsg = ReturnType<
    SetsunaSwarmAdapterDeps["timeline"]["active"]
  >[number];
  type AdapterAgent = NonNullable<
    ReturnType<SetsunaSwarmAdapterDeps["agents"]["get"]>
  >;
  type AdapterProject = NonNullable<
    ReturnType<SetsunaSwarmAdapterDeps["projects"]["get"]>
  >;
  type AdapterDir = AdapterProject["directories"][number];

  function makeAdapterFixture() {
    const dir = mkdtempSync(path.join(os.tmpdir(), "setsuna-swarm-adapter-"));
    tempDirs.push(dir);

    const projectDir: AdapterDir = {
      id: "dir-1",
      machineId: "primary",
      path: "/repo",
      git: true,
      defaultBranch: "main",
      position: 0,
      createdAt: 1,
      updatedAt: 1,
    };
    const homeDir: AdapterDir = {
      id: "dir-home",
      machineId: "primary",
      path: "/home/agent",
      git: false,
      defaultBranch: null,
      position: 0,
      createdAt: 1,
      updatedAt: 1,
    };
    const project: AdapterProject = {
      id: "proj-1",
      name: "Setsuna",
      kind: "project",
      mode: "local",
      machineId: "primary",
      ownerAgentId: null,
      shareReports: false,
      rustAcceleration: "inherit",
      description: "",
      archived: false,
      directories: [projectDir],
      primary: projectDir,
      repos: [],
      checkouts: [],
      machineConfigs: [],
      createdAt: 1,
      updatedAt: 1,
    };
    const homeProject: AdapterProject = {
      id: "proj-home",
      name: "Home",
      kind: "agent_home",
      mode: "local",
      machineId: "primary",
      ownerAgentId: "agent-claude",
      shareReports: false,
      rustAcceleration: "inherit",
      description: "",
      archived: false,
      directories: [homeDir],
      primary: homeDir,
      repos: [],
      checkouts: [],
      machineConfigs: [],
      createdAt: 1,
      updatedAt: 1,
    };

    const claudeAgent: AdapterAgent = {
      id: "agent-claude",
      name: "Claude",
      instructions: "",
      persona: "",
      runtime: "claude",
      model: "claude:sonnet",
      thinkingLevel: null,
      machineId: "primary",
      profileId: null,
      systemRole: null,
      avatarSeed: null,
      avatarSeeds: [],
      createdAt: 1,
      updatedAt: 1,
    };
    const codexAgent: AdapterAgent = {
      id: "agent-codex",
      name: "Codex",
      instructions: "",
      persona: "",
      runtime: "codex",
      model: null,
      thinkingLevel: null,
      machineId: "primary",
      profileId: null,
      systemRole: null,
      avatarSeed: null,
      avatarSeeds: [],
      createdAt: 1,
      updatedAt: 1,
    };
    const remoteAgent: AdapterAgent = {
      ...claudeAgent,
      id: "agent-ssh",
      name: "RemoteClaude",
      machineId: "ssh-1",
    };

    const agentsMap = new Map<string, AdapterAgent>([
      [claudeAgent.id, claudeAgent],
      [codexAgent.id, codexAgent],
      [remoteAgent.id, remoteAgent],
    ]);
    const projectsMap = new Map<string, AdapterProject>([
      [project.id, project],
      [homeProject.id, homeProject],
    ]);
    const convsMap = new Map<string, AdapterConv>();
    const tasksMap = new Map<string, SwarmAdapterTaskRecord>();
    const waitingQuestions = new Set<string>();
    const openExecutorRuns = new Set<string>();
    const coordinatorDeliveries: {
      taskId: string;
      conversationId: string;
      payload: SwarmDeliveryPayload;
    }[] = [];
    const taskModelOverrides: { taskId: string; model: string | null }[] = [];
    const reopenedTasks: string[] = [];
    const participantsMap = new Map<string, AdapterPart>();
    const activeMessages = new Map<string, AdapterMsg[]>();
    const recentMessages = new Map<string, AdapterMsg[]>();
    const pendingQuestions: { conversationId?: string | null }[] = [];
    const busyLanes = new Set<string>();
    const sqlRuns: { sql: string; params: unknown[] }[] = [];
    const releasedIdle: string[] = [];
    const createdNotified: string[] = [];
    const changedNotified: string[][] = [];
    const stoppedConvs: string[] = [];
    let sshIsOnline = true;
    let convSeq = 1;

    const taskWorktree = path.join(dir, "worktrees", "task-swarm");
    mkdirSync(taskWorktree, { recursive: true });
    tasksMap.set("task-single", {
      id: "task-single",
      status: "in_progress",
      executionMode: "single",
      archivedAt: null,
      assigneeAgent: claudeAgent.id,
      createdBy: { agentId: null },
      projectId: project.id,
      workspaces: [{ directoryId: projectDir.id, path: null }],
    });
    tasksMap.set("task-swarm", {
      id: "task-swarm",
      status: "in_progress",
      executionMode: "swarm",
      archivedAt: null,
      assigneeAgent: claudeAgent.id,
      createdBy: { agentId: null },
      projectId: project.id,
      workspaces: [{ directoryId: projectDir.id, path: taskWorktree }],
    });

    const projectDirectChat: AdapterConv = {
      id: "conv-direct",
      scope: "project",
      projectId: project.id,
      directoryIds: [projectDir.id],
      kind: "group",
      name: "Claude",
      nameSource: "agent",
      nameGeneratedAt: 0,
      goal: "",
      decided: "",
      stewardId: claudeAgent.id,
      main: false,
      directAgentId: claudeAgent.id,
      ownContext: true,
      archived: false,
      readSeq: 0,
      lastSeq: 0,
      createdAt: 1,
      updatedAt: 1,
    };
    const taskChat: AdapterConv = {
      ...projectDirectChat,
      id: "conv-task",
      scope: "task",
      taskId: "task-single",
    };
    const swarmTaskChat: AdapterConv = {
      ...projectDirectChat,
      id: "conv-task-swarm",
      scope: "task",
      taskId: "task-swarm",
    };
    const leaderChat: AdapterConv = {
      ...projectDirectChat,
      id: "conv-leader",
      scope: "free",
      projectId: homeProject.id,
      directoryIds: [homeDir.id],
    };
    const channelChat: AdapterConv = {
      ...projectDirectChat,
      id: "conv-channel",
    };
    convsMap.set(projectDirectChat.id, projectDirectChat);
    convsMap.set(taskChat.id, taskChat);
    convsMap.set(swarmTaskChat.id, swarmTaskChat);
    convsMap.set(leaderChat.id, leaderChat);
    convsMap.set(channelChat.id, channelChat);

    const deps: SetsunaSwarmAdapterDeps = {
      dataDir: dir,
      primary: { id: "primary" },
      store: {
        run: (sql, ...params) => {
          sqlRuns.push({ sql, params });
          return { changes: 1, lastInsertRowid: 0 };
        },
      },
      tasks: {
        get: (id) => tasksMap.get(id),
        waitingForQuestion: (id) => waitingQuestions.has(id),
        hasOpenExecutorRun: (id) => openExecutorRuns.has(id),
        deliverCoordinator: (
          taskId,
          conversationId,
          payload,
          commitDelivery,
        ) => {
          coordinatorDeliveries.push({ taskId, conversationId, payload });
          commitDelivery?.();
          return true;
        },
        setModelOverride: (taskId, model) => {
          taskModelOverrides.push({ taskId, model });
          const current = tasksMap.get(taskId);
          if (current !== undefined) {
            tasksMap.set(taskId, { ...current, modelOverride: model });
          }
        },
        onSwarmReopened: (taskId) => {
          reopenedTasks.push(taskId);
        },
      },
      engine: {
        isLaneBusy: (convId, agentId) => busyLanes.has(`${convId}:${agentId}`),
        deliver: (_convId, _agentId, _row, commitDelivery) => {
          const fakeMsg: AdapterMsg = {
            id: "m1",
            conversationId: _convId,
            seq: 1,
            kind: "system",
            author: "system",
            agentId: null,
            text: _row.text,
            thinking: "",
            status: "done",
            revision: 1,
            mentions: [],
            rootMessageId: null,
            replyToId: null,
            data: _row.data,
            createdAt: 1,
            updatedAt: 1,
          };
          commitDelivery?.(fakeMsg);
          return { row: fakeMsg, reply: fakeMsg };
        },
        stop: async (convId) => {
          stoppedConvs.push(convId);
          return [];
        },
        questions: {
          pending: () => [...pendingQuestions],
        },
      },
      conversations: {
        get: (id) => convsMap.get(id),
        create: (input, createDeps) => {
          const id = `created-${String(convSeq)}`;
          convSeq += 1;
          const created: AdapterConv = {
            id,
            scope:
              createDeps.project.kind === "agent_home" ? "free" : "project",
            projectId: createDeps.project.id,
            directoryIds: [...input.directoryIds],
            kind: "group",
            name: input.name ?? "unnamed",
            nameSource: input.name !== undefined ? "user" : "agent",
            nameGeneratedAt: 0,
            goal: "",
            decided: "",
            stewardId: input.stewardId ?? input.agentIds[0] ?? null,
            main: false,
            ownContext: input.ownContext === true,
            ...(input.swarmId !== undefined && input.swarmId !== ""
              ? { swarmId: input.swarmId }
              : {}),
            archived: false,
            readSeq: 0,
            lastSeq: 0,
            createdAt: 2,
            updatedAt: 2,
          };
          convsMap.set(id, created);
          return created;
        },
        update: (id, change) => {
          const current = convsMap.get(id);
          if (current === undefined) {
            throw new Error(`missing ${id}`);
          }
          const updated: AdapterConv = {
            ...current,
            ...(change.archived !== undefined
              ? { archived: change.archived }
              : {}),
          };
          convsMap.set(id, updated);
          return updated;
        },
        participant: (convId, agentId) =>
          participantsMap.get(`${convId}:${agentId}`),
      },
      timeline: {
        active: (convId) =>
          convId === undefined ? [] : (activeMessages.get(convId) ?? []),
        window: (convId) => ({
          messages: recentMessages.get(convId) ?? [],
          hasMore: false,
        }),
      },
      agents: {
        get: (id) => agentsMap.get(id),
        list: () => [...agentsMap.values()],
        ensureHome: () => homeProject,
      },
      projects: {
        get: (id) => projectsMap.get(id),
        requirePrimary: (proj) => {
          const found = projectsMap.get(proj.id);
          const first = found?.directories[0];
          if (first === undefined) {
            throw new Error("no primary dir");
          }
          return first;
        },
        directoriesOnMachine: (projId) =>
          projectsMap.get(projId)?.directories ?? [],
      },
      sessions: {
        releaseIdleConversation: async (convId) => {
          releasedIdle.push(convId);
        },
      },
      bindings: {
        resolve: async (fields) => {
          const resolvedId = "agent-binding-pi";
          const record: AdapterAgent = {
            ...claudeAgent,
            id: resolvedId,
            name: `${fields.runtime ?? "pi"} binding`,
            runtime: fields.runtime ?? "pi",
            model: fields.model ?? null,
          };
          agentsMap.set(resolvedId, record);
          return { id: record.id };
        },
      },
      machineOf: (): SwarmAdapterMachine => ({
        rules: async () => new PathRules("posix", "/home/remote"),
        place: defaultFakePlace,
        realpath: async (raw) => raw,
        git: async () => ({ ok: false, why: "refused", said: "not a repo" }),
        discard: async () => {},
      }),
      sshOnline: () => sshIsOnline,
      onConversationCreated: (id) => {
        createdNotified.push(id);
      },
      onConversationChanged: (ids) => {
        changedNotified.push([...ids]);
      },
    };

    return {
      adapter: new SetsunaSwarmAdapter(deps),
      dir,
      taskWorktree,
      convsMap,
      tasksMap,
      waitingQuestions,
      openExecutorRuns,
      coordinatorDeliveries,
      taskModelOverrides,
      reopenedTasks,
      participantsMap,
      activeMessages,
      recentMessages,
      pendingQuestions,
      busyLanes,
      sqlRuns,
      releasedIdle,
      createdNotified,
      changedNotified,
      stoppedConvs,
      setSshOnline: (online: boolean) => {
        sshIsOnline = online;
      },
    };
  }

  test("enforces Task-only canSwarm eligibility, creates swarm_id-stamped worker chats, probes task/worker states, routes coordinator deliveries, and switches models (including codex)", async () => {
    const f = makeAdapterFixture();

    // canSwarm: allows ONLY Swarm leaf task chats and Swarm worker chats; refuses ALL ordinary chats & single tasks!
    expect(f.adapter.canSwarm("conv-task-swarm")).toBe(true);
    expect(f.adapter.canSwarm("conv-direct")).toBe(false);
    expect(f.adapter.canSwarm("conv-task")).toBe(false);
    expect(f.adapter.canSwarm("conv-leader")).toBe(false);
    expect(f.adapter.canSwarm("conv-channel")).toBe(false);

    // Task Coordinator inspectConversation resolves allocated task worktree cwd & taskId dynamically.
    expect(f.adapter.inspectConversation("conv-task-swarm")).toEqual({
      agentId: "agent-claude",
      runtime: "claude",
      model: "sonnet",
      machineId: "primary",
      cwd: f.taskWorktree,
      projectId: "proj-1",
      taskId: "task-swarm",
    });

    // P1 #8: Task Coordinator reads/writes task.modelOverride (preferring it over conv.modelOverride)
    // and forwards onSwarmReopened to tasks bridge.
    const switchedCoord = await f.adapter.switchMemberModel(
      "conv-task-swarm",
      "agent-claude",
      "opus",
    );
    expect(switchedCoord).toEqual({ model: "opus" });
    expect(f.taskModelOverrides).toEqual([
      { taskId: "task-swarm", model: "claude:opus" },
    ]);
    expect(f.sqlRuns).toEqual([]);
    expect(f.adapter.inspectConversation("conv-task-swarm")?.model).toBe(
      "opus",
    );
    // Worker spawned from Coordinator inherits task.modelOverride ("claude:opus").
    const inheritedFromTask = await f.adapter.createMemberChat({
      swarmId: "sw_0123456789",
      memberName: "task-inherit",
      parentConversationId: "conv-task-swarm",
      parentAgentId: "agent-claude",
      cwd: f.taskWorktree,
    });
    expect(inheritedFromTask.model).toBe("opus");
    expect(f.sqlRuns).toHaveLength(1);
    expect(f.sqlRuns[0]?.params).toEqual([
      "claude:opus",
      inheritedFromTask.conversationId,
    ]);
    f.sqlRuns.length = 0;
    f.createdNotified.length = 0;

    // Clearing task.modelOverride to null restores agent base model ("sonnet") even if conv.modelOverride is stale.
    const staleCoord = f.convsMap.get("conv-task-swarm");
    if (staleCoord !== undefined) {
      f.convsMap.set("conv-task-swarm", {
        ...staleCoord,
        modelOverride: "claude:haiku",
      });
    }
    const currentTask = f.tasksMap.get("task-swarm");
    if (currentTask !== undefined) {
      f.tasksMap.set("task-swarm", { ...currentTask, modelOverride: null });
    }
    expect(f.adapter.inspectConversation("conv-task-swarm")?.model).toBe(
      "sonnet",
    );
    // Even when task.modelOverride is omitted (undefined), task chat ignores stale conv.modelOverride.
    if (currentTask !== undefined) {
      const { modelOverride: _omitted, ...withoutOverride } = currentTask;
      f.tasksMap.set("task-swarm", withoutOverride);
    }
    expect(f.adapter.inspectConversation("conv-task-swarm")?.model).toBe(
      "sonnet",
    );
    f.adapter.onSwarmReopened("task-swarm");
    expect(f.reopenedTasks).toEqual(["task-swarm"]);

    // Task Coordinator probeMember: 0-turn eager coordinator probes as "idle" (NOT "missing");
    // open executor run -> "working"; waitingForQuestion -> "blocked(ask)".
    expect(
      f.adapter.probeMember("conv-task-swarm", "agent-claude").status,
    ).toBe("idle");
    f.openExecutorRuns.add("task-swarm");
    expect(
      f.adapter.probeMember("conv-task-swarm", "agent-claude").status,
    ).toBe("working");
    f.openExecutorRuns.delete("task-swarm");
    f.waitingQuestions.add("task-swarm");
    const taskAskProbe = f.adapter.probeMember(
      "conv-task-swarm",
      "agent-claude",
    );
    expect(taskAskProbe.status).toBe("blocked");
    expect(taskAskProbe.blockedKind).toBe("ask");
    f.waitingQuestions.delete("task-swarm");

    // Task Coordinator deliverMessage routes through tasks.deliverCoordinator.
    let committedCoord = false;
    expect(
      f.adapter.deliverMessage(
        "conv-task-swarm",
        "agent-claude",
        {
          text: "[#2 @api] ready",
          data: {
            event: "swarm_delivery",
            swarmId: "sw_0123456789",
            swarmTitle: "Test",
            deliveryKind: "wake",
            postSeqs: [2],
          },
        },
        () => {
          committedCoord = true;
        },
      ),
    ).toBe(true);
    expect(committedCoord).toBe(true);
    expect(f.coordinatorDeliveries).toHaveLength(1);
    expect(f.coordinatorDeliveries[0]?.taskId).toBe("task-swarm");

    // createMemberChat reuses parentAgent when runtime/assignee omitted, sets ownContext, user name & swarmId.
    const created = await f.adapter.createMemberChat({
      swarmId: "sw_0123456789",
      memberName: "parser",
      parentConversationId: "conv-task-swarm",
      parentAgentId: "agent-claude",
      cwd: f.taskWorktree,
    });
    expect(created.agentId).toBe("agent-claude");
    expect(f.createdNotified).toEqual([created.conversationId]);
    const workerConv = f.convsMap.get(created.conversationId);
    expect(workerConv?.ownContext).toBe(true);
    expect(workerConv?.swarmId).toBe("sw_0123456789");
    expect(workerConv?.name).toBe("parser");
    expect(workerConv?.nameSource).toBe("user");
    expect(f.adapter.canSwarm(created.conversationId)).toBe(true);

    // createMemberChat with requestedRuntime uses RuntimeBindings.resolve.
    const piWorker = await f.adapter.createMemberChat({
      swarmId: "sw_0123456789",
      memberName: "pi-helper",
      parentConversationId: "conv-direct",
      parentAgentId: "agent-claude",
      requestedRuntime: "pi",
      cwd: "/repo",
    });
    expect(piWorker.runtime).toBe("pi");

    // Fresh chat with no session or turn probes as "missing" (within 90s grace -> "starting").
    expect(
      f.adapter.probeMember(created.conversationId, "agent-claude").status,
    ).toBe("missing");

    // Idle-reaped resumable session (completed turn, sessionId null) stays "idle" -> "waiting"!
    const doneMsg: AdapterMsg = {
      id: "r1",
      conversationId: created.conversationId,
      seq: 2,
      kind: "message",
      author: "agent",
      agentId: "agent-claude",
      text: "done",
      thinking: "",
      status: "done",
      revision: 1,
      mentions: [],
      rootMessageId: null,
      replyToId: null,
      data: {},
      createdAt: 2,
      updatedAt: 2,
    };
    f.recentMessages.set(created.conversationId, [doneMsg]);
    expect(
      f.adapter.probeMember(created.conversationId, "agent-claude").status,
    ).toBe("idle");

    // Failed reply with quota code -> blocked(usage_limit).
    f.recentMessages.set(created.conversationId, [
      { ...doneMsg, status: "failed", data: { code: "quota" } },
    ]);
    const quotaProbe = f.adapter.probeMember(
      created.conversationId,
      "agent-claude",
    );
    expect(quotaProbe.status).toBe("blocked");
    expect(quotaProbe.blockedKind).toBe("usage_limit");

    // waiting_for_input distinguishes blocked(ask) vs blocked(approve).
    f.activeMessages.set(created.conversationId, [
      { ...doneMsg, status: "waiting_for_input", text: "Need approval" },
    ]);
    expect(
      f.adapter.probeMember(created.conversationId, "agent-claude").blockedKind,
    ).toBe("approve");
    f.pendingQuestions.push({ conversationId: created.conversationId });
    expect(
      f.adapter.probeMember(created.conversationId, "agent-claude").blockedKind,
    ).toBe("ask");
    f.activeMessages.clear();
    f.pendingQuestions.length = 0;

    // Offline SSH machine probes as blocked(disconnected).
    f.setSshOnline(false);
    const offlineProbe = f.adapter.probeMember("conv-direct", "agent-ssh");
    expect(offlineProbe.status).toBe("blocked");
    expect(offlineProbe.blockedKind).toBe("disconnected");
    f.setSshOnline(true);

    // switchMemberModel persists model_override & releases idle session (including codex — Gap 4a!).
    const switched = await f.adapter.switchMemberModel(
      created.conversationId,
      "agent-claude",
      "opus",
    );
    expect(switched).toEqual({ model: "opus" });
    expect(f.sqlRuns[0]?.params).toEqual([
      "claude:opus",
      created.conversationId,
    ]);
    expect(f.releasedIdle).toContain(created.conversationId);

    const switchedCodex = await f.adapter.switchMemberModel(
      created.conversationId,
      "agent-codex",
      "gpt-5",
    );
    expect(switchedCodex).toEqual({ model: "gpt-5" });
    expect(f.sqlRuns[1]?.params).toEqual([
      "codex:gpt-5",
      created.conversationId,
    ]);

    // stopMemberChat + archiveMemberChat + inherit working copy.
    await f.adapter.stopMemberChat(created.conversationId);
    expect(f.stoppedConvs).toEqual([created.conversationId]);
    expect(f.adapter.archiveMemberChat(created.conversationId)).toBe(true);
    expect(f.convsMap.get(created.conversationId)?.archived).toBe(true);
    expect(
      await f.adapter.prepareWorkingCopy({
        swarmId: "sw_0123456789",
        memberName: "parser",
        machineId: "primary",
        baseCwd: "/repo",
        workspace: "inherit",
      }),
    ).toEqual({ cwd: "/repo" });
  });

  test("Red-team P0 #2, P1 #8, P1 #10: adapter cwd containment (primary + SSH), model_override inheritance & bad_model, structured failure classification", async () => {
    const f = makeAdapterFixture();

    // P1 #8a: parentConv.modelOverride propagates through inspectConversation and createMemberChat.
    const directChat = f.convsMap.get("conv-direct");
    expect(directChat).toBeDefined();
    if (directChat !== undefined) {
      f.convsMap.set("conv-direct", {
        ...directChat,
        modelOverride: "claude:opus",
      });
    }
    expect(f.adapter.inspectConversation("conv-direct")?.model).toBe("opus");

    f.sqlRuns.length = 0;
    const inheritedWorker = await f.adapter.createMemberChat({
      swarmId: "sw_0123456789",
      memberName: "inherited",
      parentConversationId: "conv-direct",
      parentAgentId: "agent-claude",
      cwd: "/repo",
    });
    expect(inheritedWorker.model).toBe("opus");
    expect(f.sqlRuns).toHaveLength(1);
    expect(f.sqlRuns[0]?.params).toEqual([
      "claude:opus",
      inheritedWorker.conversationId,
    ]);

    // P1 #8b: invalid explicit requestedModel throws SwarmError(400, "bad_model").
    let badModelErr: unknown = undefined;
    try {
      await f.adapter.createMemberChat({
        swarmId: "sw_0123456789",
        memberName: "badmod",
        parentConversationId: "conv-direct",
        parentAgentId: "agent-claude",
        requestedModel: "claude:",
        cwd: "/repo",
      });
    } catch (error: unknown) {
      badModelErr = error;
    }
    expect(badModelErr).toBeInstanceOf(SwarmError);
    if (badModelErr instanceof SwarmError) {
      expect(badModelErr.status).toBe(400);
      expect(badModelErr.code).toBe("bad_model");
    }

    // P1 #10a: classifyFailureBlockedKind ignores partial row.text and abort/stop/cancel codes.
    const baseFail: AdapterMsg = {
      id: "fail-1",
      conversationId: inheritedWorker.conversationId,
      seq: 2,
      kind: "message",
      author: "agent",
      agentId: "agent-claude",
      text: "Checking auth billing quota rate_limit unavailable disconnected...",
      thinking: "",
      status: "failed",
      revision: 1,
      mentions: [],
      rootMessageId: null,
      replyToId: null,
      data: {},
      createdAt: 2,
      updatedAt: 2,
    };
    f.recentMessages.set(inheritedWorker.conversationId, [baseFail]);
    expect(
      f.adapter.probeMember(inheritedWorker.conversationId, "agent-claude")
        .status,
    ).toBe("idle");

    for (const abortCode of ["aborted", "stopped", "cancelled"]) {
      f.recentMessages.set(inheritedWorker.conversationId, [
        {
          ...baseFail,
          data: { code: abortCode, error: "quota auth disconnected" },
        },
      ]);
      expect(
        f.adapter.probeMember(inheritedWorker.conversationId, "agent-claude")
          .status,
      ).toBe("idle");
    }

    // Structured error field STILL classifies quota & disconnected accurately.
    f.recentMessages.set(inheritedWorker.conversationId, [
      {
        ...baseFail,
        text: "generic sentence",
        data: { code: "run_failed", error: "rate_limit exceeded" },
      },
    ]);
    const rateLimited = f.adapter.probeMember(
      inheritedWorker.conversationId,
      "agent-claude",
    );
    expect(rateLimited.status).toBe("blocked");
    expect(rateLimited.blockedKind).toBe("usage_limit");

    f.recentMessages.set(inheritedWorker.conversationId, [
      {
        ...baseFail,
        text: "generic sentence",
        data: { code: "run_failed", error: "runtime_exited unexpectedly" },
      },
    ]);
    const disconnected = f.adapter.probeMember(
      inheritedWorker.conversationId,
      "agent-claude",
    );
    expect(disconnected.status).toBe("blocked");
    expect(disconnected.blockedKind).toBe("disconnected");

    // P0 #2: Primary multi-directory project + SSH machine containment via SetsunaSwarmAdapter.resolveAllowedCwd.
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "setsuna-adapter-cwd-"));
    tempDirs.push(tmpRoot);
    const dataDir = path.join(tmpRoot, "data");
    const projA = path.join(tmpRoot, "proj-a");
    const projB = path.join(tmpRoot, "proj-b");
    const projBSub = path.join(projB, "sub");
    const outside = path.join(tmpRoot, "outside");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(projA, { recursive: true });
    mkdirSync(projBSub, { recursive: true });
    mkdirSync(outside, { recursive: true });
    const fileInA = path.join(projA, "file.txt");
    writeFileSync(fileInA, "x", "utf8");
    const escapeLink = path.join(projA, "escape");
    symlinkSync(outside, escapeLink);

    const dirA: AdapterDir = {
      id: "d-a",
      machineId: "primary",
      path: projA,
      git: true,
      defaultBranch: "main",
      position: 0,
      createdAt: 1,
      updatedAt: 1,
    };
    const dirB: AdapterDir = {
      id: "d-b",
      machineId: "primary",
      path: projB,
      git: true,
      defaultBranch: "main",
      position: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    const dirSsh: AdapterDir = {
      id: "d-ssh",
      machineId: "ssh-1",
      path: "/srv/repo",
      git: true,
      defaultBranch: "main",
      position: 2,
      createdAt: 1,
      updatedAt: 1,
    };
    const dirSshNonGit: AdapterDir = {
      id: "d-ssh-nongit",
      machineId: "ssh-1",
      path: "/srv/nongit",
      git: false,
      defaultBranch: null,
      position: 3,
      createdAt: 1,
      updatedAt: 1,
    };
    const multiProject: AdapterProject = {
      id: "proj-multi",
      name: "Multi",
      kind: "project",
      mode: "local",
      machineId: "primary",
      ownerAgentId: null,
      shareReports: false,
      rustAcceleration: "inherit",
      description: "",
      archived: false,
      directories: [dirA, dirB, dirSsh, dirSshNonGit],
      primary: dirA,
      repos: [],
      checkouts: [],
      machineConfigs: [],
      createdAt: 1,
      updatedAt: 1,
    };

    const sshRealpathMap = new Map<string, string | null>([
      ["/home/remote/.yuki-remote", "/home/remote/.yuki-remote"],
      ["/home/remote/.yuki-remote/swarms", "/home/remote/.yuki-remote/swarms"],
      ["/srv/repo", "/srv/repo"],
      ["/srv/repo/packages/api", "/srv/repo/packages/api"],
      ["/srv/repo/file.txt", null],
      ["/srv/repo/missing", null],
      ["/srv/repo/link-other", "/srv/other-repo"],
      ["/srv/repo/link-etc", "/etc"],
      ["/srv/nongit", "/srv/nongit"],
      ["/srv/nongit/sub", "/srv/nongit/sub"],
      ["/srv/nongit/link-etc", "/etc"],
      ["/srv/nongit/link-ssh", "/home/remote/.ssh"],
      ["/srv/nongit/link-data", "/home/remote/.yuki-remote/swarms"],
      ["/etc", "/etc"],
    ]);

    const cwdAdapter = new SetsunaSwarmAdapter({
      dataDir,
      primary: { id: "primary" },
      store: {
        run: () => ({ changes: 1 }),
      },
      engine: {
        isLaneBusy: () => false,
        deliver: () => undefined,
        stop: async () => [],
        questions: { pending: () => [] },
      },
      conversations: {
        get: () => undefined,
        create: () => {
          throw new Error("unused");
        },
        update: () => {
          throw new Error("unused");
        },
        participant: () => undefined,
      },
      timeline: {
        active: () => [],
        window: () => ({ messages: [], hasMore: false }),
      },
      agents: {
        get: () => undefined,
        list: () => [],
        ensureHome: () => multiProject,
      },
      projects: {
        get: (id) => (id === multiProject.id ? multiProject : undefined),
        requirePrimary: () => dirA,
        directoriesOnMachine: (projId, machineId) =>
          projId === multiProject.id
            ? multiProject.directories.filter((d) => d.machineId === machineId)
            : [],
      },
      sessions: {
        releaseIdleConversation: async () => {},
      },
      bindings: {
        resolve: async () => ({ id: "unused" }),
      },
      machineOf: (): SwarmAdapterMachine => ({
        rules: async () => new PathRules("posix", "/home/remote"),
        place: defaultFakePlace,
        realpath: async (raw) => sshRealpathMap.get(raw) ?? null,
        git: async () => ({ ok: false, why: "refused", said: "unused" }),
        discard: async () => {},
      }),
    });

    // Primary: second project dir subdir allowed, outside / file / symlink / dataDir refused.
    const okPrimary = await cwdAdapter.resolveAllowedCwd({
      rawCwd: path.join(projB, ".", "sub"),
      machineId: "primary",
      conversationId: "c1",
      projectId: multiProject.id,
      swarmCwd: projA,
      anchorCwd: projA,
    });
    expect(okPrimary.endsWith(path.join("proj-b", "sub"))).toBe(true);

    for (const bad of [dataDir, fileInA, escapeLink, outside, `${projA}\0x`]) {
      let err: unknown = undefined;
      try {
        await cwdAdapter.resolveAllowedCwd({
          rawCwd: bad,
          machineId: "primary",
          conversationId: "c1",
          projectId: multiProject.id,
          swarmCwd: projA,
          anchorCwd: projA,
        });
      } catch (error: unknown) {
        err = error;
      }
      expect(err).toBeInstanceOf(SwarmError);
      if (err instanceof SwarmError) {
        expect(err.status).toBe(403);
        expect(err.code).toBe("bad_cwd");
      }
    }

    // SSH: valid git subdir AND non-git subdir allowed; non-dir, missing, remote data dir, outside,
    // symlink-to-other-repo, and non-git symlink escapes to /etc, ~/.ssh, or ~/.yuki-remote refused.
    const okSsh = await cwdAdapter.resolveAllowedCwd({
      rawCwd: "/srv/repo/packages/./api",
      machineId: "ssh-1",
      conversationId: "c1",
      projectId: multiProject.id,
      swarmCwd: "/srv/repo",
      anchorCwd: "/srv/repo",
    });
    expect(okSsh).toBe("/srv/repo/packages/api");

    const okSshNonGit = await cwdAdapter.resolveAllowedCwd({
      rawCwd: "sub",
      machineId: "ssh-1",
      conversationId: "c1",
      projectId: multiProject.id,
      swarmCwd: "/srv/nongit",
      anchorCwd: "/srv/nongit",
    });
    expect(okSshNonGit).toBe("/srv/nongit/sub");

    for (const badSsh of [
      "/srv/repo\0bad",
      "/srv/repo/file.txt",
      "/srv/repo/missing",
      "/home/remote/.yuki-remote/swarms",
      "/etc",
      "/srv/repo/link-other",
      "/srv/repo/link-etc",
      "/srv/nongit/link-etc",
      "/srv/nongit/link-ssh",
      "/srv/nongit/link-data",
    ]) {
      let err: unknown = undefined;
      try {
        await cwdAdapter.resolveAllowedCwd({
          rawCwd: badSsh,
          machineId: "ssh-1",
          conversationId: "c1",
          projectId: multiProject.id,
          swarmCwd: "/srv/repo",
          anchorCwd: "/srv/repo",
        });
      } catch (error: unknown) {
        err = error;
      }
      expect(err).toBeInstanceOf(SwarmError);
      if (err instanceof SwarmError) {
        expect(err.status).toBe(403);
        expect(err.code).toBe("bad_cwd");
      }
    }

    // Task worktree containment: owning task's own worktree under dataDir is allowed,
    // while sibling task worktrees and `<dataDir>/swarms` remain blocked (403 bad_cwd).
    const ownSub = path.join(f.taskWorktree, "src");
    const otherTaskWorktree = path.join(f.dir, "worktrees", "task-other");
    mkdirSync(ownSub, { recursive: true });
    mkdirSync(otherTaskWorktree, { recursive: true });
    const okTaskWorktree = await f.adapter.resolveAllowedCwd({
      rawCwd: ownSub,
      machineId: "primary",
      conversationId: "conv-task-swarm",
      taskId: "task-swarm",
      projectId: "proj-1",
      swarmCwd: f.taskWorktree,
      anchorCwd: f.taskWorktree,
    });
    expect(okTaskWorktree.endsWith(path.join("task-swarm", "src"))).toBe(true);
    let siblingErr: unknown = undefined;
    try {
      await f.adapter.resolveAllowedCwd({
        rawCwd: otherTaskWorktree,
        machineId: "primary",
        conversationId: "conv-task-swarm",
        taskId: "task-swarm",
        projectId: "proj-1",
        swarmCwd: f.taskWorktree,
        anchorCwd: f.taskWorktree,
      });
    } catch (error: unknown) {
      siblingErr = error;
    }
    expect(siblingErr).toBeInstanceOf(SwarmError);
    if (siblingErr instanceof SwarmError) {
      expect(siblingErr.status).toBe(403);
      expect(siblingErr.code).toBe("bad_cwd");
    }
  });
});
