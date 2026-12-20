/*
 * Whether an agent may be a Leader is said once, from what its runtime declares on its machine
 * (`@yuki/runtimes` `leaderRefusal`): the agent's row says it (`canLead`), a runtime's row says
 * it, the host refuses a Leader session in the same words, and the host seats nobody as the
 * first Leader unasked. An agent that cannot be a Leader is a Worker as any other.
 *
 * Mistral Vibe stands for a runtime no Leader can be opened on: vibe-acp takes no launch
 * argument and offers no way to confine it to the host's tools, so its declaration refuses them.
 */
import type { Runtime } from "@botiverse/oar";
import { createVibeRuntime } from "@botiverse/oar/community";
import type { AgentView, AgentRuntimeInfo } from "@eta/client-contracts";
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { Agents, type AgentRecord } from "../src/agents";
import { applyMigrations, loadMigrations } from "../src/db";
import { Machines } from "../src/machines";
import { Projects } from "../src/projects";
import { Store } from "../src/store";
import { World, registryOf, runtimeOf } from "./world";

/** A model that says one thing and stops, keeping what it was asked. */
function speaker(id: string) {
  const prompts: string[] = [];
  const runtime: Runtime = {
    ...runtimeOf(id, async (turn) => {
      prompts.push(turn.input);
      turn.say(`${id} answers`);
    }),
    // Mistral Vibe's own declaration, as oar's community runtime states it.
    ...(id === "vibe"
      ? { refusedSessionOptions: createVibeRuntime().refusedSessionOptions }
      : {}),
  };
  return { runtime, prompts };
}

