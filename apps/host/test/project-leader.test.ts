/*
 * A project has a runtime configuration and no Leader of its own, and an agent works in one of the
 * project's chats at a time (ADR-0004, `docs/project-leader.md`). What is asked of the host here,
 * with a scripted model:
 *
 * - the configuration says who a message that names nobody reaches in a historical topic, and
 *   who the project's tasks dispatch to by default; no chat is made for it and none changes
 *   hands when it changes (`projects.setRuntime`);
 * - a project's chat is a chat with one agent of it, opened by name, one per agent; a historical
 *   main chat of the Leader version is that chat for the agent it was with;
 * - a message that names nobody goes to the configured agent, one that names agents goes to them
 *   and only them, whoever is recorded as having taken part;
 * - an agent with a turn under way, or accepted, in one chat is not written to in another, and
 *   is again when it is free;
 * - what one chat cannot do to a context the others share.
 *
 * What an agent learns across the chats is `shared-context.test.ts`.
 */
import type { Runtime, UserQuestionAnswer } from "@botiverse/oar";
import { scriptedRuntime } from "@botiverse/oar/testing";
import type {
  ChannelResults,
  ChannelView,
  ConversationResults,
  ConversationSummary,
  GlobalLeaderView,
  OccupancyView,
  ProjectResults,
  TaskResults,
} from "@yuki/client-contracts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { platforms } from "../src/channels/platforms";
import { fakePlatform } from "./channel-fake";
import { section, until } from "./client";
import { SHIP, hostQuestions } from "./fixtures/user-question";
import { CLAUDE, World, gated, refused, registryOf, runtimeOf } from "./world";

/** A directory outside the host's own, for a second project or a second place to work. */
const folder = () => mkdtempSync(join(tmpdir(), "yuki-leader-"));

/** The summary of a chat as the list holds it. */
const summaryOf = (world: World, id: string) =>
  world.conversations().find((one) => one.id === id);

/** The project as the list holds it. */
const projectOf = (world: World, id: string) =>
  world.projects().find((one) => one.id === id);

/** Every agent the list says is at work in a chat of some project. */
const occupied = (world: World) =>
  section<OccupancyView[]>(world.client, "conversations", "occupied") ?? [];

/** A runtime whose every turn waits to be told to go on: a controlled point to hold an agent at. */
function holding(said = "Working on it") {
  const gate = gated(said);
  let turns = 0;
  return {
    runtime: runtimeOf("claude", async (turn) => {
      turns += 1;
      await gate.turn(turn);
    }),
    get turns() {
      return turns;
    },
    release: gate.release,
  };
}

/** A project whose runtime configuration is the named agent, working in a directory (the host's own unless named). */
async function configuredProject(
  world: World,
  agentId: string,
  path = world.dataDir,
) {
  const { project } = await world.call<ProjectResults["create"]>(
    "projects",
    "create",
    { path },
  );
  return (await world.setRuntime(project.id, agentId)).project;
}

/**
 * A Claude that asks the person one question, through the host, on a turn told to "look at this";
 * its other turns answer. What it heard is read once the person answered.
 */
