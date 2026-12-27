/*
 * What a member's line says, as a client reads it from a session (`sessions/context.ts`, and the
 * `context`, `spend` and `rate` sections of `sessions/index.ts`): how full the model's context
 * is, what the session spent, and how fast the model writes.
 */
import { expectPresent } from "../../../test/expect-present";
import {
  type AgentMessage,
  type ContextReading,
  type GenerationRate,
  type MemberSpend,
  contextReason,
} from "@yuki/client-contracts";

import { describe, expect, it } from "vitest";
import { section, until } from "./client";
import { Live, type SessionRecord } from "../src/sessions";
import { SessionContext, type ContextSaved } from "../src/sessions/context";
import { puppet, registryOf, type Say, World } from "./world";

const view = (reading: SessionContext): ContextReading => reading.reading();

/** A reading under test: what it keeps goes to `saved`, and its clock is fixed. */
function context(
  options: {
    runtime?: string;
    model?: string;
    saved?: ContextSaved | null;
  } = {},
) {
  const saved: ContextSaved[] = [];
  let model = options.model ?? "claude:m-1";
  const reading = new SessionContext({
    session: "s1",
    runtime: options.runtime ?? "claude",
    model: () => model,
    saved: options.saved ?? null,
    save: (next) => {
      saved.push(next);
    },
    now: () => 1000,
  });
  return { reading, saved, rename: (next: string) => (model = next) };
}

/** A usage report's context: how many tokens the model's last call held, and how many it can. */
const full = (
  tokens: number,
  contextWindow: number | null = 200_000,
  percent: number | null = null,
) => ({
  tokens,
  contextWindow,
  percent,
});

const kept: ContextSaved = {
  model: "claude:m-1",
  used: 12_000,
  window: 200_000,
  observedAt: 2000,
  compactedAt: null,
  reason: null,
};

describe("how full the context is", () => {
  it("says there is no reading until the runtime gives one, and takes none outside a run", () => {
    const { reading, saved } = context();
    expect(view(reading)).toMatchObject({
      model: "claude:m-1",
      used: null,
      window: null,
      reason: "missing",
      runId: null,
      observation: "last-observed",
    });
    reading.sample(full(1000), 2000, 2000);
    // A report is the runtime's word on a run; with none under way it is nobody's.
    expect(view(reading).reason).toBe("missing");
    expect(saved).toEqual([]);
  });

  it("takes the runtime's report while a run is under way, and keeps it when the run ends", () => {
    const { reading, saved } = context();
    reading.start("run-1");
    // The run's own first report is awaited: until then the last reading stands.
    expect(view(reading).observation).toBe("last-observed");
    reading.sample(full(12_000), 2000, 2000);
    expect(view(reading)).toEqual({
      session: "s1",
      source: "oar",
      model: "claude:m-1",
      used: 12_000,
      window: 200_000,
      observedAt: 2000,
      compactedAt: null,
      reason: null,
      runId: "run-1",
      observation: "live",
    });
    // What a page checks of it holds.
    expect(contextReason(reading.reading())).toBeNull();
    expect(saved).toEqual([]);
    reading.end();
    expect(view(reading)).toMatchObject({
      observation: "last-observed",
      runId: null,
      used: 12_000,
    });
    expect(saved).toEqual([kept]);
  });

  it("tells a kept reading again after a restart, but not one read under another model", () => {
    expect(view(context({ saved: kept }).reading)).toMatchObject({
      used: 12_000,
      window: 200_000,
      reason: null,
      observation: "last-observed",
    });
    expect(
      view(context({ saved: kept, model: "claude:m-2" }).reading),
    ).toMatchObject({
      model: "claude:m-2",
      used: null,
      window: null,
      reason: "model",
    });
  });

  it("empties the reading when the runtime compacts, until it reports again", () => {
    const { reading, saved } = context();
    reading.start("run-1");
    reading.sample(full(12_000), 2000, 2000);
    reading.compacted(3000, true);
    expect(view(reading)).toMatchObject({
      used: null,
      window: null,
      reason: "compacted",
    });
    // A boundary is kept at once: it must outlive what comes next.
    expect(saved.at(-1)).toMatchObject({
      reason: "compacted",
      observedAt: 3000,
      compactedAt: 3000,
    });
    reading.sample(full(2000), 4000, 4000);
    expect(view(reading)).toMatchObject({
      used: 2000,
      reason: null,
      compactedAt: 3000,
    });
  });

  it("gives the reading to the model the runtime names, and holds it until that model reports", () => {
    const { reading, rename } = context();
    reading.start("run-1");
    reading.sample(full(12_000), 2000, 2000);
    rename("claude:m-2");
    reading.remodel(3000);
    expect(view(reading)).toMatchObject({
      model: "claude:m-2",
      used: null,
      reason: "model",
    });
    reading.sample(full(500), 4000, 4000);
    expect(view(reading)).toMatchObject({
      model: "claude:m-2",
      used: 500,
      reason: null,
    });
  });

  it("keeps a reading through an empty report or an old one, and marks one that contradicts itself", () => {
    const { reading } = context();
    reading.start("run-1");
    reading.sample(full(12_000), 2000, 2000);
    // Right after a compaction the runtime knows nothing yet: that is no replacement.
    reading.sample(full(0, null), 2500, 2500);
    reading.sample(full(999), 1500, 1500);
    expect(view(reading)).toMatchObject({
      used: 12_000,
      window: 200_000,
      observedAt: 2000,
      reason: null,
    });
    // Tokens that are not the percentage the runtime gave for them are not shown as a share.
    reading.sample(full(100, 200_000, 50), 3000, 3000);
    expect(view(reading)).toMatchObject({ used: 100, reason: "inconsistent" });
  });

  it("reads Codex and Claude Code as their reports are known to come", () => {
    // Codex reports no window until its turn ends: its running input is not a reading then.
    const codex = context({ runtime: "codex" });
    codex.reading.start("run-1");
    codex.reading.sample(full(5000, null), 2000, 2000);
    expect(view(codex.reading)).toMatchObject({
      used: null,
      window: null,
      reason: "missing",
    });
    codex.reading.sample(full(5000, 400_000), 3000, 3000);
    expect(view(codex.reading)).toMatchObject({
      used: 5000,
      window: 400_000,
      reason: null,
    });
    // Claude Code's reports between its turns carry no tokens: only a real reading is one.
    const claude = context();
    claude.reading.start("run-1");
    claude.reading.sample(full(0, 200_000, 0), 2000, 2000);
    expect(view(claude.reading)).toMatchObject({
      reason: "missing",
      observedAt: 1000,
    });
    // Anywhere else an empty context is a reading: nothing is in it.
    const pi = context({ runtime: "pi" });
    pi.reading.start("run-1");
    pi.reading.sample(full(0, 200_000, 0), 2000, 2000);
    expect(view(pi.reading)).toMatchObject({
      used: 0,
      window: 200_000,
      reason: null,
    });
  });
});

