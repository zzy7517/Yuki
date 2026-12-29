/*
 * Agents asking other agents (`ADR-0004`, `docs/project-leader.md`): the global Leader, from the
 * chat that is its door, consulting or handing work to an agent of any project it names — through
 * the tools a real session is served, with nobody carrying the words.
 *
 * - the answer comes back to the chat it was asked from, as a turn of the asker's own;
 * - no chat is made for it, and the agent asked gets one folded line in its own chat of the
 *   project, when it has one;
 * - who may ask whom is the host's to say, never the model's: nobody asks but the global Leader,
 *   and only from its door — not from a project's chat, not from any other free chat, and no
 *   turn that answers a request asks anyone at all;
 * - an agent working elsewhere is not queued behind: the request fails at once, and says why;
 * - the agent asked is at work while its turn answers, as in any turn: nothing else is taken for
 *   it in the project, and what is said in the chat it answers as waits behind it;
 * - one turn asks so often and no more;
 * - what a restart and a cancel leave is a finished request, and the asker is told; so does a
 *   turn that could not be started at all;
 *
 * The model is a script; what it is told and what its tools answer are read from the host.
 */
import { sqlText, rowOf } from "@yuki/host-core/store";
import { expectPresent } from "../../../test/expect-present";
import type { ScriptedTurn } from "./fixtures/oar-free-testing";
import type {
  CollaborationResults,
  ConversationResults,
  OccupancyView,
  ProjectView,
} from "@yuki/client-contracts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentCollaboration } from "../src/collab";
import { Agents } from "../src/agents";
import { Machines } from "../src/machines";
import { Projects } from "../src/projects";
import { section, until } from "./client";
import { toolsOf } from "./tools";
import { World, refused, registryOf, runtimeOf } from "./world";

/* ---------------------------------------------------------------- the model */

interface Said {
  text: string;
  refused: boolean;
  /** The tool that said it. */
  tool: "request_agent" | "answer_request";
}

/**
 * A model that does what its last line says.
 *
 * - `ASK <agent> <consult|delegate> [<project>] : <text>` asks another agent.
 * - `ASK6 <agent> [<project>]` asks that agent six times in one reply.
 * - `CHAIN` asks the next of `order` the same way; in a turn woken for a request, a request
 *   text that says `chain <agent>` asks that agent on.
 * - `ANSWER THEN WAIT`, in a turn woken for a request: it answers, then goes on for a while
 *   instead of ending the turn.
 * - `HOLD` waits to be stopped.
 * - anything else is answered with `ok: <that line>`.
 *
 * A turn woken for a request of another agent asks on first when the request says `CHAIN`, then
 * answers `ANSWERED <token>` for the request's `TOKEN <word>`; a turn woken for an answer says
 * `GOT`. What the tools were asked and answered is kept, in order.
 */
function brain() {
  const calls: Said[] = [];
  const restrictedAnswers: boolean[] = [];
  /** For `CHAIN`: the agents to ask, in order. Filled in once there are agents. */
  const order: string[] = [];
  const projectByAgent = new Map<string, string>();
  let world: World | undefined;
  const projectOfLeader = (agentId: string): string | undefined =>
    projectByAgent.get(agentId) ??
    expectPresent(world)
      .projects()
      .find((one) => one.kind === "project")?.name;
  const ask = (said: ScriptedTurn, asked: Record<string, unknown>) =>
    toolsOf(said).then(async (tools) => {
      const reply = await expectPresent(tools).call("request_agent", asked);
      calls.push({ ...reply, tool: "request_agent" });
      return reply;
    });
  const nextHop = (agentId: string): string | undefined =>
    order[order.indexOf(agentId) + 1];
  const chainOn = async (said: ScriptedTurn, to: string) =>
    ask(said, {
      agent: to,
      kind: "consult",
      project: projectOfLeader(to),
      text:
        nextHop(to) === undefined ? `chain to ${to}` : `chain ${nextHop(to)}`,
    });
  const turn = async (said: ScriptedTurn) => {
    const tools = expectPresent(await toolsOf(said));
    const input = said.input;
    const last = input.trimEnd().split("\n").at(-1) ?? "";
    if (input.includes("[request from another agent")) {
      restrictedAnswers.push(
        said.options.launchArgs?.includes("--restricted") === true,
      );
      const hop = /chain (\S+)/u.exec(input)?.[1];
      if (hop !== undefined) {
        const on = await chainOn(said, hop);
        if (on.refused) {
          calls.push({
            ...(await tools.call("answer_request", { answer: "CUT" })),
            tool: "answer_request",
          });
          said.say("cut");
          return;
        }
      }
      const six = /ASK6 (\S+)/u.exec(input)?.[1];
      if (six !== undefined) {
        // An answering turn that was told to ask six times.
        for (let index = 0; index < 6; index++) {
          const reply = await tools.call("request_agent", {
            agent: six,
            kind: "consult",
            text: `again ${index}`,
          });
          calls.push({ ...reply, tool: "request_agent" });
        }
      }
      if (input.includes("ANSWER THEN WAIT")) {
        const token = /TOKEN (\S+)/u.exec(input)?.[1] ?? "nothing";
        const answer = await tools.call("answer_request", {
          answer: `ANSWERED ${token}`,
        });
        calls.push({ ...answer, tool: "answer_request" });
        said.say("answered, and going on");
        await new Promise((resolve) => {
          setTimeout(resolve, 600);
        });
        return;
      }
      if (input.includes("SLOW")) {
        said.say("thinking");
        await new Promise<void>((resolve) => {
          said.signal.addEventListener("abort", () => {
            resolve();
          });
        });
        return;
      }
      const token = /TOKEN (\S+)/u.exec(input)?.[1] ?? "nothing";
      const answer = await tools.call("answer_request", {
        answer: `ANSWERED ${token}`,
      });
      calls.push({ ...answer, tool: "answer_request" });
      said.say(answer.refused ? answer.text : "answered");
      return;
    }
    if (input.includes("[answer from") || input.includes("[no answer from")) {
      said.say("GOT");
      return;
    }
    if (last === "HOLD") {
      said.say("thinking");
      await new Promise<void>((resolve) => {
        said.signal.addEventListener("abort", () => {
          resolve();
        });
      });
      return;
    }
    if (last.startsWith("CHAIN")) {
      const reply = await chainOn(said, expectPresent(order[1]));
      said.say(reply.text);
      return;
    }
    const asking = /ASK (\S+) (consult|delegate)(?: (\S+))? : (.+)$/u.exec(
      last,
    );
    if (asking !== null) {
      const reply = await ask(said, {
        agent: asking[1],
        kind: asking[2],
        text: asking[4],
        ...(asking[3] === undefined ? {} : { project: asking[3] }),
      });
      said.say(reply.text);
      return;
    }
    if (last.startsWith("ASK6")) {
      const [agent, project] = last.slice(5).split(" ");
      for (let index = 0; index < 6; index++) {
        await ask(said, {
          agent,
          kind: "consult",
          text: `again ${index}`,
          ...(project === undefined ? {} : { project }),
        });
      }
      said.say("asked six times");
      return;
    }
    said.say(`ok: ${last}`);
  };
  return {
    calls,
    restrictedAnswers,
    order,
    projectByAgent,
    runtime: runtimeOf("claude", turn),
    attach: (to: World) => (world = to),
  };
}

