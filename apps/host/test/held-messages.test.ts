import { assert, expect, it, vi } from "vitest";
import { World, runtimeOf, registryOf } from "./world";
import type { ConversationResults } from "@yuki/client-contracts";

function replyId(message: ConversationResults["send"]): string {
  const reply = message.replies[0];
  assert.isDefined(reply);
  return reply.id;
}
async function withBusyChat(
  check: (
    w: World,
    id: string,
    inputs: string[],
    release: () => void,
  ) => Promise<void>,
) {
  const inputs: string[] = [];
  const gate = Promise.withResolvers<void>();
  const runtime = runtimeOf("claude", async (turn) => {
    inputs.push(turn.input);
    turn.say("working");
    if (inputs.length === 1) await gate.promise;
    turn.say("done");
  });
  const w = await World.start({ runtimes: registryOf(runtime) });
  try {
    const {
      conversation: { id },
    } = await w.chat();
    const first = await w.send({ conversationId: id, text: "start" });
    await w.settled(id, replyId(first), "working");
    await check(w, id, inputs, () => gate.resolve());
  } finally {
    gate.resolve();
    await w.stop();
  }
}
it("unsuccessful recall preserves delivery of the earlier queued message", async () => {
  await withBusyChat(async (w, conversationId, inputs, release) => {
    const a = await w.send({ conversationId, text: "alpha", mode: "queue" });
    const b = await w.send({ conversationId, text: "beta", mode: "queue" });
    const { recalled } = await w.call<ConversationResults["recall"]>(
      "conversations",
      "recall",
      { conversationId, messageId: a.message.id },
    );
    release();
    await w.settled(conversationId, replyId(b), "done");
    expect({
      recalled,
      inputs: inputs.slice(1),
      status: w.host.product.engine.timeline.get(replyId(a))?.status,
    }).toEqual({ recalled: false, inputs: ["alpha", "beta"], status: "done" });
  });
});
it("includes text file details in queued input, just like regular messages", async () => {
  await withBusyChat(async (w, conversationId, inputs, release) => {
    await w.call("conversations", "attach", {
      conversationId,
      uploadId: "att-1",
      name: "note.txt",
      contentType: "text/plain",
      index: 0,
      last: true,
      data: Buffer.from("hello").toString("base64"),
    });
    const a = await w.send({
      conversationId,
      text: "read this",
      mode: "queue",
      attachments: ["att-1"],
    });
    expect(a.message.data.attachments).toHaveLength(1);
    release();
    await w.settled(conversationId, replyId(a), "done");
    expect(inputs[1]).toContain("note.txt");
  });
});
it("does not include queued text in a steer before its turn", async () => {
  const gate = Promise.withResolvers<void>();
  let steered: readonly string[] = [];
  const inputs: string[] = [];
  const runtime = runtimeOf("claude", async (turn) => {
    inputs.push(turn.input);
    turn.say("working");
    await gate.promise;
    if (turn.steered.length) steered = [...turn.steered];
    turn.say("done");
  });
  const w = await World.start({ runtimes: registryOf(runtime) });
  try {
    const {
      conversation: { id },
    } = await w.chat();
    const first = await w.send({ conversationId: id, text: "start" });
    await w.settled(id, replyId(first), "working");
    const a = await w.send({
      conversationId: id,
      text: "deferred-marker",
      mode: "queue",
    });
    await w.send({
      conversationId: id,
      text: "immediate-marker",
      mode: "steer",
    });
    gate.resolve();
    await w.settled(id, replyId(a), "done");
    expect(inputs.slice(1)).toEqual(["deferred-marker"]);
    expect(steered.join("")).toContain("immediate-marker");
    expect(steered.join("")).not.toContain("deferred-marker");
  } finally {
    gate.resolve();
    await w.stop();
  }
});

