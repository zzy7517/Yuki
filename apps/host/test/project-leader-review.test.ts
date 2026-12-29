/*
 * What an independent review of the Leader version found (`ADR-0004`, `docs/project-leader.md`),
 * carried to the version after it: each is a case the other suites did not reach, and the
 * behaviour the design promises in it.
 *
 * - An agent answers a request in its context in the project, where the project has a chat of
 *   its own too; the chat it answers as is not told again afterwards, and a title its runtime
 *   gives while it answers is not that chat's name to take.
 * - A turn speaks for its own chat and its own request, never for the last turn's: where the
 *   project has no chat of the agent's, and after the runtime lost a session and the instance
 *   was replaced.
 * - A request is answered with a task of the project answered for, and the one who asked is not
 *   held to a chain of answers that ended.
 * - A topic forked from a reply: the agent is one in the project there too (a rewind is refused
 *   while it works in another chat), and its words are not carried into the context the project
 *   shares.
 * - Of two instances a migration leaves in one directory, a chat goes on in the one that knows it.
 * - What the entry points refuse, when the global Leader's door ends, and that an agent answering
 *   a request is not changed or deleted under it.
 * - What goes wrong after a reply was accepted and before its turn could begin ends that reply:
 *   one left waiting would hold the agent in every chat of the project.
 * - A rejected steer starts a fresh reply in its own chat after a natural end, even while
 *   another chat is active. Stopping the original reply withdraws the steer instead.
 *
 * The model is a script; what it is told and what its tools answer are read from the host.
 */
import {
  sqlText,
  sqlNumber,
  rowOf,
  sqlNullableText,
} from "@yuki/host-core/store";
import { expectPresent } from "../../../test/expect-present";
import { SessionNotFoundError } from "@yuki/remote-protocol/runtime-errors";
import type { ScriptedTurn } from "./fixtures/oar-free-testing";

import type { ProjectResults } from "@yuki/client-contracts";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { until } from "./client";
import { toolsOf } from "./tools";
import {
  World,
  refused,
  registryOf,
  runtimeOf,
  type RawEvent,
  type Runtime,
} from "./world";

/* ---------------------------------------------------------------- the model */

interface Said {
  name: string;
  text: string;
  refused: boolean;
}

/**
 * A model that does what its last line says, and remembers what it was told and what its tools
 * answered (`heard`).
 *
 * - `ASK <agent> <consult|delegate> [<project>] : <text>` asks another agent.
 * - `list …` and `draft …` ask `list_tasks` and make a `draft_task`.
 * - `HOLD` waits for release or stop. `EXIT` ends by the process going away, as a crash does.
 * - anything else is answered with `ok: <that line>`.
 *
 * A turn woken for a request of another agent answers `ANSWERED <token>` for the request's
 * `TOKEN <word>`, naming `TASK <word>` as the task made for it when there is one. The request's
 * words say more: `SLOW` holds the turn until it is stopped, `TOOLS` asks its tools first, and
 * `TITLE` reports a session title first (`hooks.title`). A turn woken by an answer says `GOT`,
 * and asks once more (`hooks.chain`) when the answer's words say `CHAINON`.
 */