/* ---------------------------------------------------------------- helpers */

const folder = () => mkdtempSync(join(tmpdir(), "yuki-collab-"));

const summaryOf = (world: World, id: string) =>
  world.conversations().find((one) => one.id === id);

/** The requests as the page lists them, read from the host (not as a client last heard). */
const kept = (world: World): { id: string; status: string }[] =>
  world.host.store
    .readAll(
      rowOf({ id: sqlText, status: sqlText }),
      "SELECT id, status FROM agent_request ORDER BY created_at, id",
    )
    .map((row) => ({ id: row.id, status: row.status }));

/** What an agent said in a chat, oldest first. */
const saidIn = (world: World, conversationId: string) =>
  world
    .timeline(conversationId)
    .filter((row) => row.author === "agent" && row.status === "done")
    .map((row) => row.text);

const folded = (world: World, conversationId: string, event: string) =>
  world.timeline(conversationId).filter((row) => row.data.event === event);

/** Every agent the list says is at work in a chat of some project. */
const occupied = (world: World) =>
  section<OccupancyView[]>(world.client, "conversations", "occupied") ?? [];

/** Wait until the nth request is in a status, and give its id. */
async function requestIs(
  world: World,
  index: number,
  status: string,
): Promise<string> {
  await until(
    () => kept(world)[index]?.status === status,
    `request ${index} to be ${status} (it reads ${kept(world)[index]?.status})`,
  );
  return expectPresent(kept(world)[index]).id;
}

/** A project whose runtime configuration is the named agent, in a directory of its own. */
async function configuredProject(world: World, _agentId?: string) {
  const { project } = await world.call<{ project: ProjectView }>(
    "projects",
    "create",
    { path: folder() },
  );
  return project;
}

/** The global Leader's door: the one chat its asks are asked from. */
async function doorOf(world: World, agentId: string) {
  const { globalLeader } = await world.call<
    ConversationResults["ensureGlobalLeader"]
  >("conversations", "ensureGlobalLeader", { agentId });
  world.client.wire.subscribe(`conversations.${globalLeader.conversationId}`);
  return globalLeader.conversationId;
}

/** The named agent's chat in the project, and a greeting said in it. */
async function chatIn(
  world: World,
  projectId: string,
  agentId: string,
  hello = "hello",
) {
  const chat = await world.workerChat(projectId, agentId);
  const sent = await world.send({ conversationId: chat.id, text: hello });
  await world.settled(chat.id, expectPresent(sent.replies[0]).id, "done");
  return chat.id;
}

async function topic(world: World, projectId: string, name: string) {
  return world.legacyTopic(projectId, name);
}

