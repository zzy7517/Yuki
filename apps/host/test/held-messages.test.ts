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
    if (inputs.length === 1) {
      await gate.promise;
    }
    turn.say("done");
  });
  const w = await World.start({ runtimes: registryOf(runtime) });
  try {
    const {
      conversation: { id },
    } = await w.chat();
    const first = await w.send({ conversationId: id, text: "start" });
    await w.settled(id, replyId(first), "working");
    await check(w, id, inputs, () => {
      gate.resolve();
    });
  } finally {
    gate.resolve();
    await w.stop();
  }
}
it("does not requeue a steer rejected while stop-all is withdrawing a held turn", async () => {
  await withBusyChat(async (w, conversationId, inputs, release) => {
    const { engine, sessions } = w.host.product;
    const queued = await w.send({
      conversationId,
      text: "held",
      mode: "queue",
    });
    const steering = Promise.withResolvers<void>();
    const accepted = Promise.withResolvers<boolean>();
    const steer = vi.spyOn(sessions, "steer").mockImplementationOnce(() => {
      steering.resolve();
      return accepted.promise;
    });
    const original = sessions.withdrawHold.bind(sessions);
    const withdraw = vi.spyOn(sessions, "withdrawHold");
    try {
      const pending = engine.send({ conversationId, text: "old steer" });
      await steering.promise;
      withdraw.mockImplementationOnce(async (...args) => {
        accepted.resolve(false);
        await pending;
        return original(...args);
      });
      await engine.stop(conversationId);
      expect(withdraw).toHaveBeenCalledOnce();
      expect(engine.timeline.get(replyId(queued))?.status).toBe("stopped");
      const sent = await pending;
      expect(sent.message.data.woke).toEqual([]);
      expect(sent.replies).toEqual([]);
      release();
      const next = await w.send({ conversationId, text: "new instruction" });
      await w.settled(conversationId, replyId(next), "done");
      expect(inputs).toHaveLength(2);
      expect(inputs[1]).toContain("new instruction");
    } finally {
      accepted.resolve(false);
      steer.mockRestore();
      withdraw.mockRestore();
    }
  });
});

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
    if (turn.steered.length > 0) {
      steered = [...turn.steered];
    }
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
    for (const row of first.replies) {
      await world.settled(conversationId, row.id, "working");
    }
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
    for (const row of next.replies) {
      await world.settled(conversationId, row.id, "done");
    }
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

it("skips a lease-locked queued message so later unlocked items run, then sends the saved replacement", async () => {
  await withBusyChat(async (w, conversationId, inputs, release) => {
    const a = await w.send({
      conversationId,
      text: "alpha-draft",
      mode: "queue",
    });
    const b = await w.send({
      conversationId,
      text: "beta-unlocked",
      mode: "queue",
    });

    // Both queued items appear in timeline.held before starting.
    const beforeLock = w.host.product.views.timeline(conversationId).held;
    expect(beforeLock.map((m) => m.id)).toEqual([a.message.id, b.message.id]);

    // Lock `a` for in-place editing; timeline.held marks it as editing.
    const locked = await w.call<ConversationResults["editQueuedLock"]>(
      "conversations",
      "editQueuedLock",
      { conversationId, messageId: a.message.id },
    );
    expect(locked.locked).toBe(true);
    expect(typeof locked.expiresAt).toBe("number");
    const duringLock = w.host.product.views.timeline(conversationId).held;
    expect(duringLock.find((m) => m.id === a.message.id)?.data.editing).toBe(
      true,
    );
    expect(
      duringLock.find((m) => m.id === b.message.id)?.data.editing,
    ).toBeUndefined();

    // Finish the first turn: scheduler skips locked `a` and delivers unlocked `b`.
    release();
    await w.settled(conversationId, replyId(b), "done");
    expect(inputs.slice(1)).toEqual(["beta-unlocked"]);
    expect(w.host.product.engine.timeline.get(replyId(a))?.status).toBe(
      "queued",
    );

    // Save edited text for `a` in place -> releases lock and runs with the updated wording.
    const saved = await w.call<ConversationResults["editQueuedSave"]>(
      "conversations",
      "editQueuedSave",
      {
        conversationId,
        messageId: a.message.id,
        text: "alpha-revised",
      },
    );
    expect(saved.saved).toBe(true);
    expect(saved.message?.text).toBe("alpha-revised");
    await w.settled(conversationId, replyId(a), "done");
    expect(inputs.slice(1)).toEqual([
      "beta-unlocked",
      expect.stringContaining("alpha-revised"),
    ]);
    expect(inputs[2]).not.toContain("alpha-draft");
    expect(w.host.product.views.timeline(conversationId).held).toEqual([]);
  });
});