function brain() {
  const heard = {
    prompts: [] as string[],
    tools: [] as Said[],
    turns: [] as string[],
  };
  const hooks: {
    title?: (() => void) | undefined;
    exit?: (() => void) | undefined;
    finishHold?: () => void;
  } = {};
  const chain: { agent?: string; project?: string } = {};
  const hold = (said: ScriptedTurn) =>
    new Promise<void>((resolve) => {
      hooks.finishHold = resolve;
      said.signal.addEventListener("abort", () => {
        resolve();
      });
    });
  const call = async (
    said: ScriptedTurn,
    name: string,
    input: Record<string, unknown>,
  ) => {
    const tools = expectPresent(await toolsOf(said));
    const reply = await tools.call(name, input);
    heard.tools.push({ name, ...reply });
    return reply;
  };
  const ask = (said: ScriptedTurn, asked: Record<string, unknown>) =>
    call(said, "request_agent", asked);
  const turn = async (said: ScriptedTurn) => {
    const input = said.input;
    const last = input.trimEnd().split("\n").at(-1) ?? "";
    heard.prompts.push(input);
    heard.turns.push(last);
    if (input.includes("[answer from") || input.includes("[no answer from")) {
      if (input.includes("CHAINON") && chain.agent !== undefined) {
        await ask(said, {
          agent: chain.agent,
          kind: "consult",
          project: chain.project,
          text: "the second link TOKEN C2",
        });
      }
      said.say("GOT");
      return;
    }
    if (input.includes("[request from another agent")) {
      if (input.includes("TITLE")) {
        hooks.title?.();
      }
      if (input.includes("TOOLS")) {
        await call(said, "list_tasks", {});
        await call(said, "list_tasks", { scope: "conversation" });
        await call(said, "draft_task", {
          title: "made while answering",
          goal: "the goal",
          acceptance: "it is done",
        });
      }
      if (input.includes("SLOW")) {
        said.say("thinking");
        await hold(said);
        return;
      }
      const token = /TOKEN (\S+)/u.exec(input)?.[1] ?? "nothing";
      const task = /TASK (\S+)/u.exec(input)?.[1];
      const answer = await call(said, "answer_request", {
        answer: `ANSWERED ${token}`,
        ...(task === undefined ? {} : { task }),
      });
      said.say(answer.refused ? answer.text : "answered");
      return;
    }
    if (last === "HOLD") {
      said.say("Working on it");
      await hold(said);
      return;
    }
    const asking = /^ASK (\S+) (consult|delegate)(?: (\S+))? : (.+)$/u.exec(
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
    if (last.startsWith("list")) {
      await call(said, "list_tasks", {});
    }
    if (last.startsWith("draft")) {
      await call(said, "draft_task", {
        title: last,
        goal: "the goal",
        acceptance: "it is done",
      });
    }
    if (last === "EXIT") {
      hooks.exit = () => {
        said.exit(1);
      };
    }
    if (last.includes("TITLE")) {
      hooks.title?.();
    }
    said.say(`ok: ${last}`);
  };
  return { heard, hooks, chain, runtime: runtimeOf("claude", turn) };
}

/**
 * A runtime whose sessions take a title the test reports while they are open, as a real one
 * reports one on its own: one Claude frame, given to the session opened last.
 */
function titled(inner: Runtime) {
  const reports = new Map<string, (title: string) => void>();
  let active: string | undefined;
  const runtime: Runtime = {
    ...inner,
    session: async (installation, options, context) => {
      const session = await inner.session(installation, options, context);
      let receive: ((record: RawEvent) => void) | undefined = undefined;
      const frame = (title: string): RawEvent =>
        ({
          kind: "frame",
          sessionId: session.id,
          agentPath: [],
          seq: 1,
          receivedAt: 1,
          body: {
            type: "system",
            native: {
              type: "system",
              subtype: "session_title_changed",
              session_id: session.id,
              title,
            },
            events: [],
          },
        }) as RawEvent;
      reports.set(session.id, (title) => receive?.(frame(title)));
      active = session.id;
      return new Proxy(session, {
        get: (at, name) => {
          if (name === "rawEvents") {
            return (next: (record: RawEvent) => void) => {
              receive = next;
              return () => undefined;
            };
          }
          const value = Reflect.get(at, name, at) as unknown;
          if (
            (name === "prompt" || name === "deliver") &&
            typeof value === "function"
          ) {
            return (...args: unknown[]) => {
              active = session.id;
              return (value as (...a: unknown[]) => unknown).apply(at, args);
            };
          }
          return typeof value === "function"
            ? (value as (...args: unknown[]) => unknown).bind(at)
            : value;
        },
      });
    },
  };
  return {
    runtime,
    title: (text: string) => {
      if (active !== undefined) {
        reports.get(active)?.(text);
      }
    },
  };
}

/** A runtime that no longer has a session once told (`lose`), as one that prunes them does. */
function losing(inner: Runtime) {
  let lost = false;
  const runtime: Runtime = {
    ...inner,
    session: async (installation, options, context) => {
      if (options.resume !== undefined && lost) {
        lost = false;
        return Promise.reject(
          new SessionNotFoundError(options.resume, "thread not found", {
            method: "resume",
            native: {},
          }),
        );
      }
      return inner.session(installation, options, context);
    },
  };
  return { runtime, lose: () => (lost = true) };
}

/** A runtime whose sessions can be forked: a fork is a fresh session, as the scripted one is. */
function forkable(inner: Runtime): Runtime {
  return {
    ...inner,
    refusedSessionOptions: {},
    session: async (installation, options, context) => {
      const { fork: _fork, resume: _resume, ...fresh } = options;
      return inner.session(installation, fresh, context);
    },
  };
}

/* ---------------------------------------------------------------- helpers */

const folder = () => mkdtempSync(join(tmpdir(), "yuki-review-"));

const summaryOf = (world: World, id: string) =>
  world.conversations().find((one) => one.id === id);

const requests = (world: World) =>
  world.host.store.readAll(
    rowOf({ id: sqlText, status: sqlText, depth: sqlNumber, text: sqlText }),
    "SELECT id, status, depth, text FROM agent_request ORDER BY created_at, id",
  );

const mark = (world: World, conversationId: string, agentId: string) =>
  world.host.store.readOne(
    rowOf({ session_id: sqlNullableText, last_seq: sqlNumber }),
    "SELECT session_id, last_seq FROM participant WHERE conversation_id = ? AND agent_id = ?",
    conversationId,
    agentId,
  );

/** What an agent said in a chat, oldest first. */
const saidOf = (world: World, conversationId: string) =>
  world
    .timeline(conversationId)
    .filter((row) => row.author === "agent" && row.status === "done")
    .map((row) => row.text);

/** Say something in a chat the client follows, wait for the reply, and give it. */
async function say(
  world: World,
  conversationId: string,
  text: string,
  mentions?: string[],
) {
  const sent = await world.send({
    conversationId,
    text,
    ...(mentions === undefined ? {} : { mentions }),
  });
  const reply = expectPresent(sent.replies.at(-1));
  await world.settled(conversationId, reply.id, "done");
  return {
    sent,
    reply,
    text: (await world.row(conversationId, reply.id))?.text,
  };
}

/** A project working in a directory. */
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

/** The global Leader's door: the one chat its asks are asked from. */
async function doorOf(world: World, agentId: string) {
  const { globalLeader } = await world.call<{
    globalLeader: { conversationId: string };
  }>("conversations", "ensureGlobalLeader", { agentId });
  world.client.wire.subscribe(`conversations.${globalLeader.conversationId}`);
  return globalLeader.conversationId;
}

/** The named agent's chat in the project, said something to and answered. */
async function chatOf(
  world: World,
  projectId: string,
  agentId: string,
  text: string,
) {
  const chat = await world.workerChat(projectId, agentId);
  const sent = await world.send({ conversationId: chat.id, text });
  await world.settled(chat.id, expectPresent(sent.replies.at(-1)).id, "done");
  return chat.id;
}

async function topic(
  world: World,
  projectId: string,
  name: string,
  directoryIds?: string[],
) {
  return world.legacyTopic(projectId, name, directoryIds);
}

/** One project configured to Ada — its chat with her, the door she asks from — and the agents. */
async function stage(world: World) {
  const ada = await world.agent("Ada");
  const bob = await world.agent("Bob");
  const cal = await world.agent("Cal");
  const p = await configuredProject(world, ada.id);
  const main = await chatOf(world, p.id, ada.id, "hello P");
  const door = await doorOf(world, ada.id);
  return { ada, bob, cal, p, main, door };
}

const WHO = ["-c", "user.name=Tests", "-c", "user.email=tests@example.invalid"];

/** A repository with one commit on `main`. */
function repository(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["-C", dir, ...WHO, "init", "--quiet", "-b", "main"]);
  writeFileSync(join(dir, "README.md"), "# Repo\n");
  execFileSync("git", ["-C", dir, ...WHO, "add", "."]);
  execFileSync("git", ["-C", dir, ...WHO, "commit", "--quiet", "-m", "First"]);
}