describe("the global Leader asking agents of its projects", () => {
  let world: World;
  const model = brain();
  afterEach(async () => {
    await world?.stop();
    model.calls.length = 0;
    model.restrictedAnswers.length = 0;
  });

  it("carries a question from the door to an agent of a project and the answer back, with no person and no new chat", async () => {
    world = await World.start({ runtimes: registryOf(model.runtime) });
    model.attach(world);
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const door = await doorOf(world, ada.id);
    const q = await configuredProject(world, bob.id);
    const qChat = await chatIn(world, q.id, bob.id, "hello Q");
    // The list is followed as a project's page follows it.
    world.client.wire.subscribe("collaboration");
    const chats = world.conversations().length;
    const qUnread = summaryOf(world, qChat)?.unread;

    // Ada, from the door, asks Bob, who works in Q.
    const asking = await world.send({
      conversationId: door,
      text: `ASK Bob consult ${q.name} : what is the convention? TOKEN T1`,
    });
    await world.settled(door, expectPresent(asking.replies[0]).id, "done");
    expect(model.calls[0]).toMatchObject({ refused: false });
    expect(model.calls[0]?.text).toContain(
      `Asked Bob (working in "${q.name}", another project's)`,
    );
    // Nothing waited on the answer: Ada's reply ended at once, before Bob answered.
    expect(saidIn(world, door).at(-1)).toContain("Nothing waits on it");

    // The answer comes back to the chat it was asked from, as a turn of Ada's own, told who
    // answered and what they said.
    await until(
      () => saidIn(world, door).includes("GOT"),
      "Ada to be given the answer",
    );
    expect(folded(world, door, "agent_request_result")).toHaveLength(1);
    expect(folded(world, door, "agent_request_result")[0]?.text).toContain(
      "ANSWERED T1",
    );
    expect(folded(world, door, "agent_request")).toHaveLength(0);
    // Independent project chats are not mutated by collaboration requests, and no chat was made.
    expect(folded(world, qChat, "agent_request")).toHaveLength(0);
    expect(saidIn(world, qChat)).toEqual(["ok: hello Q"]);
    expect(summaryOf(world, qChat)?.unread).toBe(qUnread);
    // No chat was made for any of it.
    expect(world.conversations()).toHaveLength(chats);

    const { requests } = await world.call<CollaborationResults["list"]>(
      "collaboration",
      "list",
      { projectId: q.id },
    );
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      kind: "consult",
      status: "answered",
      text: "what is the convention? TOKEN T1",
      result: "ANSWERED T1",
      from: { agentId: ada.id, projectId: null, conversationId: door },
      to: { agentId: bob.id, projectId: q.id, conversationId: null },
      task: null,
    });
    // A page that follows the list sees the request as it ended.
    await until(
      () =>
        (
          section<{ id: string; status: string }[]>(
            world.client,
            "collaboration",
            "list",
          ) ?? []
        ).some(
          (item) =>
            item.id === expectPresent(requests[0]).id &&
            item.status === "answered",
        ),
      "the answered request to be pushed to the list",
    );
    expect(
      (
        section<{ id: string; status: string }[]>(
          world.client,
          "collaboration",
          "list",
        ) ?? []
      ).map(({ id, status }) => ({ id, status })),
    ).toEqual([{ id: expectPresent(requests[0]).id, status: "answered" }]);
    expect(
      world.client.state().targets.collaboration?.version ?? 0,
    ).toBeGreaterThan(0);
  });

  it("hands work from the door to an agent of the project, and lets nobody but the global Leader ask anyone", async () => {
    world = await World.start({
      runtimes: registryOf(model.runtime),
      taskRuns: false,
    });
    model.attach(world);
    const ada = await world.agent("Ada");
    const cal = await world.agent("Cal");
    await world.agent("Dee");
    const door = await doorOf(world, ada.id);
    const p = await configuredProject(world, ada.id);
    const calChat = await chatIn(world, p.id, cal.id, "hello");

    // The global Leader puts work to Cal, who takes it on.
    const handing = await world.send({
      conversationId: door,
      text: `ASK Cal delegate ${p.name} : add the tests TOKEN D1`,
    });
    await world.settled(door, expectPresent(handing.replies[0]).id, "done");
    expect(model.calls.at(-1)).toMatchObject({ refused: false });
    await until(
      () => saidIn(world, door).includes("GOT"),
      "Ada to be given Cal's answer",
    );
    expect(folded(world, door, "agent_request_result")[0]?.text).toContain(
      "ANSWERED D1",
    );
    expect(
      (
        await world.call<CollaborationResults["list"]>(
          "collaboration",
          "list",
          {},
        )
      ).requests[0],
    ).toMatchObject({
      kind: "delegate",
      status: "answered",
      result: "ANSWERED D1",
      to: { agentId: cal.id, projectId: p.id, conversationId: null },
    });

    // Neither the worker's user chat nor the door received an incoming request note.
    expect(folded(world, calChat, "agent_request")).toHaveLength(0);
    expect(folded(world, door, "agent_request")).toHaveLength(0);
    expect(world.members(door).map((member) => member.agentId)).toEqual([
      ada.id,
    ]);

    // A worker in a project's chat asks nobody, whatever it names: naming a project is still
    // not its place to ask from.
    const worker = await world.send({
      conversationId: calChat,
      text: `ASK Dee consult ${p.name} : help me? TOKEN X1`,
    });
    await world.settled(
      calChat,
      expectPresent(worker.replies.at(-1)).id,
      "done",
    );
    expect(model.calls.at(-1)).toMatchObject({ refused: true });
    expect(model.calls.at(-1)?.text).toContain(
      "only the global Leader asks, and you are not it in this chat",
    );
    // Without a project named, the same chat says so another way.
    const bare = await world.send({
      conversationId: calChat,
      text: "ASK Dee consult : help me? TOKEN X2",
    });
    await world.settled(calChat, expectPresent(bare.replies.at(-1)).id, "done");
    expect(model.calls.at(-1)).toMatchObject({ refused: true });
    expect(model.calls.at(-1)?.text).toContain(
      "nothing is asked from a project's chat",
    );

    // An agent in a free chat that is not the door: name the project first, and then it is
    // still not its place to ask.
    const free = await world.freeChat("Grace");
    const noProject = await world.send({
      conversationId: free.conversation.id,
      text: "ASK Dee consult : from a free chat?",
    });
    await world.settled(
      free.conversation.id,
      expectPresent(noProject.replies[0]).id,
      "done",
    );
    expect(model.calls.at(-1)).toMatchObject({ refused: true });
    expect(model.calls.at(-1)?.text).toContain(
      "name the project whose agent to ask",
    );
    const withProject = await world.send({
      conversationId: free.conversation.id,
      text: `ASK Dee consult ${p.name} : from a free chat, project named?`,
    });
    await world.settled(
      free.conversation.id,
      expectPresent(withProject.replies[0]).id,
      "done",
    );
    expect(model.calls.at(-1)).toMatchObject({ refused: true });
    expect(model.calls.at(-1)?.text).toContain("only the global Leader asks");
    // Nothing was kept of any of the refusals.
    expect(kept(world)).toHaveLength(1);
  });

  it("asks an agent of a project that has no chat yet, and makes none for it", async () => {
    world = await World.start({ runtimes: registryOf(model.runtime) });
    model.attach(world);
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const door = await doorOf(world, ada.id);
    const q = await configuredProject(world, bob.id);

    const asking = await world.send({
      conversationId: door,
      text: `ASK Bob consult ${q.name} : anything there? TOKEN N1`,
    });
    await world.settled(door, expectPresent(asking.replies[0]).id, "done");
    expect(model.calls[0]).toMatchObject({ refused: false });
    await until(
      () => saidIn(world, door).includes("GOT"),
      "Ada to be given the answer",
    );
    expect(folded(world, door, "agent_request_result")[0]?.text).toContain(
      "ANSWERED N1",
    );
    // Q has the agent's context now, and still no chat: none was made for the request.
    expect(world.host.product.sessions.instancesOf(q.id, bob.id)).toHaveLength(
      1,
    );
    expect(
      world.conversations().filter((one) => one.projectId === q.id),
    ).toHaveLength(0);
    expect(
      (
        await world.call<CollaborationResults["list"]>(
          "collaboration",
          "list",
          {},
        )
      ).requests[0],
    ).toMatchObject({
      to: { agentId: bob.id, projectId: q.id, conversationId: null },
    });
  });

  it("does not queue a second request behind an answering request, while independent user chats do not block requests", async () => {
    world = await World.start({ runtimes: registryOf(model.runtime) });
    model.attach(world);
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const door = await doorOf(world, ada.id);
    const q = await configuredProject(world, bob.id);
    const qChat = await chatIn(world, q.id, bob.id, "hello Q");

    // Bob is held in his independent user chat in Q: a collaboration request is NOT blocked by it.
    const holding = await world.send({ conversationId: qChat, text: "HOLD" });
    await world.settled(qChat, expectPresent(holding.replies[0]).id, "working");
    const asking = await world.send({
      conversationId: door,
      text: `ASK Bob consult ${q.name} : take your time SLOW`,
    });
    await world.settled(door, expectPresent(asking.replies[0]).id, "done");
    await requestIs(world, 0, "working");

    // A second collaboration request while Bob is answering the first fails at once.
    const busy = await world.send({
      conversationId: door,
      text: `ASK Bob consult ${q.name} : busy? TOKEN B1`,
    });
    await world.settled(door, expectPresent(busy.replies[0]).id, "done");
    expect(model.calls.at(-1)).toMatchObject({ refused: true });
    expect(model.calls.at(-1)?.text).toContain("is answering another request");
    expect(model.calls.at(-1)?.text).toContain("Nothing was queued");
    expect(kept(world)[1]).toMatchObject({ status: "failed" });

    // Stop the first request and the held user chat; then a fresh request succeeds.
    await world.call("collaboration", "cancel", {
      requestId: expectPresent(kept(world)[0]).id,
    });
    await world.call("conversations", "stop", { conversationId: qChat });
    await world.settled(qChat, expectPresent(holding.replies[0]).id, "stopped");
    await until(
      () => folded(world, door, "agent_request_result").length === 1,
      "cancellation delivered",
    );
    const again = await world.send({
      conversationId: door,
      text: `ASK Bob consult ${q.name} : and now? TOKEN B2`,
    });
    await world.settled(door, expectPresent(again.replies[0]).id, "done");
    expect(model.calls.at(-1)).toMatchObject({ refused: false });
    await until(
      () =>
        folded(world, door, "agent_request_result").some((one) =>
          one.text.includes("ANSWERED B2"),
        ),
      "the answer",
    );
  });

  it("refuses concurrent collaboration requests while answering, without blocking independent project chats", async () => {
    world = await World.start({ runtimes: registryOf(model.runtime) });
    model.attach(world);
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const door = await doorOf(world, ada.id);
    const q = await configuredProject(world, bob.id);
    const qChat = await chatIn(world, q.id, bob.id, "hello Q");
    const qSide = await topic(world, q.id, "By the way");

    const asking = await world.send({
      conversationId: door,
      text: `ASK Bob consult ${q.name} : take your time SLOW`,
    });
    await world.settled(door, expectPresent(asking.replies[0]).id, "done");
    await requestIs(world, 0, "working");
    expect(occupied(world)).toEqual([]);

    // Independent project chats remain usable while Bob answers a collaboration request.
    const sideSent = await world.send({
      conversationId: qSide.id,
      text: "a word?",
      mentions: [bob.id],
    });
    await world.settled(
      qSide.id,
      expectPresent(sideSent.replies[0]).id,
      "done",
    );
    expect(saidIn(world, qSide.id)).toEqual(["ok: a word?"]);

    // Nor is another ask of the door queued behind it.
    const again = await world.send({
      conversationId: door,
      text: `ASK Bob consult ${q.name} : still there? TOKEN B8`,
    });
    await world.settled(door, expectPresent(again.replies[0]).id, "done");
    expect(model.calls.at(-1)).toMatchObject({ refused: true });
    expect(model.calls.at(-1)?.text).toContain("is answering another request");
    expect(kept(world)[1]).toMatchObject({ status: "failed" });

    // The user chat is also independent and runs immediately.
    const direct = await world.send({
      conversationId: qChat,
      text: "and when you are free?",
    });
    await world.settled(qChat, expectPresent(direct.replies[0]).id, "done");
    expect(saidIn(world, qChat)).toEqual([
      "ok: hello Q",
      "ok: and when you are free?",
    ]);

    await world.call("collaboration", "cancel", {
      requestId: expectPresent(kept(world)[0]).id,
    });
    await until(
      () => folded(world, door, "agent_request_result").length === 1,
      "cancellation notice",
    );
    expect(summaryOf(world, qSide.id)?.busy).toBeNull();
  }, 20_000);

  it("answers a request without creating any chat and without blocking user chats made meanwhile", async () => {
    world = await World.start({ runtimes: registryOf(model.runtime) });
    model.attach(world);
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const door = await doorOf(world, ada.id);
    const q = await configuredProject(world, bob.id);
    const asking = await world.send({
      conversationId: door,
      text: `ASK Bob consult ${q.name} : take your time SLOW`,
    });
    await world.settled(door, expectPresent(asking.replies[0]).id, "done");
    await requestIs(world, 0, "working");
    // The request placed no chat in Q.
    expect(
      world.conversations().filter((one) => one.projectId === q.id),
    ).toHaveLength(0);

    // A topic made meanwhile runs in its own independent session without being blocked.
    const qSide = await topic(world, q.id, "By the way");
    const taken = await world.send({
      conversationId: qSide.id,
      text: "hello Q",
      mentions: [bob.id],
    });
    await world.settled(qSide.id, expectPresent(taken.replies[0]).id, "done");
    expect(saidIn(world, qSide.id)).toEqual(["ok: hello Q"]);

    await world.call("collaboration", "cancel", {
      requestId: expectPresent(kept(world)[0]).id,
    });
    await until(() => saidIn(world, door).includes("GOT"), "Ada to be told");
  }, 20_000);

  it("keeps the agent answering held against another request until its turn ends, and brings the answer when it ends", async () => {
    world = await World.start({ runtimes: registryOf(model.runtime) });
    model.attach(world);
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const door = await doorOf(world, ada.id);
    const q = await configuredProject(world, bob.id);
    const qChat = await chatIn(world, q.id, bob.id, "hello Q");
    const asking = await world.send({
      conversationId: door,
      text: `ASK Bob consult ${q.name} : answer, then go on ANSWER THEN WAIT TOKEN T1`,
    });
    await world.settled(door, expectPresent(asking.replies[0]).id, "done");
    const answered = await requestIs(world, 0, "answered");
    // Answered, but not told: that is when the turn ends.
    expect(folded(world, door, "agent_request_result")).toHaveLength(0);
    const again = await world.send({
      conversationId: door,
      text: `ASK Bob consult ${q.name} : once more? TOKEN T2`,
    });
    await world.settled(door, expectPresent(again.replies[0]).id, "done");
    expect(model.calls.at(-1)).toMatchObject({ refused: true });
    expect(model.calls.at(-1)?.text).toContain("is answering another request");
    expect(kept(world).map((one) => one.status)).toEqual([
      "answered",
      "failed",
    ]);
    expect(answered).toBe(expectPresent(kept(world)[0]).id);

    // The turn ends by itself: the answer reaches the one who asked.
    await until(
      () => folded(world, door, "agent_request_result").length === 1,
      "the answer",
    );
    expect(folded(world, door, "agent_request_result")[0]?.text).toContain(
      "ANSWERED T1",
    );
    const after = await world.send({ conversationId: qChat, text: "and now?" });
    await world.settled(qChat, expectPresent(after.replies[0]).id, "done");
  }, 20_000);

  it("brings the answer to the one who asked when the host stopped after it was given and before it was brought", async () => {
    world = await World.start({ runtimes: registryOf(model.runtime) });
    model.attach(world);
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const door = await doorOf(world, ada.id);
    const q = await configuredProject(world, bob.id);
    await chatIn(world, q.id, bob.id, "hello Q");
    const asking = await world.send({
      conversationId: door,
      text: `ASK Bob consult ${q.name} : answer, then go on ANSWER THEN WAIT TOKEN H1`,
    });
    await world.settled(door, expectPresent(asking.replies[0]).id, "done");
    await requestIs(world, 0, "answered");

    // The host goes away under the turn that answered, before what came of it was brought.
    const dataDir = world.dataDir;
    await world.halt();
    const again = await World.start({
      runtimes: registryOf(model.runtime),
      dataDir,
    });
    world = again;
    model.attach(again);
    again.client.wire.subscribe(`conversations.${door}`);
    // It is brought when the host starts: once, in the chat Ada asked from.
    await until(() => saidIn(again, door).includes("GOT"), "Ada to be told");
    await new Promise((resolve) => {
      setTimeout(resolve, 80);
    });
    expect(saidIn(again, door).filter((text) => text === "GOT")).toHaveLength(
      1,
    );
    expect(folded(again, door, "agent_request_result")).toHaveLength(1);
    expect(folded(again, door, "agent_request_result")[0]?.text).toContain(
      "ANSWERED H1",
    );
    expect(kept(again)).toEqual([
      { id: expectPresent(kept(again)[0]).id, status: "answered" },
    ]);
  }, 20_000);

  it.each(["consult", "delegate"])(
    "returns a global %s directly from the door to an agent of the named project",
    async (kind) => {
      world = await World.start({ runtimes: registryOf(model.runtime) });
      model.attach(world);
      const grace = await world.agent("Grace");
      const { globalLeader } = await world.call<{
        globalLeader: { conversationId: string; agentId: string };
      }>("conversations", "ensureGlobalLeader", {
        agentId: grace.id,
      });
      await world.follow(`conversations.${globalLeader.conversationId}`);
      const bob = await world.agent("Bob");
      const cal = await world.agent("Cal");
      const q = await configuredProject(world, bob.id);
      const qChat = await chatIn(world, q.id, bob.id, "hello");
      const id = globalLeader.conversationId;
      const sent = await world.send({
        conversationId: id,
        text: `ASK Cal ${kind} ${q.id} : direct TOKEN WX`,
      });
      await world.settled(id, expectPresent(sent.replies[0]).id, "done");
      await until(
        () => saidIn(world, id).includes("GOT"),
        "the answer in the global door",
      );
      const { requests } = await world.call<CollaborationResults["list"]>(
        "collaboration",
        "list",
        { projectId: q.id },
      );
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        kind,
        status: "answered",
        result: "ANSWERED WX",
        from: { conversationId: id, agentId: grace.id, projectId: null },
        to: { projectId: q.id, agentId: cal.id },
      });
      expect(model.restrictedAnswers).toEqual([false]);
      const replies = folded(world, id, "agent_request_result");
      expect(replies).toHaveLength(1);
      expect(replies[0]?.data.requestId).toBe(requests[0]?.id);
      expect(saidIn(world, qChat)).toEqual(["ok: hello"]);
    },
  );

  it("lets only the global Leader ask, and only from the chat that is its door", async () => {
    world = await World.start({ runtimes: registryOf(model.runtime) });
    model.attach(world);
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const cal = await world.agent("Cal");
    const door = await doorOf(world, ada.id);
    const p = await configuredProject(world, ada.id);
    const q = await configuredProject(world, bob.id);
    const workers = await chatIn(world, p.id, cal.id, "hello");

    // A worker of P, in a chat of the project, asks nobody — with a project named or without one.
    const worker = await world.send({
      conversationId: workers,
      text: `ASK Bob consult ${q.name} : over there?`,
    });
    await world.settled(workers, expectPresent(worker.replies[0]).id, "done");
    expect(model.calls.at(-1)).toMatchObject({ refused: true });
    expect(model.calls.at(-1)?.text).toContain("only the global Leader asks");
    const workerToo = await world.send({
      conversationId: workers,
      text: "ASK Bob consult : over there, unnamed project?",
    });
    await world.settled(
      workers,
      expectPresent(workerToo.replies[0]).id,
      "done",
    );
    expect(model.calls.at(-1)).toMatchObject({ refused: true });
    expect(model.calls.at(-1)?.text).toContain(
      "nothing is asked from a project's chat",
    );

    // There is nobody by a name nobody has.
    const nobody = await world.send({
      conversationId: door,
      text: `ASK Nobody consult ${q.name} : hello?`,
    });
    await world.settled(door, expectPresent(nobody.replies[0]).id, "done");
    expect(model.calls.at(-1)).toMatchObject({ refused: true });
    expect(model.calls.at(-1)?.text).toContain("no agent is named Nobody");

    // An agent in a free chat that is nobody's door asks no one.
    const free = await world.freeChat("Grace");
    const doorless = await world.send({
      conversationId: free.conversation.id,
      text: `ASK Bob consult : from a free chat?`,
    });
    await world.settled(
      free.conversation.id,
      expectPresent(doorless.replies[0]).id,
      "done",
    );
    expect(model.calls.at(-1)).toMatchObject({ refused: true });
    expect(model.calls.at(-1)?.text).toContain(
      "name the project whose agent to ask",
    );
    expect(kept(world)).toHaveLength(0);

    // The global Leader asks from the chat that is its door.
    const global = await world.send({
      conversationId: door,
      text: `ASK Bob consult ${q.name} : from the door? TOKEN G1`,
    });
    await world.settled(door, expectPresent(global.replies[0]).id, "done");
    expect(model.calls.at(-1)).toMatchObject({ refused: false });
    await until(
      () => saidIn(world, door).includes("GOT"),
      "the global Leader to be given the answer",
    );
  });

  it("lets no turn that speaks as no chat ask: an answer to it would have nowhere to go", async () => {
    world = await World.start({ runtimes: registryOf(model.runtime) });
    model.attach(world);
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    await world.agent("Cal");
    const door = await doorOf(world, ada.id);
    // Q has no chat of Bob's: his turn that answers Ada speaks as no chat and writes nowhere,
    // so nothing asked from it could be brought back to it.
    const q = await configuredProject(world, bob.id);

    const asked = await world.send({
      conversationId: door,
      text: `ASK Bob consult ${q.name} : ASK6 Cal TOKEN N1`,
    });
    await world.settled(door, expectPresent(asked.replies[0]).id, "done");
    const first = await requestIs(world, 0, "answered");
    expect(model.restrictedAnswers).toEqual([false]);
    // Bob's turn tried six times to ask Cal, and was refused every time before anything was kept.
    const tries = model.calls.filter((one) =>
      one.text.includes("nowhere to go"),
    );
    expect(tries).toHaveLength(6);
    expect(tries.every((one) => one.refused)).toBe(true);
    expect(kept(world)).toEqual([{ id: first, status: "answered" }]);
    // Nobody else was woken for it: Cal answered nothing.
    expect(
      model.calls.filter(
        (one) => one.tool === "answer_request" && one.text.includes("again"),
      ),
    ).toEqual([]);
    // Ada is given Bob's answer, and Q still has no chat.
    await until(
      () => saidIn(world, door).includes("GOT"),
      "Ada to be given the answer",
    );
    expect(saidIn(world, door).at(-1)).toBe("GOT");
    expect(
      world.conversations().filter((one) => one.projectId === q.id),
    ).toHaveLength(0);
  });

  it("cuts every chain of answers at its first ask, and counts a turn's asks: five, and no more", async () => {
    const chain = brain();
    world = await World.start({ runtimes: registryOf(chain.runtime) });
    chain.attach(world);
    const agents: { id: string; name: string }[] = [];
    for (const name of ["Ada", "Bob", "Cal", "Dee", "Eve"]) {
      agents.push(await world.agent(name));
    }
    chain.order.push(...agents.map((one) => one.id));
    const door = await doorOf(world, expectPresent(agents[0]).id);
    // Each agent after Ada works in a project of its own, with its chat there to answer in.
    for (const agent of agents.slice(1)) {
      const proj = await configuredProject(world, agent.id);
      chain.projectByAgent.set(agent.id, proj.name);
      await chatIn(world, proj.id, agent.id, "hello");
    }

    // Ada asks Bob from the door; Bob's answering turn speaks as no chat and cannot ask on.
    const first = await world.send({ conversationId: door, text: "CHAIN" });
    await world.settled(door, expectPresent(first.replies[0]).id, "done");
    await until(
      () =>
        chain.calls.some(
          (one) =>
            one.refused &&
            (one.text.includes("nowhere to go") ||
              one.text.includes("only the global Leader asks")),
        ),
      "the answering turn's ask to be refused",
    );
    await until(
      () => saidIn(world, door).includes("GOT"),
      "Ada to be given the answer",
    );
    await requestIs(world, 0, "answered");
    expect(
      chain.calls.filter((one) => !one.refused && one.text.includes("Asked")),
    ).toHaveLength(1);
    expect(kept(world).map((one) => one.status)).toEqual(["answered"]);

    // One reply of the door asks at most five times, whatever comes of each: the sixth is
    // refused before anything is kept.
    const before = kept(world).length;
    const start = chain.calls.length;
    const bobsProject = expectPresent(
      chain.projectByAgent.get(expectPresent(agents[1]).id),
    );
    const six = await world.send({
      conversationId: door,
      text: `ASK6 ${expectPresent(agents[1]).name} ${bobsProject}`,
    });
    await world.settled(door, expectPresent(six.replies[0]).id, "done");
    // (Bob's answering turn's calls are in `calls` too: only what request_agent said counts.)
    const asked = chain.calls
      .slice(start)
      .filter((one) => one.tool === "request_agent");
    expect(asked).toHaveLength(6);
    expect(asked.at(-1)).toMatchObject({ refused: true });
    expect(asked.at(-1)?.text).toContain("already asked other agents 5 times");
    expect(kept(world)).toHaveLength(before + 5);
  }, 30_000);

  it("ends a request the host stopped under, tells the one who asked, and does not begin it again", async () => {
    world = await World.start({ runtimes: registryOf(model.runtime) });
    model.attach(world);
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const door = await doorOf(world, ada.id);
    const q = await configuredProject(world, bob.id);
    const asking = await world.send({
      conversationId: door,
      text: `ASK Bob consult ${q.name} : take your time SLOW`,
    });
    await world.settled(door, expectPresent(asking.replies[0]).id, "done");
    await requestIs(world, 0, "working");

    // The host goes away under Bob's turn.
    const dataDir = world.dataDir;
    await world.halt();
    const again = await World.start({
      runtimes: registryOf(model.runtime),
      dataDir,
    });
    world = again;
    model.attach(again);
    again.client.wire.subscribe(`conversations.${door}`);
    // It is ended, not begun again, and Ada is told in the chat she asked from.
    await until(() => saidIn(again, door).includes("GOT"), "Ada to be told");
    const [request] = (
      await again.call<CollaborationResults["list"]>(
        "collaboration",
        "list",
        {},
      )
    ).requests;
    expect(request).toMatchObject({
      status: "failed",
      from: { agentId: ada.id, projectId: null, conversationId: door },
      to: { agentId: bob.id, projectId: q.id },
    });
    expect(request?.detail).toContain("the host restarted before Bob answered");
    expect(folded(again, door, "agent_request_result")[0]?.text).toContain(
      "[no answer from Bob",
    );
    // Nobody asked Bob again.
    expect(kept(again)).toEqual([
      { id: expectPresent(request).id, status: "failed" },
    ]);
  }, 20_000);

  it("ends a request whose answering turn could not be started, and tells the one who asked", async () => {
    world = await World.start({ runtimes: registryOf(model.runtime) });
    model.attach(world);
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const door = await doorOf(world, ada.id);
    const q = await configuredProject(world, bob.id);
    const qChat = await chatIn(world, q.id, bob.id, "hello Q");
    // What is done to start the answering turn fails: nothing is left to reject unhandled.
    const engine = world.host.product.engine;
    const speakFor = engine.speakFor.bind(engine);
    let failed = 0;
    engine.speakFor = (async () => {
      failed += 1;
      throw new Error("the project's chat could not be written to");
    }) as typeof engine.speakFor;
    try {
      const asking = await world.send({
        conversationId: door,
        text: `ASK Bob consult ${q.name} : TOKEN N1`,
      });
      await world.settled(door, expectPresent(asking.replies[0]).id, "done");
      await requestIs(world, 0, "failed");
    } finally {
      engine.speakFor = speakFor;
    }
    expect(failed).toBe(1);
    // The request ended at once, with why, and Ada was told in the chat she asked from.
    const [request] = (
      await world.call<CollaborationResults["list"]>(
        "collaboration",
        "list",
        {},
      )
    ).requests;
    expect(request).toMatchObject({
      status: "failed",
      detail: "the project's chat could not be written to",
    });
    await until(() => saidIn(world, door).includes("GOT"), "Ada to be told");
    expect(folded(world, door, "agent_request_result")[0]?.text).toContain(
      "[no answer from Bob to your request",
    );
    expect(kept(world)).toHaveLength(1);
    // Nothing was started in Q, and nothing was written in its chat.
    expect(folded(world, qChat, "agent_request")).toEqual([]);
  });

  it("is taken back before it is answered, and cannot be twice", async () => {
    world = await World.start({ runtimes: registryOf(model.runtime) });
    model.attach(world);
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const door = await doorOf(world, ada.id);
    const q = await configuredProject(world, bob.id);
    const qChat = await chatIn(world, q.id, bob.id, "hello Q");
    const asking = await world.send({
      conversationId: door,
      text: `ASK Bob consult ${q.name} : wait SLOW`,
    });
    await world.settled(door, expectPresent(asking.replies[0]).id, "done");
    const open = await requestIs(world, 0, "working");

    const cancelled = await world.call<CollaborationResults["cancel"]>(
      "collaboration",
      "cancel",
      { requestId: open },
    );
    expect(cancelled.request).toMatchObject({
      status: "cancelled",
      result: null,
    });
    // Bob's turn is stopped, and Ada is told once, in the chat she asked from.
    await until(() => saidIn(world, door).includes("GOT"), "Ada to be told");
    await new Promise((resolve) => {
      setTimeout(resolve, 80);
    });
    expect(saidIn(world, door).filter((text) => text === "GOT")).toHaveLength(
      1,
    );
    expect(folded(world, door, "agent_request_result")[0]?.text).toContain(
      "cancelled from the project's page",
    );
    await refused(
      world.call("collaboration", "cancel", { requestId: open }),
      "request_finished",
    );
    // Bob's independent user chat in Q was not mutated by the cancelled request.
    expect(folded(world, qChat, "agent_request")).toHaveLength(0);
    expect(saidIn(world, qChat)).toEqual(["ok: hello Q"]);
    // Bob is free in Q again: a message of the user's is taken there.
    const after = await world.send({ conversationId: qChat, text: "and now?" });
    await world.settled(qChat, expectPresent(after.replies[0]).id, "done");
  });

  it("delivers at most once and ignores stale cancel after answer", async () => {
    world = await World.start({ runtimes: registryOf(model.runtime) });
    model.attach(world);
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const door = await doorOf(world, ada.id);
    const q = await configuredProject(world, bob.id);

    const store = world.host.store;
    const primary = new Machines(store).primary();
    if (primary === undefined) {
      throw new Error("missing primary machine");
    }
    const projects = new Projects(store);
    const agents = new Agents(store, projects, {
      primary,
      home: world.dataDir,
      installed: () => true,
      refused: () => undefined,
    });
    const deliverSpy = vi.fn();
    const collab = new AgentCollaboration({
      store,
      now: Date.now,
      agents,
      projects,
      engine: {
        closing: false,
        deliver: deliverSpy,
        speakFor: world.host.product.engine.speakFor.bind(
          world.host.product.engine,
        ),
        stopSpoken: world.host.product.engine.stopSpoken.bind(
          world.host.product.engine,
        ),
        note: world.host.product.engine.note.bind(world.host.product.engine),
        busyAnywhere: world.host.product.engine.busyAnywhere.bind(
          world.host.product.engine,
        ),
        busyIn: world.host.product.engine.busyIn.bind(
          world.host.product.engine,
        ),
        conversations: world.host.product.engine.conversations,
      },
      warn: () => {},
      changed: () => {},
    });

    const stale = collab.requests.insert({
      kind: "consult",
      text: "stale cancel race",
      depth: 1,
      from: {
        agentId: ada.id,
        projectId: null,
        conversationId: door,
        replyId: null,
      },
      to: { agentId: bob.id, projectId: q.id },
    });
    collab.requests.placed(stale.id, null);
    expect(collab.requests.answer(stale.id, "done")).toBe(true);

    // Calling cancel(tell=true) with a stale pre-answer snapshot must not overwrite status or deliver.
    const afterCancel = collab.cancel(stale, "too late", true);
    expect(afterCancel.status).toBe("answered");
    expect(afterCancel.broughtAt).toBeNull();
    expect(deliverSpy).not.toHaveBeenCalled();

    // brought() succeeds once and rejects subsequent delivery attempts.
    expect(collab.requests.brought(stale.id)).toBe(true);
    expect(collab.requests.brought(stale.id)).toBe(false);
  });
});
