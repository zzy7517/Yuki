import type {
  AgentResults,
  ConversationResults,
  ProjectResults,
} from "@yuki/client-contracts";
import { afterEach, expect, it } from "vitest";
import { CLAUDE, World, registryOf, refused } from "./world";

let world: World;
afterEach(async () => {
  await world?.stop();
});
const resolve = async (model: string) =>
  (
    await world.call<AgentResults["resolveRuntime"]>(
      "agents",
      "resolveRuntime",
      { runtime: "claude", model },
    )
  ).agent;

it("reuses an immutable runtime without borrowing a named agent's instructions", async () => {
  world = await World.start({ runtimes: registryOf(CLAUDE) });
  await world.agent("Ada");
  const [first, second] = await Promise.all([
    resolve("claude:a"),
    resolve("claude:a"),
  ]);
  expect(first).toMatchObject({
    runtimeOnly: true,
    instructions: "",
    model: "claude:a",
  });
  expect(second.id).toBe(first.id);
  expect((await resolve("claude:b")).id).not.toBe(first.id);
  await refused(
    world.call("agents", "update", {
      agentId: first.id,
      instructions: "change",
    }),
    "runtime_fixed",
  );
});

it("follows the home Leader until a configuration is pinned, and no chat changes hands", async () => {
  world = await World.start({ runtimes: registryOf(CLAUDE) });
  const a = await resolve("claude:a"),
    b = await resolve("claude:b");
  const { globalLeader } = await world.call<
    ConversationResults["ensureGlobalLeader"]
  >("conversations", "ensureGlobalLeader", { agentId: a.id });
  const { project } = await world.call<ProjectResults["create"]>(
    "projects",
    "create",
    { path: world.dataDir },
  );
  // The project follows the home Leader from the moment it is made.
  expect(project.leaderAgentId).toBe(a.id);
  const aChat = await world.workerChat(project.id, a.id);
  const bChat = await world.workerChat(project.id, b.id);
  const say = async (chat: string, agent: string, text: string) => {
    const sent = await world.send({ conversationId: chat, text });
    await world.settled(chat, sent.replies[0]!.id, "done");
    expect(sent.replies[0]?.agentId).toBe(agent);
  };
  const change = (previousAgentId: string | null, agentId: string | null) =>
    world.call("projects", "setRuntime", {
      projectId: project.id,
      previousAgentId,
      agentId,
    });
  const home = (previousAgentId: string, agentId: string) =>
    world.call("conversations", "switchGlobalLeader", {
      conversationId: globalLeader.conversationId,
      previousAgentId,
      agentId,
    });
  const configured = () =>
    world.projects().find((one) => one.id === project.id)?.leaderAgentId;
  await say(aChat.id, a.id, "first");

  // The home Leader changes: the project's configuration follows, and no chat of it does.
  await home(a.id, b.id);
  expect(configured()).toBe(b.id);
  await say(aChat.id, a.id, "second");
  await say(bChat.id, b.id, "third");
  // A stale choice is refused; a pinned configuration stays through home changes.
  await refused(change(a.id, b.id), "leader_changed");
  await change(b.id, b.id);
  await home(b.id, a.id);
  expect(configured()).toBe(b.id);
  await say(aChat.id, a.id, "fourth");
  // Cleared, the project follows the home Leader again: a message that names nobody in one of
  // its historical topics reaches it, and both chats keep their agents.
  await change(b.id, null);
  expect(configured()).toBe(a.id);
  const old = await world.legacyTopic(project.id, "An old topic");
  const unnamed = await world.send({
    conversationId: old.id,
    text: "anybody?",
  });
  await world.settled(old.id, unnamed.replies[0]!.id, "done");
  expect(unnamed.replies[0]?.agentId).toBe(a.id);
  await say(bChat.id, b.id, "still Bob's");
});

it("keeps an earlier participant of the project's chats when the configuration moves on", async () => {
  world = await World.start({ runtimes: registryOf(CLAUDE) });
  const a = await world.agent("Ada");
  const b = await world.agent("Ben");
  await world.call("conversations", "ensureGlobalLeader", { agentId: a.id });
  const { project } = await world.call<ProjectResults["create"]>(
    "projects",
    "create",
    { path: world.dataDir },
  );
  const chat = await world.workerChat(project.id, a.id);
  const first = await world.send({ conversationId: chat.id, text: "first" });
  await world.settled(chat.id, first.replies[0]!.id, "done");
  // The configuration moves to Ben: Ada's part in the chat stays hers.
  await world.call("projects", "setRuntime", {
    projectId: project.id,
    previousAgentId: a.id,
    agentId: b.id,
  });
  await world.call("conversations", "setGlobalLeader", {
    conversationId: null,
  });
  await refused(
    world.call("agents", "delete", { agentId: a.id }),
    "agent_in_use",
  );
  expect(world.timeline(chat.id).some((row) => row.agentId === a.id)).toBe(
    true,
  );
  const unused = await world.agent("Unused");
  await world.call("agents", "delete", { agentId: unused.id });
  expect(world.agents().some((agent) => agent.id === unused.id)).toBe(false);
  const auto = await resolve("claude:a");
  await refused(
    world.call("agents", "delete", { agentId: auto.id }),
    "runtime_fixed",
  );
});