const idle = (world: World, id: string) =>
  until(
    () =>
      world
        .timeline(id)
        .every(
          (row) =>
            !["queued", "working", "waiting_for_input", "stopping"].includes(
              row.status,
            ),
        ),
    `idle ${id}`,
  );

/* ---------------------------------------------------------------- tests */

describe("what an agent's turn speaks for", () => {
  let world: World;
  afterEach(async () => {
    await world?.stop();
  });

  it("answers a request in the project's request context without touching any independent user chat", async () => {
    const model = brain();
    world = await World.start({ runtimes: registryOf(model.runtime) });
    const { bob, door } = await stage(world);
    const q = await configuredProject(world, bob.id, folder());
    const qChat = await chatOf(world, q.id, bob.id, "first words of Q");
    const side = await topic(world, q.id, "In Q");
    await say(world, side.id, "hello from the side", [bob.id]);
    const sessions = world.host.product.sessions;
    // What the chat's member row said before anything was asked.
    const before = mark(world, qChat, bob.id);
    const told = model.heard.prompts.length;

    const asking = await world.send({
      conversationId: door,
      text: `ASK Bob consult ${q.name} : what do you know of Q? TOKEN R1`,
    });
    await world.settled(door, expectPresent(asking.replies[0]).id, "done");
    await until(
      () => saidOf(world, door).includes("GOT"),
      "Ada to be given the answer",
    );

    // The turn that answered ran in its own request session without disturbing the user chat's session.
    expect(sessions.instancesOf(q.id, bob.id)).toHaveLength(1);
    expect(mark(world, qChat, bob.id)).toEqual(before);
    expect(
      model.heard.prompts
        .slice(told)
        .filter((one) => one.includes("[request from another agent")).length,
    ).toBe(1);

    // The user chat continues its own session cleanly.
    const since = model.heard.prompts.length;
    await say(world, qChat, "third words of Q");
    const prompt = model.heard.prompts
      .slice(since)
      .find((one) => one.includes("third words of Q"));
    expect(prompt).toBeDefined();
    expect(prompt).not.toContain("Every message of this conversation is below");
    expect(prompt).not.toContain("hello from the side");
    // …and the chat was never touched beyond that: Ada asked from the door, and was answered there.
    expect(saidOf(world, qChat).at(-1)).toBe("ok: third words of Q");
    expect(saidOf(world, door).filter((one) => one === "GOT")).toHaveLength(1);
  }, 20_000);

  it("does not let a title reported while it answers rename the chat it answers as", async () => {
    const model = brain();
    const titles = titled(model.runtime);
    model.hooks.title = () => {
      titles.title("TITLE FROM ANOTHER AGENTS REQUEST");
    };
    world = await World.start({ runtimes: registryOf(titles.runtime) });
    const { bob, door } = await stage(world);
    // The door's session opens now, before Q's chat does: `titled` gives its frame to the
    // session opened last, which the turns below are Bob's.
    await say(world, door, "hello from the door");
    const q = await configuredProject(world, bob.id, folder());
    const qChat = await chatOf(world, q.id, bob.id, "first words of Q");
    const before = summaryOf(world, qChat)?.name;

    const asking = await world.send({
      conversationId: door,
      text: `ASK Bob consult ${q.name} : what is the convention? TITLE TOKEN T1`,
    });
    await world.settled(door, expectPresent(asking.replies[0]).id, "done");
    await until(
      () => saidOf(world, door).includes("GOT"),
      "Ada to be given the answer",
    );
    expect(summaryOf(world, qChat)?.name).toBe(before);

    // In a turn of the chat's own, the same runtime's title is that chat's name.
    await say(world, qChat, "TITLE and now?");
    await until(
      () => summaryOf(world, qChat)?.name !== before,
      "the chat to take its session's title",
    );
    expect(summaryOf(world, qChat)?.name).toBe(
      "TITLE FROM ANOTHER AGENTS REQUEST",
    );
  }, 20_000);

  it("speaks for no chat in a project that has none, whatever chat the agent last worked in", async () => {
    const model = brain();
    world = await World.start({ runtimes: registryOf(model.runtime) });
    const { bob, door } = await stage(world);
    const q = await configuredProject(world, bob.id, folder());
    const first = await topic(world, q.id, "An old topic");
    await say(world, first.id, "warm up", [bob.id]);
    const second = await topic(world, q.id, "Another topic");
    await say(world, second.id, "warm up two", [bob.id]);
    await world.call("tasks", "create", {
      conversationId: second.id,
      tasks: [{ title: "work of the other topic", assignee: bob.id }],
    });

    const asking = await world.send({
      conversationId: door,
      text: `ASK Bob consult ${q.name} : what is open? TOOLS TOKEN S1`,
    });
    await world.settled(door, expectPresent(asking.replies[0]).id, "done");
    await until(
      () => model.heard.tools.some((one) => one.name === "answer_request"),
      "Bob's answering turn to have asked its tools",
    );
    const listed = model.heard.tools.find((one) => one.name === "list_tasks");
    const scoped = model.heard.tools.find(
      (one) => one.name === "list_tasks" && one.refused,
    );
    const drafted = model.heard.tools.find((one) => one.name === "draft_task");
    // The project's tasks are his to see; the chat's are nobody's here, and nothing is made for
    // a chat that does not exist.
    expect(listed?.text).toContain("work of the other topic");
    expect(scoped?.refused).toBe(true);
    expect(scoped?.text).toContain("this turn speaks as no chat");
    expect(drafted?.refused).toBe(true);
    expect(drafted?.text).toContain("this project has no chat yet");
    await until(
      () => saidOf(world, door).includes("GOT"),
      "Ada to be given the answer",
    );
    // Nothing was made for it in a topic that never asked for it.
    expect(
      [...world.timeline(first.id), ...world.timeline(second.id)].filter(
        (row) => row.kind === "task_draft",
      ),
    ).toHaveLength(0);
  }, 20_000);

  it("keeps acting for the chat of each turn after the runtime lost the instance's session", async () => {
    const model = brain();
    const flaky = losing(model.runtime);
    world = await World.start({ runtimes: registryOf(flaky.runtime) });
    await world.agent("Ada");
    const bob = await world.agent("Bob");
    const p = await configuredProject(world, bob.id, folder());
    const a = await topic(world, p.id, "Topic A");
    const b = await topic(world, p.id, "Topic B");
    await say(world, a.id, "hello A", [bob.id]);
    await say(world, b.id, "hello B", [bob.id]);
    await world.call("tasks", "create", {
      conversationId: a.id,
      tasks: [{ title: "work said in topic A", assignee: bob.id }],
    });
    const before = expectPresent(
      expectPresent(mark(world, a.id, bob.id)).session_id,
    );
    world.client.wire.subscribe(`sessions.${before}`);

    // The process goes away between the turns, and the runtime no longer has the session: the
    // next turn replaces topic A's session, while topic B keeps its own independent session.
    await say(world, a.id, "EXIT", [bob.id]);
    model.hooks.exit?.();
    await until(
      () => world.core(before)?.running === false,
      "the session to be idle",
    );
    flaky.lose();
    await say(world, a.id, "after the loss", [bob.id]);
    await until(
      () =>
        world.logs.join("\n").match(/no longer has session/gu)?.length === 1,
      "the session to be replaced",
    );
    const after = expectPresent(
      expectPresent(mark(world, a.id, bob.id)).session_id,
    );
    expect(after).not.toBe(before);

    const listed = model.heard.tools.length;
    await say(world, b.id, "list what is mine", [bob.id]);
    expect(model.heard.tools[listed]?.text ?? "").not.toContain(
      "work said in topic A",
    );
    await say(world, b.id, "draft made in topic B", [bob.id]);
    expect(
      world.timeline(b.id).filter((row) => row.kind === "task_draft"),
    ).toHaveLength(1);
    expect(
      world.timeline(a.id).filter((row) => row.kind === "task_draft"),
    ).toHaveLength(0);
  }, 20_000);

  it("answers a request with a task of the project answered for, and with no other", async () => {
    const model = brain();
    world = await World.start({ runtimes: registryOf(model.runtime) });
    const { ada, bob, p, door } = await stage(world);
    const q = await configuredProject(world, bob.id, folder());
    const qChat = await chatOf(world, q.id, bob.id, "first words of Q");
    // Task #1 is Ada's, of another project.
    await world.call("tasks", "create", {
      projectId: p.id,
      tasks: [{ title: "a task of P", assignee: ada.id }],
    });

    const asking = await world.send({
      conversationId: door,
      text: `ASK Bob delegate ${q.name} : do this one TASK 1 TOKEN K1`,
    });
    await world.settled(door, expectPresent(asking.replies[0]).id, "done");
    await until(
      () => requests(world)[0]?.status === "failed",
      "the request to have ended",
    );
    const answer = model.heard.tools.find(
      (one) => one.name === "answer_request",
    );
    expect(answer?.refused).toBe(true);
    expect(answer?.text).toContain("not a task of the project you answer for");
    // Nothing was made for it, and the one who asked is told that nothing came of it.
    expect(requests(world)[0]?.status).toBe("failed");
    await until(() => saidOf(world, door).includes("GOT"), "Ada to be told");
    expect(
      world.timeline(qChat).filter((row) => row.kind === "task_draft"),
    ).toHaveLength(0);
  }, 20_000);

  it("does not hold the one who asked to a chain of answers that ended", async () => {
    const model = brain();
    world = await World.start({ runtimes: registryOf(model.runtime) });
    const { bob, door } = await stage(world);
    const q = await configuredProject(world, bob.id, folder());
    await chatOf(world, q.id, bob.id, "first words of Q");
    // The answer's words say CHAINON: the turn that handles it asks once more (a link of depth 1).
    model.chain.agent = bob.name;
    model.chain.project = q.name;

    const first = await world.send({
      conversationId: door,
      text: `ASK Bob consult ${q.name} : start CHAINON TOKEN C1`,
    });
    await world.settled(door, expectPresent(first.replies[0]).id, "done");
    // Both answers came back, each as a turn of Ada's own in the chat she asked from.
    const told = () =>
      saidOf(world, door).filter((one) => one === "GOT").length;
    await until(() => told() === 2, "both answers to be brought back");
    await idle(world, door);
    await say(world, door, "hello there");
    await say(world, door, "and again");

    const fresh = await world.send({
      conversationId: door,
      text: `ASK Bob consult ${q.name} : a fresh question TOKEN C3`,
    });
    await world.settled(door, expectPresent(fresh.replies[0]).id, "done");
    expect(
      model.heard.tools.filter((one) => one.name === "request_agent").at(-1),
    ).toMatchObject({ refused: false });
    expect(requests(world).at(-1)?.depth).toBe(0);
    await until(() => told() === 3, "the fresh answer to be brought back");
    await idle(world, door);
    const more = await world.send({
      conversationId: door,
      text: `ASK Bob consult ${q.name} : one more ordinary question TOKEN C4`,
    });
    await world.settled(door, expectPresent(more.replies[0]).id, "done");
    expect(
      model.heard.tools.filter((one) => one.name === "request_agent").at(-1),
    ).toMatchObject({ refused: false });
    expect(requests(world).map((one) => one.depth)).toEqual([0, 1, 0, 0]);
  }, 30_000);

  it("is not changed or deleted while it answers a request", async () => {
    const model = brain();
    world = await World.start({ runtimes: registryOf(model.runtime) });
    const { ada, cal, p, door } = await stage(world);
    const asking = await world.send({
      conversationId: door,
      text: `ASK Cal consult ${p.name} : take your time SLOW`,
    });
    await world.settled(door, expectPresent(asking.replies[0]).id, "done");
    await until(
      () => requests(world)[0]?.status === "working",
      "the request to be under way",
    );
    // What it is doing shows as work, and nothing that changes how it answers is changed under it.
    expect(world.agents().find((one) => one.id === cal.id)?.status).toBe(
      "working",
    );
    await refused(
      world.call("agents", "update", {
        agentId: cal.id,
        instructions: "Be brief.",
      }),
      "busy",
    );
    await refused(
      world.call("agents", "delete", { agentId: cal.id }),
      "agent_in_use",
    );
    expect(requests(world)[0]?.status).toBe("working");
    expect(world.agents().map((one) => one.id)).toContain(cal.id);
    expect(ada.id).toBeDefined();
  }, 20_000);
});