function questioning() {
  let ask: (body: unknown) => Promise<UserQuestionAnswer> = () =>
    Promise.reject(new Error("the session is not open"));
  let heard: UserQuestionAnswer | undefined;
  const inner = scriptedRuntime({
    id: "claude",
    brand: { name: "Claude Code", icon: null },
    turn: async (turn) => {
      if (!turn.input.includes("look at this")) {
        turn.say("ok");
        return;
      }
      turn.say("one moment");
      heard = await ask(SHIP);
      turn.say(" heard");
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
    session: async (installation, sessionOptions, context) => {
      const session = await inner.session(
        installation,
        sessionOptions,
        context,
      );
      const wrapped = hostQuestions(session);
      ask = wrapped.ask;
      return wrapped.session;
    },
  };
  return { runtime, heard: () => heard };
}

/** One more topic of a project, working in the directories named (the project's own otherwise). */
async function topic(
  world: World,
  projectId: string,
  directoryIds?: string[],
  name?: string,
): Promise<ConversationSummary> {
  return world.legacyTopic(projectId, name, directoryIds);
}

/**
 * Say something in the named agent's chat of the project: the chat the client's ＋ opens, made
 * if it is not there. Returns the chat it was said in, and what was sent.
 */
async function toAgent(
  world: World,
  projectId: string,
  agentId: string,
  text: string,
) {
  const chat = await world.workerChat(projectId, agentId);
  const sent = await world.send({ conversationId: chat.id, text });
  return { chatId: chat.id, sent };
}

/** The ids in a refusal's comma-joined parameter, in no order that matters. */
const ids = (joined: string | undefined) => (joined ?? "").split(",").sort();

describe("a project, its runtime configuration and the global Leader", () => {
  let world: World;
  afterEach(async () => {
    await world?.stop();
  });

  it("is made with no configuration of its own, and names the agent its configuration is set to", async () => {
    world = await World.start({ runtimes: registryOf(CLAUDE) });
    const ada = await world.agent("Ada");
    const made = await world.call<ProjectResults["create"]>(
      "projects",
      "create",
      { path: world.dataDir },
    );
    expect(made.project).toMatchObject({
      leaderAgentId: null,
      shareReports: false,
    });
    expect(projectOf(world, made.project.id)?.mainConversationId).toBeNull();

    // The configuration is chosen in the project's settings, after the project is there.
    const configured = await world.setRuntime(made.project.id, ada.id);
    expect(configured.project.leaderAgentId).toBe(ada.id);

    // An agent that is not one there is refuses the whole call: the configuration is as it was.
    const elsewhere = folder();
    try {
      await refused(
        world.setRuntime(made.project.id, "nobody"),
        "unknown_agent",
      );
      expect(projectOf(world, made.project.id)?.leaderAgentId).toBe(ada.id);

      // An empty project is made with no configuration of its own too.
      const empty = await world.call<ProjectResults["createEmpty"]>(
        "projects",
        "createEmpty",
        { name: "Later" },
      );
      expect(empty.project).toMatchObject({
        leaderAgentId: null,
        path: "",
        primaryDirectoryId: null,
      });
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it("opens no chat where there is none, and makes nothing where the project has no directory", async () => {
    let turns = 0;
    world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", (turn) => {
          turns += 1;
          turn.say("ok");
        }),
      ),
    });
    const ada = await world.agent("Ada");
    const { project } = await world.call<ProjectResults["createEmpty"]>(
      "projects",
      "createEmpty",
      { name: "Ideas" },
    );
    // The project is there to be opened: no chat exists, and no model ran.
    expect(projectOf(world, project.id)?.mainConversationId).toBeNull();
    expect(world.conversations()).toEqual([]);
    expect(turns).toBe(0);

    // A chat is refused while the project works in no directory — refused whole: no chat is
    // made to hold nothing, and no model is asked.
    await refused(
      world.call("conversations", "openProjectChat", {
        projectId: project.id,
        agentId: ada.id,
      }),
      "project_has_no_directory",
    );
    expect(world.conversations()).toEqual([]);
    expect(turns).toBe(0);

    // A directory joins the project, and the chat with the agent opens and takes a message.
    await world.call("projects", "addDirectory", {
      projectId: project.id,
      path: world.dataDir,
    });
    // Before anything is said in it, the chat is called after its agent — the same rule that
    // names a free chat after its agent — and not after the project it sits in.
    const opened = await world.call<ConversationResults["openProjectChat"]>(
      "conversations",
      "openProjectChat",
      { projectId: project.id, agentId: ada.id },
    );
    expect(opened.conversation).toMatchObject({
      name: "Ada",
      nameSource: "agent",
    });
    const { chatId, sent } = await toAgent(
      world,
      project.id,
      ada.id,
      "first word",
    );
    expect(chatId).toBe(opened.conversation.id);
    await world.settled(chatId, sent.replies[0]!.id, "done");
    expect(sent.replies[0]?.agentId).toBe(ada.id);
    expect(summaryOf(world, chatId)).toMatchObject({
      type: "project",
      isMain: false,
      ownContext: false,
      leaderId: ada.id,
      stewardId: ada.id,
      directAgentId: ada.id,
      busy: null,
    });
    // No chat of a project is its main chat now: the project's row names none.
    expect(projectOf(world, project.id)?.mainConversationId).toBeNull();
    expect(turns).toBe(1);
  });

  it("reuses a historical main chat as the chat of the agent it was with, and keeps every word however many write at once", async () => {
    world = await World.start({ runtimes: registryOf(CLAUDE) });
    const ada = await world.agent("Ada");
    const project = await configuredProject(world, ada.id);
    // A main chat of the Leader version: the project's entry, kept as it was, with the agent it
    // was with. New chats are never main chats; this one stays what it was.
    const made = await world.workerChat(project.id, ada.id);
    world.host.store.run(
      "UPDATE conversation SET main = 1 WHERE id = ?",
      made.id,
    );
    expect(world.host.product.engine.conversations.mainOf(project.id)?.id).toBe(
      made.id,
    );
    // Two windows open the agent's chat, the same moment: the one chat there is, and no other.
    const [first, second] = await Promise.all([
      world.call<ConversationResults["openProjectChat"]>(
        "conversations",
        "openProjectChat",
        { projectId: project.id, agentId: ada.id },
      ),
      world.call<ConversationResults["openProjectChat"]>(
        "conversations",
        "openProjectChat",
        { projectId: project.id, agentId: ada.id },
      ),
    ]);
    expect(first.conversation).toMatchObject({ id: made.id, isMain: true });
    expect(second.conversation.id).toBe(made.id);
    expect(
      world.conversations().filter((one) => one.projectId === project.id),
    ).toHaveLength(1);

    // Both messages are kept, and neither is lost nor answered twice.
    const one = await world.send({
      conversationId: made.id,
      text: "from one window",
    });
    const other = await world.send({
      conversationId: made.id,
      text: "from the other",
    });
    for (const sent of [one, other])
      await world.settled(made.id, sent.replies.at(-1)!.id, "done");
    expect(
      world
        .timeline(made.id)
        .filter((row) => row.author === "user")
        .map((row) => row.text),
    ).toEqual(["from one window", "from the other"]);
    expect(
      world.timeline(made.id).filter((row) => row.author === "agent"),
    ).toHaveLength(2);

    // A topic opened meanwhile: opening the agent's chat again is still that chat, not a new
    // one, and the topic is a topic.
    const another = await topic(world, project.id);
    expect(another.isMain).toBe(false);
    expect((await world.workerChat(project.id, ada.id)).id).toBe(made.id);
    expect(
      world.conversations().filter((one) => one.projectId === project.id),
    ).toHaveLength(2);
  });

  it("takes a task made from the project's own page before there is any chat", async () => {
    world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    const ada = await world.agent("Ada");
    const project = await configuredProject(world, ada.id);
    const made = await world.call<TaskResults["create"]>("tasks", "create", {
      projectId: project.id,
      tasks: [{ title: "A task", assignee: ada.id }],
    });
    expect(made.tasks[0]).toMatchObject({
      projectId: project.id,
      title: "A task",
    });
    // Runs are off here, so no execution chat was made: no chat of any kind exists, and the
    // project names no main chat.
    expect(world.conversations()).toEqual([]);
    expect(projectOf(world, project.id)?.mainConversationId).toBeNull();
  });

  it("keeps addressing by name available to legacy project topics", async () => {
    const inputs: string[] = [];
    world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", (turn) => {
          inputs.push(turn.input);
          turn.say("ok");
        }),
      ),
    });
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const project = await configuredProject(world, ada.id);
    const chatId = (await world.legacyTopic(project.id)).id;
    const sent = await world.send({
      conversationId: chatId,
      text: "who is here?",
    });
    await world.settled(chatId, sent.replies[0]!.id, "done");
    expect(sent.replies.map((reply) => reply.agentId)).toEqual([ada.id]);

    // Bob was never added to the chat, and is written to by being named — once, however often he
    // is named.
    const named = await world.send({
      conversationId: chatId,
      text: "Bob, look at this",
      mentions: [bob.id, bob.id],
    });
    expect(named.replies.map((reply) => reply.agentId)).toEqual([bob.id]);
    await world.settled(chatId, named.replies[0]!.id, "done");
    expect(
      world
        .members(chatId)
        .map((one) => one.agentId)
        .sort(),
    ).toEqual([ada.id, bob.id].sort());
    // Naming Bob changed nothing about who a message that names nobody goes to.
    const after = await world.send({
      conversationId: chatId,
      text: "and now?",
    });
    await world.settled(chatId, after.replies[0]!.id, "done");
    expect(after.replies.map((reply) => reply.agentId)).toEqual([ada.id]);

    // An agent that is not one is refused whole: nothing is written and nobody is woken.
    const rows = world.timeline(chatId).length;
    await refused(
      world.send({ conversationId: chatId, text: "hey", mentions: ["nobody"] }),
      "unknown_mention",
    );
    expect(world.timeline(chatId)).toHaveLength(rows);
    expect(inputs).toHaveLength(3);

    // Words that look like a name are words: only the ids the message names are names.
    const quoted = await world.send({
      conversationId: chatId,
      text: "@Bob said hello in `@Ada`",
    });
    expect(quoted.replies.map((reply) => reply.agentId)).toEqual([ada.id]);
    await world.settled(chatId, quoted.replies[0]!.id, "done");
  });

  it("refuses a message that names nobody in a project with no configured agent, rather than choosing someone", async () => {
    const inputs: string[] = [];
    world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", (turn) => {
          inputs.push(turn.input);
          turn.say("ok");
        }),
      ),
    });
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    // An empty project nobody chose an agent for, given a directory and a topic by a client that
    // names no agent: as a project of the old version could not be told apart.
    const { project } = await world.call<ProjectResults["createEmpty"]>(
      "projects",
      "createEmpty",
      { name: "Unled" },
    );
    await world.call("projects", "addDirectory", {
      projectId: project.id,
      path: world.dataDir,
    });
    const chat = await topic(world, project.id);
    expect(projectOf(world, project.id)?.leaderAgentId).toBeNull();

    // Until someone chooses, a message that names nobody is refused and says how to name one…
    const refusing = world.send({ conversationId: chat.id, text: "hello?" });
    await refused(refusing, "leader_required");
    await expect(refusing).rejects.toMatchObject({
      problem: { params: { projectId: project.id } },
    });
    expect(
      ((await refusing.catch((caught: unknown) => caught)) as Error).message,
    ).toBe(
      `${project.name} has no configured agent yet: name one with @ to write here.`,
    );
    expect(world.timeline(chat.id)).toEqual([]);
    // …and one that names an agent still goes to that agent.
    const named = await world.send({
      conversationId: chat.id,
      text: "Ada, this one",
      mentions: [ada.id],
    });
    await world.settled(chat.id, named.replies[0]!.id, "done");
    expect(inputs).toHaveLength(1);

    // The configuration is chosen in the project's settings; from then on the default is that agent's.
    const chosen = await world.setRuntime(project.id, bob.id);
    expect(chosen.project.leaderAgentId).toBe(bob.id);
    const next = await world.send({
      conversationId: chat.id,
      text: "and now?",
    });
    await world.settled(chat.id, next.replies[0]!.id, "done");
    expect(next.replies[0]?.agentId).toBe(bob.id);
    expect(summaryOf(world, chat.id)?.leaderId).toBe(bob.id);
  });

  it("gives messages that name nobody to the new configuration from the change on, and leaves what was accepted with the old one", async () => {
    const hold = holding();
    world = await World.start({ runtimes: registryOf(hold.runtime) });
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const project = await configuredProject(world, ada.id);
    const { chatId, sent } = await toAgent(
      world,
      project.id,
      ada.id,
      "start this",
    );
    await world.settled(chatId, sent.replies[0]!.id, "working");
    // Accepted while Ada was the configuration: a message queued behind her turn is hers
    // whoever the configuration names now.
    const queued = await world.send({
      conversationId: chatId,
      text: "and then this",
      mode: "queue",
    });
    expect(queued.replies[0]?.agentId).toBe(ada.id);

    const changed = await world.setRuntime(project.id, bob.id);
    expect(changed.project.leaderAgentId).toBe(bob.id);
    expect(world.row(chatId, queued.replies[0]!.id)?.agentId).toBe(ada.id);

    // The change touches no chat: Ada's chat is Ada's still, and no chat of the project was
    // moved, archived or made for it.
    expect(projectOf(world, project.id)).toMatchObject({
      mainConversationId: null,
      leaderAgentId: bob.id,
    });
    expect(summaryOf(world, chatId)).toMatchObject({
      isMain: false,
      directAgentId: ada.id,
      leaderId: ada.id,
      stewardId: ada.id,
      busy: null,
    });
    hold.release();
    await world.settled(chatId, sent.replies[0]!.id, "done");
    await world.settled(chatId, queued.replies[0]!.id, "done");
    const next = await world.send({
      conversationId: chatId,
      text: "who answers now?",
    });
    expect(next.replies.map((reply) => reply.agentId)).toEqual([ada.id]);
    await world.settled(chatId, next.replies[0]!.id, "done");
    // The configured agent has a chat of its own, and it is not Ada's.
    const bobChat = await world.workerChat(project.id, bob.id);
    expect(bobChat.id).not.toBe(chatId);
    const toBob = await world.send({
      conversationId: bobChat.id,
      text: "hi Bob",
    });
    expect(toBob.replies.map((reply) => reply.agentId)).toEqual([bob.id]);
    await world.settled(bobChat.id, toBob.replies[0]!.id, "done");

    // An agent that is not one there is refused, and so is a configuration named for a project
    // whose configuration changed meanwhile: it is as it was. (The stale `previousAgentId` is
    // Ada's, the one the change replaced with Bob.)
    await refused(world.setRuntime(project.id, "nobody"), "unknown_agent");
    await refused(
      world.setRuntime(project.id, ada.id, ada.id),
      "leader_changed",
    );
    expect(projectOf(world, project.id)?.leaderAgentId).toBe(bob.id);
  });

  it("does not let an agent be deleted while a project's configuration is it, and lets it go once none is", async () => {
    world = await World.start({ runtimes: registryOf(CLAUDE) });
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const elsewhere = folder();
    try {
      const one = await configuredProject(world, ada.id, elsewhere);
      const two = await configuredProject(world, ada.id);
      const refusing = world.call("agents", "delete", { agentId: ada.id });
      await refused(refusing, "agent_is_leader");
      const error = (await refusing.catch((caught: unknown) => caught)) as {
        message: string;
        problem: { params: { projects: string } };
      };
      expect(error.message).toBe(
        "Ada is the configuration of " +
          [one.name, two.name].sort().join(", ") +
          ": choose another configuration for them first.",
      );
      expect(ids(error.problem.params.projects)).toEqual(
        [one.id, two.id].sort(),
      );
      expect(world.agents().map((agent) => agent.id)).toContain(ada.id);
      for (const project of [one, two])
        await world.setRuntime(project.id, bob.id);
      await world.call("agents", "delete", { agentId: ada.id });
      expect(world.agents().map((agent) => agent.id)).toEqual([bob.id]);
      expect(projectOf(world, two.id)?.leaderAgentId).toBe(bob.id);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  const ensureLeader = (agentId?: string) =>
    world.call<ConversationResults["ensureGlobalLeader"]>(
      "conversations",
      "ensureGlobalLeader",
      { agentId },
    );

  it("routes new projects to the home Leader, and every chat keeps its own agent through switches and restart", async () => {
    world = await World.start({ runtimes: registryOf(CLAUDE) });
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const { project } = await world.project(world.dataDir);
    expect(project.leaderAgentId).toBeNull();
    const { conversationId } = (await ensureLeader(ada.id)).globalLeader;
    // A project made before the choice follows it from the choice on.
    expect(projectOf(world, project.id)?.leaderAgentId).toBe(ada.id);
    const first = await toAgent(world, project.id, ada.id, "Only this project");
    await world.settled(first.chatId, first.sent.replies[0]!.id, "done");
    expect(first.chatId).not.toBe(conversationId);
    const worker = await world.workerChat(project.id, bob.id);
    const toWorker = await world.send({
      conversationId: worker.id,
      text: "Bob's own chat",
    });
    expect(toWorker.replies.map((reply) => reply.agentId)).toEqual([bob.id]);
    await world.settled(worker.id, toWorker.replies[0]!.id, "done");
    // A project made after the choice is configured with it from the start.
    const { project: empty } = await world.call<ProjectResults["createEmpty"]>(
      "projects",
      "createEmpty",
      { name: "Another" },
    );
    expect(empty.leaderAgentId).toBe(ada.id);
    expect(world.agents()).toHaveLength(2);

    // The home Leader changes: the projects that follow it dispatch to the new one, and no chat
    // of any of them changes hands.
    await world.call("conversations", "switchGlobalLeader", {
      conversationId,
      previousAgentId: ada.id,
      agentId: bob.id,
    });
    expect(projectOf(world, project.id)?.leaderAgentId).toBe(bob.id);
    // The main marker is history: `0047` dropped the trigger that moved it to the configured
    // agent's chat, so a project that never had a main chat keeps having none, and no chat of
    // this one changes hands.
    expect(projectOf(world, project.id)?.mainConversationId).toBeNull();
    const kept = await world.send({
      conversationId: first.chatId,
      text: "Still Ada",
    });
    expect(kept.replies.map((reply) => reply.agentId)).toEqual([ada.id]);
    await world.settled(first.chatId, kept.replies[0]!.id, "done");
    const stillBob = await world.send({
      conversationId: worker.id,
      text: "Still Bob",
    });
    expect(stillBob.replies.map((reply) => reply.agentId)).toEqual([bob.id]);
    await world.settled(worker.id, stillBob.replies[0]!.id, "done");
    expect(projectOf(world, project.id)?.leaderAgentId).toBe(bob.id);

    // What the host kept is what it starts with again: the configuration, and both chats apart.
    await world.halt();
    world = await World.start({
      dataDir: world.dataDir,
      runtimes: registryOf(CLAUDE),
    });
    expect(projectOf(world, project.id)?.leaderAgentId).toBe(bob.id);
    await world.call("conversations", "switchGlobalLeader", {
      conversationId,
      previousAgentId: bob.id,
      agentId: ada.id,
    });
    expect(projectOf(world, project.id)?.leaderAgentId).toBe(ada.id);
    await world.call("conversations", "setGlobalLeader", {
      conversationId: null,
    });
    expect(projectOf(world, project.id)?.leaderAgentId).toBeNull();
  });

  it("opens one fresh global Leader chat across simultaneous calls and restarts", async () => {
    world = await World.start({ runtimes: registryOf(CLAUDE) });
    const { agent, conversation } = await world.freeChat();
    const [first, second] = await Promise.all([ensureLeader(), ensureLeader()]);
    const { conversationId, agentId } = first.globalLeader;
    expect(second).toEqual(first);
    expect(agentId).toBe(agent.id);
    expect(conversationId).not.toBe(conversation.id);
    expect(world.conversations()).toHaveLength(2);
    expect(summaryOf(world, conversationId)).toMatchObject({
      projectId: agent.homeProjectId,
      type: "free",
      stewardId: agent.id,
    });
    world.client.wire.subscribe(`conversations.${conversationId}`);
    const sent = await world.send({ conversationId, text: "remember this" });
    await world.settled(conversationId, sent.replies[0]!.id, "done");

    await world.halt();
    world = await World.start({
      dataDir: world.dataDir,
      runtimes: registryOf(CLAUDE),
    });
    const other = await world.agent("Other");
    expect(await ensureLeader(other.id)).toEqual(first);
    expect(world.conversations()).toHaveLength(2);
    world.client.wire.subscribe(`conversations.${conversationId}`);
    await until(
      () =>
        world.row(conversationId, sent.message.id)?.text === "remember this",
      "the global Leader's history to be loaded",
    );
  });

  it("switches the Leader in place while idle, preserving history and rejecting stale choices", async () => {
    const gate = holding();
    world = await World.start({ runtimes: registryOf(gate.runtime) });
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const { conversationId } = (await ensureLeader(ada.id)).globalLeader;
    await world.follow(`conversations.${conversationId}`);
    const change = (id = conversationId) =>
      world.call("conversations", "switchGlobalLeader", {
        conversationId: id,
        previousAgentId: ada.id,
        agentId: bob.id,
      });
    await refused(change("another-chat"), "leader_changed");
    const sent = await world.send({ conversationId, text: "Keep the plan." });
    try {
      await until(() => gate.turns === 1, "the Leader to start");
      await refused(change(), "leader_busy");
      expect((await ensureLeader()).globalLeader.agentId).toBe(ada.id);
    } finally {
      gate.release();
    }
    await world.settled(conversationId, sent.replies[0]!.id, "done");
    const switched = { globalLeader: { conversationId, agentId: bob.id } };
    expect(await change()).toEqual(switched);
    expect(await ensureLeader()).toEqual(switched);
    await refused(change(), "leader_changed");
    expect(world.conversations()).toHaveLength(1);
    expect(world.row(conversationId, sent.message.id)?.text).toBe(
      "Keep the plan.",
    );
    expect(
      world.members(conversationId).map((member) => member.agentId),
    ).toEqual([bob.id]);
    const next = await world.send({ conversationId, text: "Continue." });
    expect(next.replies[0]?.agentId).toBe(bob.id);
    await world.settled(conversationId, next.replies[0]!.id, "done");
  });

  it("requires a clear first choice and respects an explicitly cleared global Leader", async () => {
    world = await World.start({ runtimes: registryOf(CLAUDE) });
    await refused(ensureLeader(), "global_leader_required");
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    await refused(ensureLeader(), "global_leader_required");
    await refused(ensureLeader("missing"), "unknown_agent");
    expect(world.conversations()).toHaveLength(0);
    await world.call("agents", "setDefault", { agentId: bob.id });
    const first = await ensureLeader();
    expect(first.globalLeader.agentId).toBe(bob.id);
    await world.call("conversations", "setGlobalLeader", {
      conversationId: null,
    });
    await refused(ensureLeader(), "global_leader_required");
    const chosen = await ensureLeader(ada.id);
    expect(chosen.globalLeader.agentId).toBe(ada.id);
    expect(world.conversations()).toHaveLength(2);
    await world.call("conversations", "setGlobalLeader", {
      conversationId: first.globalLeader.conversationId,
    });
    expect(await ensureLeader()).toEqual(first);
  });

  it("does not take a stored choice it cannot read as no choice made", async () => {
    world = await World.start({ runtimes: registryOf(CLAUDE) });
    const ada = await world.agent("Ada");
    // Ada is the one ordinary agent on this machine: what a first setup would pick by itself.
    // What is kept under the key is not JSON, so it cannot be read. That is not "never chosen".
    world.host.store.run(
      "INSERT INTO setting (key, value, updated_at) VALUES ('leader.globalChat', '{\"id\":', 0)",
    );
    await refused(ensureLeader(), "global_leader_required");
    expect(world.conversations()).toHaveLength(0);
    expect(
      world.host.store.value<string>(
        "SELECT value FROM setting WHERE key = 'leader.globalChat'",
      ),
    ).toBe('{"id":');
    // A choice that names the agent is written over it.
    expect((await ensureLeader(ada.id)).globalLeader.agentId).toBe(ada.id);
  });

  it("excludes legacy system agents even if set as the default", async () => {
    world = await World.start({ runtimes: registryOf(CLAUDE) });
    const { agent, conversation } = await world.freeChat("Legacy");
    world.host.store.run(
      "UPDATE agent SET system_role = 'captain' WHERE id = ?",
      agent.id,
    );
    await world.call("agents", "setDefault", { agentId: agent.id });
    await refused(ensureLeader(), "global_leader_required");
    await refused(ensureLeader(agent.id), "global_leader_required");
    await refused(
      world.call("conversations", "setGlobalLeader", {
        conversationId: conversation.id,
      }),
      "not_a_free_chat",
    );
    const ada = await world.agent("Ada");
    expect((await ensureLeader()).globalLeader.agentId).toBe(ada.id);
  });

  it("leaves no orphan chat if saving the global Leader fails", async () => {
    world = await World.start({ runtimes: registryOf(CLAUDE) });
    await world.agent("Ada");
    world.host.store.run(`CREATE TRIGGER refuse_leader BEFORE INSERT ON setting
      WHEN NEW.key = 'leader.globalChat' BEGIN SELECT RAISE(ABORT, 'refused'); END`);
    await expect(ensureLeader()).rejects.toThrow();
    world.host.store.run("DROP TRIGGER refuse_leader");
    await ensureLeader();
    expect(world.conversations()).toHaveLength(1);
  });

  it("keeps one free chat as the global Leader's door, apart from every project", async () => {
    world = await World.start({ runtimes: registryOf(CLAUDE) });
    const ada = await world.agent("Ada");
    const door = await world.freeChat("Grace");
    const set = await world.call<ConversationResults["setGlobalLeader"]>(
      "conversations",
      "setGlobalLeader",
      { conversationId: door.conversation.id },
    );
    expect(set.globalLeader).toEqual({
      conversationId: door.conversation.id,
      agentId: door.agent.id,
    });
    const shown = () =>
      section<GlobalLeaderView | null>(
        world.client,
        "conversations",
        "globalLeader",
      );
    await until(() => shown() !== undefined, "the door to be shown");
    expect(shown()).toEqual(set.globalLeader);
    expect(await ensureLeader()).toEqual(set);

    // A project's chat is not a door.
    const project = await configuredProject(world, ada.id);
    const chat = await topic(world, project.id);
    await refused(
      world.call("conversations", "setGlobalLeader", {
        conversationId: chat.id,
      }),
      "not_a_free_chat",
    );
    expect(shown()?.conversationId).toBe(door.conversation.id);

    // Who the door is with is not changed behind the setting's back…
    await refused(
      world.call("conversations", "setSteward", {
        conversationId: door.conversation.id,
        agentId: ada.id,
      }),
      "global_leader_chat",
    );
    // …and the agent behind it is not deleted either, until the door is closed.
    await refused(
      world.call("agents", "delete", { agentId: door.agent.id }),
      "global_leader_chat",
    );
    const ended = await world.call<ConversationResults["setGlobalLeader"]>(
      "conversations",
      "setGlobalLeader",
      { conversationId: null },
    );
    expect(ended.globalLeader).toBeNull();
    await refused(
      world.call("agents", "delete", { agentId: door.agent.id }),
      "agent_in_use",
    );
    expect(world.agents().map((agent) => agent.id)).toContain(door.agent.id);

    // Only a live chat can become the global Leader's entry.
    const other = await world.freeChat("Hana");
    await world.call("conversations", "update", {
      conversationId: other.conversation.id,
      archived: true,
    });
    await refused(
      world.call("conversations", "setGlobalLeader", {
        conversationId: other.conversation.id,
      }),
      "not_a_free_chat",
    );
    await until(() => shown() === null, "the door to be closed");
  });

  it("creates independent free chats alongside an active global Leader without projects or tasks", async () => {
    world = await World.start({ runtimes: registryOf(CLAUDE) });
    const ada = await world.agent("Ada");
    const leader = (await ensureLeader(ada.id)).globalLeader;
    world.client.wire.subscribe(`conversations.${leader.conversationId}`);
    const leaderTurn = await world.send({
      conversationId: leader.conversationId,
      text: "Leader note",
    });
    await world.settled(
      leader.conversationId,
      leaderTurn.replies[0]!.id,
      "done",
    );

    const first = await world.call<ConversationResults["create"]>(
      "conversations",
      "create",
      { agentIds: [ada.id], stewardId: ada.id },
    );
    const second = await world.call<ConversationResults["create"]>(
      "conversations",
      "create",
      { agentIds: [ada.id], stewardId: ada.id },
    );
    expect(first.conversation.type).toBe("free");
    expect(second.conversation.type).toBe("free");
    expect(first.conversation.id).not.toBe(leader.conversationId);
    expect(second.conversation.id).not.toBe(leader.conversationId);
    expect(second.conversation.id).not.toBe(first.conversation.id);
    expect(
      world.projects().filter((project) => project.kind === "project"),
    ).toEqual([]);
    expect(world.host.store.all("SELECT id FROM task")).toEqual([]);
    expect((await ensureLeader()).globalLeader).toEqual(leader);

    world.client.wire.subscribe(`conversations.${first.conversation.id}`);
    const freeTurn = await world.send({
      conversationId: first.conversation.id,
      text: "Standalone free chat message",
    });
    await world.settled(first.conversation.id, freeTurn.replies[0]!.id, "done");
    expect(world.host.store.all("SELECT id FROM task")).toEqual([]);
    expect(
      world.projects().filter((project) => project.kind === "project"),
    ).toEqual([]);

    // Restarting the host preserves the global Leader and both free chats with their separate histories.
    await world.halt();
    world = await World.start({
      dataDir: world.dataDir,
      runtimes: registryOf(CLAUDE),
    });
    expect((await ensureLeader()).globalLeader).toEqual(leader);
    world.client.wire.subscribe(`conversations.${first.conversation.id}`);
    world.client.wire.subscribe(`conversations.${leader.conversationId}`);
    await until(
      () =>
        world
          .timeline(first.conversation.id)
          .some((row) => row.text === "Standalone free chat message"),
      "free chat history after restart",
    );
    await until(
      () =>
        world
          .timeline(leader.conversationId)
          .some((row) => row.text === "Leader note"),
      "leader history after restart",
    );
    expect(
      world
        .timeline(leader.conversationId)
        .some((row) => row.text === "Standalone free chat message"),
    ).toBe(false);

    const followUp = await world.send({
      conversationId: first.conversation.id,
      text: "Continuing after restart",
    });
    await world.settled(first.conversation.id, followUp.replies[0]!.id, "done");
    expect(
      world
        .timeline(first.conversation.id)
        .filter((row) => row.author === "user")
        .map((row) => row.text),
    ).toEqual(["Standalone free chat message", "Continuing after restart"]);
  });

  it("says what can be done in each kind of chat, and where an agent is working", async () => {
    const hold = holding();
    world = await World.start({ runtimes: registryOf(hold.runtime) });
    const ada = await world.agent("Ada");
    const project = await configuredProject(world, ada.id);
    const { chatId, sent } = await toAgent(world, project.id, ada.id, "go");
    await world.settled(chatId, sent.replies[0]!.id, "working");
    const info = () =>
      section<{ abilities: unknown }>(
        world.client,
        `conversations.${chatId}`,
        "info",
      );
    await until(() => info()?.abilities !== undefined, "what the chat can do");
    expect(info()?.abilities).toEqual({
      edit: false,
      reset: "project",
      retry: true,
      slash: true,
      switchAgent: true,
      address: false,
    });
    await until(
      () => occupied(world).some((one) => one.agentId === ada.id),
      "the agent to be shown at work",
    );
    expect(occupied(world).find((one) => one.agentId === ada.id)).toMatchObject(
      {
        projectId: project.id,
        conversationId: chatId,
        status: "working",
      },
    );

    const free = await world.freeChat("Grace");
    const freeInfo = () =>
      section<{ abilities: unknown }>(
        world.client,
        `conversations.${free.conversation.id}`,
        "info",
      );
    await until(
      () => freeInfo()?.abilities !== undefined,
      "what a free chat can do",
    );
    expect(freeInfo()?.abilities).toEqual({
      edit: true,
      reset: "chat",
      retry: true,
      slash: true,
      switchAgent: true,
      address: false,
    });
    expect(summaryOf(world, free.conversation.id)).toMatchObject({
      type: "free",
      leaderId: free.agent.id,
      isMain: false,
    });
    hold.release();
    await world.settled(chatId, sent.replies[0]!.id, "done");
    await until(
      () => !occupied(world).some((one) => one.agentId === ada.id),
      "the agent to be shown free",
    );
  });

  it("maps what an older client asks of a project onto what the project does", async () => {
    world = await World.start({ runtimes: registryOf(CLAUDE) });
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const { project } = await world.project();
    await refused(
      world.conversation(project.id, [ada.id, bob.id]),
      "one_agent",
    );
    expect(projectOf(world, project.id)?.leaderAgentId).toBeNull();
    const chat = await world.conversation(project.id, [ada.id]);
    expect(summaryOf(world, chat.id)).toMatchObject({
      type: "project",
      leaderId: ada.id,
      stewardId: ada.id,
      directAgentId: ada.id,
    });
    await refused(
      world.call("conversations", "invite", {
        conversationId: chat.id,
        agentId: bob.id,
      }),
      "one_agent",
    );
    await refused(
      world.send({ conversationId: chat.id, text: "Bob?", mentions: [bob.id] }),
      "not_addressable_here",
    );
    expect(world.timeline(chat.id)).toEqual([]);
    // Who answers is the chat's to say, not the project's: the old seat is not moved silently,
    // the call is refused with what to do instead.
    await refused(
      world.call("conversations", "setSteward", {
        conversationId: chat.id,
        agentId: bob.id,
      }),
      "leader_is_project_wide",
    );
    // Opening a chat names no configuration either: what an older client asked of the
    // project's first chat to decide is not decided by a chat, and its `main` field is not read.
    expect(projectOf(world, project.id)?.leaderAgentId).toBeNull();
    const again = await world.call<ConversationResults["create"]>(
      "conversations",
      "create",
      { projectId: project.id, agentIds: [bob.id], main: true },
    );
    expect(again.conversation).toMatchObject({
      type: "project",
      directAgentId: bob.id,
      isMain: false,
    });
    expect(projectOf(world, project.id)?.leaderAgentId).toBeNull();
    expect(projectOf(world, project.id)?.mainConversationId).toBeNull();
  });
});

describe("a project's chat put away and come back", () => {
  let world: World;
  const model = runtimeOf("claude", (turn) => {
    turn.say("ok");
  });
  afterEach(async () => {
    await world?.stop();
  });

  it("comes back when the agent's chat is opened again, and a historical main chat keeps its marker", async () => {
    world = await World.start({ runtimes: registryOf(model) });
    const ada = await world.agent("Ada");
    const project = await configuredProject(world, ada.id);
    // A main chat of the Leader version, kept as it was: the project's entry to this day.
    const main = await world.workerChat(project.id, ada.id);
    world.host.store.run(
      "UPDATE conversation SET main = 1 WHERE id = ?",
      main.id,
    );
    const said = await world.send({ conversationId: main.id, text: "hello" });
    await world.settled(main.id, said.replies[0]!.id, "done");

    // Put away, as any chat can be: off the list, and still the project's historical main chat.
    await world.call("conversations", "update", {
      conversationId: main.id,
      archived: true,
    });
    expect(summaryOf(world, main.id)).toBeUndefined();
    expect(world.host.product.engine.conversations.mainOf(project.id)?.id).toBe(
      main.id,
    );

    // Opened again — as the client's ＋ opens an agent's chat — it is back, the same chat, and
    // no second one is made.
    const back = await world.call<ConversationResults["openProjectChat"]>(
      "conversations",
      "openProjectChat",
      { projectId: project.id, agentId: ada.id },
    );
    expect(back.conversation).toMatchObject({
      id: main.id,
      isMain: true,
      archived: false,
    });
    expect(world.host.product.engine.conversations.get(main.id)?.archived).toBe(
      false,
    );
    expect(
      world.host.store.value(
        "SELECT COUNT(*) FROM conversation WHERE project_id = ? AND main = 1",
        project.id,
      ),
    ).toBe(1);

    // It is an ordinary chat now: a message in it is answered by its agent.
    const again = await world.send({
      conversationId: main.id,
      text: "and now?",
    });
    await world.settled(main.id, again.replies[0]!.id, "done");
    expect(again.replies[0]?.agentId).toBe(ada.id);
  });
});

describe("one agent, one chat of a project at a time", () => {
  let world: World;
  afterEach(async () => {
    // The channel tests speak for a platform: no platform is left speaking for the next test.
    vi.restoreAllMocks();
    await world?.stop();
  });

  it("refuses a message to an agent working in another chat of the project, and writes nothing", async () => {
    const hold = holding();
    world = await World.start({ runtimes: registryOf(hold.runtime) });
    const ada = await world.agent("Ada");
    const project = await configuredProject(world, ada.id);
    const { chatId: main, sent } = await toAgent(
      world,
      project.id,
      ada.id,
      "take your time",
    );
    await world.settled(main, sent.replies[0]!.id, "working");
    const other = await topic(world, project.id);

    const refusing = world.send({
      conversationId: other.id,
      text: "quick question",
    });
    await refused(refusing, "agent_busy");
    await expect(refusing).rejects.toMatchObject({
      problem: {
        params: { agentId: ada.id, conversationId: main, busy: ada.id },
      },
    });
    // No row was written, no reply was reserved, nothing waits in that chat, and the model was
    // asked nothing.
    expect(world.timeline(other.id)).toEqual([]);
    expect(hold.turns).toBe(1);
    expect(summaryOf(world, other.id)?.busy).toMatchObject({
      conversationId: main,
    });
    // The same refusal for a message that names the agent.
    await refused(
      world.send({
        conversationId: other.id,
        text: "Ada?",
        mentions: [ada.id],
      }),
      "agent_busy",
    );

    // The chat the agent works in still takes its words: into the turn under way, and queued
    // behind it.
    const into = await world.send({
      conversationId: main,
      text: "and this too",
    });
    expect(into.joined).toEqual([ada.id]);
    const queued = await world.send({
      conversationId: main,
      text: "then this",
      mode: "queue",
    });
    expect(queued.replies[0]?.status).toBe("queued");
    // Another chat of the project is refused still, now for the queued message too.
    await refused(
      world.send({ conversationId: other.id, text: "still here?" }),
      "agent_busy",
    );

    // No chat of the project touches the turn but the one it is in.
    await world
      .call("conversations", "stop", {
        conversationId: other.id,
        messageId: sent.replies[0]!.id,
      })
      .catch(() => undefined);
    expect(world.row(main, sent.replies[0]!.id)?.status).toBe("working");

    hold.release();
    await world.settled(main, sent.replies[0]!.id, "done");
    await world.settled(main, queued.replies[0]!.id, "done");
    // Free in the project again: the other chat is written to.
    const now = await world.send({ conversationId: other.id, text: "at last" });
    await world.settled(other.id, now.replies[0]!.id, "done");
    expect(world.timeline(other.id).map((row) => row.text)).toEqual([
      "at last",
      "Working on it done.",
    ]);
  });

  it("refuses a message that names several agents whole when one of them is busy elsewhere, and wakes nobody", async () => {
    const hold = holding();
    world = await World.start({ runtimes: registryOf(hold.runtime) });
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const cal = await world.agent("Cal");
    const project = await configuredProject(world, ada.id);
    const { chatId: main, sent } = await toAgent(
      world,
      project.id,
      ada.id,
      "hold Ada here",
    );
    await world.settled(main, sent.replies[0]!.id, "working");
    const other = await topic(world, project.id);
    const refusing = world.send({
      conversationId: other.id,
      text: "Bob, Cal, Ada: look",
      mentions: [bob.id, ada.id, cal.id],
    });
    await refused(refusing, "agent_busy");
    await expect(refusing).rejects.toMatchObject({
      problem: { params: { busy: ada.id } },
    });
    expect(world.timeline(other.id)).toEqual([]);
    expect(hold.turns).toBe(1);
    // The two who were free are not woken on their own.
    expect(occupied(world).map((one) => one.agentId)).toEqual([ada.id]);
    hold.release();
    await world.settled(main, sent.replies[0]!.id, "done");
  });

  it("keeps the agent to the chat whose turn waits on the person, and that answer goes to that turn alone", async () => {
    const { runtime, heard } = questioning();
    world = await World.start({ runtimes: registryOf(runtime) });
    const ada = await world.agent("Ada");
    const project = await configuredProject(world, ada.id);
    const { chatId: main, sent } = await toAgent(
      world,
      project.id,
      ada.id,
      "look at this",
    );
    const reply = sent.replies[0]!;
    await world.settled(main, reply.id, "waiting_for_input");
    const other = await topic(world, project.id);

    // Waiting on the person is being in that chat still.
    expect(occupied(world).find((one) => one.agentId === ada.id)).toMatchObject(
      {
        projectId: project.id,
        conversationId: main,
        status: "waiting_for_input",
      },
    );
    expect(summaryOf(world, other.id)?.busy).toMatchObject({
      conversationId: main,
    });
    await refused(
      world.send({ conversationId: other.id, text: "while we wait" }),
      "agent_busy",
    );
    expect(world.timeline(other.id)).toEqual([]);

    // Another chat of the project cannot answer for that turn…
    const answer = {
      kind: "answered" as const,
      answers: { "Ship it?": { selected: ["Yes"] } },
    };
    expect(
      await world.call("conversations", "answerAsk", {
        conversationId: other.id,
        messageId: reply.id,
        requestId: "q-1",
        answer,
      }),
    ).toEqual({ answered: false });
    expect(heard()).toBeUndefined();
    expect(world.row(main, reply.id)?.status).toBe("waiting_for_input");
    // …the chat it was asked in can, and the turn goes on there.
    await world.call("conversations", "answerAsk", {
      conversationId: main,
      messageId: reply.id,
      requestId: "q-1",
      answer,
    });
    const done = await world.settled(main, reply.id, "done");
    expect(done.text).toContain("heard");
    expect(heard()).toEqual(answer);
    expect(world.timeline(other.id)).toEqual([]);

    // Free again: the other chat is written to.
    const now = await world.send({ conversationId: other.id, text: "and now" });
    await world.settled(other.id, now.replies[0]!.id, "done");
    expect(world.timeline(other.id).map((row) => row.text)).toEqual([
      "and now",
      "ok",
    ]);
  });

  it("tells the sender on a channel that their message to a busy agent was not taken, and keeps nothing to try again", async () => {
    const bot = fakePlatform("telegram");
    const said: string[] = [];
    vi.mocked(platforms.telegram.send).mockImplementation(
      async (_account, out) => {
        said.push(out.pieces.map((piece) => piece.body).join("\n"));
      },
    );
    const hold = holding();
    world = await World.start({ runtimes: registryOf(hold.runtime) });
    const ada = await world.agent("Ada");
    const project = await configuredProject(world, ada.id);
    const { chatId: main, sent } = await toAgent(
      world,
      project.id,
      ada.id,
      "take your time",
    );
    await world.settled(main, sent.replies[0]!.id, "working");
    const other = await topic(world, project.id, undefined, "By the phone");
    // A channel with this topic for its destination, its replies sent back.
    await world.follow("channels");
    const { channel } = await world.call<ChannelResults["add"]>(
      "channels",
      "add",
      {
        platform: "telegram",
        name: "the room",
        conversationId: other.id,
        token: "room-token",
        allowedSenders: ["9"],
        enabled: true,
        mirror: true,
      },
    );
    const row = () =>
      section<ChannelView[]>(world.client, "channels", "list")?.find(
        (one) => one.id === channel.id,
      );
    await until(() => row()?.status === "connected", "connected");

    // The agent is at work in another chat of the project: the message from the channel is not
    // written, and the sender is told why, once.
    bot.emit(channel.id, "9", "1", "from the phone");
    await until(() => said.length === 1, "said back");
    expect(said[0]).toContain("Not delivered: Ada is working in another chat");
    expect(said[0]).toContain("Nothing was kept");
    expect(world.timeline(other.id)).toEqual([]);
    expect(hold.turns).toBe(1);
    // The platform reply and the subscription update arrive independently.
    await until(() => row()?.droppedCount === 1, "channel drop published");
    expect(row()).toMatchObject({ status: "connected", droppedCount: 1 });
    expect(row()?.lastError).toBeNull();
    // Brought in again by the platform, it is not taken to the chat a second time.
    bot.emit(channel.id, "9", "1", "from the phone");
    await new Promise((done) => setTimeout(done, 300));
    expect(said).toHaveLength(1);
    expect(world.timeline(other.id)).toEqual([]);

    // The agent free, a message sent again is taken, and answered where it was asked.
    hold.release();
    await world.settled(main, sent.replies[0]!.id, "done");
    bot.emit(channel.id, "9", "2", "from the phone again");
    await until(() => said.length === 2, "answered");
    expect(said[1]).toBe("Working on it done.");
    await until(
      () => world.timeline(other.id)[1]?.text === "Working on it done.",
      "the reply written in the topic",
    );
    expect(
      world.timeline(other.id).map((one) => [one.author, one.text]),
    ).toEqual([
      ["user", "[telegram] 9 (9)\n> from the phone again"],
      ["agent", "Working on it done."],
    ]);
  });

  it("tells the sender on a channel that a project has no configured agent yet", async () => {
    const bot = fakePlatform("telegram");
    const said: string[] = [];
    vi.mocked(platforms.telegram.send).mockImplementation(
      async (_account, out) => {
        said.push(out.pieces.map((piece) => piece.body).join("\n"));
      },
    );
    world = await World.start({ runtimes: registryOf(CLAUDE) });
    const { project } = await world.call<ProjectResults["createEmpty"]>(
      "projects",
      "createEmpty",
      { name: "Unled" },
    );
    await world.call("projects", "addDirectory", {
      projectId: project.id,
      path: world.dataDir,
    });
    const chat = await topic(world, project.id);
    await world.follow("channels");
    const { channel } = await world.call<ChannelResults["add"]>(
      "channels",
      "add",
      {
        platform: "telegram",
        name: "the room",
        conversationId: chat.id,
        token: "room-token",
        allowedSenders: ["9"],
        enabled: true,
        mirror: true,
      },
    );
    await until(
      () =>
        section<ChannelView[]>(world.client, "channels", "list")?.find(
          (one) => one.id === channel.id,
        )?.status === "connected",
      "connected",
    );
    bot.emit(channel.id, "9", "1", "anybody there?");
    await until(() => said.length === 1, "said back");
    expect(said[0]).toContain(
      "Not delivered: Unled has no configured agent yet: name one with @ to write here.",
    );
    expect(world.timeline(chat.id)).toEqual([]);
  });

  it("answers a message sent again by its id with what it answered before, busy or not", async () => {
    const hold = holding();
    world = await World.start({ runtimes: registryOf(hold.runtime) });
    const ada = await world.agent("Ada");
    const project = await configuredProject(world, ada.id);
    const chatId = (await world.workerChat(project.id, ada.id)).id;
    const first = await world.send({
      conversationId: chatId,
      text: "remember me",
      clientId: "window-1/message-1",
    });
    await world.settled(chatId, first.replies[0]!.id, "working");
    // The same client id, sent again from the same chat while its reply is under way: the same
    // message and the same replies, not a second turn and not a refusal for being busy.
    const again = await world.send({
      conversationId: chatId,
      text: "remember me",
      clientId: "window-1/message-1",
    });
    expect(again.message.id).toBe(first.message.id);
    expect(again.replies.map((reply) => reply.id)).toEqual(
      first.replies.map((reply) => reply.id),
    );
    expect(
      world.timeline(chatId).filter((row) => row.author === "user"),
    ).toHaveLength(1);
    expect(hold.turns).toBe(1);
    // From another chat the id is taken: it is somebody's message already.
    const other = await topic(world, project.id);
    await refused(
      world.send({
        conversationId: other.id,
        text: "remember me",
        clientId: "window-1/message-1",
      }),
      "client_id_taken",
    );
    expect(world.timeline(other.id)).toEqual([]);
    hold.release();
    await world.settled(chatId, first.replies[0]!.id, "done");
  });

  it("does not keep the agent once its turn is stopped, or fails", async () => {
    world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", async (turn) => {
          if (turn.input.includes("FAIL")) {
            turn.say("half way");
            throw new Error("the model went away");
          }
          turn.say("so far");
          await new Promise<void>((resolve) =>
            turn.signal.addEventListener("abort", () => resolve()),
          );
        }),
      ),
    });
    const ada = await world.agent("Ada");
    const project = await configuredProject(world, ada.id);
    const { chatId: main, sent } = await toAgent(
      world,
      project.id,
      ada.id,
      "wait here",
    );
    await world.settled(main, sent.replies[0]!.id, "working");
    const other = await topic(world, project.id);
    await refused(
      world.send({ conversationId: other.id, text: "now?" }),
      "agent_busy",
    );

    // Stopped from the chat it works in: its turn ends and the agent is free in the project.
    await world.call("conversations", "stop", {
      conversationId: main,
      messageId: sent.replies[0]!.id,
    });
    await world.settled(main, sent.replies[0]!.id, "stopped");
    await until(() => occupied(world).length === 0, "the agent to be free");
    const there = await world.send({
      conversationId: other.id,
      text: "and now?",
    });
    const waiting = await world.settled(
      other.id,
      there.replies[0]!.id,
      "working",
    );
    await world.call("conversations", "stop", { conversationId: other.id });
    await world.settled(other.id, waiting.id, "stopped");

    // A turn that fails lets go the same way.
    const failed = await world.send({ conversationId: other.id, text: "FAIL" });
    await world.settled(other.id, failed.replies[0]!.id, "failed");
    await until(
      () => occupied(world).length === 0,
      "the agent to be free again",
    );
    const back = await world.send({ conversationId: main, text: "back here" });
    await world.settled(main, back.replies[0]!.id, "working");
    await world.call("conversations", "stop", { conversationId: main });
    await world.settled(main, back.replies[0]!.id, "stopped");
  }, 15000);

  it("keeps other agents, other projects and a task's run out of it", async () => {
    // Only the turns begun in the two chats that hold Ada wait: everyone else answers at once.
    let held = 0;
    const gate = gated("Working on it");
    let turns = 0;
    const runtime = runtimeOf("claude", (turn) => {
      turns += 1;
      if (!turn.input.includes("hold Ada")) return turn.say("ok");
      held += 1;
      return gate.turn(turn);
    });
    world = await World.start({ runtimes: registryOf(runtime) });
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const elsewhere = folder();
    try {
      const project = await configuredProject(world, ada.id);
      const { chatId: main, sent } = await toAgent(
        world,
        project.id,
        ada.id,
        "hold Ada here",
      );
      await world.settled(main, sent.replies[0]!.id, "working");
      const other = await topic(world, project.id);
      await refused(
        world.send({ conversationId: other.id, text: "for Ada" }),
        "agent_busy",
      );

      // Another agent in the same project is free to answer.
      const forBob = await world.send({
        conversationId: other.id,
        text: "Bob, this one",
        mentions: [bob.id],
      });
      await world.settled(other.id, forBob.replies[0]!.id, "done");
      expect(occupied(world).map((one) => one.agentId)).toEqual([ada.id]);

      // The same agent, in another project: another context, not held by this one.
      const second = await configuredProject(world, ada.id, elsewhere);
      const away = await toAgent(world, second.id, ada.id, "hold Ada here too");
      await world.settled(away.chatId, away.sent.replies[0]!.id, "working");
      expect(away.sent.replies[0]?.agentId).toBe(ada.id);
      expect(held).toBe(2);

      // A task of the first project runs its executor's session of its own, to the end, while
      // the agent is held in two chats.
      const { tasks } = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [{ title: "Beside the chat", assignee: ada.id }],
        },
      );
      await until(() => turns > held, "the task's run to be under way");
      // What the lists say of the agent is its two chats; the task's run is not a chat of the
      // project's to hold.
      expect(
        occupied(world)
          .filter((one) => one.agentId === ada.id)
          .map((one) => one.projectId)
          .sort(),
      ).toEqual([project.id, second.id].sort());
      const execution = world.host.product.tasks.board.detail(
        tasks[0]!.id,
      )?.executionConversationId;
      expect(execution).toBeDefined();
      expect(execution).not.toBe(main);
      gate.release();
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  }, 15000);

  it("runs what was accepted for one agent in several chats one at a time, before and after a restart", async () => {
    // Each turn waits to be told to go on, and the host's stopping ends it. What was told and
    // ended is kept for the host that is running.
    let runs: { told: string[]; waiting: (() => void)[] } = {
      told: [],
      waiting: [],
    };
    const runtime = runtimeOf("claude", async (turn) => {
      // The last of these words in what the turn was told is the message it answers.
      const word =
        [...turn.input.matchAll(/ALPHA|BRAVO|CHARLIE|DELTA/g)].at(-1)?.[0] ??
        "other";
      runs.told.push(word);
      turn.say(word);
      await new Promise<void>((resolve) => {
        runs.waiting.push(resolve);
        turn.signal.addEventListener("abort", () => resolve());
      });
    });
    /** Let every turn but the last `keep` waiting ones go on. */
    const release = async (keep: number) => {
      while (runs.waiting.length > keep) runs.waiting.shift()!();
      await new Promise((resolve) => setTimeout(resolve, 40));
    };
    world = await World.start({ runtimes: registryOf(runtime) });
    const ada = await world.agent("Ada");
    const project = await configuredProject(world, ada.id);
    const other = await topic(world, project.id);
    // A word in the topic first, so the agent has a session there to hold a queued input in.
    const warm = await world.send({ conversationId: other.id, text: "DELTA" });
    await world.settled(other.id, warm.replies[0]!.id, "working");
    await release(0);
    await world.settled(other.id, warm.replies[0]!.id, "done");
    const main = (await world.workerChat(project.id, ada.id)).id;
    const sent = await world.send({ conversationId: main, text: "ALPHA" });
    await world.settled(main, sent.replies[0]!.id, "working");
    const before = runs;
    const inMain = await world.send({
      conversationId: main,
      text: "BRAVO",
      mode: "queue",
    });
    // As an older host left it, from before it refused the second of these: work accepted for one
    // agent in two chats of a project. The refusal is stood down for this one call.
    const stood = vi
      .spyOn(world.host.product.engine, "busyElsewhere")
      .mockReturnValue(undefined);
    const inTopic = await world.send({
      conversationId: other.id,
      text: "CHARLIE",
      mode: "queue",
    });
    stood.mockRestore();
    expect(inMain.replies[0]?.status).toBe("queued");
    expect(inTopic.replies[0]?.status).toBe("queued");
    expect(before.told).toEqual(["DELTA", "ALPHA"]);

    // The host goes away under the first turn. What it left is run one at a time when it is
    // back, each in the chat it was accepted in, in the order it was accepted, and the turn
    // already begun is not begun again.
    const dataDir = world.dataDir;
    await world.halt();
    runs = { told: [], waiting: [] };
    const after = runs;
    const again = await World.start({ runtimes: registryOf(runtime), dataDir });
    world = again;
    for (const id of [main, other.id])
      again.client.wire.subscribe(`conversations.${id}`);
    await until(
      () => after.told.includes("BRAVO"),
      "the first queued turn to start",
    );
    await release(1);
    expect(after.told).toEqual(["BRAVO"]);
    await until(
      () => again.row(main, inMain.replies[0]!.id)?.status === "working",
      "the first queued reply to be under way",
    );
    expect(again.row(other.id, inTopic.replies[0]!.id)?.status).toBe("queued");
    await release(0);
    await again.settled(main, inMain.replies[0]!.id, "done");
    await until(
      () => after.told.includes("CHARLIE"),
      "the second queued turn to start",
    );
    await release(1);
    expect(after.told).toEqual(["BRAVO", "CHARLIE"]);
    await again.settled(other.id, inTopic.replies[0]!.id, "working");
    await release(0);
    await again.settled(other.id, inTopic.replies[0]!.id, "done");
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(after.told).toEqual(["BRAVO", "CHARLIE"]);
    expect(again.row(main, sent.replies[0]!.id)).toMatchObject({
      status: "failed",
    });
    // Each was answered once, in the chat it was accepted in.
    const answers = (id: string, text: string) =>
      again
        .timeline(id)
        .filter((row) => row.author === "agent" && row.text === text);
    expect(answers(main, "BRAVO")).toHaveLength(1);
    expect(answers(other.id, "CHARLIE")).toHaveLength(1);
  }, 20000);
});

