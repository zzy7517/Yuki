import { assert, expect, it } from "vitest";
import { World, runtimeOf, registryOf } from "./world";
import type { ConversationResults } from "@eta/client-contracts";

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
