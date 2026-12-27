import type { Runtime, SessionOptions } from "@botiverse/oar";
import { expect, it } from "vitest";
import {
  registryOf,
  runtimeOf,
  section,
  until,
  WAITING as waitForAbort,
  World,
} from "./world";

async function exchange(world: World, conversationId: string, text: string) {
  const { message, replies } = await world.send({ conversationId, text });
  const [first] = replies;
  if (!first) {
    throw new Error("Expected a reply");
  }
  const reply = await world.settled(conversationId, first.id, "done");
  const suggest = () =>
    world.call("conversations", "suggestReply", {
      conversationId,
      messageId: reply.id,
      revision: reply.revision,
    });
  return { message, reply, suggest };
}

it("only suggests on request for the latest completed reply, once, outside the chat", async () => {
  const inputs: string[] = [];
  const opened: SessionOptions[] = [];
  const base = runtimeOf("claude", (turn) => {
    inputs.push(turn.input);
    turn.say(
      inputs.length === 1
        ? "已找到复现步骤。"
        : "#400 请按这些步骤写一条回归测试。",
    );
  });
  const runtime: Runtime = {
    ...base,
    session(installation, options) {
      opened.push(options);
      return base.session(installation, options);
    },
  };
  const world = await World.start({ runtimes: registryOf(runtime) });
  try {
    const agent = await world.agent("Ada");
    const { project } = await world.project();
    const { id } = await world.workerChat(project.id, agent.id);
    await world.call("conversations", "setSettings", { adhdMode: true });
    const { message, reply, suggest } = await exchange(
      world,
      id,
      "排查登录问题",
    );
    expect(world.ops()).toContain("conversations.suggestReply");
    expect(await suggest()).toEqual({ text: null });
    expect(inputs).toHaveLength(1);
    // The live session still has the previous model until the next chat turn.
    await world.call("conversations", "setModelOverride", {
      conversationId: id,
      agentId: agent.id,
      model: "claude:chat",
    });
    await world.call("conversations", "setReplySuggestions", { enabled: true });
    expect(section(world.client, "conversations", "replySuggestions")).toBe(
      true,
    );
    const [one, two] = await Promise.all([suggest(), suggest()]);
    expect(one).toEqual({ text: "#400 请按这些步骤写一条回归测试。" });
    expect(two).toEqual(one);
    expect(await suggest()).toEqual(one);
    expect(inputs).toHaveLength(2);
    expect(inputs[1]).toContain("排查登录问题");
    expect(inputs[1]).toContain("已找到复现步骤。");
    expect(opened).toHaveLength(2);
    expect(opened[0]?.appendSystemPrompt).toContain("i-have-adhd");
    expect(opened[1]?.appendSystemPrompt ?? "").not.toContain("i-have-adhd");
    expect(inputs[1]).not.toContain("i-have-adhd");
    expect(opened[1]?.model).toBe("chat");
    expect(opened[1]?.disallowedTools).toContain("Bash");
    expect(opened[1]?.mcpServers ?? []).toHaveLength(0);
    expect(world.timeline(id).map((row) => row.id)).toEqual([
      message.id,
      reply.id,
    ]);
    await exchange(world, id, "换个问题");
    expect(await suggest()).toEqual({ text: null });
    expect(inputs).toHaveLength(3);
  } finally {
    await world.stop();
  }
});

it("discards unusable completions and never uses an unrestricted runtime as a fallback", async () => {
  const answers = ["NONE", "/clear", "first\nsecond", "x".repeat(161)];
  let calls = 0;
  const model = runtimeOf("codex", (turn) => {
    const next = calls++ % 2 === 0 ? "A possible fix" : answers.shift();
    turn.say(next ?? "Unexpected request");
  });
  const other = runtimeOf("pi", (turn) => {
    calls++;
    turn.say("This runtime cannot disable tools");
  });
  const world = await World.start({ runtimes: registryOf(model, other) });
  try {
    await world.call("conversations", "setReplySuggestions", { enabled: true });
    const ask = async (id: string) => {
      const { suggest } = await exchange(world, id, "What should I try?");
      return suggest();
    };
    const { conversation } = await world.chat("Ada", "codex");
    const count = answers.length;
    for (let index = 0; index < count; index++) {
      expect(await ask(conversation.id)).toEqual({ text: null });
    }
    expect(calls).toBe(count * 2);
    const { conversation: unsupported } = await world.chat("Bob", "pi");
    expect(await ask(unsupported.id)).toEqual({ text: null });
    expect(calls).toBe(count * 2 + 1);
  } finally {
    await world.stop();
  }
});

it.each(["send", "disable"])(
  "discards a pending suggestion on %s",
  async (action) => {
    const gate = Promise.withResolvers<void>();
    let count = 0;
    const runtime = runtimeOf("claude", async (turn) => {
      if (++count === 2) {
        if (action === "disable") {
          return waitForAbort(turn);
        }
        await gate.promise;
        turn.say("Try that first");
      } else {
        turn.say("I found a workaround");
      }
    });
    const world = await World.start({ runtimes: registryOf(runtime) });
    try {
      const {
        conversation: { id },
      } = await world.chat();
      await world.call("conversations", "setReplySuggestions", {
        enabled: true,
      });
      const { suggest } = await exchange(world, id, "Find a workaround");
      const pending = suggest();
      await until(() => count === 2, "a separate suggestion turn");
      if (action === "disable") {
        await world.call("conversations", "setReplySuggestions", {
          enabled: false,
        });
        expect(await pending).toEqual({ text: null });
        await world.call("conversations", "setReplySuggestions", {
          enabled: true,
        });
        expect(await suggest()).toEqual({ text: "I found a workaround" });
        return;
      }
      await exchange(world, id, "Change of plan");
      gate.resolve();
      expect(await pending).toEqual({ text: null });
    } finally {
      gate.resolve();
      await world.stop();
    }
  },
);
