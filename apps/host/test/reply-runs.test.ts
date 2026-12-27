import { expect, it } from "vitest";
import type { Execution } from "../src/conversations/execution";
import { CLAUDE, registryOf, World } from "./world";

it("releases the lane and early steers if the working callback throws", async () => {
  const world = await World.start({ runtimes: registryOf(CLAUDE) });
  try {
    const { engine, sessions } = world.host.product;
    const { agent, conversation, project } = await world.chat();
    const chat = engine.conversations.require(conversation.id);
    const source = engine.timeline.append({
      conversationId: chat.id,
      author: "user",
      kind: "message",
      text: "first turn",
    });
    const reply = engine.timeline.reply(chat.id, agent.id, source);
    const work: Execution = {
      session: sessions.ensure(agent, chat.id, project.project.path),
      agent,
      name: chat.name,
    };
    let steer: Promise<boolean> | undefined = undefined;
    await expect(
      engine.turn(
        work,
        { prompt: source.text, images: [], go: () => true, options: {} },
        {
          conversation: chat,
          reply,
          agent,
          seen: undefined,
          onWorking() {
            steer = work.active?.steer("before start");
            throw new Error("onWorking failed");
          },
        },
      ),
    ).rejects.toThrow("onWorking failed");
    expect(work.active?.replyId).toBeUndefined();
    expect(engine.timeline.get(reply.id)?.status).toBe("failed");
    expect(engine.isLaneBusy(chat.id, agent.id)).toBe(false);
    await expect(steer).resolves.toBe(false);
  } finally {
    await world.stop();
  }
});
