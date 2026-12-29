/*
 * A direct chat: a slash command reaches the runtime as itself, switching agents hands the new
 * one every message, and a runtime that can ask the person does so through `userQuestions`.
 */
import { expectPresent } from "../../../test/expect-present";
import { SHIP, hostQuestions } from "./fixtures/user-question";
import type {
  GoalSetOptions,
  ControlOutcome,
  PromptOptions,
  Runtime,
  Session,
  SessionOptions,
  UserQuestionAnswer,
} from "@botiverse/oar";
import { scriptedRuntime } from "@botiverse/oar/testing";
import type {
  ConversationResults,
  InteractionView,
} from "@yuki/client-contracts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, describe, expect, it } from "vitest";
import {
  bareCompact,
  runtimeSlash,
  slashCatalog,
} from "../src/conversations/slash";
import { disallowedToolsFor } from "../src/sessions";
import {
  registryOf,
  runtimeOf,
  section,
  until,
  type Turn,
  WAITING as waitForAbort,
  World,
} from "./world";

describe("a slash command", () => {
  it("is the runtime's when it is one line, and the host's when it is /clear or /new", () => {
    expect(runtimeSlash("/compact")).toBe("/compact");
    expect(runtimeSlash("  /review the diff  ")).toBe("/review the diff");
    expect(runtimeSlash("/clear")).toBeUndefined();
    expect(runtimeSlash("/NEW")).toBeUndefined();
    expect(runtimeSlash("/clear the cache")).toBeUndefined();
    expect(runtimeSlash("/compact\nmore")).toBeUndefined();
    expect(runtimeSlash("hello")).toBeUndefined();
    expect(bareCompact("/Compact")).toBe(true);
    expect(bareCompact("/compact now")).toBe(false);
  });

  it("lists a command once, and a skill only when a person can run it", () => {
    expect(
      slashCatalog(
        [{ name: "compact", description: "Shrink", argumentHint: "[n]" }],
        [
          { name: "compact", description: "other" },
          { name: "hidden", userInvocable: false },
          { name: "ship", description: "Ship it", userInvocable: true },
          { name: "maybe" },
        ],
      ),
    ).toEqual([
      { name: "compact", description: "Shrink", argumentHint: "[n]" },
      { name: "ship", description: "Ship it" },
      { name: "maybe", uncertain: true },
    ]);
  });

  it("keeps native names and aliases, excludes disabled skills and host resets", () => {
    expect(runtimeSlash("/plugin:review 提交")).toBe("/plugin:review 提交");
    expect(
      slashCatalog(
        [{ name: "plugin:review", aliases: ["/Review", "review", "clear"] }],
        [
          { name: "broken", enabled: false },
          { name: "new" },
          { name: "bad name" },
          { name: "bad\nname" },
          { name: "-leading-dash" },
        ],
      ),
    ).toEqual([{ name: "plugin:review" }, { name: "Review" }]);
  });

  it("keeps Claude's question tool only when the host will answer it", () => {
    expect(disallowedToolsFor("claude", {}, true)).toBeUndefined();
    expect(
      disallowedToolsFor("claude", { userQuestions: "no host channel" }, true),
    ).toEqual(["AskUserQuestion"]);
    expect(disallowedToolsFor("claude", {})).toEqual(["AskUserQuestion"]);
    expect(disallowedToolsFor("codex", {}, true)).toBeUndefined();
  });
});