const record = (runtime = "pi"): SessionRecord => ({
  id: "s1",
  agentId: "a1",
  conversationId: "c1",
  projectId: null,
  taskId: null,
  purpose: "chat",
  runtime,
  nativeId: null,
  cwd: "/tmp",
  model: null,
  retired: false,
  createdAt: 0,
  updatedAt: 0,
  lastSeq: 0,
  context: null,
  remoteSeq: null,
});

/** An open runtime session on the puppet: what it commits and keeps is collected. */
function open(p: ReturnType<typeof puppet>, runtime?: string) {
  const commits: AgentMessage[] = [];
  const contexts: ContextSaved[] = [];
  const live = new Live({
    record: record(runtime),
    session: p.session,
    resumed: false,
    instructed: false,
    warn: () => undefined,
    onCommit: (_live, rows) => {
      commits.push(...rows);
    },
    onChange: () => undefined,
    onIdle: () => undefined,
    onContext: (_live, saved) => {
      contexts.push(saved);
    },
  });
  return { live, commits, contexts };
}

const end = (
  emit: (event: Say, record?: number) => void,
  entryRecord?: number,
) => {
  emit({ kind: "turn_ended", outcome: { kind: "completed" } }, entryRecord);
};

/**
 * A Claude Code result frame, as recorded against Claude Code 2.1.332 on a model that reports its
 * usage with the result only: what the turn's calls held, and the window the runtime names.
 */
const resultOf = (model: string, turns = 1) => ({
  type: "result",
  subtype: "success",
  num_turns: turns,
  usage: {
    input_tokens: 13_451,
    cache_read_input_tokens: 512,
    cache_creation_input_tokens: 0,
    output_tokens: 26,
  },
  modelUsage: { [model]: { contextWindow: 512_000 } },
});

/** The report that ends such a turn: oar's own reading out of the assistant frames, which hold nothing. */
const EMPTY: Say = {
  kind: "usage",
  usage: {
    tokens: { input: 13_963, output: 26, cacheRead: 512 },
    context: full(0, 512_000, 0),
  },
};