it("keeps an input in its lane if the tail changes during withdrawal", async () => {
  await withBusyChat(async (w, conversationId, inputs, release) => {
    const a = await w.send({ conversationId, text: "alpha", mode: "queue" });
    const sessions = w.host.product.sessions;
    const withdraw = sessions.withdrawHold.bind(sessions);
    const spy = vi
      .spyOn(sessions, "withdrawHold")
      .mockImplementationOnce(async (...args) => {
        const accepted = await withdraw(...args);
        await w.send({ conversationId, text: "intervening", mode: "steer" });
        return accepted;
      });
    try {
      expect(
        await w.host.product.engine.recall(conversationId, a.message.id),
      ).toBe(false);
      expect(spy).toHaveBeenCalledOnce();
      release();
      await w.settled(conversationId, replyId(a), "done");
      expect(inputs.slice(1)).toEqual([expect.stringContaining("alpha")]);
    } finally {
      spy.mockRestore();
    }
  });
});
it("recalls a held tail before the runtime delivers it", async () => {
  await withBusyChat(async (w, conversationId, inputs, release) => {
    const a = await w.send({ conversationId, text: "alpha", mode: "queue" });
    expect(
      await w.host.product.engine.recall(conversationId, a.message.id),
    ).toBe(true);
    expect(w.host.product.engine.timeline.get(a.message.id)).toBeUndefined();
    const b = await w.send({ conversationId, text: "beta", mode: "queue" });
    release();
    await w.settled(conversationId, replyId(b), "done");
    expect(inputs.slice(1)).toEqual(["beta"]);
  });
});

it("restores the first recipient's turn if a second recipient refuses recall", async () => {
  const gate = Promise.withResolvers<void>();
  const inputs: string[] = [];
  const runtime = runtimeOf("claude", async (turn) => {
    inputs.push(turn.input);
    turn.say("working");
    await gate.promise;
    turn.say("done");
  });
  const world = await World.start({ runtimes: registryOf(runtime) });
  try {
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const mentions = [ada.id, bob.id];
    const project = await world.project();
    const { id: conversationId } = await world.legacyGroup(
      project.project.id,
      mentions,
    );
    const first = await world.send({ conversationId, mentions, text: "start" });
    for (const row of first.replies)
      await world.settled(conversationId, row.id, "working");
    const next = await world.send({
      conversationId,
      mentions,
      text: "alpha",
      mode: "queue",
    });
    expect(next.replies).toHaveLength(2);
    const sessions = world.host.product.sessions;
    const withdraw = sessions.withdrawHold.bind(sessions);
    const spy = vi
      .spyOn(sessions, "withdrawHold")
      .mockImplementationOnce(withdraw)
      .mockResolvedValueOnce(false);
    try {
      expect(
        await world.host.product.engine.recall(conversationId, next.message.id),
      ).toBe(false);
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
    }
    gate.resolve();
    for (const row of next.replies)
      await world.settled(conversationId, row.id, "done");
    expect(inputs.slice(2)).toEqual([
      expect.stringContaining("alpha"),
      expect.stringContaining("alpha"),
    ]);
  } finally {
    gate.resolve();
    await world.stop();
  }
});

it("keeps later queued input behind a turn restored after failed recall", async () => {
  await withBusyChat(async (w, conversationId, inputs, release) => {
    const a = await w.send({ conversationId, text: "alpha", mode: "queue" });
    const sessions = w.host.product.sessions;
    const withdraw = sessions.withdrawHold.bind(sessions);
    let b: ConversationResults["send"] | undefined;
    const spy = vi
      .spyOn(sessions, "withdrawHold")
      .mockImplementationOnce(async (...args) => {
        const accepted = await withdraw(...args);
        b = await w.send({ conversationId, text: "beta", mode: "queue" });
        return accepted;
      });
    try {
      expect(
        await w.host.product.engine.recall(conversationId, a.message.id),
      ).toBe(false);
      release();
      assert.isDefined(b);
      await w.settled(conversationId, replyId(b), "done");
      expect(inputs.slice(1)).toEqual([
        expect.stringContaining("alpha"),
        expect.stringContaining("beta"),
      ]);
      expect(inputs[1]).not.toContain("beta");
    } finally {
      spy.mockRestore();
    }
  });
});

it("advances lastSeq after a natively queued turn settles so the next turn does not replay it", async () => {
  await withBusyChat(async (w, conversationId, inputs, release) => {
    const queued = await w.send({
      conversationId,
      text: "queued-once-marker",
      mode: "queue",
    });
    release();
    await w.settled(conversationId, replyId(queued), "done");

    const next = await w.send({
      conversationId,
      text: "follow-up-after-queue",
    });
    await w.settled(conversationId, replyId(next), "done");
    expect(inputs.at(-1)).toContain("follow-up-after-queue");
    expect(inputs.at(-1)).not.toContain("Since you last looked:");
    expect(inputs.at(-1)).not.toContain("queued-once-marker");
  });
});