describe("a forked project chat", () => {
  let world: World;
  afterEach(async () => {
    await world?.stop();
  });

  it("can be forked from a project chat and rewound independently while another chat works", async () => {
    const model = brain();
    world = await World.start({
      runtimes: registryOf(forkable(model.runtime)),
    });
    const bob = await world.agent("Bob");
    const p = await configuredProject(world, bob.id);
    const main = await chatOf(world, p.id, bob.id, "hello P");
    const mainSession = expectPresent(
      expectPresent(mark(world, main, bob.id)).session_id,
    );
    const forked = await world.call<{
      conversationId: string;
      draft?: true;
    }>("sessions", "fork", { session: mainSession, name: "New" });
    expect(forked.draft).toBe(true);
    const branch = forked.conversationId;
    world.client.wire.subscribe(`conversations.${branch}`);
    const first = await world.send({
      conversationId: branch,
      text: "said in the branch",
    });
    await world.settled(branch, expectPresent(first.replies[0]).id, "done");

    const holding = await world.send({
      conversationId: main,
      text: "HOLD",
    });
    await world.settled(main, expectPresent(holding.replies[0]).id, "working");
    // Independent project chats do not block each other's rewinds.
    await world.call("conversations", "rewind", {
      conversationId: branch,
      messageId: first.message.id,
      text: "edited in the branch",
    });
    await until(
      () =>
        model.heard.prompts.some((one) => one.includes("edited in the branch")),
      "the branch to be run again",
    );
    await world.call("conversations", "stop", { conversationId: main });
    await world.settled(main, expectPresent(holding.replies[0]).id, "stopped");
  }, 20_000);

  it("keeps each chat's words isolated from other chats of the project", async () => {
    const model = brain();
    world = await World.start({
      runtimes: registryOf(forkable(model.runtime)),
    });
    const bob = await world.agent("Bob");
    const a = folder();
    const b = folder();
    repository(a);
    repository(b);
    const project = (
      await world.call<ProjectResults["create"]>("projects", "create", {
        path: a,
      })
    ).project;
    await world.call("projects", "addDirectory", {
      projectId: project.id,
      path: b,
    });
    const p = expectPresent(
      world.projects().find((one) => one.id === project.id),
    );
    const [, dirB] = (p.directories ?? []).map((one) => one.id);
    const main = await chatOf(world, p.id, bob.id, "ALPHA is the convention");
    const branch = (
      await world.legacyTopic(p.id, "Branch", undefined, [bob.id], true)
    ).id;
    await say(world, branch, "FORKONLY words of the branch", [bob.id]);

    const narrow = await topic(world, p.id, "Narrow", [expectPresent(dirB)]);
    await say(world, narrow.id, "BRAVO then", [bob.id]);
    const prompt = model.heard.prompts.find((one) =>
      one.includes("BRAVO then"),
    );
    expect(prompt).not.toContain("ALPHA is the convention");
    expect(prompt).not.toContain("FORKONLY");
    expect(mark(world, branch, bob.id)?.session_id).not.toBe(
      mark(world, main, bob.id)?.session_id,
    );
  }, 20_000);
});