/** A promise a script waits on until the test lets it go on. */
function gate() {
  let open!: () => void;
  const held = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { held, open };
}

describe("an open runtime session", () => {
  it("returns a stable outcome for each accepted input, even after withdrawal", async () => {
    const p = puppet();
    Object.assign(p.session, {
      queue: async (text: string) => {
        if (text === "throws") {
          throw new Error("offline");
        }
        return { kind: text === "reject" ? "rejected" : "accepted" };
      },
      withdraw: async () => ({ kind: "accepted" }),
    });
    const { live } = open(p);
    for (const id of ["reject", "throws"]) {
      expect(await live.enqueue(id, id)).toBeUndefined();
    }
    const later = await live.enqueue("later", "a");
    expect((await live.enqueue("later", "a"))?.done).toBe(later?.done);
    expect(await live.withdrawHold("a")).toBe(true);
    await expect(later?.done).resolves.toMatchObject({
      end: { status: "aborted" },
    });
    const waiting = (await live.enqueue("soon", "b"))?.done;
    expect(await live.withdrawHold("b")).toBe(true);
    await expect(waiting).resolves.toMatchObject({
      end: { status: "aborted" },
    });
    expect(waiting).not.toBe(later?.done);
  });

  it("keeps the outcome of a finished queued turn with its caller", async () => {
    const p = puppet();
    Object.assign(p.session, { queue: async () => ({ kind: "accepted" }) });
    const { live } = open(p);
    const started = gate();
    const release = gate();
    p.play(async (emit) => {
      started.open();
      await release.held;
      end(emit);
      emit({ kind: "text_delta", text: "second", messageId: "m2" });
      end(emit);
    });
    const first = live.prompt("first");
    await started.held;
    const queued = await live.enqueue("queued", "q");
    release.open();
    await first;
    await expect(queued?.done).resolves.toMatchObject({
      end: { status: "completed" },
    });
  });

  it("shows a Codex follow-up reported by the child until the parent settles it", async () => {
    const p = puppet("codex");
    const { live } = open(p, "codex");
    let say: (body: Say) => void = () => {};
    p.play((emit) => {
      say = emit;
      emit({
        kind: "task_started",
        taskId: "child",
        childSessionId: "child",
        taskType: "agent",
      });
      emit({ kind: "task_ended", taskId: "child", status: "completed" });
      end(emit);
    });
    try {
      await live.prompt("delegate");
      say({
        kind: "task_updated",
        sessionId: "child",
        taskId: "child",
        status: "running",
      });
      expect(live.nativeChildren.view()).toMatchObject([{ status: "running" }]);
      say({ kind: "task_ended", taskId: "child", status: "completed" });
      expect(live.hasWork).toBe(false);
    } finally {
      await live.release();
    }
  });

  it("protects Claude children and shell tasks from idle cleanup after the parent ends", async () => {
    const p = puppet("claude");
    const { live } = open(p, "claude");
    let say: (body: Say) => void = () => {};
    p.play((emit) => {
      say = emit;
      emit({
        kind: "task_started",
        taskId: "a",
        taskType: "agent",
        background: true,
      });
      emit({
        kind: "task_started",
        taskId: "b",
        taskType: "shell",
        background: true,
      });
      end(emit);
    });
    try {
      await live.prompt("delegate");
      expect(live.running).toBe(false);
      expect(live.hasWork).toBe(true);
      say({
        kind: "task_ended",
        taskId: "a",
        status: "completed",
        summary: "Done",
      });
      expect(live.hasWork).toBe(true);
      say({ kind: "task_ended", taskId: "b", status: "stopped" });
      expect(live.hasWork).toBe(false);
      expect(live.nativeChildren.view()).toMatchObject([
        { status: "completed", summary: "Done" },
      ]);
    } finally {
      await live.release();
    }
  });

  it("shows a Vibe child after the parent turn, converges its status on turn end, and keeps a listed query from creating one", async () => {
    const p = puppet("vibe");
    const { live } = open(p, "vibe");
    let say: (body: Say) => void = () => {};
    p.play((emit) => {
      say = emit;
      emit({
        kind: "tool_call_started",
        callId: "list-1",
        tool: "Listing subagents",
      });
      emit({
        kind: "tool_call_ended",
        callId: "list-1",
        content: [{ type: "text", text: "Listed subagents" }],
        result: "ok",
      });
      emit({
        kind: "task_started",
        taskId: "spawn-1",
        taskType: "agent",
        toolCallId: "spawn-1",
        childSessionId: "child-1",
        description: "Reply with pong.",
        nativeType: "explore",
        background: true,
      });
    });
    try {
      const turn = live.prompt("delegate");
      await until(
        () => live.nativeChildren.view().length === 1,
        "vibe child visible during parent turn",
      );
      expect(live.nativeChildren.view()).toMatchObject([
        {
          name: "Reply with pong.",
          status: "running",
          background: true,
        },
      ]);
      end(say);
      await turn;
      expect(live.running).toBe(false);
      expect(live.hasWork).toBe(false);
      expect(live.nativeChildren.view()).toMatchObject([
        {
          name: "Reply with pong.",
          status: "completed",
          background: true,
        },
      ]);
    } finally {
      await live.release();
    }
  });

  it("writes the runtime's messages under the model it named, in the run that named it", async () => {
    const p = puppet("claude");
    const { live, commits } = open(p, "claude");
    p.play((emit) => {
      emit({ kind: "model", model: "glm-5.4" });
      emit({ kind: "text_delta", text: "pong", messageId: "m1" });
      emit({ kind: "usage", usage: { tokens: { input: 10, output: 2 } } });
      end(emit);
    });
    expect(await live.prompt("ping")).toMatchObject({
      end: { status: "completed" },
    });
    expect(
      commits.filter((row) => row.role === "assistant").map((row) => row.model),
    ).toEqual(["glm-5.4"]);
    expect(live.model).toBe("glm-5.4");
  });

  it("tells how full the context is as the runtime reports it, and keeps the reading", async () => {
    const p = puppet("claude");
    const turn = gate();
    const { live, contexts } = open(p, "claude");
    p.play(async (emit) => {
      // Between its turns Claude Code reports no tokens: not a reading.
      emit({
        kind: "usage",
        usage: {
          tokens: { input: 100, output: 0 },
          context: full(0, 200_000, 0),
        },
      });
      emit({ kind: "model", model: "glm-5.4" });
      emit({ kind: "usage", usage: { context: full(15_000, 200_000, 7.5) } });
      await turn.held;
      end(emit);
    });
    const run = live.prompt("ping");
    await until(() => live.context().used === 15_000, "the reading");
    expect(live.context()).toMatchObject({
      session: "s1",
      model: "claude:glm-5.4",
      used: 15_000,
      window: 200_000,
      reason: null,
      observation: "live",
    });
    expect(contextReason(live.context())).toBeNull();
    // A boundary is kept at once, as it must outlive what comes next (the runtime named a model
    // other than the one asked for); a reading is the run's own until the run ends.
    expect(contexts).toEqual([
      {
        model: "claude:glm-5.4",
        used: null,
        window: null,
        observedAt: expect.any(Number),
        compactedAt: null,
        reason: "model",
      },
    ]);
    turn.open();
    await run;
    expect(live.context()).toMatchObject({
      observation: "last-observed",
      runId: null,
      used: 15_000,
    });
    expect(contexts.at(-1)).toEqual({
      model: "claude:glm-5.4",
      used: 15_000,
      window: 200_000,
      observedAt: expect.any(Number),
      compactedAt: null,
      reason: null,
    });
  });

  it("reads Claude Code's context from the frame that ends its turn, when its report carries none", async () => {
    // What the runtime says, either way round: the frame before the events read out of it, or after.
    for (const frameFirst of [true, false]) {
      const p = puppet("claude");
      const { live, contexts } = open(p, "claude");
      const record = 18;
      p.play((emit, frame) => {
        emit({ kind: "model", model: "glm-5.4" });
        frame({
          type: "assistant",
          message: {
            model: "glm-5.4",
            usage: { input_tokens: 0, output_tokens: 0 },
          },
        });
        const resultFrame = (): void => {
          frame(resultOf("glm-5.4"), [], record);
        };
        const report = (): void => {
          emit(EMPTY, record);
        };
        if (frameFirst) {
          resultFrame();
          report();
          end(emit, record);
        } else {
          report();
          end(emit, record);
          resultFrame();
        }
      });
      await live.prompt("ping");
      // The turn held one model call: its input (cache read included) out of the model's window.
      expect(
        live.context(),
        frameFirst ? "frame first" : "frame last",
      ).toMatchObject({
        model: "claude:glm-5.4",
        used: 13_963,
        window: 512_000,
        reason: null,
        runId: null,
        observation: "last-observed",
      });
      expect(contexts.at(-1)).toEqual({
        model: "claude:glm-5.4",
        used: 13_963,
        window: 512_000,
        observedAt: expect.any(Number),
        compactedAt: null,
        reason: null,
      });
    }
  });

  it("has no reading for a Claude Code turn that made more than one call, and says so", async () => {
    const p = puppet("claude");
    const { live } = open(p, "claude");
    p.play((emit, frame) => {
      emit({ kind: "model", model: "glm-5.4" });
      frame({ type: "assistant", message: { model: "glm-5.4" } });
      frame(resultOf("glm-5.4"), [], 18);
      emit(EMPTY, 18);
      end(emit, 18);
    });
    await live.prompt("ping");
    expect(live.context()).toMatchObject({ used: 13_963, reason: null });
    // The next turn ran a tool between two calls: its result sums both, which is no one context.
    p.play((emit, frame) => {
      frame({ type: "assistant", message: { model: "glm-5.4" } });
      frame({ type: "assistant", message: { model: "glm-5.4" } }, [
        { kind: "tool_call_started", callId: "c1", tool: "Bash", input: "{}" },
      ]);
      frame(resultOf("glm-5.4", 2), [], 40);
      emit(EMPTY, 40);
      end(emit, 40);
    });
    await live.prompt("and now");
    expect(live.context()).toMatchObject({
      used: null,
      window: null,
      reason: "missing",
    });
  });

  it("says how fast the model writes while it writes and once a message ended, and nothing once the run is over", async () => {
    const p = puppet("pi");
    const estimated = gate();
    const measured = gate();
    const { live } = open(p);
    p.play(async (emit) => {
      // 400 characters is about 100 tokens.
      emit({ kind: "text_delta", text: "a".repeat(400), messageId: "m1" });
      await new Promise((resolve) => {
        setTimeout(resolve, 320);
      });
      emit({ kind: "text_delta", text: "b".repeat(400), messageId: "m1" });
      await estimated.held;
      // The message ends with its call: what the runtime reported says how fast it was.
      emit({ kind: "usage", usage: { tokens: { input: 100, output: 120 } } });
      emit({
        kind: "tool_call_started",
        callId: "c1",
        tool: "Bash",
        input: "{}",
      });
      emit({
        kind: "tool_call_ended",
        callId: "c1",
        content: [{ type: "text", text: "ok" }],
        result: "ok",
      });
      await measured.held;
      // Another message begins: its rate is measured from nothing.
      emit({ kind: "text_delta", text: "done", messageId: "m2" });
      end(emit);
    });
    const run = live.prompt("ping");
    expect(live.rate()).toBeNull();
    await until(() => live.rate()?.basis === "estimate", "the estimate");
    // About 200 tokens over the better part of a third of a second.
    const estimate = live.rate() as GenerationRate;
    expect(estimate.tokensPerSec).toBeGreaterThan(400);
    expect(estimate.tokensPerSec).toBeLessThan(1200);
    estimated.open();
    await until(() => live.rate()?.basis === "measured", "the measured rate");
    // 120 reported tokens over the same while.
    const fact = live.rate() as GenerationRate;
    expect(fact.tokensPerSec).toBeGreaterThan(200);
    expect(fact.tokensPerSec).toBeLessThan(1000);
    measured.open();
    await run;
    expect(live.rate()).toBeNull();
  });
});

