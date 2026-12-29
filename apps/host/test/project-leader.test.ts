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
import { sqlText } from "@yuki/host-core/store";
import { expectPresent } from "../../../test/expect-present";
import type { UserQuestionAnswer } from "@yuki/runtimes";
import { scriptedRuntime } from "./fixtures/oar-free-testing";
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
import {
  CLAUDE,
  World,
  gated,
  refused,
  registryOf,
  runtimeOf,
  type Runtime,
} from "./world";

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
  _agentId: string,
  path = world.dataDir,
) {
  const { project } = await world.call<ProjectResults["create"]>(
    "projects",
    "create",
    { path },
  );
  return project;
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
    ...restRefused
  } = inner.refusedSessionOptions ?? {};
  const runtime: Runtime = {
    ...inner,
    refusedSessionOptions: restRefused,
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

describe("a project, its runtime configuration and the global Leader", () => {
  let world: World;
  afterEach(async () => {
    await world?.stop();
  });

  it("is made with no default runtime of its own", async () => {
    world = await World.start({ runtimes: registryOf(CLAUDE) });
    const made = await world.call<ProjectResults["create"]>(
      "projects",
      "create",
      { path: world.dataDir },
    );
    expect(made.project.leaderAgentId).toBeUndefined();
    expect(made.project).toMatchObject({
      shareReports: false,
    });
    expect(projectOf(world, made.project.id)?.mainConversationId).toBeNull();

    const empty = await world.call<ProjectResults["createEmpty"]>(
      "projects",
      "createEmpty",
      { name: "Later" },
    );
    expect(empty.project.leaderAgentId).toBeUndefined();
    expect(empty.project).toMatchObject({
      path: "",
      primaryDirectoryId: null,
    });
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
    const chatId = opened.conversation.id;
    world.client.wire.subscribe(`conversations.${chatId}`);
    const sent = await world.send({
      conversationId: chatId,
      text: "first word",
    });
    await world.settled(chatId, expectPresent(sent.replies[0]).id, "done");
    expect(sent.replies[0]?.agentId).toBe(ada.id);
    expect(summaryOf(world, chatId)).toMatchObject({
      type: "project",
      isMain: false,
      ownContext: true,
      leaderId: ada.id,
      stewardId: ada.id,
      directAgentId: ada.id,
      busy: null,
    });
    // No chat of a project is its main chat now: the project's row names none.
    expect(projectOf(world, project.id)?.mainConversationId).toBeNull();
    expect(turns).toBe(1);
  });

  it("creates independent project chats even for the same agent, while preserving historical main chats", async () => {
    world = await World.start({ runtimes: registryOf(CLAUDE) });
    const ada = await world.agent("Ada");
    const project = await configuredProject(world, ada.id);
    // A main chat of the Leader version stays marked as it was; new opens always create independent chats.
    const made = await world.workerChat(project.id, ada.id);
    world.host.store.run(
      "UPDATE conversation SET main = 1 WHERE id = ?",
      made.id,
    );
    expect(world.host.product.engine.conversations.mainOf(project.id)?.id).toBe(
      made.id,
    );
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
    expect(first.conversation.id).not.toBe(made.id);
    expect(second.conversation.id).not.toBe(first.conversation.id);
    expect(first.conversation.isMain).toBe(false);
    expect(second.conversation.isMain).toBe(false);
    expect(
      world.conversations().filter((one) => one.projectId === project.id),
    ).toHaveLength(3);

    // Concurrent messages to the same chat are still kept in order and answered once each.
    const one = await world.send({
      conversationId: made.id,
      text: "from one window",
    });
    const other = await world.send({
      conversationId: made.id,
      text: "from the other",
    });
    for (const sent of [one, other]) {
      await world.settled(
        made.id,
        expectPresent(sent.replies.at(-1)).id,
        "done",
      );
    }
    expect(
      world
        .timeline(made.id)
        .filter((row) => row.author === "user")
        .map((row) => row.text),
    ).toEqual(["from one window", "from the other"]);
    expect(
      world.timeline(made.id).filter((row) => row.author === "agent"),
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
      mentions: [ada.id],
    });
    await world.settled(chatId, expectPresent(sent.replies[0]).id, "done");
    expect(sent.replies.map((reply) => reply.agentId)).toEqual([ada.id]);

    // Bob was never added to the chat, and is written to by being named — once, however often he
    // is named.
    const named = await world.send({
      conversationId: chatId,
      text: "Bob, look at this",
      mentions: [bob.id, bob.id],
    });
    expect(named.replies.map((reply) => reply.agentId)).toEqual([bob.id]);
    await world.settled(chatId, expectPresent(named.replies[0]).id, "done");
    expect(
      world
        .members(chatId)
        .map((one) => one.agentId)
        .sort(),
    ).toEqual([ada.id, bob.id].sort());
    // Naming nobody in a historical topic is refused now that projects have no default runtime.
    await refused(
      world.send({
        conversationId: chatId,
        text: "and now?",
      }),
      "leader_required",
    );

    // An agent that is not one is refused whole: nothing is written and nobody is woken.
    const rows = world.timeline(chatId).length;
    await refused(
      world.send({ conversationId: chatId, text: "hey", mentions: ["nobody"] }),
      "unknown_mention",
    );
    expect(world.timeline(chatId)).toHaveLength(rows);
    expect(inputs).toHaveLength(2);

    // Words that look like a name are words: only the ids the message names are names.
    const quoted = await world.send({
      conversationId: chatId,
      text: "@Bob said hello in `@Ada`",
      mentions: [ada.id],
    });
    expect(quoted.replies.map((reply) => reply.agentId)).toEqual([ada.id]);
    await world.settled(chatId, expectPresent(quoted.replies[0]).id, "done");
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
    expect(projectOf(world, project.id)?.leaderAgentId).toBeUndefined();

    // In a historical topic without a bound agent, a message that names nobody is refused…
    const refusing = world.send({ conversationId: chat.id, text: "hello?" });
    await refused(refusing, "leader_required");
    await expect(refusing).rejects.toMatchObject({
      problem: { params: { projectId: project.id } },
    });
    expect(
      ((await refusing.catch((caught: unknown) => caught)) as Error).message,
    ).toBe(
      `${project.name} has no bound agent in this topic: name one with @ to write here.`,
    );
    expect(world.timeline(chat.id)).toEqual([]);
    // …and one that names an agent still goes to that agent.
    const named = await world.send({
      conversationId: chat.id,
      text: "Ada, this one",
      mentions: [ada.id],
    });
    await world.settled(chat.id, expectPresent(named.replies[0]).id, "done");
    expect(inputs).toHaveLength(1);
    const toBob = await world.send({
      conversationId: chat.id,
      text: "Bob, this one",
      mentions: [bob.id],
    });
    await world.settled(chat.id, expectPresent(toBob.replies[0]).id, "done");
    expect(toBob.replies[0]?.agentId).toBe(bob.id);
    expect(summaryOf(world, chat.id)?.leaderId).toBeNull();
  });

  it("keeps each project direct chat bound to its own agent and allows deleting unused agents", async () => {
    const hold = holding();
    world = await World.start({ runtimes: registryOf(hold.runtime) });
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const unused = await world.agent("Unused");
    const project = await configuredProject(world, ada.id);
    const { chatId, sent } = await toAgent(
      world,
      project.id,
      ada.id,
      "start this",
    );
    await world.settled(chatId, expectPresent(sent.replies[0]).id, "working");
    const queued = await world.send({
      conversationId: chatId,
      text: "and then this",
      mode: "queue",
    });
    expect(queued.replies[0]?.agentId).toBe(ada.id);
    expect(projectOf(world, project.id)?.mainConversationId).toBeNull();
    expect(projectOf(world, project.id)?.leaderAgentId).toBeUndefined();
    expect(summaryOf(world, chatId)).toMatchObject({
      isMain: false,
      directAgentId: ada.id,
      leaderId: ada.id,
      stewardId: ada.id,
      busy: null,
    });
    hold.release();
    await world.settled(chatId, expectPresent(sent.replies[0]).id, "done");
    await world.settled(chatId, expectPresent(queued.replies[0]).id, "done");
    const bobChat = await world.workerChat(project.id, bob.id);
    expect(bobChat.id).not.toBe(chatId);
    const toBob = await world.send({
      conversationId: bobChat.id,
      text: "hi Bob",
    });
    expect(toBob.replies.map((reply) => reply.agentId)).toEqual([bob.id]);
    await world.settled(bobChat.id, expectPresent(toBob.replies[0]).id, "done");

    // Unused agents are never blocked from deletion by a project default runtime.
    await world.call("agents", "delete", { agentId: unused.id });
    expect(world.agents().map((agent) => agent.id)).not.toContain(unused.id);
  });

  const ensureLeader = (agentId?: string) =>
    world.call<ConversationResults["ensureGlobalLeader"]>(
      "conversations",
      "ensureGlobalLeader",
      { agentId },
    );

  it("keeps projects free of default runtimes and every chat keeps its own agent through home Leader switches and restart", async () => {
    world = await World.start({ runtimes: registryOf(CLAUDE) });
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const { project } = await world.project(world.dataDir);
    expect(project.leaderAgentId).toBeUndefined();
    const { conversationId } = (await ensureLeader(ada.id)).globalLeader;
    expect(projectOf(world, project.id)?.leaderAgentId).toBeUndefined();
    const first = await toAgent(world, project.id, ada.id, "Only this project");
    await world.settled(
      first.chatId,
      expectPresent(first.sent.replies[0]).id,
      "done",
    );
    expect(first.chatId).not.toBe(conversationId);
    const worker = await world.workerChat(project.id, bob.id);
    const toWorker = await world.send({
      conversationId: worker.id,
      text: "Bob's own chat",
    });
    expect(toWorker.replies.map((reply) => reply.agentId)).toEqual([bob.id]);
    await world.settled(
      worker.id,
      expectPresent(toWorker.replies[0]).id,
      "done",
    );
    const { project: empty } = await world.call<ProjectResults["createEmpty"]>(
      "projects",
      "createEmpty",
      { name: "Another" },
    );
    expect(empty.leaderAgentId).toBeUndefined();
    expect(world.agents()).toHaveLength(2);

    // Switching the home Leader changes no project chat.
    await world.call("conversations", "switchGlobalLeader", {
      conversationId,
      previousAgentId: ada.id,
      agentId: bob.id,
    });
    expect(projectOf(world, project.id)?.leaderAgentId).toBeUndefined();
    expect(projectOf(world, project.id)?.mainConversationId).toBeNull();
    const kept = await world.send({
      conversationId: first.chatId,
      text: "Still Ada",
    });
    expect(kept.replies.map((reply) => reply.agentId)).toEqual([ada.id]);
    await world.settled(
      first.chatId,
      expectPresent(kept.replies[0]).id,
      "done",
    );
    const stillBob = await world.send({
      conversationId: worker.id,
      text: "Still Bob",
    });
    expect(stillBob.replies.map((reply) => reply.agentId)).toEqual([bob.id]);
    await world.settled(
      worker.id,
      expectPresent(stillBob.replies[0]).id,
      "done",
    );

    await world.halt();
    world = await World.start({
      dataDir: world.dataDir,
      runtimes: registryOf(CLAUDE),
    });
    expect(projectOf(world, project.id)?.leaderAgentId).toBeUndefined();
    await world.call("conversations", "switchGlobalLeader", {
      conversationId,
      previousAgentId: bob.id,
      agentId: ada.id,
    });
    expect(projectOf(world, project.id)?.leaderAgentId).toBeUndefined();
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
    await world.settled(
      conversationId,
      expectPresent(sent.replies[0]).id,
      "done",
    );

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
    await world.settled(
      conversationId,
      expectPresent(sent.replies[0]).id,
      "done",
    );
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
    await world.settled(
      conversationId,
      expectPresent(next.replies[0]).id,
      "done",
    );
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
    // An explicitly cleared setting in storage is respected until an agent is chosen.
    world.host.store.run(
      "UPDATE setting SET value = 'null' WHERE key = 'leader.globalChat'",
    );
    await refused(ensureLeader(), "global_leader_required");
    const chosen = await ensureLeader(ada.id);
    expect(chosen.globalLeader.agentId).toBe(ada.id);
    expect(world.conversations()).toHaveLength(2);
    expect(await ensureLeader()).toEqual(chosen);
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
      world.host.store.readValue(
        sqlText,
        "SELECT value FROM setting WHERE key = 'leader.globalChat'",
      ),
    ).toBe('{"id":');
    // A choice that names the agent is written over it.
    expect((await ensureLeader(ada.id)).globalLeader.agentId).toBe(ada.id);
  });

  it("excludes legacy system agents even if set as the default", async () => {
    world = await World.start({ runtimes: registryOf(CLAUDE) });
    const { agent } = await world.freeChat("Legacy");
    world.host.store.run(
      "UPDATE agent SET system_role = 'captain' WHERE id = ?",
      agent.id,
    );
    await world.call("agents", "setDefault", { agentId: agent.id });
    await refused(ensureLeader(), "global_leader_required");
    await refused(ensureLeader(agent.id), "global_leader_required");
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

  it("protects the global Leader chat and agent without exposing conversations.setGlobalLeader", async () => {
    world = await World.start({ runtimes: registryOf(CLAUDE) });
    expect(world.ops()).not.toContain("conversations.setGlobalLeader");
    const ada = await world.agent("Ada");
    const grace = await world.agent("Grace");
    const { globalLeader } = await ensureLeader(grace.id);
    const shown = () =>
      section<GlobalLeaderView | null>(
        world.client,
        "conversations",
        "globalLeader",
      );
    await until(() => shown() !== undefined, "the door to be shown");
    expect(shown()).toEqual(globalLeader);
    expect(await ensureLeader()).toEqual({ globalLeader });

    // Who the door is with is not changed behind the setting's back…
    await refused(
      world.call("conversations", "setSteward", {
        conversationId: globalLeader.conversationId,
        agentId: ada.id,
      }),
      "global_leader_chat",
    );
    // …and the agent behind it is not deleted either, until switched to another agent.
    await refused(
      world.call("agents", "delete", { agentId: grace.id }),
      "global_leader_chat",
    );
    await world.call("conversations", "switchGlobalLeader", {
      conversationId: globalLeader.conversationId,
      previousAgentId: grace.id,
      agentId: ada.id,
    });
    await world.call("agents", "delete", { agentId: grace.id });
    expect(world.agents().map((agent) => agent.id)).not.toContain(grace.id);
    expect(
      world
        .conversations()
        .some((one) => one.id === globalLeader.conversationId),
    ).toBe(true);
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
      expectPresent(leaderTurn.replies[0]).id,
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
    await world.settled(
      first.conversation.id,
      expectPresent(freeTurn.replies[0]).id,
      "done",
    );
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
    await world.settled(
      first.conversation.id,
      expectPresent(followUp.replies[0]).id,
      "done",
    );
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
    await world.settled(chatId, expectPresent(sent.replies[0]).id, "working");
    const info = () =>
      section<{ abilities: unknown }>(
        world.client,
        `conversations.${chatId}`,
        "info",
      );
    await until(() => info()?.abilities !== undefined, "what the chat can do");
    expect(info()?.abilities).toEqual({
      edit: true,
      reset: "chat",
      retry: true,
      slash: true,
      switchAgent: true,
      address: false,
    });
    expect(occupied(world)).toEqual([]);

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
    await world.settled(chatId, expectPresent(sent.replies[0]).id, "done");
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
    expect(projectOf(world, project.id)?.leaderAgentId).toBeUndefined();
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
    expect(projectOf(world, project.id)?.leaderAgentId).toBeUndefined();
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
    expect(projectOf(world, project.id)?.leaderAgentId).toBeUndefined();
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

  it("never revives an archived project chat when opening a new chat for the same agent", async () => {
    world = await World.start({ runtimes: registryOf(model) });
    const ada = await world.agent("Ada");
    const project = await configuredProject(world, ada.id);
    const main = await world.workerChat(project.id, ada.id);
    world.host.store.run(
      "UPDATE conversation SET main = 1 WHERE id = ?",
      main.id,
    );
    const said = await world.send({ conversationId: main.id, text: "hello" });
    await world.settled(main.id, expectPresent(said.replies[0]).id, "done");

    await world.call("conversations", "update", {
      conversationId: main.id,
      archived: true,
    });
    expect(summaryOf(world, main.id)).toBeUndefined();

    // Opening a chat for the same agent creates a brand new chat and leaves the archived one archived.
    const fresh = await world.call<ConversationResults["openProjectChat"]>(
      "conversations",
      "openProjectChat",
      { projectId: project.id, agentId: ada.id },
    );
    expect(fresh.conversation.id).not.toBe(main.id);
    expect(fresh.conversation).toMatchObject({
      isMain: false,
      archived: false,
      directAgentId: ada.id,
    });
    expect(world.host.product.engine.conversations.get(main.id)?.archived).toBe(
      true,
    );
    world.client.wire.subscribe(`conversations.${fresh.conversation.id}`);
    const again = await world.send({
      conversationId: fresh.conversation.id,
      text: "and now?",
    });
    await world.settled(
      fresh.conversation.id,
      expectPresent(again.replies[0]).id,
      "done",
    );
    expect(again.replies[0]?.agentId).toBe(ada.id);
  });
});

describe("independent concurrent project chats", () => {
  let world: World;
  afterEach(async () => {
    // The channel tests speak for a platform: no platform is left speaking for the next test.
    vi.restoreAllMocks();
    await world?.stop();
  });

  it("allows an agent to work concurrently in multiple chats of the same project without blocking", async () => {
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
    await world.settled(main, expectPresent(sent.replies[0]).id, "working");
    const other = await topic(world, project.id);

    // Another chat in the same project runs concurrently in its own session.
    const parallel = await world.send({
      conversationId: other.id,
      text: "quick question",
      mentions: [ada.id],
    });
    await world.settled(
      other.id,
      expectPresent(parallel.replies[0]).id,
      "working",
    );
    expect(hold.turns).toBe(2);

    // Steering and queueing inside `main` still work normally, and stopping `other` does not stop `main`.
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

    await world
      .call("conversations", "stop", {
        conversationId: other.id,
        messageId: expectPresent(sent.replies[0]).id,
      })
      .catch(() => undefined);
    expect(world.row(main, expectPresent(sent.replies[0]).id)?.status).toBe(
      "working",
    );

    hold.release();
    await world.settled(main, expectPresent(sent.replies[0]).id, "done");
    await world.settled(main, expectPresent(queued.replies[0]).id, "done");
    await world.settled(
      other.id,
      expectPresent(parallel.replies[0]).id,
      "done",
    );
    expect(world.timeline(other.id).map((row) => row.text)).toEqual([
      "quick question",
      "Working on it done.",
    ]);
  });

  it("keeps a turn waiting for user input scoped to its own chat while other chats stay free", async () => {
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
    const reply = expectPresent(sent.replies[0]);
    await world.settled(main, reply.id, "waiting_for_input");
    const other = await topic(world, project.id);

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
    // …but another chat can run its own independent turn while `main` waits.
    const now = await world.send({
      conversationId: other.id,
      text: "while we wait",
      mentions: [ada.id],
    });
    await world.settled(other.id, expectPresent(now.replies[0]).id, "done");
    expect(world.timeline(other.id).map((row) => row.text)).toEqual([
      "while we wait",
      "ok",
    ]);
    // Answering in `main` resumes `main`'s turn.
    await world.call("conversations", "answerAsk", {
      conversationId: main,
      messageId: reply.id,
      requestId: "q-1",
      answer,
    });
    const done = await world.settled(main, reply.id, "done");
    expect(done.text).toContain("heard");
    expect(heard()).toEqual(answer);
  });

  it("delivers channel messages to an independent project chat even when the agent is working in another chat", async () => {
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
    const busyTopic = await topic(world, project.id, undefined, "Busy topic");
    const sent = await world.send({
      conversationId: busyTopic.id,
      text: "take your time",
      mentions: [ada.id],
    });
    const main = busyTopic.id;
    await world.settled(main, expectPresent(sent.replies[0]).id, "working");
    const other = await world.workerChat(project.id, ada.id);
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

    // Independent project chats do not block channel delivery.
    bot.emit(channel.id, "9", "1", "from the phone");
    await until(() => hold.turns === 2, "channel reply started");
    hold.release();
    await world.settled(main, expectPresent(sent.replies[0]).id, "done");
    await until(() => said.length === 1, "answered");
    expect(said[0]).toBe("Working on it done.");
    await until(
      () => world.timeline(other.id)[1]?.text === "Working on it done.",
      "the reply written in the topic",
    );
    expect(
      world.timeline(other.id).map((one) => [one.author, one.text]),
    ).toEqual([
      ["user", "[telegram] 9 (9)\n> from the phone"],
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
      "Not delivered: Unled has no bound agent in this topic: name one with @ to write here.",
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
    await world.settled(chatId, expectPresent(first.replies[0]).id, "working");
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
    await world.settled(chatId, expectPresent(first.replies[0]).id, "done");
  });

  it("lets each chat recover cleanly after its turn is stopped or fails", async () => {
    world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", async (turn) => {
          if (turn.input.includes("FAIL")) {
            turn.say("half way");
            throw new Error("the model went away");
          }
          turn.say("so far");
          await new Promise<void>((resolve) => {
            turn.signal.addEventListener("abort", () => {
              resolve();
            });
          });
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
    await world.settled(main, expectPresent(sent.replies[0]).id, "working");
    await world.call("conversations", "stop", {
      conversationId: main,
      messageId: expectPresent(sent.replies[0]).id,
    });
    await world.settled(main, expectPresent(sent.replies[0]).id, "stopped");

    const failed = await world.send({
      conversationId: main,
      text: "FAIL",
    });
    await world.settled(main, expectPresent(failed.replies[0]).id, "failed");
    const back = await world.send({ conversationId: main, text: "back here" });
    await world.settled(main, expectPresent(back.replies[0]).id, "working");
    await world.call("conversations", "stop", { conversationId: main });
    await world.settled(main, expectPresent(back.replies[0]).id, "stopped");
  }, 15_000);

  it("resumes queued replies per chat after a restart", async () => {
    let runs: { told: string[]; waiting: (() => void)[] } = {
      told: [],
      waiting: [],
    };
    const runtime = runtimeOf("claude", async (turn) => {
      const word =
        [...turn.input.matchAll(/ALPHA|BRAVO|CHARLIE/gu)].at(-1)?.[0] ??
        "other";
      runs.told.push(word);
      turn.say(word);
      await new Promise<void>((resolve) => {
        runs.waiting.push(resolve);
        turn.signal.addEventListener("abort", () => {
          resolve();
        });
      });
    });
    const release = async (keep: number) => {
      while (runs.waiting.length > keep) {
        expectPresent(runs.waiting.shift())();
      }
      await new Promise((resolve) => {
        setTimeout(resolve, 40);
      });
    };
    world = await World.start({ runtimes: registryOf(runtime) });
    const ada = await world.agent("Ada");
    const project = await configuredProject(world, ada.id);
    const main = (await world.workerChat(project.id, ada.id)).id;
    const sent = await world.send({ conversationId: main, text: "ALPHA" });
    await world.settled(main, expectPresent(sent.replies[0]).id, "working");
    const inMain = await world.send({
      conversationId: main,
      text: "BRAVO",
      mode: "queue",
    });
    const third = await world.send({
      conversationId: main,
      text: "CHARLIE",
      mode: "queue",
    });
    expect(inMain.replies[0]?.status).toBe("queued");
    expect(third.replies[0]?.status).toBe("queued");

    const dataDir = world.dataDir;
    await world.halt();
    runs = { told: [], waiting: [] };
    const after = runs;
    const again = await World.start({ runtimes: registryOf(runtime), dataDir });
    world = again;
    again.client.wire.subscribe(`conversations.${main}`);
    await until(
      () => after.told.includes("BRAVO"),
      "the first queued turn to start",
    );
    await release(0);
    await again.settled(main, expectPresent(inMain.replies[0]).id, "done");
    await until(
      () => after.told.includes("CHARLIE"),
      "the second queued turn to start",
    );
    await release(0);
    await again.settled(main, expectPresent(third.replies[0]).id, "done");
    expect(after.told).toEqual(["BRAVO", "CHARLIE"]);
    expect(again.row(main, expectPresent(sent.replies[0]).id)).toMatchObject({
      status: "failed",
    });
  }, 20_000);
});

describe("per-chat rewind and context reset", () => {
  let world: World;
  afterEach(async () => {
    await world?.stop();
  });

  it("allows rewinding a message in an independent project chat", async () => {
    world = await World.start({ runtimes: registryOf(CLAUDE) });
    const ada = await world.agent("Ada");
    const project = await configuredProject(world, ada.id);
    const { chatId, sent } = await toAgent(
      world,
      project.id,
      ada.id,
      "say it again",
    );
    await world.settled(chatId, expectPresent(sent.replies[0]).id, "done");
    const rewound = await world.call<{
      replies: { id: string }[];
    }>("conversations", "rewind", {
      conversationId: chatId,
      messageId: sent.message.id,
      text: "say it differently",
    });
    await world.settled(chatId, expectPresent(rewound.replies[0]).id, "done");
    expect(
      world
        .timeline(chatId)
        .filter((row) => row.author === "user")
        .map((row) => row.text),
    ).toEqual(["say it differently"]);
  });

  it("clears only the requested chat's context without requiring project-wide confirmation or touching other chats", async () => {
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
    const project = await configuredProject(world, ada.id);
    const { chatId: main, sent } = await toAgent(
      world,
      project.id,
      ada.id,
      "the convention is X",
    );
    await world.settled(main, expectPresent(sent.replies[0]).id, "done");
    const other = await topic(world, project.id, undefined, "Plans");
    const there = await world.send({
      conversationId: other.id,
      text: "keep that in mind",
      mentions: [ada.id],
    });
    await world.settled(other.id, expectPresent(there.replies[0]).id, "done");
    const otherSessionBefore = world
      .members(other.id)
      .find((one) => one.agentId === ada.id)?.sessionId;

    const cleared = await world.call<ConversationResults["resetContext"]>(
      "conversations",
      "resetContext",
      { conversationId: main },
    );
    expect(cleared.conversations).toEqual([main]);
    expect(cleared.cleared).toBe(1);
    expect(
      world
        .timeline(main)
        .filter((row) => row.data.event === "context_cleared"),
    ).toHaveLength(1);
    expect(
      world
        .timeline(other.id)
        .filter((row) => row.data.event === "context_cleared"),
    ).toHaveLength(0);
    // The other chat kept its session untouched.
    expect(
      world.members(other.id).find((one) => one.agentId === ada.id)?.sessionId,
    ).toBe(otherSessionBefore);
    const after = await world.send({
      conversationId: main,
      text: "and the convention is?",
    });
    await world.settled(main, expectPresent(after.replies[0]).id, "done");
    expect(inputs.at(-1)).toBe(
      "[conversation: the convention is X]\nthe user says:\nand the convention is?",
    );
  });

  it("refuses to clear the context while a turn is under way in that chat", async () => {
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
    await world.settled(main, expectPresent(sent.replies[0]).id, "working");
    await refused(
      world.call("conversations", "resetContext", {
        conversationId: main,
      }),
      "busy",
    );
    hold.release();
    await world.settled(main, expectPresent(sent.replies[0]).id, "done");
  });

  it("clears the participant session only in the requested chat", async () => {
    world = await World.start({ runtimes: registryOf(CLAUDE) });
    const path = folder();
    try {
      const agent = await world.agent("Ada");
      const p = await configuredProject(world, agent.id);
      const q = await configuredProject(world, agent.id, path);
      const first = await toAgent(world, p.id, agent.id, "hi P");
      await world.settled(
        first.chatId,
        expectPresent(first.sent.replies[0]).id,
        "done",
      );
      const second = await toAgent(world, q.id, agent.id, "hi Q");
      await world.settled(
        second.chatId,
        expectPresent(second.sent.replies[0]).id,
        "done",
      );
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
      });
      expect(session(first.chatId)).toBeNull();
      expect(session(second.chatId)).toBe(saved);
    } finally {
      rmSync(path, { force: true, recursive: true });
    }
  });
});

describe("multiple independent chats per project agent", () => {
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

  it("always creates a fresh chat for the named agent and refuses a project chat without an agent", async () => {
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
    const other = await open(project.id, bob.id);
    const separate = await world.send({
      conversationId: other.id,
      text: "Private",
    });
    await world.settled(
      other.id,
      expectPresent(separate.replies[0]).id,
      "done",
    );
    expect(prompts).toHaveLength(1);
    expect(prompts.at(-1)).toContain("Private");
    expect(await world.session(other.id, bob.id)).toBeTruthy();

    // Opening again for the same agent creates a second independent chat.
    const secondBob = await open(project.id, bob.id);
    expect(secondBob.id).not.toBe(other.id);

    // A chat that asks for no agent is refused: name one.
    await refused(
      world.call("conversations", "create", { projectId: project.id }),
      "agent_required",
    );
    const named = await world.call<ConversationResults["create"]>(
      "conversations",
      "create",
      { projectId: project.id, agentIds: [bob.id], main: true },
    );
    expect(named.conversation.id).not.toBe(other.id);
    expect(named.conversation).toMatchObject({
      directAgentId: bob.id,
      isMain: false,
    });
    expect(projectOf(world, project.id)?.leaderAgentId).toBeUndefined();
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
      await world.settled(chat, expectPresent(sent.replies[0]).id, "done");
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
    expect(projectOf(world, project.id)?.mainConversationId).toBeNull();
    expect(projectOf(world, project.id)?.leaderAgentId).toBeUndefined();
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
    world.client.wire.subscribe(`conversations.${id}`);
    world.client.wire.subscribe(`conversations.${other.id}`);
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
    const broken = runtimeOf("codex", (turn) => {
      turn.say("unused");
    });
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
    await world.settled(chatId, expectPresent(sent.replies[0]).id, "done");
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
    await world.settled(chatId, expectPresent(sent.replies[0]).id, "working");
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

  it("creates distinct entries across simultaneous opens and archival without reusing old chats", async () => {
    world = await World.start({ runtimes: registryOf(CLAUDE) });
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const p = await configuredProject(world, ada.id);
    const [first, second] = await Promise.all([
      open(p.id, bob.id),
      open(p.id, bob.id),
    ]);
    expect(first.id).not.toBe(second.id);
    expect(first).toMatchObject({
      directAgentId: bob.id,
      leaderId: bob.id,
      stewardId: bob.id,
      isMain: false,
    });
    expect(second).toMatchObject({
      directAgentId: bob.id,
      leaderId: bob.id,
      stewardId: bob.id,
      isMain: false,
    });
    const leader = await toAgent(world, p.id, ada.id, "For Ada");
    await world.settled(
      leader.chatId,
      expectPresent(leader.sent.replies[0]).id,
      "done",
    );
    const named = await world.call<ConversationResults["create"]>(
      "conversations",
      "create",
      { projectId: p.id, name: "Another topic", agentIds: [bob.id] },
    );
    expect(named.conversation.id).not.toBe(first.id);
    await world.call("conversations", "update", {
      conversationId: first.id,
      archived: true,
    });
    const afterArchive = await open(p.id, bob.id);
    expect(afterArchive.id).not.toBe(first.id);
    expect(afterArchive.archived).toBe(false);
    expect(
      world.host.product.engine.conversations.get(first.id)?.archived,
    ).toBe(true);
    const next = await world.send({
      conversationId: afterArchive.id,
      text: "For Bob",
    });
    expect(next.replies.map((reply) => reply.agentId)).toEqual([bob.id]);
    await world.settled(
      afterArchive.id,
      expectPresent(next.replies[0]).id,
      "done",
    );
    expect(
      world.timeline(afterArchive.id).map((row) => row.text),
    ).not.toContain("For Ada");
    expect(world.timeline(leader.chatId).map((row) => row.text)).not.toContain(
      "For Bob",
    );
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
    await world.settled(worker.id, expectPresent(sent.replies[0]).id, "done");
    expect(world.members(worker.id).map((member) => member.agentId)).toEqual([
      bob.id,
    ]);
    const leader = await toAgent(world, p.id, ada.id, "Check something else");
    await world.settled(
      leader.chatId,
      expectPresent(leader.sent.replies[0]).id,
      "done",
    );
    const leaderSession = await world.session(leader.chatId, ada.id);
    expect(leaderSession).toBeTruthy();
    await world.call("conversations", "resetContext", {
      conversationId: worker.id,
    });
    expect(await world.session(leader.chatId, ada.id)).toBe(leaderSession);
    expect(
      world.members(worker.id).find((member) => member.agentId === bob.id)
        ?.sessionId,
    ).toBeNull();
  });
});
