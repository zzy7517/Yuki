import { expectPresent } from "../../../test/expect-present";
import type { UserQuestionAnswer } from "@yuki/runtimes";
import { scriptedRuntime } from "./fixtures/oar-free-testing";
import type { ConversationResults } from "@yuki/client-contracts";
import { assert, describe, expect, it, vi } from "vitest";
import { Agents } from "../src/agents";
import { Conversations, Timeline } from "../src/conversations/store";
import { Engine } from "../src/conversations/engine";
import { Machines } from "../src/machines";
import { Projects } from "../src/projects";
import { SHIP } from "./fixtures/user-question";
import {
  World,
  registryOf,
  runtimeOf,
  until,
  type Event,
  type Runtime,
  type Session,
} from "./world";

function firstReply(send: ConversationResults["send"]): string {
  const reply = send.replies[0];
  assert.isDefined(reply);
  return reply.id;
}

describe("conversation engine concurrency invariants", () => {
  it("orders steers separately for each recipient of a historical group", async () => {
    const slow = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const received: string[] = [];
    const world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", async (turn) => {
          turn.say("working");
          await finish.promise;
        }),
        runtimeOf("codex", async (turn) => {
          turn.say("working");
          await finish.promise;
          received.push(...turn.steered);
        }),
      ),
    });
    try {
      const a = await world.agent("First", "claude");
      const b = await world.agent("Second", "codex");
      const { project } = await world.project();
      const mentions = [a.id, b.id];
      const { id: conversationId } = await world.legacyGroup(
        project.id,
        mentions,
      );
      const initial = await world.send({
        conversationId,
        text: "begin",
        mentions,
      });
      expect(initial.replies).toHaveLength(2);
      for (const reply of initial.replies) {
        await world.settled(conversationId, reply.id, "working");
      }
      const { engine } = world.host.product;
      const prepare = engine.messageFor.bind(engine);
      vi.spyOn(engine, "messageFor").mockImplementation(async (...args) => {
        if (args[1] === a.id) {
          slow.resolve();
          await resume.promise;
        }
        return prepare(...args);
      });
      const earlier = engine.send({
        conversationId,
        text: "for both",
        mentions,
        mode: "steer",
      });
      await slow.promise;
      const later = await engine.send({
        conversationId,
        text: "for one",
        mentions: [b.id],
        mode: "steer",
      });
      expect(later.joined).toEqual([b.id]);
      resume.resolve();
      const steered2 = await earlier;
      expect(steered2.joined).toHaveLength(2);
      finish.resolve();
      for (const reply of initial.replies) {
        await world.settled(conversationId, reply.id, "done");
      }
      expect(received).toEqual([
        expect.stringContaining("for both"),
        expect.stringContaining("for one"),
      ]);
    } finally {
      resume.resolve();
      finish.resolve();
      await world.stop();
    }
  });

  it("delivers an attachment steer before a later plain-text steer on the same reply", async () => {
    const preparing = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const received: string[] = [];
    const runtime = runtimeOf("claude", async (turn) => {
      turn.say("working");
      await finish.promise;
      received.push(...turn.steered);
    });
    const world = await World.start({ runtimes: registryOf(runtime) });
    try {
      const {
        conversation: { id: conversationId },
      } = await world.chat();
      const { engine, attachments } = world.host.product;
      const first = await world.send({ conversationId, text: "begin" });
      await world.settled(conversationId, firstReply(first), "working");
      const picture = await attachments.put(
        { kind: "conversation", id: conversationId },
        {
          uploadId: "slow-picture",
          index: 0,
          last: true,
          name: "diagram.png",
          contentType: "image/png",
          data: Buffer.from("png-bytes").toString("base64"),
        },
      );
      assert.isNotNull(picture);
      const tell = attachments.tell.bind(attachments);
      vi.spyOn(attachments, "tell").mockImplementationOnce(async (...args) => {
        preparing.resolve();
        await resume.promise;
        return tell(...args);
      });
      const pictureSend = engine.send({
        conversationId,
        text: "picture first",
        mode: "steer",
        attachments: [picture.id],
      });
      await preparing.promise;
      const textSend = engine.send({
        conversationId,
        text: "then text",
        mode: "steer",
      });
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      resume.resolve();
      const [one, two] = await Promise.all([pictureSend, textSend]);
      expect(one.joined).toHaveLength(1);
      expect(two.joined).toEqual(one.joined);
      finish.resolve();
      await world.settled(conversationId, firstReply(first), "done");
      expect(received).toEqual([
        expect.stringContaining("picture first"),
        expect.stringContaining("then text"),
      ]);
    } finally {
      resume.resolve();
      finish.resolve();
      await world.stop();
    }
  });

  // V-03: deliverNow must not delete newer messages/replies appended during await sendHeld
  it("preserves concurrent messages and replies appended while deliverNow awaits sendHeld", async () => {
    const gate = Promise.withResolvers<void>();
    const inputs: string[] = [];
    const runtime = runtimeOf("claude", async (turn) => {
      inputs.push(turn.input);
      turn.say("working");
      if (inputs.length === 1) {
        await gate.promise;
      }
      turn.say("done");
    });
    const world = await World.start({ runtimes: registryOf(runtime) });
    try {
      const {
        conversation: { id: conversationId },
      } = await world.chat();
      const first = await world.send({ conversationId, text: "turn 1" });
      await world.settled(conversationId, firstReply(first), "working");

      const m1 = await world.send({
        conversationId,
        text: "queued-1",
        mode: "queue",
      });
      const r1Id = firstReply(m1);

      const sessions = world.host.product.sessions;
      const origSendHeld = sessions.sendHeld.bind(sessions);
      let m2: ConversationResults["send"] | undefined;
      const spy = vi
        .spyOn(sessions, "sendHeld")
        .mockImplementationOnce(async (...args) => {
          const landed = await origSendHeld(...args);
          m2 = await world.send({
            conversationId,
            text: "concurrent-m2",
            mode: "queue",
          });
          return landed;
        });
      try {
        const landed = await world.host.product.engine.deliverNow(
          conversationId,
          m1.message.id,
        );
        expect(landed).toBe("steered");
      } finally {
        spy.mockRestore();
      }

      assert.isDefined(m2);
      const r2Id = firstReply(m2);
      const timeline = world.host.product.engine.timeline;
      expect(timeline.get(r1Id)).toBeUndefined();
      expect(timeline.get(m2.message.id)?.text).toBe("concurrent-m2");
      expect(timeline.get(r2Id)).toBeDefined();

      gate.resolve();
      await world.settled(conversationId, r2Id, "done");
      expect(inputs).toEqual([
        expect.stringContaining("turn 1"),
        expect.stringContaining("concurrent-m2"),
      ]);
    } finally {
      gate.resolve();
      await world.stop();
    }
  });

  // V-04: stop() arriving while send(mode:"queue") awaits enqueue must not leave an unstoppable phantom turn
  it("withdraws or stops a queued turn when stop() races during enqueue", async () => {
    const gate = Promise.withResolvers<void>();
    const inputs: string[] = [];
    const runtime = runtimeOf("claude", async (turn) => {
      inputs.push(turn.input);
      turn.say("working");
      if (inputs.length === 1) {
        await gate.promise;
      }
      turn.say("done");
    });
    const world = await World.start({ runtimes: registryOf(runtime) });
    try {
      const {
        conversation: { id: conversationId },
      } = await world.chat();
      const first = await world.send({ conversationId, text: "turn 1" });
      await world.settled(conversationId, firstReply(first), "working");

      const attachments = world.host.product.attachments;
      const uploaded = await attachments.put(
        { kind: "conversation", id: conversationId },
        {
          uploadId: "v04-upload",
          index: 0,
          last: true,
          name: "note.txt",
          contentType: "text/plain",
          data: Buffer.from("context").toString("base64"),
        },
      );
      assert.isNotNull(uploaded);

      const sessions = world.host.product.sessions;
      const enqueueSpy = vi.spyOn(sessions, "enqueue");
      const origTell = attachments.tell.bind(attachments);
      const filesGate = Promise.withResolvers<void>();
      const filesStarted = Promise.withResolvers<void>();
      const spy = vi
        .spyOn(attachments, "tell")
        .mockImplementationOnce(async (...args) => {
          filesStarted.resolve();
          await filesGate.promise;
          return origTell(...args);
        });
      try {
        const sending = world.host.product.engine.send({
          conversationId,
          text: "phantom-candidate",
          mode: "queue",
          attachments: [uploaded.id],
        });
        await filesStarted.promise;
        // Stop the conversation while #enqueueReply is awaiting #filesFor().
        await world.host.product.engine.stop(conversationId);
        filesGate.resolve();
        const sent = await sending;
        const r2Id = firstReply(sent);
        expect(world.host.product.engine.timeline.get(r2Id)?.status).toBe(
          "stopped",
        );
        expect(enqueueSpy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
        enqueueSpy.mockRestore();
      }

      gate.resolve();
      await world.settled(conversationId, firstReply(first), "stopped");
      await new Promise((resolve) => {
        setTimeout(resolve, 60);
      });
      // The stopped queued turn must never have executed in the runtime.
      expect(inputs).toHaveLength(1);
    } finally {
      gate.resolve();
      await world.stop();
    }
  });

  // V-33: HeldRecalls.#pending must be released when recall fails and enqueue falls back to #schedule
  it("clears pending recall lane lock when enqueue rejects after recall withdrawal", async () => {
    const gate = Promise.withResolvers<void>();
    const gate2 = Promise.withResolvers<void>();
    const inputs: string[] = [];
    const runtime = runtimeOf("claude", async (turn) => {
      inputs.push(turn.input);
      turn.say("working");
      if (inputs.length === 1) {
        await gate.promise;
      }
      if (turn.input.includes("hold-for-recall")) {
        await gate2.promise;
      }
      turn.say("done");
    });
    const world = await World.start({ runtimes: registryOf(runtime) });
    try {
      const {
        conversation: { id: conversationId },
      } = await world.chat();
      const first = await world.send({ conversationId, text: "turn 1" });
      await world.settled(conversationId, firstReply(first), "working");

      const sessions = world.host.product.sessions;
      const enqueueEntered = Promise.withResolvers<void>();
      const enqueueFinish = Promise.withResolvers<void>();
      const enqueueSpy = vi
        .spyOn(sessions, "enqueue")
        .mockImplementationOnce(async () => {
          enqueueEntered.resolve();
          await enqueueFinish.promise;
          return undefined;
        });
      const withdrawSpy = vi
        .spyOn(sessions, "withdrawHold")
        .mockImplementationOnce(async () => {
          // Newer message arrives during recall so removeTail fails (retry = true).
          await world.send({
            conversationId,
            text: "intervening",
            mode: "steer",
          });
          return true;
        });

      let m1Id = "";
      try {
        const sendPromise = world.host.product.engine.send({
          conversationId,
          text: "alpha",
          mode: "queue",
        });
        await enqueueEntered.promise;
        const rows = world.host.product.engine.timeline.after(
          conversationId,
          0,
        );
        const m1 = rows.find((r) => r.text === "alpha");
        assert.isDefined(m1);
        m1Id = m1.id;

        const recalled = await world.host.product.engine.recall(
          conversationId,
          m1Id,
        );
        expect(recalled).toBe(false);

        enqueueFinish.resolve();
        const sent = await sendPromise;
        gate.resolve();
        await world.settled(conversationId, firstReply(sent), "done");
      } finally {
        enqueueSpy.mockRestore();
        withdrawSpy.mockRestore();
      }

      // Now verify the lane is NOT permanently locked: a subsequent queued message can be recalled.
      const busy = await world.send({
        conversationId,
        text: "hold-for-recall",
      });
      await world.settled(conversationId, firstReply(busy), "working");
      const nextQueued = await world.send({
        conversationId,
        text: "recallable-after-recovery",
        mode: "queue",
      });
      expect(
        await world.host.product.engine.recall(
          conversationId,
          nextQueued.message.id,
        ),
      ).toBe(true);
      gate2.resolve();
      await world.settled(conversationId, firstReply(busy), "done");
      expect(inputs.some((text) => text.includes("alpha"))).toBe(true);
    } finally {
      gate.resolve();
      gate2.resolve();
      await world.stop();
    }
  });

  // V-35: Answering Q1 must not clear a follow-up Q2 emitted during await answerQuestion
  it("preserves a follow-up question emitted while answerQuestion for an earlier question awaits", async () => {
    const firstAnswered = Promise.withResolvers<void>();
    const answerFinishGate = Promise.withResolvers<void>();
    let emitSecondQuestion: (() => void) | undefined;
    const inner = scriptedRuntime({
      id: "claude",
      brand: { name: "Claude Code", icon: null },
      turn: async (turn) => {
        turn.say("thinking");
        await firstAnswered.promise;
        turn.say("done");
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
      session: async (installation, options, context) => {
        const base = await inner.session(installation, options, context);
        const observers = new Set<(event: Event) => void>();
        let currentPending: { requestId: string; body: unknown } | null = null;
        const emitAsk = (requestId: string) => {
          currentPending = { requestId, body: SHIP };
          const ev = {
            kind: "app_request",
            requestId,
            type: "can_use_tool",
            sessionId: base.id,
            agentPath: [],
            seq: 1,
            receivedAt: Date.now(),
          } as Event;
          for (const obs of observers) {
            obs(ev);
          }
        };
        emitSecondQuestion = () => {
          emitAsk("q-2");
        };
        const wrapped = new Proxy(base, {
          get(target, prop, receiver) {
            if (prop === "prompt") {
              return async (...args: Parameters<Session["prompt"]>) => {
                const res = await target.prompt(...args);
                emitAsk("q-1");
                return res;
              };
            }
            if (prop === "answerQuestion") {
              return async (requestId: string, _answer: UserQuestionAnswer) => {
                if (requestId === "q-1") {
                  // Emit follow-up Q2 BEFORE answerQuestion for Q1 resolves!
                  emitSecondQuestion?.();
                  await answerFinishGate.promise;
                } else if (requestId === "q-2") {
                  currentPending = null;
                  firstAnswered.resolve();
                }
                return {
                  kind: "answered" as const,
                  requestId,
                  seq: 2,
                  response: {
                    kind: "response" as const,
                    requestId,
                    sessionId: target.id,
                    agentPath: [] as string[],
                    seq: 2,
                    receivedAt: Date.now(),
                    body: { kind: "answered" as const },
                  },
                };
              };
            }
            if (prop === "records") {
              return () => {
                const rows = target.records();
                if (!currentPending) {
                  return rows;
                }
                return [
                  ...rows,
                  {
                    kind: "request" as const,
                    id: currentPending.requestId,
                    direction: "toApp" as const,
                    sessionId: target.id,
                    agentPath: [] as string[],
                    seq: 1,
                    receivedAt: Date.now(),
                    body: {
                      kind: "native" as const,
                      type: "can_use_tool",
                      native: currentPending.body,
                    },
                  },
                ];
              };
            }
            if (prop === "events") {
              return (
                observer: (event: Event) => void,
                opts?: Parameters<Session["events"]>[1],
              ) => {
                observers.add(observer);
                const off = target.events(observer, opts);
                return () => {
                  observers.delete(observer);
                  off();
                };
              };
            }
            const value = Reflect.get(target, prop, receiver);
            return typeof value === "function"
              ? (value as (...args: unknown[]) => unknown).bind(target)
              : value;
          },
        });
        return wrapped;
      },
    };

    const world = await World.start({ runtimes: registryOf(runtime) });
    try {
      const {
        conversation: { id: conversationId },
      } = await world.chat();
      const sent = await world.send({ conversationId, text: "ask twice" });
      const replyId = firstReply(sent);
      await world.settled(conversationId, replyId, "waiting_for_input");
      expect(
        world.host.product.engine.timeline.get(replyId)?.data.ask,
      ).toMatchObject({ requestId: "q-1" });

      const answeringQ1 = world.call("conversations", "answerAsk", {
        conversationId,
        messageId: replyId,
        requestId: "q-1",
        answer: {
          kind: "answered",
          answers: { "Ship it?": { selected: ["Yes"] } },
        },
      });
      await until(
        () =>
          (
            world.host.product.engine.timeline.get(replyId)?.data.ask as
              | { requestId?: string }
              | undefined
          )?.requestId === "q-2",
        "q-2 to replace q-1",
      );
      answerFinishGate.resolve();
      expect(await answeringQ1).toEqual({ answered: true });

      const afterQ1 = world.host.product.engine.timeline.get(replyId);
      expect(afterQ1?.status).toBe("waiting_for_input");
      expect(afterQ1?.data.ask).toMatchObject({ requestId: "q-2" });

      const answeredQ2 = await world.call("conversations", "answerAsk", {
        conversationId,
        messageId: replyId,
        requestId: "q-2",
        answer: {
          kind: "answered",
          answers: { "Ship it?": { selected: ["No"] } },
        },
      });
      expect(answeredQ2).toEqual({ answered: true });
      await world.settled(conversationId, replyId, "done");
    } finally {
      answerFinishGate.resolve();
      firstAnswered.resolve();
      await world.stop();
    }
  });

  // V-36: Queued steer on Turn 1 must not leak into Turn 2 when held Turn 2 starts on the same session
  it("closes Turn 1 Running handle synchronously when held Turn 2 starts so steers never leak", async () => {
    const turn1Gate = Promise.withResolvers<void>();
    const turn2Gate = Promise.withResolvers<void>();
    const turn2Steered: string[] = [];
    let turnNum = 0;
    const runtime = runtimeOf("claude", async (turn) => {
      turnNum += 1;
      turn.say(`turn-${turnNum}`);
      if (turnNum === 1) {
        await turn1Gate.promise;
      } else {
        await turn2Gate.promise;
        turn2Steered.push(...turn.steered);
      }
      turn.say("done");
    });
    const world = await World.start({ runtimes: registryOf(runtime) });
    try {
      const {
        conversation: { id: conversationId },
      } = await world.chat();
      const t1 = await world.send({ conversationId, text: "first" });
      const r1Id = firstReply(t1);
      await world.settled(conversationId, r1Id, "working");

      const t2 = await world.send({
        conversationId,
        text: "second",
        mode: "queue",
      });
      const r2Id = firstReply(t2);

      // Delay the first steer on Turn 1 so a second steer queues behind it on Running1.#steering.
      const sessions = world.host.product.sessions;
      const origSteer = sessions.steer.bind(sessions);
      const steerGate = Promise.withResolvers<void>();
      let steerCalls = 0;
      const spy = vi
        .spyOn(sessions, "steer")
        .mockImplementation(async (sessionId, text, images) => {
          steerCalls += 1;
          if (steerCalls === 1) {
            await steerGate.promise;
          }
          return origSteer(sessionId, text, images);
        });
      try {
        const s1 = world.host.product.engine.send({
          conversationId,
          text: "steer-A",
          mode: "steer",
        });
        const s2 = world.host.product.engine.send({
          conversationId,
          text: "steer-B-for-turn1-only",
          mode: "steer",
        });
        await until(() => steerCalls === 1, "first steer in flight");
        // End Turn 1 so held Turn 2 starts on the same session while steer-A is still awaiting.
        turn1Gate.resolve();
        await world.settled(conversationId, r2Id, "working");
        // Now release steer-A; steer-B queued on Turn 1's Running must NOT leak into Turn 2.
        steerGate.resolve();
        await Promise.all([s1, s2]);
        turn2Gate.resolve();
        await world.settled(conversationId, r2Id, "done");
        expect(turn2Steered.join(" ")).not.toContain("steer-B-for-turn1-only");
      } finally {
        spy.mockRestore();
      }
    } finally {
      turn1Gate.resolve();
      turn2Gate.resolve();
      await world.stop();
    }
  });

  // V-37: Concurrent send() during resetContext() must not have its newly created session retired
  it("serializes send() against resetContext() so a new session is never retired mid-turn", async () => {
    const runtime = runtimeOf("claude", async (turn) => {
      turn.say(`echo:${turn.input}`);
    });
    const world = await World.start({ runtimes: registryOf(runtime) });
    try {
      const {
        conversation: { id: conversationId },
      } = await world.chat();
      const initial = await world.send({ conversationId, text: "hello" });
      await world.settled(conversationId, firstReply(initial), "done");

      const sessions = world.host.product.sessions;
      const origClear = sessions.clearConversation.bind(sessions);
      const clearStarted = Promise.withResolvers<void>();
      const clearRelease = Promise.withResolvers<void>();
      const spy = vi
        .spyOn(sessions, "clearConversation")
        .mockImplementationOnce(async (convId) => {
          clearStarted.resolve();
          await clearRelease.promise;
          return origClear(convId);
        });

      const resetting = world.host.product.engine.resetContext(conversationId);
      await clearStarted.promise;

      const concurrentSend = world.host.product.engine.send({
        conversationId,
        text: "after-reset",
      });
      // Give send a chance to progress; it should wait for resetContext rather than racing it.
      await new Promise((resolve) => {
        setTimeout(resolve, 25);
      });
      clearRelease.resolve();

      const [resetResult, sendResult] = await Promise.all([
        resetting,
        concurrentSend,
      ]);
      spy.mockRestore();

      expect(resetResult.cleared).toBeGreaterThanOrEqual(1);
      const done = await world.settled(
        conversationId,
        firstReply(sendResult),
        "done",
      );
      expect(done.text).toContain("after-reset");
      const participant =
        world.host.product.engine.conversations.participants(conversationId)[0];
      const sessionId = participant?.sessionId;
      if (typeof sessionId !== "string") {
        throw new Error("expected sessionId");
      }
      const session = sessions.get(sessionId);
      expect(session?.retired).toBe(false);
    } finally {
      await world.stop();
    }
  });

  // V-16 + V-34: recover() away chat replies must block queued turns on the same lane and resolve stopping
  it("gates queued replies behind daemon-hosted away replies and resolves stopping on rejoinMachine", async () => {
    const world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", (turn) => {
          turn.say("ok");
        }),
      ),
    });
    try {
      const {
        conversation: { id: conversationId },
      } = await world.chat();
      const agent = world.agents()[0];
      assert.isDefined(agent);

      // Run one completed turn so a non-retired session with nativeId exists for the participant.
      const seed = await world.send({ conversationId, text: "seed" });
      await world.settled(conversationId, firstReply(seed), "done");
      const participant = world.host.product.engine.conversations.participant(
        conversationId,
        agent.id,
      );
      const sessionId = participant?.sessionId;
      if (typeof sessionId !== "string") {
        throw new Error("expected sessionId");
      }
      const sessionRecord = world.host.product.sessions.get(sessionId);
      assert.isDefined(sessionRecord);

      // Simulate host restart with an active daemon-hosted reply R1 and a queued follow-up R2.
      const timeline = world.host.product.engine.timeline;
      const m1 = timeline.append({
        conversationId,
        kind: "message",
        author: "user",
        text: "away turn",
      });
      const r1 = timeline.reply(conversationId, agent.id, m1);
      timeline.transition(r1.id, ["queued"], "working");

      const m2 = timeline.append({
        conversationId,
        kind: "message",
        author: "user",
        text: "queued behind away",
      });
      const r2 = timeline.reply(conversationId, agent.id, m2);
      world.host.product.engine.queue.add(m2, r2);

      // Construct a fresh Engine against the same store with a mock daemon-hosted machine.
      const store = world.host.store;
      const primary = new Machines(store).primary();
      assert.isDefined(primary);
      const projects = new Projects(store);
      const agents = new Agents(store, projects, {
        primary,
        home: world.dataDir,
        installed: () => true,
        refused: () => undefined,
      });
      let standing: "trying" | "down" | "online" = "trying";
      const engine = new Engine({
        store,
        projects,
        agents,
        sessions: world.host.product.sessions,
        attachments: world.host.product.attachments,
        conversations: new Conversations(store),
        timeline: new Timeline(store),
        projectWorkspace: async (project) => {
          const primaryDir = projects.requirePrimary(project);
          return {
            cwd: primaryDir.path,
            links: [],
          };
        },
        label: (runtimeId) => runtimeId,
        changed: () => {},
        warn: () => {},
        machines: {
          primaryId: primary.id,
          online: () => standing === "online",
          standing: () => standing,
          daemonHosted: () => true,
        },
      });
      try {
        // Ensure session has a nativeId so #canRejoinChat recognizes R1 as daemon-hosted.
        store.run(
          "UPDATE session SET native_id = COALESCE(native_id, 'native-1') WHERE id = ?",
          sessionRecord.id,
        );
        engine.recover();

        // V-16: While machine is still "trying", R2 must NOT start concurrently with away R1!
        await new Promise((resolve) => {
          setTimeout(resolve, 60);
        });
        expect(engine.timeline.get(r1.id)?.status).toBe("working");
        expect(engine.timeline.get(r2.id)?.status).toBe("queued");

        // V-34: User stops R1 while away -> transitions to "stopping", then machine reports "down".
        await engine.stop(conversationId, r1.id);
        expect(engine.timeline.get(r1.id)?.status).toBe("stopping");

        standing = "down";
        engine.rejoinMachine(primary.id);
        await until(
          () => engine.timeline.get(r1.id)?.status === "stopped",
          "away stopping reply resolves to stopped when machine is down",
        );
        // Once R1 finishes, R2 runs on the lane and completes cleanly.
        await until(
          () => engine.timeline.get(r2.id)?.status === "done",
          "queued R2 runs after away R1 settles",
        );
      } finally {
        await engine.shutdown();
      }
    } finally {
      await world.stop();
    }
  });

  // Cold-start / opening-window steer regression: a steer sent while Turn 1 is still opening
  // the runtime session (and preparing deferred attachments) must wait for Turn 1 to start and
  // join as a true mid-turn steer instead of returning false and degrading into a queued turn.
  it("steers into a cold-opening turn with deferred attachments instead of degrading to a queued turn", async () => {
    const openStarted = Promise.withResolvers<void>();
    const openRelease = Promise.withResolvers<void>();
    const turnGate = Promise.withResolvers<void>();
    const prompts: string[] = [];
    const steered: string[][] = [];
    let openCalls = 0;

    const inner = runtimeOf("antigravity", async (turn) => {
      prompts.push(turn.input);
      turn.say("working");
      await turnGate.promise;
      steered.push([...turn.steered]);
      turn.say("done");
    });
    const runtime: Runtime = {
      ...inner,
      // ACP runtimes (like Antigravity) omit `images` before open, exercising the post-open
      // prepare path while the session is opening.
      sessionCapabilities: () => ({ steer: true }),
      session: async (installation, options, context) => {
        openCalls += 1;
        if (openCalls === 1) {
          openStarted.resolve();
          await openRelease.promise;
        }
        return inner.session(installation, options, context);
      },
    };

    const world = await World.start({ runtimes: registryOf(runtime) });
    try {
      const agent = await world.agent("Graviton", "antigravity");
      const { project } = await world.project();
      const conversation = await world.conversation(project.id, [agent.id]);
      const picture = await world.host.product.attachments.put(
        { kind: "conversation", id: conversation.id },
        {
          uploadId: "cold-steer-img",
          index: 0,
          last: true,
          name: "screenshot.png",
          contentType: "image/png",
          data: Buffer.from("png-bytes").toString("base64"),
        },
      );
      assert.isNotNull(picture);

      const first = await world.send({
        conversationId: conversation.id,
        text: "first issue with screenshot",
        mentions: [agent.id],
        attachments: [picture.id],
      });
      const r1Id = firstReply(first);
      await openStarted.promise;
      expect(world.row(conversation.id, r1Id)?.status).toBe("working");

      // Send two consecutive steers while Turn 1's session is still opening (not yet live or prompted).
      const steerSend1 = world.host.product.engine.send({
        conversationId: conversation.id,
        text: "first-steer-alpha",
        mentions: [agent.id],
        mode: "steer",
      });
      const steerSend2 = world.host.product.engine.send({
        conversationId: conversation.id,
        text: "second-steer-beta",
        mentions: [agent.id],
        mode: "steer",
      });
      await new Promise((resolve) => {
        setTimeout(resolve, 40);
      });

      // Now finish opening Turn 1; both waiting steers must land in Turn 1 in order after prompt starts.
      openRelease.resolve();
      const [steerResult1, steerResult2] = await Promise.all([
        steerSend1,
        steerSend2,
      ]);
      expect(steerResult1.joined).toEqual([agent.id]);
      expect(steerResult1.replies).toEqual([]);
      expect(steerResult2.joined).toEqual([agent.id]);
      expect(steerResult2.replies).toEqual([]);

      await until(
        () => prompts.length === 1,
        "Turn 1 started with initial prompt",
      );
      turnGate.resolve();
      await world.settled(conversation.id, r1Id, "done");

      expect(prompts).toHaveLength(1);
      // Turn 1's initial prompt must NOT swallow either waiting steer into background.
      expect(prompts[0]).toContain("first issue with screenshot");
      expect(prompts[0]).not.toContain("first-steer-alpha");
      expect(prompts[0]).not.toContain("second-steer-beta");
      // Both steers must land mid-turn cleanly in order without replaying Turn 1 or each other as background.
      expect(steered).toHaveLength(1);
      expect(steered[0]).toHaveLength(2);
      expect(expectPresent(steered[0])[0]).toContain("first-steer-alpha");
      expect(expectPresent(steered[0])[0]).not.toContain(
        "Since you last looked:",
      );
      expect(expectPresent(steered[0])[0]).not.toContain(
        "The conversation so far:",
      );
      expect(expectPresent(steered[0])[0]).not.toContain("screenshot.png");
      expect(expectPresent(steered[0])[1]).toContain("second-steer-beta");
      expect(expectPresent(steered[0])[1]).not.toContain(
        "Since you last looked:",
      );
      expect(expectPresent(steered[0])[1]).not.toContain("first-steer-alpha");
    } finally {
      openRelease.resolve();
      turnGate.resolve();
      await world.stop();
    }
  });

  // A steer waiting on a cold-opening turn must unblock cleanly and fall back to its own turn
  // when Turn 1 fails to open (no deadlock, no lost user message).
  it("falls back to queueing a waiting steer without deadlocking when Turn 1 fails to open", async () => {
    const openStarted = Promise.withResolvers<void>();
    const openRelease = Promise.withResolvers<void>();
    const prompts: string[] = [];
    let openCalls = 0;

    const inner = runtimeOf("antigravity", async (turn) => {
      prompts.push(turn.input);
      turn.say(`echo:${turn.input}`);
    });
    const runtime: Runtime = {
      ...inner,
      sessionCapabilities: () => ({ steer: true }),
      session: async (installation, options, context) => {
        openCalls += 1;
        if (openCalls === 1) {
          openStarted.resolve();
          await openRelease.promise;
          throw new Error("transient open failure");
        }
        return inner.session(installation, options, context);
      },
    };

    const world = await World.start({ runtimes: registryOf(runtime) });
    try {
      const agent = await world.agent("Graviton", "antigravity");
      const { project } = await world.project();
      const conversation = await world.conversation(project.id, [agent.id]);

      const first = await world.send({
        conversationId: conversation.id,
        text: "first attempt",
        mentions: [agent.id],
      });
      const r1Id = firstReply(first);
      await openStarted.promise;

      const steerSend = world.host.product.engine.send({
        conversationId: conversation.id,
        text: "second message must survive",
        mentions: [agent.id],
        mode: "steer",
      });
      await new Promise((resolve) => {
        setTimeout(resolve, 40);
      });

      openRelease.resolve();
      const steerResult = await steerSend;
      expect(steerResult.joined).toEqual([]);
      expect(steerResult.replies).toHaveLength(1);

      const r2Id = firstReply(steerResult);
      await world.settled(conversation.id, r1Id, "failed");
      await world.settled(conversation.id, r2Id, "done");
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain("second message must survive");
    } finally {
      openRelease.resolve();
      await world.stop();
    }
  });

  // Text-only turn whose memory retrieval is slow: a steer arriving during `memoryNote()` must
  // still join Turn 1 rather than missing `#running` and queueing behind the entire turn.
  it("steers into a text-only turn while memoryNote is still preparing", async () => {
    const memoryStarted = Promise.withResolvers<void>();
    const memoryRelease = Promise.withResolvers<void>();
    const turnGate = Promise.withResolvers<void>();
    const prompts: string[] = [];
    const steered: string[][] = [];

    const runtime = runtimeOf("claude", async (turn) => {
      prompts.push(turn.input);
      turn.say("working");
      await turnGate.promise;
      steered.push([...turn.steered]);
      turn.say("done");
    });

    const world = await World.start({ runtimes: registryOf(runtime) });
    try {
      const {
        conversation: { id: conversationId },
        agent,
      } = await world.chat();
      const spy = vi
        .spyOn(world.host.product.engine, "memoryNote")
        .mockImplementationOnce(async () => {
          memoryStarted.resolve();
          await memoryRelease.promise;
          return "Past preferences:\n- respond in Chinese\n\n";
        });
      try {
        const first = await world.send({
          conversationId,
          text: "first text-only message",
        });
        const r1Id = firstReply(first);
        await memoryStarted.promise;

        const steerSend = world.host.product.engine.send({
          conversationId,
          text: "steer during slow memoryNote",
          mode: "steer",
        });
        await new Promise((resolve) => {
          setTimeout(resolve, 40);
        });

        memoryRelease.resolve();
        const steerResult = await steerSend;
        expect(steerResult.joined).toEqual([agent.id]);
        expect(steerResult.replies).toEqual([]);

        await until(() => prompts.length === 1, "Turn 1 prompted");
        turnGate.resolve();
        await world.settled(conversationId, r1Id, "done");

        expect(prompts).toHaveLength(1);
        expect(prompts[0]).toContain("Past preferences:");
        expect(prompts[0]).not.toContain("steer during slow memoryNote");
        expect(steered).toHaveLength(1);
        expect(steered[0]).toHaveLength(1);
        expect(expectPresent(steered[0])[0]).toContain(
          "steer during slow memoryNote",
        );
        expect(expectPresent(steered[0])[0]).not.toContain("Past preferences:");
      } finally {
        spy.mockRestore();
      }
    } finally {
      memoryRelease.resolve();
      turnGate.resolve();
      await world.stop();
    }
  });
});