describe("what the entry points refuse", () => {
  let world: World;
  afterEach(async () => {
    await world?.stop();
  });

  it("protects the global Leader chat from archival while bound", async () => {
    world = await World.start({
      runtimes: registryOf(brain().runtime),
    });
    const ada = await world.agent("Ada");
    const { globalLeader } = await world.call<{
      globalLeader: { conversationId: string; agentId: string };
    }>("conversations", "ensureGlobalLeader", {
      agentId: ada.id,
    });
    const conversationId = globalLeader.conversationId;
    const door = () =>
      JSON.parse(
        world.host.store.readValue(
          sqlNullableText,
          "SELECT value FROM setting WHERE key = 'leader.globalChat'",
        ) ?? "null",
      ) as string | null;
    // An update refused leaves the door where it was.
    await expect(
      world.call("conversations", "update", {
        conversationId,
        name: "   ",
      }),
    ).rejects.toMatchObject({ problem: { code: "name_required" } });
    expect(door()).toContain(conversationId);
    await expect(
      world.call("conversations", "update", {
        conversationId,
        archived: true,
      }),
    ).rejects.toMatchObject({ problem: { code: "global_leader_chat" } });
    expect(door()).toBe(conversationId);
    // If storage is explicitly cleared, archival succeeds.
    world.host.store.run(
      "UPDATE setting SET value = 'null' WHERE key = 'leader.globalChat'",
    );
    await world.call("conversations", "update", {
      conversationId,
      archived: true,
    });
    expect(door()).toBeNull();
  });

  it("refuses a chat that names no agent, and makes none for a project put away", async () => {
    world = await World.start({
      runtimes: registryOf(brain().runtime),
    });
    const { project } = await world.call<ProjectResults["create"]>(
      "projects",
      "create",
      { path: folder() },
    );
    // The `main` field an older client named is not read: a chat of a project names an agent or
    // is refused, and no chat is a project's entry anymore.
    await refused(
      world.call("conversations", "create", {
        projectId: project.id,
        main: true,
      }),
      "agent_required",
    );
    expect(
      world.conversations().filter((one) => one.projectId === project.id),
    ).toHaveLength(0);

    // A project with an agent, put away: no chat is opened for it.
    const ada = await world.agent("Ada");
    const led = await configuredProject(world, ada.id, folder());
    await world.call("projects", "update", {
      projectId: led.id,
      archived: true,
    });
    await refused(
      world.call("conversations", "openProjectChat", {
        projectId: led.id,
        agentId: ada.id,
      }),
      "project_archived",
    );
    expect(
      world.conversations().filter((one) => one.projectId === led.id),
    ).toHaveLength(0);
  });
});