describe("what one chat cannot do to a context the others share", () => {
  let world: World;
  afterEach(async () => {
    await world?.stop();
  });

  it("refuses to run a message again from there, and says why", async () => {
    world = await World.start({ runtimes: registryOf(CLAUDE) });
    const ada = await world.agent("Ada");
    const project = await configuredProject(world, ada.id);
    const { chatId, sent } = await toAgent(
      world,
      project.id,
      ada.id,
      "say it again",
    );
    await world.settled(chatId, sent.replies[0]!.id, "done");
    await refused(
      world.call("conversations", "rewind", {
        conversationId: chatId,
        messageId: sent.message.id,
        text: "say it differently",
      }),
      "shared_context",
    );
    expect(world.timeline(chatId)).toHaveLength(2);
  });

  it("clears the context only when told how far it reaches, and then in every chat it reaches", async () => {
    const inputs: string[] = [];
    world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", (turn) => {
          inputs.push(turn.input);
          turn.say("ok");
        }),
      ),
    });
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const project = await configuredProject(world, ada.id);
    const { chatId: main, sent } = await toAgent(
      world,
      project.id,
      ada.id,
      "the convention is X",
    );
    await world.settled(main, sent.replies[0]!.id, "done");
    const other = await topic(world, project.id, undefined, "Plans");
    const there = await world.send({
      conversationId: other.id,
      text: "keep that in mind",
    });
    await world.settled(other.id, there.replies[0]!.id, "done");
    // Bob took part in the other chat only: his context there is his own.
    const bobs = await world.send({
      conversationId: other.id,
      text: "Bob, a note",
      mentions: [bob.id],
    });
    await world.settled(other.id, bobs.replies[0]!.id, "done");

    // Asked without saying how far: refused, naming every chat of Ada's it would reach.
    const refusing = world.call("conversations", "resetContext", {
      conversationId: main,
    });
    await refused(refusing, "shared_context_confirm");
    await expect(refusing).rejects.toMatchObject({
      problem: { params: { conversations: [main, other.id].join(",") } },
    });
    const sessions = world.host.product.sessions;
    expect(sessions.instancesOf(project.id, ada.id)).toHaveLength(1);

    // Said, and agreed to: Ada's context starts over in both chats, each with a divider, and
    // Bob's is not touched.
    const cleared = await world.call<ConversationResults["resetContext"]>(
      "conversations",
      "resetContext",
      { conversationId: main, scope: "project" },
    );
    expect(cleared.conversations.sort()).toEqual([main, other.id].sort());
    expect(cleared.cleared).toBe(1);
    expect(sessions.instancesOf(project.id, ada.id)).toEqual([]);
    expect(sessions.instancesOf(project.id, bob.id)).toHaveLength(1);
    for (const id of [main, other.id])
      expect(
        world
          .timeline(id)
          .filter((row) => row.data.event === "context_cleared"),
      ).toHaveLength(1);
    // What comes next is told only what is said after the divider: neither chat's past, here
    // nor as background from the other one.
    const after = await world.send({
      conversationId: other.id,
      text: "and the convention is?",
    });
    await world.settled(other.id, after.replies[0]!.id, "done");
    expect(inputs.at(-1)).toBe(
      "[conversation: Plans]\nthe user says:\nand the convention is?",
    );

    // Bob was not cleared: his next turn in the same chat is told only what was said there
    // since he last looked, in the session he already had, and the divider is nothing of his.
    const bobsSession = world
      .members(other.id)
      .find((one) => one.agentId === bob.id)?.sessionId;
    const bobsAgain = await world.send({
      conversationId: other.id,
      text: "Bob, still with me?",
      mentions: [bob.id],
    });
    await world.settled(other.id, bobsAgain.replies[0]!.id, "done");
    expect(inputs.at(-1)).toContain("Since you last looked:");
    expect(inputs.at(-1)).not.toContain(
      "This answer runs in a session that holds none",
    );
    expect(
      world.members(other.id).find((one) => one.agentId === bob.id)?.sessionId,
    ).toBe(bobsSession);
  });

  it("refuses to clear the context under a turn under way in any chat of the project", async () => {
    const hold = holding();
    world = await World.start({ runtimes: registryOf(hold.runtime) });
    const ada = await world.agent("Ada");
    const project = await configuredProject(world, ada.id);
    const { chatId: main, sent } = await toAgent(
      world,
      project.id,
      ada.id,
      "working here",
    );
    await world.settled(main, sent.replies[0]!.id, "working");
    await refused(
      world.call("conversations", "resetContext", {
        conversationId: main,
        scope: "project",
      }),
      "busy",
    );
    hold.release();
    await world.settled(main, sent.replies[0]!.id, "done");
  });

  it("clears the participant session only in the requested project", async () => {
    world = await World.start({ runtimes: registryOf(CLAUDE) });
    const path = folder();
    try {
      const agent = await world.agent("Ada");
      const p = await configuredProject(world, agent.id);
      const q = await configuredProject(world, agent.id, path);
      const first = await toAgent(world, p.id, agent.id, "hi P");
      await world.settled(first.chatId, first.sent.replies[0]!.id, "done");
      const second = await toAgent(world, q.id, agent.id, "hi Q");
      await world.settled(second.chatId, second.sent.replies[0]!.id, "done");
      const session = (chatId: string) =>
        world.host.store.value(
          "SELECT session_id FROM participant WHERE conversation_id=? AND agent_id=?",
          chatId,
          agent.id,
        );
      expect(session(first.chatId)).toBeTruthy();
      const saved = session(second.chatId);
      expect(saved).toBeTruthy();
      await world.call("conversations", "resetContext", {
        conversationId: first.chatId,
        scope: "project",
      });
      expect(session(first.chatId)).toBeNull();
      expect(session(second.chatId)).toBe(saved);
    } finally {
      rmSync(path, { force: true, recursive: true });
    }
  });
});

