/*
 * Agents asking other agents (`ADR-0004`, `docs/project-leader.md`): a project's Leader consulting
 * another project's Leader, a Leader handing work to an agent of its project, an agent asking its
 * Leader — through the tools a real session is served, with nobody carrying the words.
 *
 * - the answer comes back to the chat it was asked from, as a turn of the asker's own;
 * - no chat is made for it, and the project asked gets one folded line, when it has a main chat;
 * - who may ask whom is the host's to say, never the model's;
 * - an agent working elsewhere is not queued behind: the request fails at once, and says why;
 * - the agent asked is at work while its turn answers, as in any turn: nothing else is taken for
 *   it in the project, and what is said in the chat it answers as waits behind it;
 * - a chain of answers asking again is cut, and one turn asks so often and no more (a turn
 *   that answers included);
 * - what a restart and a cancel leave is a finished request, and the asker is told; so does a
 *   turn that could not be started at all;
 *
 * The model is a script; what it is told and what its tools answer are read from the host.
 */
import type { ScriptedTurn } from "@botiverse/oar/testing";
import type {
  CollaborationResults,
  ConversationSummary,
  OccupancyView,
  ProjectView,
} from "@eta/client-contracts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
 * - `CHAIN` asks the next of `order`, and passes the request on the same way.
 * - `ASK6 <agent>` asks that agent six times in one reply.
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
  let world: World | undefined;
  const projectOfLeader = (agentId: string): string | undefined =>
    world!.projects().find((one) => one.leaderAgentId === agentId)?.name;
  const ask = (said: ScriptedTurn, asked: Record<string, unknown>) =>
    toolsOf(said).then(async (tools) => {
      const reply = await tools!.call("request_agent", asked);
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
    const tools = (await toolsOf(said))!;
    const input = said.input;
    const last = input.trimEnd().split("\n").at(-1) ?? "";
    if (input.includes("[request from another agent")) {
      restrictedAnswers.push(
        said.options.launchArgs?.includes("--restricted") === true,
      );
      const hop = /chain (\S+)/.exec(input)?.[1];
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
      const six = /ASK6 (\S+)/.exec(input)?.[1];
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
        const token = /TOKEN (\S+)/.exec(input)?.[1] ?? "nothing";
        const answer = await tools.call("answer_request", {
          answer: `ANSWERED ${token}`,
        });
        calls.push({ ...answer, tool: "answer_request" });
        said.say("answered, and going on");
        await new Promise((resolve) => setTimeout(resolve, 600));
        return;
      }
      if (input.includes("SLOW")) {
        said.say("thinking");
        await new Promise<void>((resolve) =>
          said.signal.addEventListener("abort", () => resolve()),
        );
        return;
      }
      const token = /TOKEN (\S+)/.exec(input)?.[1] ?? "nothing";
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
      await new Promise<void>((resolve) =>
        said.signal.addEventListener("abort", () => resolve()),
      );
      return;
    }
    const asking = /ASK (\S+) (consult|delegate)(?: (\S+))? : (.+)$/.exec(last);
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
    if (last.startsWith("CHAIN")) {
      const reply = await chainOn(said, order[1]!);
      said.say(reply.text);
      return;
    }
    if (last.startsWith("ASK6")) {
      for (let index = 0; index < 6; index++)
        await ask(said, {
          agent: last.slice(5),
          kind: "consult",
          text: `again ${index}`,
        });
      said.say("asked six times");
      return;
    }
    said.say(`ok: ${last}`);
  };
  return {
    calls,
    restrictedAnswers,
    order,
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
    .all<{ id: string; status: string }>(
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

/** Wait until no reply is under way or accepted in a chat: the next message starts its own turn. */
async function idle(world: World, conversationId: string): Promise<void> {
  await until(
    () =>
      world
        .timeline(conversationId)
        .every(
          (row) =>
            !["queued", "working", "waiting_for_input", "stopping"].includes(
              row.status,
            ),
        ),
    `nothing under way in ${conversationId}`,
  );
}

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
  return kept(world)[index]!.id;
}

async function ledProject(world: World, leader: string) {
  const { project } = await world.call<{ project: ProjectView }>(
    "projects",
    "create",
    { path: folder(), leaderAgentId: leader },
  );
  return project;
}

/** Say something to a project's main chat, making it, and wait for the reply. */
async function toMain(world: World, projectId: string, text: string) {
  const sent = await world.send({ projectId, main: true, text });
  const chatId = sent.message.conversationId;
  world.client.wire.subscribe(`conversations.${chatId}`);
  await world.settled(chatId, sent.replies.at(-1)!.id, "done");
  return chatId;
}

async function topic(world: World, projectId: string, name: string) {
  return world.legacyTopic(projectId, name);
}

/** A project led by `ada`, one led by `bob`, and the first one's main chat said hello to. */
async function twoProjects(
  world: World,
  ada: string,
  bob: string,
  withQ = false,
) {
  const p = await ledProject(world, ada);
  const q = await ledProject(world, bob);
  const main = await toMain(world, p.id, "hello P");
  const qMain = withQ ? await toMain(world, q.id, "hello Q") : undefined;
  return { p, q, main, qMain: qMain as string };
}

describe("agents asking other agents", () => {
  let world: World;
  const model = brain();
  afterEach(async () => {
    await world?.stop();
    model.calls.length = 0;
    model.restrictedAnswers.length = 0;
  });

  it("carries a question from one project's Leader to another's and the answer back, with no person and no new chat", async () => {
    world = await World.start({ runtimes: registryOf(model.runtime) });
    model.attach(world);
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const { p, q, main, qMain } = await twoProjects(
      world,
      ada.id,
      bob.id,
      true,
    );
    // The list is followed as a project's page follows it.
    world.client.wire.subscribe("collaboration");
    const chats = world.conversations().length;
    const qUnread = summaryOf(world, qMain)?.unread;

    // Ada, in P's main chat, asks Bob, who leads Q.
    const asking = await world.send({
      conversationId: main,
      text: `ASK Bob consult ${q.name} : what is the convention? TOKEN T1`,
    });
    await world.settled(main, asking.replies[0]!.id, "done");
    expect(model.calls[0]).toMatchObject({ refused: false });
    expect(model.calls[0]?.text).toContain(
      `Asked Bob (Leader of "${q.name}", another project's)`,
    );
    // Nothing waited on the answer: Ada's reply ended at once, before Bob answered.
    expect(saidIn(world, main).at(-1)).toContain("Nothing waits on it");

    // The answer comes back to the chat it was asked from, as a turn of Ada's own, told who
    // answered and what they said.
    await until(
      () => saidIn(world, main).includes("GOT"),
      "Ada to be given the answer",
    );
    expect(folded(world, main, "agent_request_result")).toHaveLength(1);
    expect(folded(world, main, "agent_request_result")[0]?.text).toContain(
      "ANSWERED T1",
    );
    expect(folded(world, main, "agent_request")).toHaveLength(0);
    // Q got one folded line where its main chat is, and Bob's answering turn wrote no row there.
    expect(folded(world, qMain, "agent_request")).toHaveLength(1);
    expect(folded(world, qMain, "agent_request")[0]?.text).toContain(
      `Ada of "${p.name}"`,
    );
    expect(saidIn(world, qMain)).toEqual(["ok: hello Q"]);
    expect(summaryOf(world, qMain)?.unread).toBe(qUnread);
    // No chat was made for any of it.
    expect(world.conversations()).toHaveLength(chats);

    const { requests } = await world.call<CollaborationResults["list"]>(
      "collaboration",
      "list",
      { projectId: p.id },
    );
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      kind: "consult",
      status: "answered",
      text: "what is the convention? TOKEN T1",
      result: "ANSWERED T1",
      from: { agentId: ada.id, projectId: p.id, conversationId: main },
      to: { agentId: bob.id, projectId: q.id, conversationId: qMain },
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
        ).length === 1,
      "the list to be pushed",
    );
    expect(
      (
        section<{ id: string; status: string }[]>(
          world.client,
          "collaboration",
          "list",
        ) ?? []
      ).map(({ id, status }) => ({ id, status })),
    ).toEqual([{ id: requests[0]!.id, status: "answered" }]);
    expect(
      world.client.state().targets.collaboration?.version ?? 0,
    ).toBeGreaterThan(0);
  });

  it("lets a Leader hand work to an agent of the project and an agent ask the Leader, and not one worker ask another", async () => {
    world = await World.start({
      runtimes: registryOf(model.runtime),
      taskRuns: false,
    });
    model.attach(world);
    const ada = await world.agent("Ada");
    const cal = await world.agent("Cal");
    const dee = await world.agent("Dee");
    const p = await ledProject(world, ada.id);
    const main = await toMain(world, p.id, "hello");

    const calTopic = await world.conversation(p.id, [cal.id]);
    // The Leader puts work to Cal, who takes it on.
    const handing = await world.send({
      conversationId: main,
      text: "ASK Cal delegate : add the tests TOKEN D1",
    });
    await world.settled(main, handing.replies[0]!.id, "done");
    expect(model.calls.at(-1)).toMatchObject({ refused: false });
    await until(
      () => saidIn(world, main).includes("GOT"),
      "Ada to be given Cal's answer",
    );
    expect(folded(world, main, "agent_request_result")[0]?.text).toContain(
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
      to: { agentId: cal.id, projectId: p.id },
    });

    // Only the worker's direct chat receives the incoming request.
    expect(folded(world, calTopic.id, "agent_request")).toHaveLength(1);
    expect(folded(world, main, "agent_request")).toHaveLength(0);
    expect(world.members(main).map((member) => member.agentId)).toEqual([
      ada.id,
    ]);

    // Cal asks the Leader. The answer reaches Cal's own direct chat.
    const asking = await world.send({
      conversationId: calTopic.id,
      text: "ASK Ada consult : which branch? TOKEN W1",
    });
    await world.settled(calTopic.id, asking.replies[0]!.id, "done");
    expect(model.calls.at(-1)).toMatchObject({ refused: false });
    await until(
      () => saidIn(world, calTopic.id).includes("GOT"),
      "Cal to be given the answer",
    );
    expect(
      folded(world, calTopic.id, "agent_request_result")[0]?.text,
    ).toContain("ANSWERED W1");
    // It was Cal's turn that was given the answer, not the Leader's.
    expect(
      world.timeline(calTopic.id).find((row) => row.text === "GOT")?.agentId,
    ).toBe(cal.id);

    // One worker does not ask another: that is what the Leader is for.
    const between = await world.send({
      conversationId: calTopic.id,
      text: "ASK Dee consult : help me? TOKEN X1",
    });
    await world.settled(calTopic.id, between.replies.at(-1)!.id, "done");
    expect(model.calls.at(-1)).toMatchObject({ refused: true });
    expect(model.calls.at(-1)?.text).toContain(
      "one worker does not ask another",
    );
    // Nothing was kept of it.
    expect(kept(world)).toHaveLength(2);
  });

  it("asks the Leader of a project that has no chat yet, and makes none for it", async () => {
    world = await World.start({ runtimes: registryOf(model.runtime) });
    model.attach(world);
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const { q, main } = await twoProjects(world, ada.id, bob.id);

    const asking = await world.send({
      conversationId: main,
      text: `ASK Bob consult ${q.name} : anything there? TOKEN N1`,
    });
    await world.settled(main, asking.replies[0]!.id, "done");
    expect(model.calls[0]).toMatchObject({ refused: false });
    await until(
      () => saidIn(world, main).includes("GOT"),
      "Ada to be given the answer",
    );
    expect(folded(world, main, "agent_request_result")[0]?.text).toContain(
      "ANSWERED N1",
    );
    // Q has the Leader's context now, and still no chat.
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

  it("does not queue a request behind an agent working elsewhere: it fails at once and says why", async () => {
    world = await World.start({ runtimes: registryOf(model.runtime) });
    model.attach(world);
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const { q, main, qMain } = await twoProjects(world, ada.id, bob.id, true);

    // Bob is held in Q's main chat by a message of the user's.
    const holding = await world.send({ conversationId: qMain, text: "HOLD" });
    await world.settled(qMain, holding.replies[0]!.id, "working");
    const said = saidIn(world, main).length;
    const busy = await world.send({
      conversationId: main,
      text: `ASK Bob consult ${q.name} : busy? TOKEN B1`,
    });
    await world.settled(main, busy.replies[0]!.id, "done");
    expect(model.calls.at(-1)).toMatchObject({ refused: true });
    expect(model.calls.at(-1)?.text).toContain("is working in");
    expect(model.calls.at(-1)?.text).toContain("Nothing was queued");
    expect(
      (
        await world.call<CollaborationResults["list"]>(
          "collaboration",
          "list",
          {},
        )
      ).requests[0],
    ).toMatchObject({
      status: "failed",
      to: { agentId: bob.id, projectId: q.id },
    });
    // The asker is not woken for a refusal, and nobody else was told.
    await world.call("conversations", "stop", { conversationId: qMain });
    await world.settled(qMain, holding.replies[0]!.id, "stopped");
    await new Promise((resolve) => setTimeout(resolve, 80));
    // …beyond the reply that asked.
    expect(saidIn(world, main)).toHaveLength(said + 1);
    expect(folded(world, main, "agent_request_result")).toHaveLength(0);
    expect(folded(world, qMain, "agent_request")).toHaveLength(0);

    // Free again, Bob is asked and answers.
    const again = await world.send({
      conversationId: main,
      text: `ASK Bob consult ${q.name} : and now? TOKEN B2`,
    });
    await world.settled(main, again.replies[0]!.id, "done");
    expect(model.calls.at(-1)).toMatchObject({ refused: false });
    await until(
      () => folded(world, main, "agent_request_result").length === 1,
      "the answer",
    );
    expect(folded(world, main, "agent_request_result")[0]?.text).toContain(
      "ANSWERED B2",
    );
  });

  it("holds the agent asked while its turn answers: nothing else is taken for it in the project, and what is said in the chat it answers as waits", async () => {
    world = await World.start({ runtimes: registryOf(model.runtime) });
    model.attach(world);
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const { q, main, qMain } = await twoProjects(world, ada.id, bob.id, true);
    const qSide = await topic(world, q.id, "By the way");

    const asking = await world.send({
      conversationId: main,
      text: `ASK Bob consult ${q.name} : take your time SLOW`,
    });
    await world.settled(main, asking.replies[0]!.id, "done");
    await requestIs(world, 0, "working");
    // Bob's turn answers as Q's main chat and writes no reply row; it holds him there all the
    // same, and the list says so.
    await until(
      () => occupied(world).some((one) => one.agentId === bob.id),
      "Bob to be shown at work",
    );
    expect(occupied(world).find((one) => one.agentId === bob.id)).toMatchObject(
      { projectId: q.id, conversationId: qMain, status: "working" },
    );

    // The other chat of the project says where its Leader is, and is not written to.
    expect(summaryOf(world, qSide.id)?.busy).toMatchObject({
      conversationId: qMain,
    });
    const refusing = world.send({ conversationId: qSide.id, text: "a word?" });
    await refused(refusing, "agent_busy");
    await expect(refusing).rejects.toMatchObject({
      message: expect.stringContaining(
        "Bob is answering a request from another agent",
      ),
      problem: {
        params: { agentId: bob.id, conversationId: qMain, busy: bob.id },
      },
    });
    expect(world.timeline(qSide.id)).toEqual([]);

    // Nor is another agent's request queued behind it.
    const again = await world.send({
      conversationId: main,
      text: `ASK Bob consult ${q.name} : still there? TOKEN B8`,
    });
    await world.settled(main, again.replies[0]!.id, "done");
    expect(model.calls.at(-1)).toMatchObject({ refused: true });
    expect(model.calls.at(-1)?.text).toContain("is answering another request");
    expect(kept(world)[1]).toMatchObject({ status: "failed" });

    // The chat the turn answers as takes its words: they wait behind it.
    const waiting = await world.send({
      conversationId: qMain,
      text: "and when you are free?",
    });
    expect(waiting.replies[0]).toMatchObject({
      agentId: bob.id,
      status: "queued",
    });

    // The turn ends: what waited runs then, and not before.
    await world.call("collaboration", "cancel", {
      requestId: kept(world)[0]!.id,
    });
    await world.settled(qMain, waiting.replies[0]!.id, "done");
    expect(saidIn(world, qMain)).toEqual([
      "ok: hello Q",
      "ok: and when you are free?",
    ]);
    await until(
      () => !occupied(world).some((one) => one.agentId === bob.id),
      "Bob to be shown free",
    );
    expect(summaryOf(world, qSide.id)?.busy).toBeNull();
  }, 20000);

  it("holds the agent asked where the project has no chat to answer as, so that none is made for it meanwhile", async () => {
    world = await World.start({ runtimes: registryOf(model.runtime) });
    model.attach(world);
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const { q, main } = await twoProjects(world, ada.id, bob.id);
    const asking = await world.send({
      conversationId: main,
      text: `ASK Bob consult ${q.name} : take your time SLOW`,
    });
    await world.settled(main, asking.replies[0]!.id, "done");
    await requestIs(world, 0, "working");

    // A message that would make Q's main chat is refused before any chat is made for it.
    const refusing = world.send({
      projectId: q.id,
      main: true,
      text: "hello Q",
    });
    await refused(refusing, "agent_busy");
    expect(
      world.conversations().filter((one) => one.projectId === q.id),
    ).toHaveLength(0);

    // The turn ended, the same message makes the chat and is taken.
    await world.call("collaboration", "cancel", {
      requestId: kept(world)[0]!.id,
    });
    await until(() => saidIn(world, main).includes("GOT"), "Ada to be told");
    const taken = await world.send({
      projectId: q.id,
      main: true,
      text: "hello Q",
    });
    const made = taken.message.conversationId;
    world.client.wire.subscribe(`conversations.${made}`);
    await world.settled(made, taken.replies[0]!.id, "done");
    expect(saidIn(world, made)).toEqual(["ok: hello Q"]);
  }, 20000);

  it("keeps the agent asked held until its turn has ended, though it has answered, and the answer comes when it ends", async () => {
    world = await World.start({ runtimes: registryOf(model.runtime) });
    model.attach(world);
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const { q, main, qMain } = await twoProjects(world, ada.id, bob.id, true);
    const qSide = await topic(world, q.id, "By the way");
    const asking = await world.send({
      conversationId: main,
      text: `ASK Bob consult ${q.name} : answer, then go on ANSWER THEN WAIT TOKEN T1`,
    });
    await world.settled(main, asking.replies[0]!.id, "done");
    const answered = await requestIs(world, 0, "answered");
    // Answered, but not told: that is when the turn ends.
    expect(folded(world, main, "agent_request_result")).toHaveLength(0);
    expect(occupied(world).map((one) => one.agentId)).toEqual([bob.id]);
    const again = await world.send({
      conversationId: main,
      text: `ASK Bob consult ${q.name} : once more? TOKEN T2`,
    });
    await world.settled(main, again.replies[0]!.id, "done");
    expect(model.calls.at(-1)).toMatchObject({ refused: true });
    expect(model.calls.at(-1)?.text).toContain("is answering another request");
    await refused(
      world.send({ conversationId: qSide.id, text: "are you there?" }),
      "agent_busy",
    );
    expect(world.timeline(qSide.id)).toEqual([]);
    expect(kept(world).map((one) => one.status)).toEqual([
      "answered",
      "failed",
    ]);
    expect(answered).toBe(kept(world)[0]!.id);

    // The turn ends by itself: the answer reaches the one who asked, and Bob is free.
    await until(
      () => folded(world, main, "agent_request_result").length === 1,
      "the answer",
    );
    expect(folded(world, main, "agent_request_result")[0]?.text).toContain(
      "ANSWERED T1",
    );
    await until(() => occupied(world).length === 0, "Bob to be shown free");
    const after = await world.send({ conversationId: qMain, text: "and now?" });
    await world.settled(qMain, after.replies[0]!.id, "done");
  }, 20000);

  it("brings the answer to the one who asked when the host stopped after it was given and before it was brought", async () => {
    world = await World.start({ runtimes: registryOf(model.runtime) });
    model.attach(world);
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const { q, main, qMain } = await twoProjects(world, ada.id, bob.id, true);
    const asking = await world.send({
      conversationId: main,
      text: `ASK Bob consult ${q.name} : answer, then go on ANSWER THEN WAIT TOKEN H1`,
    });
    await world.settled(main, asking.replies[0]!.id, "done");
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
    again.client.wire.subscribe(`conversations.${main}`);
    // It is brought when the host starts: once, in the chat Ada asked from.
    await until(() => saidIn(again, main).includes("GOT"), "Ada to be told");
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(saidIn(again, main).filter((text) => text === "GOT")).toHaveLength(
      1,
    );
    expect(folded(again, main, "agent_request_result")).toHaveLength(1);
    expect(folded(again, main, "agent_request_result")[0]?.text).toContain(
      "ANSWERED H1",
    );
    expect(kept(again)).toEqual([
      { id: kept(again)[0]!.id, status: "answered" },
    ]);
  }, 20000);

  it.each(["consult", "delegate"])(
    "returns a global %s directly from the selected project's Worker",
    async (kind) => {
      world = await World.start({ runtimes: registryOf(model.runtime) });
      model.attach(world);
      const door = await world.freeChat("Grace");
      await world.call("conversations", "setGlobalLeader", {
        conversationId: door.conversation.id,
      });
      const bob = await world.agent("Bob");
      const cal = await world.agent("Cal");
      const q = await ledProject(world, bob.id);
      await world.call("projects", "setLeader", {
        projectId: q.id,
        agentId: bob.id,
      });
      const main = await toMain(world, q.id, "hello");
      const id = door.conversation.id;
      const sent = await world.send({
        conversationId: id,
        text: `ASK Cal ${kind} ${q.id} : direct TOKEN WX`,
      });
      await world.settled(id, sent.replies[0]!.id, "done");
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
        from: { conversationId: id, agentId: door.agent.id, projectId: null },
        to: { projectId: q.id, agentId: cal.id },
      });
      expect(model.restrictedAnswers).toEqual([false]);
      const replies = folded(world, id, "agent_request_result");
      expect(replies).toHaveLength(1);
      expect(replies[0]?.data.requestId).toBe(requests[0]?.id);
      expect(saidIn(world, main)).toEqual(["ok: hello"]);
    },
  );

  it("lets a project Leader ask another project's Leader but not its Worker", async () => {
    world = await World.start({ runtimes: registryOf(model.runtime) });
    model.attach(world);
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const cal = await world.agent("Cal");
    const { p, q, main } = await twoProjects(world, ada.id, bob.id);
    const { conversation: workers } = await world.call<{
      conversation: ConversationSummary;
    }>("conversations", "openProjectChat", {
      projectId: p.id,
      agentId: cal.id,
    });
    world.client.wire.subscribe(`conversations.${workers.id}`);

    // A worker of P does not ask Q's Leader.
    const worker = await world.send({
      conversationId: workers.id,
      text: `ASK Bob consult ${q.name} : over there?`,
    });
    await world.settled(workers.id, worker.replies[0]!.id, "done");
    expect(model.calls.at(-1)).toMatchObject({ refused: true });
    expect(model.calls.at(-1)?.text).toContain(
      "only a project's Leader asks another project's Leader",
    );

    // Across projects, only the Leader of that project is asked.
    const notLeader = await world.send({
      conversationId: main,
      text: `ASK Cal consult ${q.name} : you there?`,
    });
    await world.settled(main, notLeader.replies[0]!.id, "done");
    expect(model.calls.at(-1)).toMatchObject({ refused: true });
    expect(model.calls.at(-1)?.text).toContain("is not the Leader of");

    // There is nobody by a name nobody has.
    const nobody = await world.send({
      conversationId: main,
      text: `ASK Nobody consult ${q.name} : hello?`,
    });
    await world.settled(main, nobody.replies[0]!.id, "done");
    expect(model.calls.at(-1)).toMatchObject({ refused: true });
    expect(model.calls.at(-1)?.text).toContain("no agent is named Nobody");

    // An agent in a free chat that is nobody's door asks no one.
    const free = await world.freeChat("Grace");
    const doorless = await world.send({
      conversationId: free.conversation.id,
      text: `ASK Bob consult ${q.name} : from a free chat?`,
    });
    await world.settled(free.conversation.id, doorless.replies[0]!.id, "done");
    expect(model.calls.at(-1)).toMatchObject({ refused: true });
    expect(model.calls.at(-1)?.text).toContain("this is not a project's chat");
    expect(kept(world)).toHaveLength(0);

    // The global Leader asks from the chat that is its door.
    await world.call("conversations", "setGlobalLeader", {
      conversationId: free.conversation.id,
    });
    const global = await world.send({
      conversationId: free.conversation.id,
      text: `ASK Bob consult ${q.name} : from the door? TOKEN G1`,
    });
    await world.settled(free.conversation.id, global.replies[0]!.id, "done");
    expect(model.calls.at(-1)).toMatchObject({ refused: false });
    await until(
      () => saidIn(world, free.conversation.id).includes("GOT"),
      "the global Leader to be given the answer",
    );

    // Q's Leader changed meanwhile: what comes next is the new Leader's, and the old one is no
    // longer asked for Q.
    await world.call("projects", "setLeader", {
      projectId: q.id,
      agentId: cal.id,
    });
    const next = await world.send({
      conversationId: main,
      text: `ASK Cal consult ${q.name} : who leads now? TOKEN L2`,
    });
    await world.settled(main, next.replies[0]!.id, "done");
    // (Cal's answering turn has its own tool call after this one.)
    expect(
      model.calls.filter((one) => one.text.includes("Asked")).at(-1)?.text,
    ).toContain(`Asked Cal (Leader of "${q.name}"`);
    // Cal's answer is given to Ada as a turn of hers here first; it is over before what follows.
    await until(
      () => folded(world, main, "agent_request_result").length === 1,
      "Cal's answer to be given",
    );
    await idle(world, main);
    const toBob = await world.send({
      conversationId: main,
      text: `ASK Bob consult ${q.name} : still you?`,
    });
    await world.settled(main, toBob.replies.at(-1)!.id, "done");
    expect(model.calls.at(-1)).toMatchObject({ refused: true });
  }, 20000);

  it("lets no turn that speaks as no chat ask: an answer to it would have nowhere to go", async () => {
    world = await World.start({ runtimes: registryOf(model.runtime) });
    model.attach(world);
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const cal = await world.agent("Cal");
    // Q has no main chat: its Leader's turn that answers Ada speaks as no chat and writes nowhere,
    // so nothing asked from it could be brought back to it.
    const { p, q, main } = await twoProjects(world, ada.id, bob.id);

    const asked = await world.send({
      conversationId: main,
      text: `ASK Bob consult ${q.name} : ASK6 Cal TOKEN N1`,
    });
    await world.settled(main, asked.replies[0]!.id, "done");
    const first = await requestIs(world, 0, "answered");
    expect(model.restrictedAnswers).toEqual([true]);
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
      () => saidIn(world, main).includes("GOT"),
      "Ada to be given the answer",
    );
    expect(saidIn(world, main).at(-1)).toBe("GOT");
    expect(
      world.host.product.engine.conversations.mainOf(q.id),
    ).toBeUndefined();
  });

  it("counts what a turn that answers asks against that turn, as any other: five times, and no more", async () => {
    world = await World.start({ runtimes: registryOf(model.runtime) });
    model.attach(world);
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const cal = await world.agent("Cal");
    // Q has its main chat, so Bob's turn that answers Ada speaks as a chat, and may ask Cal.
    const { main, q, qMain } = await twoProjects(world, ada.id, bob.id, true);
    const r = await ledProject(world, cal.id);
    await toMain(world, r.id, "hello R");

    const asked = await world.send({
      conversationId: main,
      text: `ASK Bob consult ${q.name} : ASK6 Cal TOKEN N1`,
    });
    await world.settled(main, asked.replies[0]!.id, "done");
    // Bob's turn, answering, asked Cal six times. It writes no reply of its own, and is counted
    // anyway: five are kept, whatever came of each, and the sixth is refused before anything is
    // kept.
    const callsOfTheTurn = () =>
      model.calls.filter(
        (one) => one.tool === "request_agent" && one.text.includes("again"),
      );
    await until(() => callsOfTheTurn().length === 6, "six calls of Bob's turn");
    const tries = callsOfTheTurn();
    expect(tries).toHaveLength(6);
    expect(
      tries.slice(0, 5).some((one) => one.text.includes("already asked")),
    ).toBe(false);
    expect(tries[5]).toMatchObject({ refused: true });
    expect(tries[5]?.text).toContain("already asked other agents 5 times");
    // Ada's request of Bob, and five of Bob's answering turn.
    expect(kept(world)).toHaveLength(6);
    const byTheTurn = world.host.store.all<{ from_reply_id: string }>(
      "SELECT from_reply_id FROM agent_request WHERE from_agent_id = ? ORDER BY created_at, id",
      bob.id,
    );
    // Counted by the request Bob's turn answers, not by a reply: it writes none.
    expect(byTheTurn).toHaveLength(5);
    expect(new Set(byTheTurn.map((one) => one.from_reply_id)).size).toBe(1);
    expect(byTheTurn[0]?.from_reply_id).toBe(kept(world)[0]?.id);
    // Ada has Bob's answer, in the chat she asked from.
    await until(
      () => saidIn(world, main).includes("GOT"),
      "Ada to be given the answer",
    );
  });

  it("cuts a chain of answers asking again at the third, and one reply asks five times and no more", async () => {
    const chain = brain();
    world = await World.start({ runtimes: registryOf(chain.runtime) });
    chain.attach(world);
    const agents: { id: string; name: string }[] = [];
    for (const name of ["Ada", "Bob", "Cal", "Dee", "Eve"])
      agents.push(await world.agent(name));
    chain.order.push(...agents.map((one) => one.id));
    // Every project has its main chat said hello to: an answering turn that has a chat to speak
    // in may ask on (one that speaks as no chat may not).
    const projects = [];
    for (const agent of agents) {
      const project = await ledProject(world, agent.id);
      projects.push(project);
      await toMain(world, project.id, "hello");
    }
    const main = (
      await world.call<{ conversation: { id: string } }>(
        "conversations",
        "create",
        {
          projectId: projects[0]!.id,
          main: true,
        },
      )
    ).conversation.id;
    world.client.wire.subscribe(`conversations.${main}`);

    // Ada asks Bob; Bob's answering turn asks Cal, Cal's asks Dee, and Dee's may not ask Eve: the
    // answer to each wakes the one who asked, whose turn is told the chain so far.
    const first = await world.send({ conversationId: main, text: "CHAIN" });
    await world.settled(main, first.replies[0]!.id, "done");
    await until(
      () =>
        chain.calls.some(
          (one) => one.refused && one.text.includes("chain is cut"),
        ),
      "the fourth link to be refused",
    );
    await until(
      () => saidIn(world, main).includes("GOT"),
      "Ada to be given the answer",
    );
    // The rest of the chain ends after the first link's answer reached Ada: Dee says it was cut.
    await requestIs(world, 2, "answered");
    expect(
      chain.calls.filter((one) => !one.refused && one.text.includes("Asked")),
    ).toHaveLength(3);
    expect(kept(world).map((one) => one.status)).toEqual([
      "answered",
      "answered",
      "answered",
    ]);

    // One reply asks at most five times, whatever comes of each (answered, or failed at once
    // because Bob was still on an earlier one): the sixth is refused before anything is kept.
    const before = kept(world).length;
    const start = chain.calls.length;
    const six = await world.send({
      conversationId: main,
      text: `ASK6 ${agents[1]!.name}`,
    });
    await world.settled(main, six.replies[0]!.id, "done");
    // (Bob's own turn answering the first is in `calls` too: only what request_agent said counts.)
    const asked = chain.calls
      .slice(start)
      .filter((one) => one.tool === "request_agent");
    expect(asked).toHaveLength(6);
    expect(asked.at(-1)).toMatchObject({ refused: true });
    expect(asked.at(-1)?.text).toContain("already asked other agents 5 times");
    expect(kept(world)).toHaveLength(before + 5);
  }, 30000);

  it("ends a request the host stopped under, tells the one who asked, and does not begin it again", async () => {
    world = await World.start({ runtimes: registryOf(model.runtime) });
    model.attach(world);
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const { p, q, main } = await twoProjects(world, ada.id, bob.id);
    const asking = await world.send({
      conversationId: main,
      text: `ASK Bob consult ${q.name} : take your time SLOW`,
    });
    await world.settled(main, asking.replies[0]!.id, "done");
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
    again.client.wire.subscribe(`conversations.${main}`);
    // It is ended, not begun again, and Ada is told in the chat she asked from.
    await until(() => saidIn(again, main).includes("GOT"), "Ada to be told");
    const [request] = (
      await again.call<CollaborationResults["list"]>(
        "collaboration",
        "list",
        {},
      )
    ).requests;
    expect(request).toMatchObject({
      status: "failed",
      from: { agentId: ada.id, projectId: p.id, conversationId: main },
      to: { agentId: bob.id, projectId: q.id },
    });
    expect(request?.detail).toContain("the host restarted before Bob answered");
    expect(folded(again, main, "agent_request_result")[0]?.text).toContain(
      "[no answer from Bob",
    );
    // Nobody asked Bob again.
    expect(kept(again)).toEqual([{ id: request!.id, status: "failed" }]);
  }, 20000);

  it("ends a request whose answering turn could not be started, and tells the one who asked", async () => {
    world = await World.start({ runtimes: registryOf(model.runtime) });
    model.attach(world);
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const { q, main, qMain } = await twoProjects(world, ada.id, bob.id, true);
    // What is done before the answering turn begins fails: the line that says a request arrived
    // cannot be written. Nothing of it is left to reject with nobody to catch it.
    const engine = world.host.product.engine;
    const note = engine.note.bind(engine);
    let failed = 0;
    engine.note = ((
      conversationId: string,
      text: string,
      data: Record<string, unknown>,
    ) => {
      if (data.event === "agent_request" && failed === 0) {
        failed += 1;
        throw new Error("the project's chat could not be written to");
      }
      return note(conversationId, text, data);
    }) as typeof engine.note;
    try {
      const asking = await world.send({
        conversationId: main,
        text: `ASK Bob consult ${q.name} : TOKEN N1`,
      });
      await world.settled(main, asking.replies[0]!.id, "done");
      await requestIs(world, 0, "failed");
    } finally {
      engine.note = note;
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
    await until(() => saidIn(world, main).includes("GOT"), "Ada to be told");
    expect(folded(world, main, "agent_request_result")[0]?.text).toContain(
      "[no answer from Bob to your request",
    );
    expect(kept(world)).toHaveLength(1);
    // Nothing was started in Q, and nothing was written in its chat.
    expect(qMain).not.toBe("");
    expect(folded(world, qMain, "agent_request")).toEqual([]);
  });

  it("is taken back before it is answered, and cannot be twice", async () => {
    world = await World.start({ runtimes: registryOf(model.runtime) });
    model.attach(world);
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const { q, main, qMain } = await twoProjects(world, ada.id, bob.id, true);
    const asking = await world.send({
      conversationId: main,
      text: `ASK Bob consult ${q.name} : wait SLOW`,
    });
    await world.settled(main, asking.replies[0]!.id, "done");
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
    await until(() => saidIn(world, main).includes("GOT"), "Ada to be told");
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(saidIn(world, main).filter((text) => text === "GOT")).toHaveLength(
      1,
    );
    expect(folded(world, main, "agent_request_result")[0]?.text).toContain(
      "cancelled from the project's page",
    );
    await refused(
      world.call("collaboration", "cancel", { requestId: open }),
      "request_finished",
    );
    // Q's main chat has the line saying it arrived, and the one saying it was taken back.
    expect(folded(world, qMain, "agent_request")).toHaveLength(2);
    expect(folded(world, qMain, "agent_request").at(-1)?.text).toContain(
      "taken back",
    );
    expect(saidIn(world, qMain)).toEqual(["ok: hello Q"]);
    // Bob is free in Q again: a message of the user's is taken there.
    const after = await world.send({ conversationId: qMain, text: "and now?" });
    await world.settled(qMain, after.replies[0]!.id, "done");
  });
});
