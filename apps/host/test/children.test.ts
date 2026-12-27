import { expectPresent } from "../../../test/expect-present";
import { it, expect } from "vitest";
import {
  World,
  registryOf,
  runtimeOf,
  until,
  WAITING as waitForAbort,
} from "./world";

it("binds children to the live parent, limits them, follows up and shares only on request", async () => {
  const inputs: string[] = [];
  const parent = runtimeOf("claude", (turn) => {
    inputs.push(turn.input);
    turn.say("parent");
  });
  const child = runtimeOf("codex", async (turn) => {
    if (turn.input === "wait") {
      await waitForAbort(turn);
    } else {
      turn.say(`reply ${turn.input}`);
    }
  });
  const world = await World.start({ runtimes: registryOf(parent, child) });
  try {
    const { agent, conversation } = await world.chat();
    const first = await world.send({
      conversationId: conversation.id,
      text: "start",
    });
    await world.settled(
      conversation.id,
      expectPresent(first.replies[0]).id,
      "done",
    );
    const session = await world.session(conversation.id, agent.id);
    const request = (action: string, params: Record<string, unknown> = {}) =>
      world.call<{ id: string }>("sessions", "subagent", {
        session,
        action,
        ...params,
      });
    const children = expectPresent(
      world.host.product.sessions.live(session),
    ).children;
    const { id } = await request("spawn", { runtime: "codex", text: "go" });
    await until(
      () => children.view()[0]?.report?.text === "reply go",
      "first report",
    );
    expect(children.view()[0]?.runtime).toBe("codex");
    await request("send", { id, text: "again" });
    await until(() => children.view()[0]?.report?.turn === 2, "followup");
    expect(inputs.some((line) => line.includes("reply again"))).toBe(false);
    await expect(request("share", { id, turn: 1 })).rejects.toThrow();
    await request("share", { id, turn: 2 });
    await until(
      () => inputs.some((line) => line.includes("reply again")),
      "shared report",
    );
    await expect(request("share", { id, turn: 2 })).rejects.toThrow();
    const other = await request("spawn", { runtime: "codex", text: "wait" });
    await until(() => children.busy, "running");
    await expect(request("spawn", { text: "third" })).rejects.toThrow();
    await request("stop", other);
    await until(() => !children.busy, "stopped");
    await request("close", { id });
    expect(children.view()).toHaveLength(1);
    await world.call("conversations", "resetContext", {
      conversationId: conversation.id,
      scope: "project",
    });
    await until(() => children.view().length === 0, "released");
    await expect(
      request("send", { ...other, text: "stale" }),
    ).rejects.toThrow();
  } finally {
    await world.stop();
  }
});