it("unlocking a queued edit immediately releases the lock and runs the original message", async () => {
  await withBusyChat(async (w, conversationId, inputs, release) => {
    const a = await w.send({
      conversationId,
      text: "keep-original",
      mode: "queue",
    });
    const locked = await w.call<ConversationResults["editQueuedLock"]>(
      "conversations",
      "editQueuedLock",
      { conversationId, messageId: a.message.id },
    );
    expect(locked.locked).toBe(true);

    release();
    // Wait briefly for the first turn to finish while `a` stays locked and queued.
    await new Promise((resolve) => {
      setTimeout(resolve, 60);
    });
    expect(w.host.product.engine.timeline.get(replyId(a))?.status).toBe(
      "queued",
    );
    expect(inputs.slice(1)).toEqual([]);

    const unlocked = await w.call<ConversationResults["editQueuedUnlock"]>(
      "conversations",
      "editQueuedUnlock",
      { conversationId, messageId: a.message.id },
    );
    expect(unlocked.unlocked).toBe(true);
    await w.settled(conversationId, replyId(a), "done");
    expect(inputs.slice(1)).toEqual([expect.stringContaining("keep-original")]);
  });
});

it("auto-releases an unattended queued-edit lease after expiry so the queue never deadlocks", async () => {
  await withBusyChat(async (w, conversationId, inputs, release) => {
    w.host.product.engine.setQueuedEditLeaseMs(120);
    const a = await w.send({
      conversationId,
      text: "auto-expire-item",
      mode: "queue",
    });
    const firstLock = await w.call<ConversationResults["editQueuedLock"]>(
      "conversations",
      "editQueuedLock",
      { conversationId, messageId: a.message.id },
    );
    expect(firstLock.locked).toBe(true);

    release();
    // Renew once before expiry to verify lease renewal extends protection.
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
    const renewed = await w.call<ConversationResults["editQueuedLock"]>(
      "conversations",
      "editQueuedLock",
      { conversationId, messageId: a.message.id },
    );
    expect(renewed.locked).toBe(true);
    expect(renewed.expiresAt ?? 0).toBeGreaterThanOrEqual(
      firstLock.expiresAt ?? 0,
    );
    expect(w.host.product.engine.timeline.get(replyId(a))?.status).toBe(
      "queued",
    );

    // Stop renewing: lease expires and host automatically delivers `a`.
    await w.settled(conversationId, replyId(a), "done");
    expect(inputs.slice(1)).toEqual([
      expect.stringContaining("auto-expire-item"),
    ]);
  });
});

it("refuses editQueuedLock and editQueuedSave once a message has already started running", async () => {
  await withBusyChat(async (w, conversationId, _inputs, release) => {
    const a = await w.send({
      conversationId,
      text: "already-started",
      mode: "queue",
    });
    release();
    await w.settled(conversationId, replyId(a), "done");

    const locked = await w.call<ConversationResults["editQueuedLock"]>(
      "conversations",
      "editQueuedLock",
      { conversationId, messageId: a.message.id },
    );
    expect(locked.locked).toBe(false);

    const saved = await w.call<ConversationResults["editQueuedSave"]>(
      "conversations",
      "editQueuedSave",
      {
        conversationId,
        messageId: a.message.id,
        text: "too-late-edit",
      },
    );
    expect(saved.saved).toBe(false);
    expect(w.host.product.engine.timeline.get(a.message.id)?.text).toBe(
      "already-started",
    );
  });
});

it("handles repeated lock/unlock/re-lock/save cycles cleanly while Turn 1 is still busy", async () => {
  await withBusyChat(async (w, conversationId, inputs, release) => {
    const a = await w.send({
      conversationId,
      text: "first-version",
      mode: "queue",
    });

    // Lock, cancel (unlock), then lock again and save before Turn 1 finishes.
    const lock1 = await w.call<ConversationResults["editQueuedLock"]>(
      "conversations",
      "editQueuedLock",
      { conversationId, messageId: a.message.id },
    );
    expect(lock1.locked).toBe(true);

    const unlock1 = await w.call<ConversationResults["editQueuedUnlock"]>(
      "conversations",
      "editQueuedUnlock",
      { conversationId, messageId: a.message.id },
    );
    expect(unlock1.unlocked).toBe(true);

    const lock2 = await w.call<ConversationResults["editQueuedLock"]>(
      "conversations",
      "editQueuedLock",
      { conversationId, messageId: a.message.id },
    );
    expect(lock2.locked).toBe(true);

    const saved = await w.call<ConversationResults["editQueuedSave"]>(
      "conversations",
      "editQueuedSave",
      {
        conversationId,
        messageId: a.message.id,
        text: "final-version",
      },
    );
    expect(saved.saved).toBe(true);

    release();
    await w.settled(conversationId, replyId(a), "done");
    expect(inputs.slice(1)).toEqual([expect.stringContaining("final-version")]);
    expect(inputs.slice(1)).toHaveLength(1);
  });
});