/* ---------------------------------------------------------------- a migrated database */

/** The migrations the host ships, read as it reads them, up to the Leader's and not it. */
const shipped = loadMigrations(
  fileURLToPath(new URL("../src/migrations/", import.meta.url)),
);
const before = () =>
  shipped.slice(
    0,
    shipped.findIndex((one) => one.id === "0038-project-leader"),
  );

describe("a context migrated with two instances in one directory", () => {
  let world: World;
  afterEach(async () => {
    await world?.stop();
  });

  it("goes on, in each chat, in the instance that knows it", async () => {
    const model = brain();
    // An old database: one agent in a project of two directories, with a session for each of
    // three chats — two that start in the first directory, one in the second.
    const dataDir = folder();
    const a = folder();
    const b = folder();
    const db = openDatabase(join(dataDir, "yuki.sqlite"));
    applyMigrations(db, before());
    db.exec(`
      INSERT INTO machine (id, kind, name, created_at) VALUES ('m1', 'primary', 'here', 0);
      INSERT INTO agent (id, name, runtime, machine_id, created_at, updated_at)
        VALUES ('ada', 'Ada', 'claude', NULL, 0, 0);
      INSERT INTO directory (id, machine_id, path, git, created_at, updated_at) VALUES
        ('dir-a', 'm1', '${a}', 0, 0, 0),
        ('dir-b', 'm1', '${b}', 0, 0, 0);
      INSERT INTO project (id, machine_id, name, kind, owner_agent_id, archived, description, created_at, updated_at)
        VALUES ('p', 'm1', 'p', 'project', NULL, 0, '', 0, 0);
      INSERT INTO project_directory (project_id, directory_id, position) VALUES
        ('p', 'dir-a', 0), ('p', 'dir-b', 1);
      INSERT INTO conversation (id, project_id, kind, name, steward_id, last_seq, created_at, updated_at, task_id) VALUES
        ('c1', 'p', 'group', 'c1', 'ada', 2, 1, 100, NULL),
        ('c3', 'p', 'group', 'c3', 'ada', 2, 3, 300, NULL),
        ('c2', 'p', 'group', 'c2', 'ada', 2, 2, 200, NULL);
      INSERT INTO conversation_project (conversation_id, project_id, position) VALUES
        ('c1', 'p', 0), ('c3', 'p', 0), ('c2', 'p', 0);
      INSERT INTO conversation_directory (conversation_id, directory_id, position) VALUES
        ('c1', 'dir-a', 0), ('c3', 'dir-a', 0), ('c2', 'dir-b', 0);
      INSERT INTO message (id, conversation_id, seq, kind, author, agent_id, text, status, reply_to_id, created_at, updated_at) VALUES
        ('m1', 'c1', 1, 'message', 'user', NULL, 'first', 'done', NULL, 1, 1),
        ('r1', 'c1', 2, 'message', 'agent', 'ada', 'answered', 'done', 'm1', 2, 2),
        ('m3', 'c3', 1, 'message', 'user', NULL, 'third', 'done', NULL, 3, 3),
        ('r3', 'c3', 2, 'message', 'agent', 'ada', 'answered', 'done', 'm3', 4, 4),
        ('m2', 'c2', 1, 'message', 'user', NULL, 'second', 'done', NULL, 5, 5),
        ('r2', 'c2', 2, 'message', 'agent', 'ada', 'answered', 'done', 'm2', 6, 6);
      INSERT INTO session (id, agent_id, conversation_id, runtime, native_id, cwd, retired, created_at, updated_at) VALUES
        ('s1', 'ada', 'c1', 'claude', 'n1', '${a}', 0, 1, 2),
        ('s6', 'ada', 'c3', 'claude', 'n6', '${a}', 0, 3, 4),
        ('s2', 'ada', 'c2', 'claude', 'n2', '${b}', 0, 2, 6);
      INSERT INTO participant (conversation_id, agent_id, session_id, last_seq, invited_at) VALUES
        ('c1', 'ada', 's1', 2, 0),
        ('c3', 'ada', 's6', 2, 0),
        ('c2', 'ada', 's2', 2, 0);
    `);
    db.close();

    world = await World.start({ dataDir, runtimes: registryOf(model.runtime) });
    for (const id of ["c1", "c2", "c3"]) {
      world.client.wire.subscribe(`conversations.${id}`);
    }
    const inChat = async (id: string, text: string) => {
      await say(world, id, text, ["ada"]);
      return mark(world, id, "ada")?.session_id;
    };
    // Each migrated chat continues in its own session without cross-chat carry-over.
    expect(await inChat("c3", "first in c3")).toBe("s6");
    expect(await inChat("c1", "one in c1")).toBe("s1");
    expect(await inChat("c2", "in c2")).toBe("s2");
    expect(await inChat("c1", "back to c1")).toBe("s1");
    expect(await inChat("c3", "and in c3")).toBe("s6");
    // Nothing of a chat was told again to a session that already heard it.
    const again = model.heard.prompts.filter((one) =>
      one.includes("Every message of this conversation is below"),
    );
    expect(again).toHaveLength(0);
  }, 30_000);
});