describe("an agent says whether it can be a Leader", () => {
  let world: World;
  afterEach(async () => {
    await world?.stop();
  });

  it("is said by what its runtime declares, on the agent's row and on the runtime's", async () => {
    const claude = speaker("claude");
    const codex = speaker("codex");
    const vibe = speaker("vibe");
    const pi = speaker("pi");
    world = await World.start({
      runtimes: registryOf(
        claude.runtime,
        codex.runtime,
        vibe.runtime,
        pi.runtime,
      ),
    });
    for (const runtime of ["claude", "codex", "vibe", "pi"])
      await world.agent(runtime.toUpperCase(), runtime);
    // A runtime configuration is made for a Worker as for anyone: it says the same.
    const bound = await world.call<{ agent: AgentView }>(
      "agents",
      "resolveRuntime",
      { runtime: "vibe" },
    );
    const said = new Map(
      world.agents().map((agent) => [agent.id, agent.canLead]),
    );
    expect(
      world
        .agents()
        .filter((agent) => !agent.runtimeOnly)
        .map((agent) => [agent.runtime, agent.canLead]),
    ).toEqual([
      ["claude", true],
      ["codex", true],
      // vibe-acp takes no launch argument: nothing confines a session on it to the host's tools.
      ["vibe", false],
      // One that declares nothing is no Leader either: only Claude Code and Codex open as one.
      ["pi", false],
    ]);
    expect(said.get(bound.agent.id)).toBe(false);

    // A runtime's row says the same, for a page choosing before any agent exists.
    const { runtimes } = await world.call<{ runtimes: AgentRuntimeInfo[] }>(
      "agents",
      "runtimes",
      {},
    );
    const rows = new Map(runtimes.map((row) => [row.id, row.canLead]));
    expect(rows.get("claude")).toBe(true);
    expect(rows.get("codex")).toBe(true);
    expect(rows.get("vibe")).toBe(false);
    expect(rows.get("pi")).toBe(false);
  });

  it("is a Worker as any other, and is refused as a Leader before its model sees a word", async () => {
    const vibe = speaker("vibe");
    world = await World.start({ runtimes: registryOf(vibe.runtime) });
    const { agent } = await world.call<{ agent: AgentView }>(
      "agents",
      "create",
      { name: "Vibe", runtime: "vibe" },
    );
    // A Worker of a project: asked in its chat, and it answers.
    const { project } = await world.project();
    const chat = await world.workerChat(project.id, agent.id);
    const said = await world.send({ conversationId: chat.id, text: "hello" });
    const reply = await world.settled(chat.id, said.replies[0]!.id, "done");
    expect(reply.text).toBe("vibe answers");
    expect(vibe.prompts).toHaveLength(1);

    // The global Leader: the host refuses the session, in the runtime's own words, and
    // the model is not asked.
    const { globalLeader } = await world.call<{
      globalLeader: { conversationId: string };
    }>("conversations", "ensureGlobalLeader", { agentId: agent.id });
    await world.follow("conversations." + globalLeader.conversationId);
    const toLeader = await world.send({
      conversationId: globalLeader.conversationId,
      text: "hello",
    });
    const refused = await world.settled(
      globalLeader.conversationId,
      toLeader.replies[0]!.id,
      "failed",
    );
    expect(refused.text).toBe(
      "Leader restrictions unavailable on vibe: vibe-acp takes no launch arguments: ACP mode is its only mode and --setup is the sign-in wizard",
    );
    expect(vibe.prompts).toHaveLength(1);

    // A project's Leader too: the project's main chat is refused the same way.
    await world.call("projects", "setLeader", {
      projectId: project.id,
      agentId: agent.id,
    });
    const main = await world.send({
      projectId: project.id,
      main: true,
      text: "hello",
    });
    await world.follow("conversations." + main.message.conversationId);
    const mainReply = await world.settled(
      main.message.conversationId,
      main.replies[0]!.id,
      "failed",
    );
    expect(mainReply.text).toContain(
      "Leader restrictions unavailable on vibe: vibe-acp takes no launch arguments",
    );
    expect(vibe.prompts).toHaveLength(1);
  });

  it("is not seated as the first Leader unasked: the home is left for the person to choose, and it says of whom", async () => {
    const vibe = speaker("vibe");
    const claude = speaker("claude");
    world = await World.start({
      runtimes: registryOf(vibe.runtime, claude.runtime),
    });
    const worker = await world.agent("Vibe Worker", "vibe");
    type Kept = { globalLeader: { conversationId: string; agentId: string } };
    const ensure = (agentId?: string) =>
      world.call<Kept>("conversations", "ensureGlobalLeader", { agentId });
    /** `leader.globalChat` as it is stored: nothing while there is no Leader. */
    const saved = () =>
      world.host.store.get(
        "SELECT value FROM setting WHERE key = 'leader.globalChat'",
      );
    const passedOver = { agentId: worker.id };

    // Only Mistral Vibe is on this computer: the one agent there is, and no Leader. The host
    // names it, for the page to say why, and makes no chat.
    await expect(ensure()).rejects.toMatchObject({
      problem: { code: "global_leader_required", params: passedOver },
    });
    expect(world.conversations()).toHaveLength(0);
    expect(saved()).toBeUndefined();

    // A Worker as any other while nobody is the Leader.
    const { project } = await world.project();
    const chat = await world.workerChat(project.id, worker.id);
    const said = await world.send({ conversationId: chat.id, text: "hello" });
    const reply = await world.settled(chat.id, said.replies[0]!.id, "done");
    expect(reply.text).toBe("vibe answers");

    // The default agent, with Claude Code beside it: still nobody's, and not Claude Code's
    // in its place.
    const ada = await world.agent("Ada");
    await world.call("agents", "setDefault", { agentId: worker.id });
    await expect(ensure()).rejects.toMatchObject({
      problem: { code: "global_leader_required", params: passedOver },
    });
    expect(saved()).toBeUndefined();

    // The person's own choice is seated, and asked again it is that one.
    const chosen = await ensure(ada.id);
    expect(chosen.globalLeader.agentId).toBe(ada.id);
    expect(await ensure()).toEqual(chosen);
  });

  it("is seated unasked when it can be a Leader, and what was saved is never rewritten", async () => {
    const vibe = speaker("vibe");
    const claude = speaker("claude");
    const runtimes = () => registryOf(vibe.runtime, claude.runtime);
    world = await World.start({ runtimes: runtimes() });
    type Kept = { globalLeader: { conversationId: string; agentId: string } };
    const ensure = (agentId?: string) =>
      world.call<Kept>("conversations", "ensureGlobalLeader", { agentId });

    // The default agent can be a Leader: it is seated as before, whoever else is there.
    const ada = await world.agent("Ada");
    const worker = await world.agent("Vibe Worker", "vibe");
    await world.call("agents", "setDefault", { agentId: ada.id });
    expect((await ensure()).globalLeader.agentId).toBe(ada.id);

    // An entry deliberately cleared stays cleared: nobody is seated, and nobody is named.
    await world.call("conversations", "setGlobalLeader", {
      conversationId: null,
    });
    await expect(ensure()).rejects.toMatchObject({
      problem: { code: "global_leader_required" },
    });

    // What a person or an older client saved stands, whoever it is: a Mistral Vibe Leader is
    // not rewritten here, nor after a restart. (Its session is refused when one is opened.)
    const older = await ensure(worker.id);
    expect(older.globalLeader.agentId).toBe(worker.id);
    expect(await ensure()).toEqual(older);
    await world.halt();
    world = await World.start({ dataDir: world.dataDir, runtimes: runtimes() });
    expect(await ensure()).toEqual(older);
  });

  it("is read on the machine the agent runs on, as that machine's runtime declares", () => {
    const store = new Store(new DatabaseSync(":memory:"));
    applyMigrations(
      store.db,
      loadMigrations(
        fileURLToPath(new URL("../src/migrations/", import.meta.url)),
      ),
    );
    const primary = new Machines(store).seed();
    const home = mkdtempSync(join(tmpdir(), "yuki-can-lead-"));
    try {
      const agents = new Agents(store, new Projects(store), {
        primary,
        home,
        installed: () => true,
        // An SSH host's Codex, as it has said: it gives a session no environment there.
        refused: (runtime, machineId) =>
          machineId === "ssh-host" && runtime === "codex"
            ? { env: "no environment crosses" }
            : undefined,
      });
      const record: AgentRecord = {
        id: "one",
        name: "One",
        instructions: "",
        persona: "",
        runtime: "codex",
        model: null,
        thinkingLevel: null,
        machineId: null,
        systemRole: null,
        avatarSeed: null,
        avatarSeeds: [],
        createdAt: 1,
        updatedAt: 1,
      };
      expect(agents.view(record).canLead).toBe(true);
      expect(agents.view({ ...record, machineId: "ssh-host" }).canLead).toBe(
        false,
      );
      // Another machine's word is not this one's: unknown is read by the runtime alone.
      expect(agents.view({ ...record, machineId: "elsewhere" }).canLead).toBe(
        true,
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