/** A scripted Claude that records each open, and can pretend to compact. */
function claude(options: { turn: Turn; compact?: () => void }): {
  runtime: Runtime;
  opened: SessionOptions[];
} {
  const opened: SessionOptions[] = [];
  const inner = scriptedRuntime({
    id: "claude",
    brand: { name: "Claude Code", icon: null },
    turn: options.turn,
  });
  const { fork: _fork, ...refused } = inner.refusedSessionOptions ?? {};
  const compact = (async () => {
    options.compact?.();
    return { kind: "completed", request: { seq: 0 }, frame: { seq: 0 } };
  }) as unknown as NonNullable<Session["compact"]>;
  const runtime: Runtime = {
    ...inner,
    refusedSessionOptions: refused,
    session: async (installation, sessionOptions, context) => {
      opened.push(sessionOptions);
      const withoutFork = ({
        fork: _fork,
        resume: _resume,
        ...rest
      }: SessionOptions): SessionOptions => rest;
      const built =
        sessionOptions.fork === undefined
          ? sessionOptions
          : withoutFork(sessionOptions);
      const session = await inner.session(installation, built, context);
      if (options.compact === undefined) {
        return session;
      }
      return new Proxy(session, {
        get(target, prop, receiver) {
          if (prop === "compact") {
            return compact;
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function"
            ? (value as (...args: unknown[]) => unknown).bind(target)
            : value;
        },
      });
    },
  };
  return { runtime, opened };
}

describe("a direct chat", () => {
  it("sends a slash command unchanged, and does not steer it into the running turn", async () => {
    const inputs: string[] = [];
    const steered: string[][] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { runtime, opened } = claude({
      turn: async (turn) => {
        inputs.push(turn.input);
        if (inputs.length === 1) {
          turn.say("working");
          await gate;
        }
        steered.push([...turn.steered]);
        turn.say("done");
      },
    });
    const world = await World.start({ runtimes: registryOf(runtime) });
    try {
      const { conversation } = await world.chat();
      const first = await world.send({
        conversationId: conversation.id,
        text: "hello",
      });
      await world.settled(
        conversation.id,
        expectPresent(first.replies[0]).id,
        "working",
      );
      const compact = await world.send({
        conversationId: conversation.id,
        text: "/compact",
      });
      expect(compact.replies).toHaveLength(1);
      release();
      await world.settled(
        conversation.id,
        expectPresent(first.replies[0]).id,
        "done",
      );
      await world.settled(
        conversation.id,
        expectPresent(compact.replies[0]).id,
        "done",
      );
      expect(inputs[0]).toContain("hello");
      expect(inputs[1]).toBe("/compact");
      expect(steered[0]).toEqual([]);

      const review = await world.send({
        conversationId: conversation.id,
        text: "/review the diff",
      });
      await world.settled(
        conversation.id,
        expectPresent(review.replies[0]).id,
        "done",
      );
      expect(inputs[2]).toBe("/review the diff");

      // /clear that reaches the host is a message: the client is what turns it into a new session.
      const cleared = await world.send({
        conversationId: conversation.id,
        text: "/clear",
      });
      await world.settled(
        conversation.id,
        expectPresent(cleared.replies[0]).id,
        "done",
      );
      expect(inputs[3]).toContain("the user says:");
      expect(inputs[3]).toContain("/clear");
      expect(inputs[3]).not.toBe("/clear");
      // This runtime refuses host questions, so the tool stays off and the option is not sent.
      expect(opened[0]?.userQuestions).toBeUndefined();
      expect(opened[0]?.disallowedTools).toContain("AskUserQuestion");
    } finally {
      await world.stop();
    }
  });

  it("starts a native goal, applies its optional budget and handles controls without prompting the model", async () => {
    const inputs: string[] = [];
    const changes: GoalSetOptions[] = [];
    let current: GoalSetOptions | null = null;
    const plain = runtimeOf("codex", (turn) => {
      inputs.push(turn.input);
      turn.say("ok");
    });
    const runtime: Runtime = {
      ...plain,
      refusedSessionOptions: {},
      session: async (installation, options, context) => {
        const session = await plain.session(installation, options, context);
        const events = session.events.bind(session);
        let emit = () => {};
        session.events = (observer) => {
          emit = () => {
            observer({
              kind: "goal_changed",
              goal: current
                ? { ...current, status: current.status ?? "active" }
                : null,
              sessionId: session.id,
              seq: 1,
              receivedAt: Date.now(),
              agentPath: [],
            });
          };
          return events(observer);
        };
        const accepted = () => {
          emit();
          return { kind: "accepted" } as ControlOutcome;
        };
        return Object.assign(session, {
          goal: {
            read: async () => accepted(),
            set: async (options: GoalSetOptions) => {
              current = options;
              changes.push(options);
              return accepted();
            },
            clear: async () => {
              current = null;
              return accepted();
            },
          },
        });
      },
    };
    const world = await World.start({ runtimes: registryOf(runtime) });
    try {
      const { conversation } = await world.chat("Ada", "codex");
      const send = async (text: string) => {
        const result = await world.send({
          conversationId: conversation.id,
          text,
        });
        return world.settled(
          conversation.id,
          expectPresent(result.replies[0]).id,
          "done",
        );
      };
      await send("/goal --tokens 5000 Fix flaky tests");
      expect(changes[0]).toEqual({
        objective: "Fix flaky tests",
        status: "active",
        tokenBudget: 5000,
      });
      expect(inputs).toEqual(["Fix flaky tests"]);
      expect((await send("/goal")).text).toContain("Fix flaky tests");
      await send("/goal pause");
      await send("/goal resume");
      expect(changes.map((change) => change.status)).toEqual([
        "active",
        "paused",
        "active",
      ]);
      await send("/goal clear");
      expect(current).toBe(null);
      expect(inputs).toHaveLength(1);
    } finally {
      await world.stop();
    }
  });

  it("forwards prompt-based goal and loop commands unchanged", async () => {
    const inputs: string[] = [];
    const world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", (turn) => {
          inputs.push(turn.input);
          turn.say("ok");
        }),
      ),
    });
    try {
      const { conversation } = await world.chat();
      const commands = ["/goal Fix the tests", "/loop 5m Check CI"];
      for (const text of commands) {
        const sent = await world.send({
          conversationId: conversation.id,
          text,
        });
        await world.settled(
          conversation.id,
          expectPresent(sent.replies[0]).id,
          "done",
        );
      }
      expect(inputs).toEqual(commands);
    } finally {
      await world.stop();
    }
  });

  it("compacts through the runtime's own compact when it has one", async () => {
    let compacts = 0;
    const inputs: string[] = [];
    const { runtime } = claude({
      compact: () => {
        compacts += 1;
      },
      turn: (turn) => {
        inputs.push(turn.input);
        turn.say("ok");
      },
    });
    const world = await World.start({ runtimes: registryOf(runtime) });
    try {
      const { conversation } = await world.chat();
      const first = await world.send({
        conversationId: conversation.id,
        text: "hello",
      });
      await world.settled(
        conversation.id,
        expectPresent(first.replies[0]).id,
        "done",
      );
      const compact = await world.send({
        conversationId: conversation.id,
        text: "/compact",
      });
      await world.settled(
        conversation.id,
        expectPresent(compact.replies[0]).id,
        "done",
      );
      expect(compacts).toBe(1);
      expect(inputs).toEqual([expect.stringContaining("hello")]);
    } finally {
      await world.stop();
    }
  });

  it("gives the new agent every message when the seat changes", async () => {
    const inputs: string[] = [];
    const long = "x".repeat(2500);
    const { runtime } = claude({
      turn: (turn) => {
        inputs.push(turn.input);
        turn.say("ok");
      },
    });
    const world = await World.start({ runtimes: registryOf(runtime) });
    try {
      const { conversation } = await world.freeChat("Ada");
      const bob = await world.agent("Bob");
      const first = await world.send({
        conversationId: conversation.id,
        text: long,
      });
      await world.settled(
        conversation.id,
        expectPresent(first.replies[0]).id,
        "done",
      );
      await world.call("conversations", "setSteward", {
        conversationId: conversation.id,
        agentId: bob.id,
      });
      const second = await world.send({
        conversationId: conversation.id,
        text: "Continue with Bob",
      });
      await world.settled(
        conversation.id,
        expectPresent(second.replies[0]).id,
        "done",
      );
      expect(inputs[1]).toContain(long);
      expect(inputs[1]).toContain("ok");
      expect(inputs[1]).toContain("Continue with Bob");
      expect(inputs[1]).not.toContain("earlier messages left out");
    } finally {
      await world.stop();
    }
  });

  it("hands chat messages to a different runtime in a fresh session", async () => {
    const inputs: string[] = [];
    const world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", (turn) => {
          turn.say("Implementation ready");
        }),
        runtimeOf("codex", (turn) => {
          inputs.push(turn.input);
          turn.say("Reviewed");
        }),
      ),
    });
    try {
      const { conversation, agent } = await world.freeChat("Writer", "claude");
      const reviewer = await world.agent("Reviewer", "codex");
      const conversationId = conversation.id;
      const first = await world.send({
        conversationId,
        text: "Implement feature A",
      });
      await world.settled(
        conversationId,
        expectPresent(first.replies[0]).id,
        "done",
      );
      const original = await world.session(conversationId, agent.id);
      await world.call("conversations", "setSteward", {
        conversationId,
        agentId: reviewer.id,
      });
      const second = await world.send({
        conversationId,
        text: "Review feature A",
      });
      await world.settled(
        conversationId,
        expectPresent(second.replies[0]).id,
        "done",
      );
      const current = await world.session(conversationId, reviewer.id);
      expect(current).not.toBe(original);
      expect(world.host.product.sessions.require(current).runtime).toBe(
        "codex",
      );
      expect(inputs).toHaveLength(1);
      expect(inputs[0]).toContain("Implement feature A");
      expect(inputs[0]).toContain("Implementation ready");
      expect(inputs[0]).toContain("Review feature A");
    } finally {
      await world.stop();
    }
  });

  it("lets the person answer a question the runtime asks", async () => {
    let heard: UserQuestionAnswer | undefined;
    const { runtime, opened } = questioning({
      ask: (answer) => {
        heard = answer;
      },
    });
    const world = await World.start({ runtimes: registryOf(runtime) });
    try {
      await world.follow("inbox");
      // The door is the one restricted seat now: its session keeps the question tool, and
      // asks the person through the host with it.
      const ada = await world.agent("Ada");
      const { globalLeader } = await world.call<
        ConversationResults["ensureGlobalLeader"]
      >("conversations", "ensureGlobalLeader", { agentId: ada.id });
      const conversationId = globalLeader.conversationId;
      world.client.wire.subscribe(`conversations.${conversationId}`);
      const sent = await world.send({
        conversationId,
        text: "look at this",
      });
      const reply = expectPresent(sent.replies[0]);
      const waiting = await world.settled(
        conversationId,
        reply.id,
        "waiting_for_input",
      );
      expect(waiting.data.ask).toMatchObject({
        requestId: "q-1",
        questions: [{ id: "Ship it?", question: "Ship it?", header: "Ship" }],
      });
      expect(opened[0]?.userQuestions).toBe("host");
      expect(opened[0]?.disallowedTools).not.toContain("AskUserQuestion");
      expect(opened[0]?.launchArgs).toContain("AskUserQuestion");
      const listed =
        section<InteractionView[]>(world.client, "inbox", "list") ?? [];
      expect(listed.some((item) => item.replyId === reply.id)).toBe(true);

      await world.call("conversations", "answerAsk", {
        conversationId,
        messageId: reply.id,
        requestId: "q-1",
        answer: {
          kind: "answered",
          answers: { "Ship it?": { selected: ["Yes"] } },
        },
      });
      const done = await world.settled(conversationId, reply.id, "done");
      expect(done.text).toContain("heard");
      expect(done.data.ask).toBeUndefined();
      expect(heard).toEqual({
        kind: "answered",
        answers: { "Ship it?": { selected: ["Yes"] } },
      });
    } finally {
      await world.stop();
    }
  });

  it("delivers literal question IDs to the runtime and drops only unasked answers", async () => {
    let heard: UserQuestionAnswer | undefined = undefined;
    const { runtime } = questioning({
      questions: ["constructor", "__proto__"],
      ask: (answer) => {
        heard = answer;
      },
    });
    const world = await World.start({ runtimes: registryOf(runtime) });
    try {
      const { conversation } = await world.chat();
      const conversationId = conversation.id;
      const sent = await world.send({ conversationId, text: "look at this" });
      const [reply] = sent.replies;
      assert.isDefined(reply);
      const messageId = reply.id;
      await world.settled(conversationId, messageId, "waiting_for_input");
      const answers = {
        constructor: { selected: ["Yes"] },
        ["__proto__"]: { selected: ["No"] },
      };
      await world.call("conversations", "answerAsk", {
        conversationId,
        messageId,
        requestId: "q-1",
        answer: {
          kind: "answered",
          answers: { ...answers, extra: { text: "unasked" } },
        },
      });
      await world.settled(conversationId, messageId, "done");
      expect(heard).toEqual({ kind: "answered", answers });
    } finally {
      await world.stop();
    }
  });

  it("asks a person through the host in a project chat whoever else took part in it", async () => {
    // There is no chat of several any more: whoever is named answers, one turn at a time, and
    // the turn is that agent's own. So it is asked through the host as a chat of one was.
    const { runtime, opened } = questioning({ ask: () => undefined });
    const world = await World.start({ runtimes: registryOf(runtime) });
    try {
      const ada = await world.agent("Ada");
      const bob = await world.agent("Bob");
      const project = await world.project();
      const conversation = await world.legacyTopic(
        project.project.id,
        "Old topic",
        undefined,
        [ada.id, bob.id],
      );
      const sent = await world.send({
        conversationId: conversation.id,
        text: "hello",
        mentions: [ada.id],
      });
      await world.settled(
        conversation.id,
        expectPresent(sent.replies[0]).id,
        "done",
      );
      expect(opened[0]?.userQuestions).toBe("host");
      expect(opened[0]?.disallowedTools).toBeUndefined();
      // Bob was named by nobody, and was not woken.
      expect(world.timeline(conversation.id).map((row) => row.agentId)).toEqual(
        [null, ada.id],
      );
    } finally {
      await world.stop();
    }
  });

  it("holds the next message in the runtime until the turn under way ends", async () => {
    const inputs: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runtime = runtimeOf("claude", async (turn) => {
      inputs.push(turn.input);
      if (inputs.length === 1) {
        turn.say("working");
        await gate;
      }
      turn.say("done");
    });
    const world = await World.start({ runtimes: registryOf(runtime) });
    try {
      const { conversation } = await world.chat();
      const first = await world.send({
        conversationId: conversation.id,
        text: "hello",
      });
      await world.settled(
        conversation.id,
        expectPresent(first.replies[0]).id,
        "working",
      );
      const queued = await world.send({
        conversationId: conversation.id,
        text: "later please",
        mode: "queue",
      });
      expect(inputs).toHaveLength(1);
      expect(queued.replies).toHaveLength(1);
      release();
      await world.settled(
        conversation.id,
        expectPresent(first.replies[0]).id,
        "done",
      );
      await world.settled(
        conversation.id,
        expectPresent(queued.replies[0]).id,
        "done",
      );
      expect(inputs[1]).toBe("later please");
    } finally {
      await world.stop();
    }
  });

  it("retries the latest failure once without deleting the failed reply", async () => {
    const inputs: string[] = [];
    const runtime = runtimeOf("claude", async (turn) => {
      inputs.push(turn.input);
      if (inputs.length === 1) {
        throw new Error("temporary failure");
      }
      turn.say("Recovered.");
    });
    const world = await World.start({ runtimes: registryOf(runtime) });
    try {
      const {
        conversation: { id: conversationId },
      } = await world.chat();
      const sent = await world.send({ conversationId, text: "Try me" });
      const messageId = expectPresent(sent.replies[0]).id;
      await world.settled(conversationId, messageId, "failed");
      const retried = await world.call<ConversationResults["retry"]>(
        "conversations",
        "retry",
        { conversationId, messageId },
      );
      await world.settled(
        conversationId,
        expectPresent(retried.replies.at(-1)).id,
        "done",
      );
      await world.call("conversations", "retry", { conversationId, messageId });
      expect(inputs).toHaveLength(2);
      expect(inputs[1]).toContain("Try me");
      expect(
        world
          .timeline(conversationId)
          .filter((row) => row.author === "agent")
          .map((row) => row.status),
      ).toEqual(["failed", "done"]);
    } finally {
      await world.stop();
    }
  });

  it("resumes only the unstarted direct reply after a restart", async () => {
    const inputs: string[] = [];
    const runtime = runtimeOf("claude", async (turn) => {
      inputs.push(turn.input);
      if (inputs.length === 1) {
        return waitForAbort(turn);
      }
      turn.say("done");
    });
    const before = await World.start({ runtimes: registryOf(runtime) });
    try {
      const { conversation } = await before.chat();
      const conversationId = conversation.id;
      const first = await before.send({ conversationId, text: "hello" });
      await before.settled(
        conversationId,
        expectPresent(first.replies[0]).id,
        "working",
      );
      await until(() => inputs.length === 1, "the first prompt");
      const input = {
        conversationId,
        text: "later please",
        mode: "queue" as const,
        clientId: "later",
      };
      const queued = await before.send(input);
      await before.halt();
      const after = await World.start({
        runtimes: registryOf(runtime),
        dataDir: before.dataDir,
      });
      try {
        await after.follow(`conversations.${conversationId}`);
        await after.settled(
          conversationId,
          expectPresent(queued.replies[0]).id,
          "done",
        );
        const retry = await after.send(input);
        expect(expectPresent(retry.replies[0]).id).toBe(
          expectPresent(queued.replies[0]).id,
        );
        // The held input was not begun by the host that was going away (a runtime delivers what
        // it holds as soon as the turn under it is stopped, and none of that runs on a host
        // that stops): the host that started after ran it, once, as a turn of its own.
        expect(inputs).toEqual([
          expect.stringContaining("hello"),
          expect.stringContaining("later please"),
        ]);
        expect(
          after.host.store.value("SELECT count(*) FROM conversation_input"),
        ).toBe(0);
      } finally {
        await after.halt();
      }
    } finally {
      await before.stop();
    }
  });

  it("delivers a queued line into the turn under way, and a group cannot", async () => {
    let steered = "";
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runtime = runtimeOf("claude", async (turn) => {
      turn.say("working");
      const started = Date.now();
      while (turn.steered.length === 0 && Date.now() - started < 4000) {
        await new Promise((resolve) => {
          setTimeout(resolve, 15);
        });
      }
      steered = turn.steered.join("\n");
      await gate;
      turn.say("done");
    });
    let world: World | undefined;
    try {
      world = await World.start({ runtimes: registryOf(runtime) });
      const { agent, project, conversation } = await world.chat();
      const first = await world.send({
        conversationId: conversation.id,
        text: "hello",
      });
      await world.settled(
        conversation.id,
        expectPresent(first.replies[0]).id,
        "working",
      );
      const queued = await world.send({
        conversationId: conversation.id,
        text: "later please",
        mode: "queue",
      });
      const sent = await world.call<{ landed: string; delivered: boolean }>(
        "conversations",
        "deliverNow",
        { conversationId: conversation.id, messageId: queued.message.id },
      );
      expect(sent.landed).toBe("steered");
      expect(sent.delivered).toBe(true);
      await until(
        () => steered === "later please",
        "the queued line to join the turn",
      );
      const sessionId = world.members(conversation.id)[0]?.sessionId ?? "";
      world.client.wire.subscribe(`sessions.${sessionId}`);
      await until(
        () =>
          section<{ canWithdraw: boolean; children: number }>(
            expectPresent(world).client,
            `sessions.${sessionId}`,
            "ledger",
          )?.canWithdraw === true,
        "the runtime ledger",
      );
      expect(
        section<{ children: number }>(
          world.client,
          `sessions.${sessionId}`,
          "ledger",
        )?.children,
      ).toBe(0);
      const bob = await world.agent("Bob");
      const group = await world.legacyTopic(
        project.project.id,
        "Old topic",
        undefined,
        [agent.id, bob.id],
      );
      const refused = await world.call<{ landed: string; delivered: boolean }>(
        "conversations",
        "deliverNow",
        { conversationId: group.id, messageId: queued.message.id },
      );
      expect(refused.landed).toBe("rejected");
      expect(refused.delivered).toBe(false);
      release();
      await world.settled(
        conversation.id,
        expectPresent(first.replies[0]).id,
        "done",
      );
    } finally {
      release();
      await world?.stop();
    }
  });

  it("tells the prompt who typed it in a project chat, whoever else took part in it", async () => {
    const seen: (string | undefined)[] = [];
    const inner = scriptedRuntime({
      id: "claude",
      brand: { name: "Claude Code", icon: null },
      turn: async (turn) => {
        turn.say("ok");
      },
    });
    const { fork: _fork, ...refused } = inner.refusedSessionOptions ?? {};
    const runtime: Runtime = {
      ...inner,
      refusedSessionOptions: refused,
      session: async (installation, options, context) => {
        const session = await inner.session(installation, options, context);
        return new Proxy(session, {
          get(target, prop, receiver) {
            if (prop === "prompt") {
              return (input: string, opts?: PromptOptions) => {
                seen.push(opts?.origin?.kind);
                return target.prompt(input, opts);
              };
            }
            const value = Reflect.get(target, prop, receiver);
            return typeof value === "function"
              ? (value as (...args: never[]) => unknown).bind(target)
              : value;
          },
        });
      },
    };
    const world = await World.start({ runtimes: registryOf(runtime) });
    try {
      const { agent, project, conversation } = await world.chat();
      const alone = await world.send({
        conversationId: conversation.id,
        text: "hello",
      });
      await world.settled(
        conversation.id,
        expectPresent(alone.replies[0]).id,
        "done",
      );
      const bob = await world.agent("Bob");
      const group = await world.legacyTopic(
        project.project.id,
        "Old topic",
        undefined,
        [agent.id, bob.id],
      );
      const sent = await world.send({
        conversationId: group.id,
        text: "hello group",
        mentions: [agent.id],
      });
      await world.settled(group.id, expectPresent(sent.replies[0]).id, "done");
      // Both turns are one agent's own: the second is marked as the person's words all the same,
      // even though Bob took part in that chat too.
      expect(seen[0]).toBe("user");
      expect(seen[1]).toBe("user");
    } finally {
      await world.stop();
    }
  });

  it("offers the commands of the agent a slash command would go to, and none where there is none", async () => {
    const inner = runtimeOf("claude", async (turn) => {
      turn.say("ok");
    });
    const listed = <T>(items: readonly T[]) => ({
      kind: "ok" as const,
      scope: { kind: "workspace" as const, cwd: "/" },
      observedAt: "2020-01-01T00:00:00.000Z",
      view: "discovered" as const,
      items,
      partial: false,
    });
    const runtime: Runtime = {
      ...inner,
      commands: async () =>
        listed([{ name: "compact", description: "Shrink" }]),
      tools: async () => ({
        ...listed([
          { name: "write", active: false, inputSchema: { private: "hidden" } },
        ]),
        partial: true,
      }),
      mcpServers: async () => {
        throw new Error("private detail");
      },
      skills: async () =>
        listed([
          { name: "ship", description: "Ship it", userInvocable: true },
          { name: "hidden", userInvocable: false },
        ]),
    };
    const other: Runtime = {
      ...runtimeOf("codex", () => {}),
      commands: async () => listed([{ name: "review", description: "Review" }]),
    };
    const world = await World.start({ runtimes: registryOf(runtime, other) });
    try {
      const { agent, project, conversation } = await world.chat();
      const query = (kind: string) =>
        world.call("conversations", "inventory", {
          projectId: project.project.id,
          agentId: agent.id,
          kind,
        });
      expect(await query("tools")).toMatchObject({
        kind: "ok",
        partial: true,
        items: [{ name: "write", active: false }],
      });
      expect(JSON.stringify(await query("tools"))).not.toContain("private");
      expect(await query("mcpServers")).toEqual({
        kind: "unavailable",
        code: "query_failed",
      });
      expect(await query("skills")).toMatchObject({
        kind: "ok",
        items: [{ name: "ship" }, { userInvocable: false }],
      });
      await expect(query("session")).rejects.toThrow();
      const direct = await world.call<{ commands: { name: string }[] }>(
        "conversations",
        "commands",
        { conversationId: conversation.id },
      );
      expect(direct.commands.map((command) => command.name).sort()).toEqual([
        "compact",
        "ship",
        "swarm",
      ]);
      const bob = await world.agent("Bob", "codex");
      const worker = await world.conversation(project.project.id, [bob.id]);
      const response = await world.call<{ commands: { name: string }[] }>(
        "conversations",
        "commands",
        { conversationId: worker.id },
      );
      expect(response.commands.map((command) => command.name)).toEqual([
        "swarm",
        "review",
      ]);
      const group = await world.legacyTopic(
        project.project.id,
        "Old topic",
        undefined,
        [agent.id, bob.id],
      );
      // Historical topics without a bound direct agent have no default recipient for slash commands.
      const shared = await world.call<{ commands: { name: string }[] }>(
        "conversations",
        "commands",
        { conversationId: group.id },
      );
      expect(shared.commands).toEqual([]);
      // A project with no Leader yet has nobody a command could go to.
      const elsewhere = mkdtempSync(join(tmpdir(), "yuki-unled-"));
      const leaderless = await world.project(elsewhere);
      const unled = await world.legacyTopic(leaderless.project.id);
      expect(
        await world.call<{ commands: { name: string }[] }>(
          "conversations",
          "commands",
          {
            conversationId: unled.id,
          },
        ),
      ).toEqual({ commands: [] });
    } finally {
      await world.stop();
    }
  });
});

