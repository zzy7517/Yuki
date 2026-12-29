/*
 * Session context sources, capability awareness (`liveFacts.contextBreakdown`), runtime breakdown
 * caching, and SSH remote `session.contextBreakdown` RPC + legacy fallback & error unwrapping.
 */
import { expectPresent } from "../../../test/expect-present";
import type { ContextBreakdown } from "@yuki/runtimes";
import { scriptedRuntime } from "./fixtures/oar-free-testing";
import type {
  AgentResults,
  SessionBreakdownResult,
  SessionLiveFactsView,
} from "@yuki/client-contracts";
import { afterEach, describe, expect, it } from "vitest";
import type { RemoteProgram } from "../src/ssh/remote";
import type { ThinRuntime } from "../src/ssh/thin-runtime";
import { RemoteRuntimes } from "../src/ssh/runtimes";
import {
  registryOf,
  runtimeOf,
  section,
  until,
  World,
  type Runtime,
} from "./world";

const SAMPLE_BREAKDOWN: ContextBreakdown = {
  tokens: 42_000,
  contextWindow: 200_000,
  categories: [
    { name: "System prompt", kind: "used", tokens: 30_000 },
    {
      name: "Memory files",
      kind: "used",
      tokens: 12_000,
      items: [{ name: "AGENTS.md", tokens: 12_000 }],
    },
    { name: "MCP tools", kind: "deferred", tokens: 4000 },
  ],
};

function withBreakdown(
  base: Runtime,
  reader: () => Promise<ContextBreakdown | null>,
): Runtime {
  return {
    ...base,
    session: async (...args: Parameters<Runtime["session"]>) => {
      const inner = await base.session(...args);
      return Object.assign(Object.create(Object.getPrototypeOf(inner)), inner, {
        contextBreakdown: reader,
      });
    },
  } as unknown as Runtime;
}