describe("one direct chat per project agent", () => {
  let world: World;
  afterEach(async () => {
    await world?.stop();
  });
  const open = async (projectId: string, agentId: string) => {
    const { conversation } = await world.call<
      ConversationResults["openProjectChat"]
    >("conversations", "openProjectChat", { projectId, agentId });
    world.client.wire.subscribe(`conversations.${conversation.id}`);
    return conversation;
  };

  it("refuses a chat that names no agent, names no configuration for one, and reuses a historical main chat", async () => {
    const prompts: string[] = [];
    world = await World.start({
      runtimes: registryOf(
        CLAUDE,
        runtimeOf("codex", (turn) => {
          prompts.push(turn.input);
          turn.say("Done");
        }),
      ),
    });
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob", "codex");
    const project = await configuredProject(world, ada.id);
    // A chat names its agent: opened by name, it is that agent's chat alone, with a context of
    // its own that is the project's.
    const other = await open(project.id, bob.id);
    const separate = await world.send({
      conversationId: other.id,
      text: "Private",
    });
    await world.settled(other.id, separate.replies[0]!.id, "done");
    expect(prompts).toHaveLength(1);
    expect(prompts.at(-1)).toContain("Private");
    expect(await world.session(other.id, bob.id)).toBeTruthy();

    // A historical main chat, kept from the Leader version: the agent it was with is the
    // configured one, and opening that agent's chat reuses it.
    const adaChat = await open(project.id, ada.id);
    world.host.store.run(
      "UPDATE conversation SET main = 1 WHERE id = ?",
      adaChat.id,
    );
    const again = await open(project.id, ada.id);
    expect(again).toMatchObject({ id: adaChat.id, isMain: true });
    expect((await open(project.id, bob.id)).id).toBe(other.id);

    // A chat that asks for no agent is refused: name one.
    await refused(
      world.call("conversations", "create", { projectId: project.id }),
      "agent_required",
    );
    // The `main` field an older client sent is not read: the chat is the named agent's, and
    // no chat is a main chat now.
    const named = await world.call<ConversationResults["create"]>(
      "conversations",
      "create",
      { projectId: project.id, agentIds: [bob.id], main: true },
    );
    expect(named.conversation).toMatchObject({
      id: other.id,
      directAgentId: bob.id,
      isMain: false,
    });
    // Opening a chat names no configuration for the project either.
    expect(projectOf(world, project.id)?.leaderAgentId).toBe(ada.id);
    expect(world.host.product.engine.conversations.mainOf(project.id)?.id).toBe(
      adaChat.id,
    );
  });

  it("hands a project chat to a fresh session once, without moving the project or another chat", async () => {
    const prompts: string[] = [];
    const runtimes = registryOf(
      CLAUDE,
      runtimeOf("codex", (turn) => {
        prompts.push(turn.input);
        turn.say("Bob completed it");
      }),
    );
    world = await World.start({ runtimes });
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob", "codex");
    const project = await configuredProject(world, ada.id);
    const { id } = await open(project.id, ada.id);
    const other = await open(project.id, bob.id);
    const send = async (chat: string, text: string, agent: string) => {
      const sent = await world.send({ conversationId: chat, text });
      expect(sent.replies[0]?.agentId).toBe(agent);
      await world.settled(chat, sent.replies[0]!.id, "done");
      return world.session(chat, agent);
    };
    const change = (previousAgentId: string, agentId: string) =>
      world.call<ConversationResults["switchProjectAgent"]>(
        "conversations",
        "switchProjectAgent",
        { conversationId: id, previousAgentId, agentId },
      );
    const separate = await send(other.id, "private worker chat", bob.id);
    const first = await send(id, "original request", ada.id);
    const switched = await change(ada.id, bob.id);
    expect(switched.conversation).toMatchObject({
      id,
      isMain: false,
      leaderId: bob.id,
      directAgentId: bob.id,
      projectEntryAgentId: ada.id,
      ownContext: true,
    });
    // The project's configuration and its entry are not moved by a chat switching agents.
    expect(projectOf(world, project.id)).toMatchObject({
      leaderAgentId: ada.id,
      mainConversationId: null,
    });
    await refused(change(ada.id, bob.id), "leader_changed");
    await refused(
      world.call("conversations", "send", {
        conversationId: id,
        expectedAgentId: ada.id,
        text: "stale draft",
      }),
      "leader_changed",
    );
    await world.halt();
    world = await World.start({ dataDir: world.dataDir, runtimes });
    expect((await open(project.id, ada.id)).id).toBe(id);
    expect((await open(project.id, bob.id)).id).toBe(other.id);
    const second = await send(id, "carry on", bob.id);
    expect(second).not.toBe(separate);
    expect(
      world.host.store.value("SELECT cwd FROM session WHERE id=?", second),
    ).toBe(world.dataDir);
    expect(prompts.at(-1)).toContain("<chat-history-summary>");
    expect(prompts.at(-1)).toContain("original request");
    expect(prompts.at(-1)).toContain("[Bash]");
    expect(prompts.at(-1)).not.toContain("Let me look.");
    expect(prompts.at(-1)).toContain("carry on");
    expect(prompts.at(-1)).not.toContain("private worker chat");
    expect(
      world
        .timeline(id)
        .some((row) => row.text.includes("<chat-history-summary>")),
    ).toBe(false);
    expect(await send(id, "next", bob.id)).toBe(second);
    expect(prompts.at(-1)).not.toContain("<chat-history-summary>");
    await change(bob.id, ada.id);
    expect(await send(id, "return", ada.id)).not.toBe(first);
    await world.call("conversations", "resetContext", { conversationId: id });
    await change(ada.id, bob.id);
    expect(await send(id, "after clearing", bob.id)).not.toBe(second);
    expect(prompts.at(-1)).not.toContain("original request");
    expect(await send(other.id, "unaffected", bob.id)).toBe(separate);
  });

  it("keeps the old recipient, session and timeline if the new runtime fails to open", async () => {
    const broken = runtimeOf("codex", (turn) => turn.say("unused"));
    world = await World.start({
      runtimes: registryOf(CLAUDE, {
        ...broken,
        session: async () => {
          throw new Error("could not launch");
        },
      }),
    });
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob", "codex");
    const project = await configuredProject(world, ada.id);
    const { chatId, sent } = await toAgent(world, project.id, ada.id, "stay");
    await world.settled(chatId, sent.replies[0]!.id, "done");
    const before = await world.session(chatId, ada.id);
    const history = world.timeline(chatId);
    await refused(
      world.call("conversations", "switchProjectAgent", {
        conversationId: chatId,
        previousAgentId: ada.id,
        agentId: bob.id,
      }),
      "unavailable",
    );
    expect(world.timeline(chatId)).toEqual(history);
    expect(summaryOf(world, chatId)?.leaderId).toBe(ada.id);
    expect(await world.session(chatId, ada.id)).toBe(before);
  });

  it("refuses a stale switch when two clients hand off the same chat", async () => {
    world = await World.start({ runtimes: registryOf(CLAUDE) });
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const carol = await world.agent("Carol");
    const project = await configuredProject(world, ada.id);
    const { id } = await open(project.id, ada.id);
    const results = await Promise.allSettled(
      [bob, carol].map((agent) =>
        world.call("conversations", "switchProjectAgent", {
          conversationId: id,
          previousAgentId: ada.id,
          agentId: agent.id,
        }),
      ),
    );
    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      world.host.store.value(
        "SELECT count(*) FROM session WHERE conversation_id = ? AND retired = 0",
        id,
      ),
    ).toBe(1);
    expect(
      world.timeline(id).filter((row) => row.data.event === "agent_switched"),
    ).toHaveLength(1);
  });

  it("refuses a switch while a project reply is in flight", async () => {
    const hold = holding();
    world = await World.start({ runtimes: registryOf(hold.runtime) });
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const project = await configuredProject(world, ada.id);
    const { chatId, sent } = await toAgent(world, project.id, ada.id, "hold");
    await world.settled(chatId, sent.replies[0]!.id, "working");
    try {
      await refused(
        world.call("conversations", "switchProjectAgent", {
          conversationId: chatId,
          previousAgentId: ada.id,
          agentId: bob.id,
        }),
        "leader_busy",
      );
      expect(summaryOf(world, chatId)?.leaderId).toBe(ada.id);
    } finally {
      hold.release();
    }
  });

  it("keeps one entry per agent across simultaneous opens, archival and changes of configuration", async () => {
    world = await World.start({ runtimes: registryOf(CLAUDE) });
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const p = await configuredProject(world, ada.id);
    const [first, second] = await Promise.all([
      open(p.id, bob.id),
      open(p.id, bob.id),
    ]);
    expect(first).toMatchObject({
      id: second.id,
      directAgentId: bob.id,
      leaderId: bob.id,
      stewardId: bob.id,
      isMain: false,
    });
    expect(projectOf(world, p.id)?.mainConversationId).toBeNull();
    const leader = await toAgent(world, p.id, ada.id, "For Ada");
    await world.settled(leader.chatId, leader.sent.replies[0]!.id, "done");
    expect(await open(p.id, ada.id)).toMatchObject({
      id: leader.chatId,
      directAgentId: ada.id,
      isMain: false,
    });
    // A chat of the project asked for by name is that agent's chat: no other is made.
    const named = await world.call<ConversationResults["create"]>(
      "conversations",
      "create",
      { projectId: p.id, name: "Another topic", agentIds: [bob.id] },
    );
    expect(named.conversation.id).toBe(first.id);
    expect((await world.conversation(p.id, [bob.id])).id).toBe(first.id);
    await world.call("conversations", "update", {
      conversationId: first.id,
      archived: true,
    });
    expect(await open(p.id, bob.id)).toMatchObject({
      id: first.id,
      archived: false,
    });
    // The configuration changes: no chat of the project changes hands, and no chat is made for
    // the newly configured agent by the change. The main marker is history (`0047` dropped the
    // trigger that moved it): this project never had one, and still has none.
    await world.setRuntime(p.id, bob.id);
    expect(projectOf(world, p.id)?.mainConversationId).toBeNull();
    expect(summaryOf(world, leader.chatId)).toMatchObject({
      isMain: false,
      leaderId: ada.id,
      directAgentId: ada.id,
    });
    expect(summaryOf(world, first.id)).toMatchObject({
      isMain: false,
      leaderId: bob.id,
      directAgentId: bob.id,
    });
    const next = await world.send({
      conversationId: first.id,
      text: "For Bob",
    });
    expect(next.replies.map((reply) => reply.agentId)).toEqual([bob.id]);
    await world.settled(first.id, next.replies[0]!.id, "done");
    expect(world.timeline(first.id).map((row) => row.text)).not.toContain(
      "For Ada",
    );
    expect(world.timeline(leader.chatId).map((row) => row.text)).not.toContain(
      "For Bob",
    );
    await world.setRuntime(p.id, ada.id);
    // The marker stays where history left it, through changes of configuration; the two entries
    // stay the project's only chats.
    expect(projectOf(world, p.id)?.mainConversationId).toBeNull();
    expect(
      world.conversations().filter((chat) => chat.projectId === p.id),
    ).toHaveLength(2);
  });

  it("routes a worker's messages only to that worker, even when a reply names another agent", async () => {
    world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", (turn) => {
          turn.say("@Ada: could you review this?");
        }),
      ),
    });
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const p = await configuredProject(world, ada.id);
    const worker = await open(p.id, bob.id);
    const info = () =>
      section<ConversationSummary>(
        world.client,
        `conversations.${worker.id}`,
        "info",
      );
    await until(() => info() !== undefined, "worker chat info");
    expect(info()).toMatchObject({
      directAgentId: bob.id,
      leaderId: bob.id,
      abilities: { address: false, switchAgent: true },
    });
    await refused(
      world.send({
        conversationId: worker.id,
        text: "both",
        mentions: [bob.id, ada.id],
      }),
      "not_addressable_here",
    );
    expect(world.timeline(worker.id)).toEqual([]);
    const sent = await world.send({
      conversationId: worker.id,
      text: "check this",
    });
    expect(sent.replies.map((reply) => reply.agentId)).toEqual([bob.id]);
    await world.settled(worker.id, sent.replies[0]!.id, "done");
    expect(world.members(worker.id).map((member) => member.agentId)).toEqual([
      bob.id,
    ]);
    expect(world.host.product.sessions.contextOf(p.id, ada.id)).toBeUndefined();
    const leader = await toAgent(world, p.id, ada.id, "Check something else");
    await world.settled(leader.chatId, leader.sent.replies[0]!.id, "done");
    const leaderSession = world.host.product.sessions.contextOf(p.id, ada.id)!;
    await world.call("conversations", "resetContext", {
      conversationId: worker.id,
      scope: "project",
    });
    expect(world.host.product.sessions.contextOf(p.id, ada.id)?.id).toBe(
      leaderSession.id,
    );
    expect(world.host.product.sessions.contextOf(p.id, bob.id)).toBeUndefined();
  });
});
