import { expectPresent } from "../../../test/expect-present";
import { readFileSync, statSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { Runtime, SessionOptions } from "@botiverse/oar";
import { describe, expect, it } from "vitest";
import { structuredRequest } from "../src/sessions/structured";
import { World, registryOf, runtimeOf, puppet } from "./world";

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
    await world.settled(
      conversation.id,
      expectPresent(first.replies[0]).id,
      "done",
    );
    const session = await world.session(conversation.id, agent.id);
    return {
      world,
      session,
      conversation,
      agent,
      firstId: expectPresent(first.replies[0]).id,
    };
  } catch (error) {
    await world.stop();
    throw error;
  }
}

describe("native actions on a chat member", () => {
  it("forks through the selected reply and refuses a missing reply instead of copying later turns", async () => {
    const branch = runtimeOf("codex", (t) => {
      t.say("ok");
    });
    const source = puppet("codex");
    let turn = 0;
    source.play((emit) => {
      emit({
        kind: "turn_ended",
        outcome: { kind: "completed" },
        forkAnchor: `t-${++turn}`,
      });
    });
    const opened: SessionOptions[] = [];
    const { world, session, conversation, firstId } = await runningChat({
      ...source.runtime,
      refusedSessionOptions: {},
      session: async (installation, options, context) => {
        if (!options.fork) {
          return source.session;
        }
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
      await world.settled(
        conversation.id,
        expectPresent(next.replies[0]).id,
        "done",
      );
      const fork = (messageId: string) =>
        world.call<{ conversationId: string; draft?: true }>(
          "sessions",
          "fork",
          {
            session,
            name: "Branch",
            messageId,
          },
        );
      const forked = await fork(firstId);
      expect(forked.draft).toBe(true);
      // Persist-on-first-send: the forked conversation is not written to SQLite or opened on the
      // runtime until the user sends the first message.
      expect(
        world.host.product.engine.conversations.get(forked.conversationId),
      ).toBeUndefined();
      expect(opened).toHaveLength(0);
      await expect(fork("missing")).rejects.toThrow();
      world.client.wire.subscribe(`conversations.${forked.conversationId}`);
      const sent = await world.send({
        conversationId: forked.conversationId,
        text: "Continue from first",
      });
      await world.settled(
        forked.conversationId,
        expectPresent(sent.replies[0]).id,
        "done",
      );
      expect(opened).toHaveLength(1);
      expect(opened[0]?.fork).toEqual({ through: "t-1" });
    } finally {
      await world.stop();
    }
  });

  it("continues on the native fork while the source keeps its own session", async () => {
    const original = runtimeOf("claude", (turn) => {
      turn.say("done");
    });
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
      const child = await world.call<{ conversationId: string; draft?: true }>(
        "sessions",
        "fork",
        { session, name: "Another idea" },
      );
      expect(child.draft).toBe(true);
      expect(
        world.host.product.engine.conversations.get(child.conversationId),
      ).toBeUndefined();
      world.client.wire.subscribe(`conversations.${child.conversationId}`);
      const sent = await world.send({
        conversationId: child.conversationId,
        text: "Continue",
      });
      await world.settled(
        child.conversationId,
        expectPresent(sent.replies[0]).id,
        "done",
      );
      expect(opened.find((o) => o.fork)).toMatchObject({
        cwd: source.cwd,
        resume: source.nativeId,
        fork: {},
      });
      const branch = await world.session(child.conversationId, agent.id);
      const record = world.host.product.sessions.require(branch);
      expect(record.nativeId).not.toBe(source.nativeId);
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
      runtimeOf("claude", (turn) => {
        turn.say("done");
      }),
    );
    try {
      const count = () => world.host.product.engine.conversations.list().length;
      const before = count();
      expect(
        await world.call("sessions", "nativeActions", { session }),
      ).toEqual({ fork: false, structuredOutput: true });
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
    const plain = runtimeOf("claude", (turn) => {
      turn.say("done");
    });
    const structured = puppet("claude");
    structured.play((emit) => {
      emit({
        kind: "turn_ended",
        outcome: { kind: "completed", structuredOutput: { value: "native" } },
      });
    });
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
      runtimeOf("codex", (turn) => {
        turn.say(turn.input === "bad" ? "{}" : '{"value":"text"}');
      }),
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
    runtimeOf("claude", (turn) => {
      turn.say("done");
    }),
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
    if (process.platform !== "win32") {
      expect(statSync(path).mode & 0o777).toBe(0o600);
    }
    const lines = readFileSync(path, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(lines[0]).toMatchObject({
      kind: "header",
      format: "oar-voyage/3",
      runtime: "claude",
      sessionId: expectPresent(world.host.product.sessions.live(session))
        .session.id,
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