describe("SSH RemoteRuntimes contextBreakdown isolation, fallback and error unwrapping", () => {
  function setupRemote(options: {
    capabilities: string[];
    onRequest: (method: string, params: Record<string, unknown>) => unknown;
  }) {
    const remote = new RemoteRuntimes("ssh-box", { warn: () => undefined });
    const calls: string[] = [];
    const handlers = new Map<
      string,
      Set<(params: Record<string, unknown>) => void>
    >();
    const emit = (method: string, params: Record<string, unknown>) => {
      for (const listener of handlers.get(method) ?? []) {
        listener(params);
      }
    };
    const program = {
      hello: {
        version: "1",
        protocol: 1,
        capabilities: options.capabilities,
        runtimes: ["claude"],
        own: {},
        loginShell: {
          status: "ok",
          shell: "/bin/sh",
          ms: 1,
          timedOut: false,
          pathSegments: 1,
        },
        idleMs: 60_000,
        unattendedMs: 600_000,
        retainBytes: 1_000_000,
        home: "/home/dev",
      },
      runtimes: ["claude"],
      held: () => false,
      adopt: () => undefined,
      forget: () => undefined,
      on: (name: string, fn: (params: Record<string, unknown>) => void) => {
        const set = handlers.get(name) ?? new Set();
        set.add(fn);
        handlers.set(name, set);
        return () => set.delete(fn);
      },
      onEnd: () => () => undefined,
      notify: () => undefined,
      request: async (method: string, params: Record<string, unknown>) => {
        calls.push(method);
        if (method === "session.start") {
          const sessionId = "remote-claude-1";
          setTimeout(() => {
            emit("session.record", {
              sessionId,
              record: {
                sessionId,
                seq: 0,
                agentPath: [],
                receivedAt: 100,
                kind: "frame",
                body: { type: "demo", native: {}, events: [] },
              },
            });
          }, 0);
          return {
            sessionId,
            hostId: String(params.hostId ?? "h1"),
            runtimeId: "claude",
            capabilities: { queue: { durable: false }, attribution: "none" },
            placement: "isolated",
            members: {
              steer: false,
              withdraw: false,
              stopTask: false,
              compact: false,
              answerQuestion: false,
              resources: true,
              contextBreakdown: true,
              nativeSessionFile: true,
              lastModelRequest: false,
            },
            lastSeq: 0,
          };
        }
        return options.onRequest(method, params);
      },
    };
    remote.joinedBy(program as unknown as RemoteProgram);
    const runtime = remote.get("claude") as ThinRuntime;
    return { remote, runtime, calls };
  }

  it("uses standalone session.contextBreakdown when supported and never calls it during resources/nativeSessionFile", async () => {
    const { remote, runtime, calls } = setupRemote({
      capabilities: ["session.members", "session.contextBreakdown"],
      onRequest: (method) => {
        if (method === "session.members") {
          return {
            resources: { rss: 99_000, processes: 2 },
            nativeSessionFile: "/remote/claude.jsonl",
            model: { value: "claude-opus" },
            effort: { value: null },
            usage: { value: { total: null } },
            contextUsage: { value: null },
            status: { value: "idle" },
            dead: false,
            reason: null,
            firstSeq: 0,
            lastSeq: 0,
          };
        }
        if (method === "session.contextBreakdown") {
          return { breakdown: SAMPLE_BREAKDOWN };
        }
        throw new Error(`unexpected RPC ${method}`);
      },
    });
    const session = await remote.open(
      runtime,
      {
        kind: "available",
        via: "executable",
        command: "/usr/bin/claude",
        version: "1.0.0",
      },
      { cwd: "/repo" },
      "host-1",
    );

    expect(await session.resources?.()).toEqual({ rss: 99_000, processes: 2 });
    expect(await session.nativeSessionFile?.()).toBe("/remote/claude.jsonl");
    expect(calls).not.toContain("session.contextBreakdown");

    expect(await session.contextBreakdown?.()).toEqual(SAMPLE_BREAKDOWN);
    expect(calls.filter((m) => m === "session.contextBreakdown")).toHaveLength(
      1,
    );
    remote.dispose();
  });

  it("falls back to session.members on legacy daemons and unwraps { error } instead of leaking invalid objects", async () => {
    let membersPayload: Record<string, unknown> = {
      contextBreakdown: { error: "count_tokens failed on remote host" },
      resources: { error: "procfs unavailable" },
      nativeSessionFile: { error: "no transcript file" },
      model: { value: "claude-opus" },
      effort: { value: null },
      usage: { value: { total: null } },
      contextUsage: { value: null },
      status: { value: "idle" },
      dead: false,
      reason: null,
      firstSeq: 0,
      lastSeq: 0,
    };
    const { remote, runtime, calls } = setupRemote({
      // Legacy daemon: does NOT advertise `session.contextBreakdown`.
      capabilities: ["session.members"],
      onRequest: (method) => {
        if (method === "session.members") {
          return membersPayload;
        }
        throw new Error(`unexpected RPC ${method}`);
      },
    });
    const session = await remote.open(
      runtime,
      {
        kind: "available",
        via: "executable",
        command: "/usr/bin/claude",
        version: "1.0.0",
      },
      { cwd: "/repo" },
      "host-legacy",
    );

    await expect(session.contextBreakdown?.()).rejects.toThrow(
      "count_tokens failed on remote host",
    );
    await expect(session.resources?.()).rejects.toThrow("procfs unavailable");
    await expect(session.nativeSessionFile?.()).rejects.toThrow(
      "no transcript file",
    );
    expect(calls).not.toContain("session.contextBreakdown");

    // When legacy daemon succeeds, returns the breakdown cleanly.
    membersPayload = { ...membersPayload, contextBreakdown: SAMPLE_BREAKDOWN };
    expect(await session.contextBreakdown?.()).toEqual(SAMPLE_BREAKDOWN);
    remote.dispose();
  });
});

