import type {
  AgentResults,
  ConversationResults,
  ProjectResults,
} from "@eta/client-contracts";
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

it("keeps one project timeline through inheritance, a pinned override and reset", async () => {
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
  const send = async (text: string) => {
    const result = await world.send({
      projectId: project.id,
      main: true,
      text,
    });
    const id = result.message.conversationId;
    world.client.wire.subscribe("conversations." + id);
    await world.settled(id, result.replies[0]!.id, "done");
    return { id, agent: result.replies[0]!.agentId };
  };
  const { id } = await send("first");
  const change = (previousAgentId: string, agentId: string | null) =>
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
  await home(a.id, b.id);
  expect(await send("second")).toEqual({ id, agent: b.id });
  await refused(change(a.id, b.id), "leader_changed");
  await change(b.id, b.id);
  await home(b.id, a.id);
  expect(await send("third")).toEqual({ id, agent: b.id });
  await change(b.id, null);
  expect(await send("fourth")).toEqual({ id, agent: a.id });
});

it("pins a named Leader and refuses to erase an earlier participant", async () => {
  world = await World.start({ runtimes: registryOf(CLAUDE) });
  const a = await world.agent("Ada");
  const b = await world.agent("Ben");
  await world.call("conversations", "ensureGlobalLeader", { agentId: a.id });
  const { project } = await world.call<ProjectResults["create"]>(
    "projects",
    "create",
    { path: world.dataDir },
  );
  const result = await world.send({
    projectId: project.id,
    main: true,
    text: "first",
  });
  const id = result.message.conversationId;
  await world.follow("conversations." + id);
  await world.settled(id, result.replies[0]!.id, "done");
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
  expect(world.timeline(id).some((row) => row.agentId === a.id)).toBe(true);
  const unused = await world.agent("Unused");
  await world.call("agents", "delete", { agentId: unused.id });
  expect(world.agents().some((agent) => agent.id === unused.id)).toBe(false);
  const auto = await resolve("claude:a");
  await refused(
    world.call("agents", "delete", { agentId: auto.id }),
    "runtime_fixed",
  );
});