describe("a reply whose turn cannot be set up", () => {
  let world: World;
  afterEach(async () => {
    await world?.stop();
  });

  it("is ended as failed at once, and holds the agent nowhere", async () => {
    const model = brain();
    world = await World.start({ runtimes: registryOf(model.runtime) });
    const { ada, p, main } = await stage(world);
    // Whatever goes wrong after the reply was accepted and before its turn begins: here the
    // session cannot be opened.
    const sessions = world.host.product.sessions;
    const ensure = sessions.ensure.bind(sessions);
    let broke = 0;
    sessions.ensure = ((..._args: Parameters<typeof ensure>) => {
      broke += 1;
      throw new Error("the instance could not be opened");
    }) as typeof sessions.ensure;
    const sent = await world.send({
      conversationId: main,
      text: "this one cannot begin",
    });
    await world.settled(main, expectPresent(sent.replies.at(-1)).id, "failed");
    sessions.ensure = ensure;
    expect(broke).toBe(1);
    const reply = world.row(main, expectPresent(sent.replies.at(-1)).id);
    expect(reply?.status).toBe("failed");
    expect(reply?.text).toBe(
      "The reply could not be started. Retry, and if it repeats, look at the host's log.",
    );
    expect(reply?.data).toMatchObject({
      code: "run_failed",
      error: "the instance could not be opened",
    });
    // Nothing of it is left in flight: the agent is free in the project, and the next message
    // starts a turn of its own.
    expect(
      world.host.product.engine.busyAnywhere(p.id, ada.id),
    ).toBeUndefined();
    const next = await say(world, main, "hello again");
    expect(next.text).toBe("ok: hello again");
    expect(broke).toBe(1);
  }, 20_000);
});