describe("Host context sources, liveFacts.contextBreakdown and breakdown snapshot caching", () => {
  const worlds: World[] = [];
  afterEach(async () => {
    while (worlds.length > 0) {
      await expectPresent(worlds.pop()).stop();
    }
  });

  async function startTestWorld(options: {
    claudeBreakdown: () => Promise<ContextBreakdown | null>;
  }) {
    const claude = withBreakdown(
      runtimeOf("claude", (one) => {
        one.say("Claude reply");
      }),
      options.claudeBreakdown,
    );
    const codex = scriptedRuntime({
      id: "codex",
      brand: { name: "Codex", icon: null },
      turn: (one) => {
        one.say("Codex reply");
      },
    });
    const world = await World.start({
      runtimes: registryOf(claude, codex),
    });
    worlds.push(world);
    return world;
  }

  it("publishes host-injected sources and liveFacts.contextBreakdown=false for non-Claude runtimes (live and dormant)", async () => {
    const world = await startTestWorld({
      claudeBreakdown: async () => SAMPLE_BREAKDOWN,
    });
    const { project } = await world.project();
    const { agent } = await world.call<AgentResults["create"]>(
      "agents",
      "create",
      {
        name: "CodexDev",
        runtime: "codex",
        instructions: "Always verify builds before finishing.",
      },
    );
    const chat = await world.workerChat(project.id, agent.id);
    await world.call("conversations", "setSettings", { adhdMode: true });

    await world.call("conversations", "send", {
      conversationId: chat.id,
      text: "Check the repository layout",
    });
    await until(
      () =>
        world
          .timeline(chat.id)
          .some((m) => m.author === "agent" && m.status === "done"),
      "codex reply",
    );

    const sessionId = world
      .members(chat.id)
      .find((m) => m.agentId === agent.id)?.sessionId;
    expect(sessionId).toBeTruthy();
    await world.follow(`sessions.${expectPresent(sessionId)}`);

    // Live facts explicitly advertise contextBreakdown: false.
    const liveFacts = section<SessionLiveFactsView | null>(
      world.client,
      `sessions.${expectPresent(sessionId)}`,
      "liveFacts",
    );
    expect(liveFacts?.contextBreakdown).toBe(false);

    // Live query returns host-injected sources + unsupported runtime status (never empty).
    const liveReport = await world.call<SessionBreakdownResult>(
      "sessions",
      "breakdown",
      { session: expectPresent(sessionId) },
    );
    expect(liveReport.breakdown).toBeNull();
    expect(liveReport.runtimeBreakdown).toMatchObject({
      status: "unsupported",
      live: true,
      supported: false,
      cached: false,
    });
    expect(liveReport.hostSources?.basis).toBe("observed");
    expect(liveReport.hostSources?.runtime).toBe("codex");
    expect(liveReport.hostSources?.totalChars).toBeGreaterThan(0);
    const kinds = liveReport.hostSources?.sources.map((s) => s.kind) ?? [];
    expect(kinds).toContain("instructions");
    expect(kinds).toContain("briefing");

    // Changing the preference must not rewrite an observed launch snapshot.
    await world.call("conversations", "setSettings", { adhdMode: false });
    // After idle release (dormant), liveFacts becomes null but hostSources remain available.
    await world.host.product.sessions.letGo(expectPresent(sessionId));
    await until(
      () =>
        section<SessionLiveFactsView | null>(
          world.client,
          `sessions.${expectPresent(sessionId)}`,
          "liveFacts",
        ) === null,
      "dormant liveFacts",
    );

    const dormantReport = await world.call<SessionBreakdownResult>(
      "sessions",
      "breakdown",
      { session: expectPresent(sessionId) },
    );
    expect(dormantReport.breakdown).toBeNull();
    expect(dormantReport.runtimeBreakdown).toMatchObject({
      status: "unsupported",
      live: false,
      supported: false,
      cached: false,
    });
    expect(dormantReport.hostSources?.basis).toBe("observed");
    expect(
      dormantReport.hostSources?.sources.find((s) => s.kind === "instructions")
        ?.items,
    ).toEqual([{ name: "Reply style (ADHD)" }]);
  });

  it("supports live Claude breakdown, skips OAR when includeRuntime=false, caches snapshots across idle release, and surfaces live errors without dropping cache", async () => {
    let calls = 0;
    let shouldFail = false;
    const world = await startTestWorld({
      claudeBreakdown: async () => {
        calls += 1;
        if (shouldFail) {
          throw new Error("provider rate limited");
        }
        return SAMPLE_BREAKDOWN;
      },
    });
    const { project } = await world.project();
    const { agent } = await world.call<AgentResults["create"]>(
      "agents",
      "create",
      {
        name: "ClaudeDev",
        runtime: "claude",
        instructions: "Keep answers concise.",
      },
    );
    const chat = await world.workerChat(project.id, agent.id);

    await world.call("conversations", "send", {
      conversationId: chat.id,
      text: "Hello Claude",
    });
    await until(
      () =>
        world
          .timeline(chat.id)
          .some((m) => m.author === "agent" && m.status === "done"),
      "claude reply",
    );

    const sessionId = world
      .members(chat.id)
      .find((m) => m.agentId === agent.id)?.sessionId;
    expect(sessionId).toBeTruthy();
    await world.follow(`sessions.${expectPresent(sessionId)}`);

    // Live facts explicitly advertise contextBreakdown: true.
    const liveFacts = section<SessionLiveFactsView | null>(
      world.client,
      `sessions.${expectPresent(sessionId)}`,
      "liveFacts",
    );
    expect(liveFacts?.contextBreakdown).toBe(true);

    // 1. Cheap host-only read (`includeRuntime: false`) does NOT call session.contextBreakdown().
    const hostOnly = await world.call<SessionBreakdownResult>(
      "sessions",
      "breakdown",
      { session: expectPresent(sessionId), includeRuntime: false },
    );
    expect(calls).toBe(0);
    expect(hostOnly.breakdown).toBeNull();
    expect(hostOnly.runtimeBreakdown).toMatchObject({
      status: "available",
      live: true,
      supported: true,
      cached: false,
    });
    expect(hostOnly.hostSources?.sources.map((s) => s.kind)).toContain(
      "instructions",
    );

    // 2. Explicit live read calls session.contextBreakdown() once and caches the snapshot.
    const liveRead = await world.call<SessionBreakdownResult>(
      "sessions",
      "breakdown",
      { session: expectPresent(sessionId) },
    );
    expect(calls).toBe(1);
    expect(liveRead.breakdown).toEqual(SAMPLE_BREAKDOWN);
    expect(liveRead.runtimeBreakdown).toMatchObject({
      status: "live",
      live: true,
      supported: true,
      cached: false,
    });
    expect(liveRead.runtimeBreakdown?.observedAt).toBeTypeOf("number");

    // 3. Live error preserves cached snapshot AND hostSources while reporting the error message.
    shouldFail = true;
    const failedRefresh = await world.call<SessionBreakdownResult>(
      "sessions",
      "breakdown",
      { session: expectPresent(sessionId) },
    );
    expect(calls).toBe(2);
    expect(failedRefresh.breakdown).toEqual(SAMPLE_BREAKDOWN);
    expect(failedRefresh.runtimeBreakdown).toMatchObject({
      status: "cached",
      live: true,
      supported: true,
      cached: true,
      error: "provider rate limited",
    });
    expect(failedRefresh.hostSources?.sources.length).toBeGreaterThan(0);

    // 4. After idle release (dormant), returns cached snapshot without invoking runtime.
    await world.host.product.sessions.letGo(expectPresent(sessionId));
    await until(
      () =>
        section<SessionLiveFactsView | null>(
          world.client,
          `sessions.${expectPresent(sessionId)}`,
          "liveFacts",
        ) === null,
      "dormant claude liveFacts",
    );
    const dormant = await world.call<SessionBreakdownResult>(
      "sessions",
      "breakdown",
      { session: expectPresent(sessionId) },
    );
    expect(calls).toBe(2);
    expect(dormant.breakdown).toEqual(SAMPLE_BREAKDOWN);
    expect(dormant.runtimeBreakdown).toMatchObject({
      status: "cached",
      live: false,
      supported: true,
      cached: true,
    });
    expect(dormant.hostSources?.basis).toBe("observed");
  });

  it("derives configured baseline host sources for cold/pre-upgrade sessions and handles corrupt persisted JSON safely", async () => {
    const world = await startTestWorld({
      claudeBreakdown: async () => SAMPLE_BREAKDOWN,
    });
    const { project } = await world.project();
    const { agent } = await world.call<AgentResults["create"]>(
      "agents",
      "create",
      {
        name: "ColdCodex",
        runtime: "codex",
        instructions: "Follow repository guidelines strictly.",
      },
    );
    const chat = await world.workerChat(project.id, agent.id);

    // Create a cold session row directly via Sessions.ensure without ever opening the runtime.
    const record = world.host.product.sessions.ensure(
      agent,
      chat.id,
      project.path,
    );

    await world.call("conversations", "setSettings", { adhdMode: true });
    // Baseline read on never-opened session returns configured host sources.
    const baseline = await world.call<SessionBreakdownResult>(
      "sessions",
      "breakdown",
      { session: record.id },
    );
    expect(baseline.hostSources?.basis).toBe("configured");
    expect(
      baseline.hostSources?.sources.find((s) => s.kind === "instructions")
        ?.items,
    ).toEqual([{ name: "Reply style (ADHD)" }]);
    expect(baseline.runtimeBreakdown).toMatchObject({
      status: "unsupported",
      live: false,
      supported: false,
      cached: false,
    });

    // Corrupt persisted JSON is treated as unknown (never throws, falls back to configured baseline).
    world.host.store.run(
      "UPDATE session SET context_sources_json = '{not-json', context_breakdown_json = '{bad' WHERE id = ?",
      record.id,
    );
    const afterCorrupt = await world.call<SessionBreakdownResult>(
      "sessions",
      "breakdown",
      { session: record.id },
    );
    expect(afterCorrupt.breakdown).toBeNull();
    expect(afterCorrupt.hostSources?.basis).toBe("configured");
    expect(afterCorrupt.hostSources?.sources.map((s) => s.kind)).toContain(
      "instructions",
    );
  });
});
