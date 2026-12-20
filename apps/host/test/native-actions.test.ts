import { readFileSync, statSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { Runtime, SessionOptions } from "@botiverse/oar";
import { describe, expect, it } from "vitest";
import { structuredRequest } from "../src/sessions/structured";
import { World, registryOf, runtimeOf, puppet, gated, until } from "./world";

const objectSchema = {
  type: "object",
  properties: { value: { type: "string" } },
  required: ["value"],
  additionalProperties: false,
};
const schema = JSON.stringify(objectSchema);

async function runningChat(runtime: Runtime) {
  const world = await World.start({ runtimes: registryOf(runtime) });
  try {
    const { conversation, agent } = await world.freeChat("Ada", runtime.id);
    const first = await world.send({
      conversationId: conversation.id,
      text: "First message",
    });
    await world.settled(conversation.id, first.replies[0]!.id, "done");
    const session = await world.session(conversation.id, agent.id);
    return {
      world,
      session,
      conversation,
      agent,
      firstId: first.replies[0]!.id,
    };
  } catch (error) {
    await world.stop();
    throw error;
  }
}

describe("native actions on a chat member", () => {
  it.each(["codex", "claude"])(
    "asks global Leader BTW in a restricted %s turn without tools or resume",
    async (id) => {
      const original = runtimeOf(id, (turn) =>
        turn.say(
          turn.input.includes("separate question") ? "separate answer" : "done",
        ),
      );
      const opened: SessionOptions[] = [];
      const { world, session, conversation } = await runningChat({
        ...original,
        session: async (installation, options, context) => {
          opened.push(options);
          return original.session(installation, options, context);
        },
      });
      try {
        await world.call("conversations", "setGlobalLeader", {
          conversationId: conversation.id,
        });
        const source = world.host.product.sessions.require(session);
        expect(
          await world.call("sessions", "nativeActions", { session }),
        ).toMatchObject({ sideQuestion: true });
        expect(
          await world.call("sessions", "sideQuestion", {
            session,
            question: "separate question",
          }),
        ).toMatchObject({ answer: "separate answer" });
        const last = opened.at(-1);
        expect(last?.resume).toBeUndefined();
        expect(last?.mcpServers ?? []).toEqual([]);
        expect(last?.launchArgs).toContain(
          id === "claude" ? "--restricted" : "--strict-config",
        );
        expect(world.host.product.sessions.require(session).lastSeq).toBe(
          source.lastSeq,
        );
        expect(world.members(conversation.id)[0]?.sessionId).toBe(session);
      } finally {
        await world.stop();
      }
    },
  );

  it("keeps the global Leader reply running while BTW answers separately", async () => {
    const gate = gated("main still running");
    let started = false;
    const runtime = runtimeOf("codex", async (turn) => {
      if (turn.input.includes("private question")) turn.say("private answer");
      else {
        started = true;
        await gate.turn(turn);
      }
    });
    const world = await World.start({ runtimes: registryOf(runtime) });
    try {
      const { agent, conversation } = await world.freeChat("Ada", runtime.id);
      const conversationId = conversation.id;
      await world.call("conversations", "setGlobalLeader", { conversationId });
      const sent = await world.send({ conversationId, text: "main question" });
      const session = await world.session(conversationId, agent.id);
      const reply = sent.replies[0]!.id;
      await until(() => started, "main reply to start");
      expect(
        await world.call("sessions", "sideQuestion", {
          session,
          question: "private question",
        }),
      ).toEqual({ answer: "private answer" });
      expect(world.members(conversationId)[0]?.status).toBe("working");
      gate.release();
      await world.settled(conversationId, reply, "done");
      expect(
        world
          .timeline(conversationId)
          .map((row) => row.text)
          .join(" "),
      ).not.toContain("private");
    } finally {
      gate.release();
      await world.stop();
    }
  });

  it("uses the session id and cwd of the source and keeps side answers out of the chat", async () => {
    const original = runtimeOf("claude", (turn) => turn.say("done"));
    const { world, session, conversation } = await runningChat({
      ...original,
      sessionCapabilities: () => ({ sideQuestion: true }),
      sideQuestion: async (_installation, options) => ({
        kind: "ok",
        answer: [options.question, options.sessionId, options.cwd].join("/"),
        usage: { input: 10, output: 5 },
      }),
    });
    try {
      const source = world.host.product.sessions.require(session);
      const before = world.members(conversation.id);
      expect(
        await world.call("sessions", "sideQuestion", {
          session,
          question: "why?",
          cwd: "/elsewhere",
          sessionId: "other",
        }),
      ).toEqual({
        answer: "why?/" + source.nativeId + "/" + source.cwd,
        usage: { input: 10, output: 5 },
      });
      expect(world.members(conversation.id)).toEqual(before);
      expect(world.host.product.sessions.require(session).lastSeq).toBe(
        source.lastSeq,
      );
    } finally {
      await world.stop();
    }
  });

  it("forks through the selected reply and refuses a missing reply instead of copying later turns", async () => {
    const branch = runtimeOf("codex", (t) => t.say("ok"));
    const source = puppet("codex");
    let turn = 0;
    source.play((emit) =>
      emit({
        kind: "turn_ended",
        outcome: { kind: "completed" },
        forkAnchor: "t-" + ++turn,
      }),
    );
    const opened: SessionOptions[] = [];
    const { world, session, conversation, firstId } = await runningChat({
      ...source.runtime,
      refusedSessionOptions: {},
      session: async (installation, options, context) => {
        if (!options.fork) return source.session;
        opened.push(options);
        const { fork, resume, ...fresh } = options;
        return branch.session(installation, fresh, context);
      },
    });
    try {
      const next = await world.send({
        conversationId: conversation.id,
        text: "Second",
      });
      await world.settled(conversation.id, next.replies[0]!.id, "done");
      const fork = (messageId: string) =>
        world.call("sessions", "fork", { session, name: "Branch", messageId });
      await fork(firstId);
      expect(opened[0]?.fork).toEqual({ through: "t-1" });
      await expect(fork("missing")).rejects.toThrow();
      expect(opened).toHaveLength(1);
    } finally {
      await world.stop();
    }
  });

  it("continues on the native fork while the source keeps its own session", async () => {
    const original = runtimeOf("claude", (turn) => turn.say("done"));
    const opened: SessionOptions[] = [];
    const { world, session, conversation, agent } = await runningChat({
      ...original,
      refusedSessionOptions: {},
      sessionCapabilities: () => ({}),
      session: async (installation, options, context) => {
        opened.push(options);
        const { fork, resume, ...fresh } = options;
        return original.session(installation, fresh, context);
      },
    });
    try {
      const source = world.host.product.sessions.require(session);
      const child = await world.call<{ conversationId: string }>(
        "sessions",
        "fork",
        { session, name: "Another idea" },
      );
      expect(opened.find((o) => o.fork)).toMatchObject({
        cwd: source.cwd,
        resume: source.nativeId,
        fork: {},
      });
      world.client.wire.subscribe("conversations." + child.conversationId);
      const branch = await world.session(child.conversationId, agent.id);
      const record = world.host.product.sessions.require(branch);
      expect(record.nativeId).not.toBe(source.nativeId);
      const sent = await world.send({
        conversationId: child.conversationId,
        text: "Continue",
      });
      await world.settled(child.conversationId, sent.replies[0]!.id, "done");
      expect(
        world.host.product.sessions.require(branch).lastSeq,
      ).toBeGreaterThan(0);
      expect(world.members(conversation.id)[0]?.sessionId).toBe(session);
      expect(world.host.product.sessions.require(session).lastSeq).toBe(
        source.lastSeq,
      );
    } finally {
      await world.stop();
    }
  });

  it("rejects an unsupported fork without leaving a chat and refuses retired sources", async () => {
    const { world, session, conversation } = await runningChat(
      runtimeOf("claude", (turn) => turn.say("done")),
    );
    try {
      const count = () => world.host.product.engine.conversations.list().length;
      const before = count();
      expect(
        await world.call("sessions", "nativeActions", { session }),
      ).toMatchObject({ fork: false, sideQuestion: false });
      await expect(
        world.call("sessions", "fork", { session, name: "No fork" }),
      ).rejects.toThrow();
      expect(count()).toBe(before);
      await expect(
        world.call("sessions", "sideQuestion", { session, question: "why?" }),
      ).rejects.toThrow();
      await world.call("conversations", "resetContext", {
        conversationId: conversation.id,
        scope: "project",
      });
      await expect(
        world.call("sessions", "nativeActions", { session }),
      ).rejects.toThrow();
    } finally {
      await world.stop();
    }
  });

  it("passes the schema into a separate session and checks a native structured result", async () => {
    const plain = runtimeOf("claude", (turn) => turn.say("done"));
    const structured = puppet("claude");
    structured.play((emit) =>
      emit({
        kind: "turn_ended",
        outcome: { kind: "completed", structuredOutput: { value: "native" } },
      }),
    );
    const { world, session } = await runningChat({
      ...plain,
      session: async (installation, options, context) => {
        if (options.outputSchema) {
          expect(options.outputSchema).toEqual(objectSchema);
          expect(options.resume).toBeUndefined();
          return structured.session;
        }
        return plain.session(installation, options, context);
      },
    });
    try {
      const reply = await world.call<{ json: string }>(
        "sessions",
        "structuredOutput",
        { session, prompt: "Please summarize", schema },
      );
      expect(JSON.parse(reply.json)).toEqual({ value: "native" });
    } finally {
      await world.stop();
    }
  });

  it("supports Codex's JSON text and rejects malformed or mismatched output", async () => {
    const { world, session } = await runningChat(
      runtimeOf("codex", (turn) =>
        turn.say(turn.input === "bad" ? "{}" : '{"value":"text"}'),
      ),
    );
    try {
      const reply = await world.call<{ json: string }>(
        "sessions",
        "structuredOutput",
        { session, prompt: "ok", schema },
      );
      expect(JSON.parse(reply.json)).toEqual({ value: "text" });
      await expect(
        world.call("sessions", "structuredOutput", {
          session,
          prompt: "bad",
          schema,
        }),
      ).rejects.toThrow();
    } finally {
      await world.stop();
    }
  });

  it("checks nested values and rejects unsupported keyword and shape combinations", () => {
    const request = structuredRequest(
      JSON.stringify({
        ...objectSchema,
        properties: { value: { type: "array", items: { type: "integer" } } },
      }),
    );
    expect(request.result({ value: [1] })).toContain("1");
    expect(() => request.result({ value: [1.2] })).toThrow();
    expect(() => request.result({ value: [1], extra: true })).toThrow();
    expect(() => request.result(null, '{"value":[1]}', "codex")).toThrow();
    expect(request.result(undefined, '{"value":[1]}', "codex")).toContain("1");
    expect(() => request.result(undefined, '{"value":[1]}', "claude")).toThrow(
      "The model did not return the requested JSON structure",
    );
    expect(() => request.result(undefined, '{"value":[1]}')).toThrow(
      "The model did not return the requested JSON structure",
    );
    expect(() =>
      structuredRequest(JSON.stringify({ ...objectSchema, $ref: "other" })),
    ).toThrow();
    expect(() =>
      structuredRequest(
        JSON.stringify({ ...objectSchema, required: ["missing"] }),
      ),
    ).toThrow();
    expect(() => structuredRequest("not json")).toThrow();
  });
});

it("saves a private, opt-in snapshot of retained OAR records under the host directory", async () => {
  const { world, session } = await runningChat(
    runtimeOf("claude", (turn) => turn.say("done")),
  );
  try {
    const dir = join(world.dataDir, "voyages");
    await expect(
      world.call("sessions", "exportVoyage", { session }),
    ).rejects.toThrow();
    expect(existsSync(dir)).toBe(false);
    const save = () =>
      world.call<{ path: string; count: number }>("sessions", "exportVoyage", {
        session,
        confirmed: true,
        path: "/ignored",
      });
    const { path, count } = await save();
    expect(path.startsWith(join(dir, "capture-"))).toBe(true);
    if (process.platform !== "win32")
      expect(statSync(path).mode & 0o777).toBe(0o600);
    const lines = readFileSync(path, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(lines[0]).toMatchObject({
      kind: "header",
      format: "oar-voyage/3",
      runtime: "claude",
      sessionId: world.host.product.sessions.live(session)!.session.id,
    });
    expect(count).toBeGreaterThan(0);
    expect(lines).toHaveLength(count + 2);
    expect(lines.slice(1, -1).every((item) => item.kind === "record")).toBe(
      true,
    );
    expect(lines.at(-1)).toMatchObject({ kind: "end", reason: "snapshot" });
    expect((await save()).path).not.toBe(path);
  } finally {
    await world.stop();
  }
});