describe("a message that could not join the turn it was sent into", () => {
  let world: World;
  afterEach(async () => {
    await world?.stop();
  });

  it("queues a fresh reply in its own chat even if another chat of the project is active", async () => {
    const model = brain();
    world = await World.start({ runtimes: registryOf(model.runtime) });
    const { ada, p, main } = await stage(world);
    const side = await topic(world, p.id, "On the side");
    const engine = world.host.product.engine;
    const working = await world.send({ conversationId: main, text: "HOLD" });
    await world.settled(main, expectPresent(working.replies[0]).id, "working");
    await until(() => !!model.hooks.finishHold, "the first turn to be held");

    // Finish normally while the join is pending. An explicit stop would withdraw the steer.
    const steer = vi
      .spyOn(engine, "trySteer")
      .mockImplementationOnce(async () => {
        model.hooks.finishHold!();
        await world.settled(main, expectPresent(working.replies[0]).id, "done");
        const other = await engine.send({
          conversationId: side.id,
          text: "HOLD",
          mentions: [ada.id],
        });
        await world.settled(
          side.id,
          expectPresent(other.replies[0]).id,
          "working",
        );
        return false;
      });
    const sent = await world.send({
      conversationId: main,
      text: "while you work",
    });
    expect(steer).toHaveBeenCalledTimes(1);
    expect(sent.replies).toHaveLength(1);
    await world.settled(main, expectPresent(sent.replies[0]).id, "done");
    expect(
      world.timeline(main).some((row) => row.data.event === "agent_busy"),
    ).toBe(false);
    await engine.stop(side.id);
    const next = await say(world, main, "hello again");
    expect(next.text).toBe("ok: hello again");
  }, 20_000);

  it("withdraws a rejected steer when the user stops its specific reply", async () => {
    const model = brain();
    world = await World.start({ runtimes: registryOf(model.runtime) });
    const { main } = await stage(world);
    const engine = world.host.product.engine;
    const working = await world.send({ conversationId: main, text: "HOLD" });
    const replyId = expectPresent(working.replies[0]).id;
    await world.settled(main, replyId, "working");
    vi.spyOn(engine, "trySteer").mockImplementationOnce(async () => {
      await engine.stop(main, replyId);
      return false;
    });

    const sent = await world.send({
      conversationId: main,
      text: "while you work",
    });
    await world.settled(main, replyId, "stopped");
    expect(sent.replies).toEqual([]);
    expect(sent.message.data.woke).toEqual([]);
  });
});