/**
 * A Claude that accepts `userQuestions: "host"` and, on its first turn, asks one question
 * through the same event OAR would record. Later turns just answer.
 */
function questioning(hooks: {
  ask: (answer: UserQuestionAnswer) => void;
  questions?: string[];
}): {
  runtime: Runtime;
  opened: SessionOptions[];
} {
  const opened: SessionOptions[] = [];
  let ask: ReturnType<typeof hostQuestions>["ask"] | undefined = undefined;
  const inner = scriptedRuntime({
    id: "claude",
    brand: { name: "Claude Code", icon: null },
    turn: async (turn) => {
      if (!turn.input.includes("look at this")) {
        turn.say("ok");
        return;
      }
      turn.say("one moment");
      const body = structuredClone(SHIP);
      if (hooks.questions !== undefined) {
        const [template] = body.request.input.questions;
        assert.isDefined(template);
        body.request.input.questions = hooks.questions.map((question) => ({
          ...template,
          question,
        }));
      }
      assert.isDefined(ask, "the session must be open");
      const answer = await ask(body);
      hooks.ask(answer);
      turn.say(" heard");
    },
  });
  const {
    fork: _fork,
    userQuestions: _questions,
    ...refused
  } = inner.refusedSessionOptions ?? {};
  const runtime: Runtime = {
    ...inner,
    refusedSessionOptions: refused,
    session: async (installation, sessionOptions, context) => {
      opened.push(sessionOptions);
      const session = await inner.session(
        installation,
        sessionOptions,
        context,
      );
      const wrapped = hostQuestions(session);
      ask = wrapped.ask;
      return wrapped.session;
    },
  };
  return { runtime, opened };
}