describe("a member's session, as a client reads it over the wire", () => {
  it("says what it spent, with a counter nobody reported left out, and how full its context is", async () => {
    const p = puppet();
    const world = await World.start({ runtimes: registryOf(p.runtime) });
    try {
      const { agent, conversation } = await world.freeChat("Ada", "pi");
      const turn = gate();
      p.play(async (emit) => {
        await turn.held;
        emit({ kind: "model", model: "puppet-7" });
        emit({ kind: "text_delta", text: "one", messageId: "m1" });
        emit({
          kind: "usage",
          usage: {
            tokens: { input: 1100, output: 40, cacheRead: 1000 },
            context: full(1140, 10_000, 11.4),
          },
        });
        end(emit);
      });
      const first = await world.send({
        conversationId: conversation.id,
        text: "hi",
      });
      const sessionId = await world.session(conversation.id, agent.id);
      const read = <T>(name: string): T | undefined =>
        section<T>(world.client, `sessions.${sessionId}`, name);
      // The run is under way and the runtime has said nothing yet.
      expect(read("spend")).toEqual({ input: null, output: null, cache: null });
      expect(read<ContextReading>("context")).toMatchObject({
        model: "pi:default",
        used: null,
        reason: "missing",
      });

      turn.open();
      await world.settled(
        conversation.id,
        expectPresent(first.replies[0]).id,
        "done",
      );
      // A session's own sections follow a moment after the reply that ran in it.
      await until(
        () => read<MemberSpend>("spend")?.input !== null,
        "what was spent",
      );
      expect(read<MemberSpend>("spend")).toEqual({
        input: { value: 100, coverage: "complete" },
        output: { value: 40, coverage: "complete" },
        cache: { value: 1000, coverage: "complete" },
      });
      // How full the context was when the runtime last said, and under which model.
      expect(read<ContextReading>("context")).toMatchObject({
        session: sessionId,
        source: "oar",
        model: "pi:puppet-7",
        used: 1140,
        window: 10_000,
        reason: null,
        runId: null,
        observation: "last-observed",
      });
      expect(read("rate")).toBeNull();

      // oar's totals run on: a message costs what they grew by. One that does not tell the cache
      // apart leaves that sum partial, not zeroed.
      p.play((emit) => {
        emit({ kind: "text_delta", text: "two", messageId: "m2" });
        emit({
          kind: "usage",
          usage: { tokens: { input: 1600, output: 50 } },
        });
        end(emit);
      });
      const second = await world.send({
        conversationId: conversation.id,
        text: "again",
      });
      await world.settled(
        conversation.id,
        expectPresent(second.replies[0]).id,
        "done",
      );
      await until(
        () => read<MemberSpend>("spend")?.input?.value === 600,
        "the second message's cost",
      );
      expect(read<MemberSpend>("spend")).toEqual({
        input: { value: 600, coverage: "complete" },
        output: { value: 50, coverage: "complete" },
        cache: { value: 1000, coverage: "partial" },
      });
      // The model the runtime named is the model its messages were written under.
      expect(
        world
          .transcript(sessionId)
          .filter((entry) => entry.message.role === "assistant")
          .map((entry) => (entry.message as { model: string }).model),
      ).toEqual(["puppet-7", "puppet-7"]);
    } finally {
      await world.stop();
    }
  });

  it("tells a reading again after a restart, as the last one observed", async () => {
    const p = puppet();
    let world = await World.start({ runtimes: registryOf(p.runtime) });
    const dataDir = world.dataDir;
    let sessionId = "";
    let conversationId = "";
    let agentId = "";
    try {
      const { agent, conversation } = await world.freeChat("Ada", "pi");
      conversationId = conversation.id;
      agentId = agent.id;
      p.play((emit) => {
        emit({ kind: "model", model: "puppet-7" });
        emit({ kind: "text_delta", text: "one", messageId: "m1" });
        emit({
          kind: "usage",
          usage: {
            tokens: { input: 1100, output: 40 },
            context: full(1140, 10_000, 11.4),
          },
        });
        end(emit);
      });
      const sent = await world.send({ conversationId, text: "hi" });
      await world.settled(
        conversationId,
        expectPresent(sent.replies[0]).id,
        "done",
      );
      sessionId = await world.session(conversationId, agentId);
      await until(
        () =>
          section<ContextReading>(
            world.client,
            `sessions.${sessionId}`,
            "context",
          )?.used === 1140,
        "the reading",
      );
    } finally {
      // The client and the host close; the directory stays, as a restart leaves it.
      await world.halt();
    }
    world = await World.start({ runtimes: registryOf(p.runtime), dataDir });
    try {
      // As a client that opened afresh: it follows the conversation, then its member's session.
      world.client.wire.subscribe(`conversations.${conversationId}`);
      expect(await world.session(conversationId, agentId)).toBe(sessionId);
      const reading = section<ContextReading>(
        world.client,
        `sessions.${sessionId}`,
        "context",
      );
      expect(reading).toMatchObject({
        session: sessionId,
        model: "pi:puppet-7",
        used: 1140,
        window: 10_000,
        reason: null,
        runId: null,
        observation: "last-observed",
      });
      // What it spent is still counted (the report told no cache apart).
      expect(
        section<MemberSpend>(world.client, `sessions.${sessionId}`, "spend"),
      ).toEqual({
        input: { value: 1100, coverage: "complete" },
        output: { value: 40, coverage: "complete" },
        cache: null,
      });
    } finally {
      await world.stop();
    }
  });
});
