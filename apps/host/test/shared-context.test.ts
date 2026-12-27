/*
 * Each project chat holds its own independent working context (ADR-0004 superseded by #247).
 *
 * - Two chats that start in the same directory use distinct sessions, and neither leaks context
 *   into the other.
 * - Each chat keeps its own timeline, name and unread count.
 * - A chat that starts in another directory gets its own session with no cross-chat carry-over.
 * - Another project working in the same directory shares nothing: sessions, tasks or work.
 * - What a turn's tools make belongs to the turn's chat: its project, its origin, its directory.
 * - The turn's usage is its chat's, and an agent's free chat and a task's run are contexts apart.
 *
 * The model is a script; what it is told and what its tools answer are read from the host.
 */
import {
  sqlNullableText,
  sqlText,
  sqlNumber,
  rowOf,
} from "@yuki/host-core/store";
import { expectPresent } from "../../../test/expect-present";
import type {
  ConversationSummary,
  ProjectResults,
} from "@yuki/client-contracts";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { section, until } from "./client";
import { toolsOf } from "./tools";
import { World, refused, registryOf, runtimeOf } from "./world";

/* ---------------------------------------------------------------- helpers */

const WHO = ["-c", "user.name=Tests", "-c", "user.email=tests@example.invalid"];
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-C", cwd, ...WHO, ...args], {
    encoding: "utf8",
  }).trim();

/** A repository with one commit on `main`. */
function repository(dir: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "--quiet", "-b", "main");
  writeFileSync(join(dir, "README.md"), "# Repo\n");
  git(dir, "add", ".");
  git(dir, "commit", "--quiet", "-m", "First");
}

/** What one turn was told, and where it was to work. */
interface Told {
  input: string;
  /** Where the turn starts. */
  cwd: string;
  /** The other directories it was given. */
  more: readonly string[];
  /** The runtime's own session it continues, when it continues one. */
  resume: string | undefined;
}

const summaryOf = (world: World, id: string) =>
  world.conversations().find((one) => one.id === id);

/** The session a chat's member row points at, as the host keeps it (not as a client last heard). */
const sessionOf = (world: World, conversationId: string, agentId: string) =>
  world.host.store.readValue(
    sqlNullableText,
    "SELECT session_id FROM participant WHERE conversation_id = ? AND agent_id = ?",
    conversationId,
    agentId,
  ) ?? undefined;

/** A topic of a project, working in the directories named, and followed by the client. */
async function topic(
  world: World,
  projectId: string,
  name: string,
  directoryIds: readonly string[],
): Promise<ConversationSummary> {
  return world.legacyTopic(projectId, name, directoryIds);
}

/** A project at the path. */
async function configured(world: World, _agentId: string, path: string) {
  const { project } = await world.call<ProjectResults["create"]>(
    "projects",
    "create",
    { path },
  );
  return project;
}

/* ---------------------------------------------------------------- one directory, two chats */

describe("an agent's context across the chats of a project", () => {
  let world: World;
  const told: Told[] = [];
  const runtime = runtimeOf("claude", async (turn) => {
    told.push({
      input: turn.input,
      cwd: turn.options.cwd ?? "",
      more: turn.options.additionalDirectories ?? [],
      resume: turn.options.resume,
    });
    turn.say("ok");
  });
  afterEach(async () => {
    await world?.stop();
    told.length = 0;
  });

  it("gives each chat its own independent session even when two chats start in the same directory", async () => {
    world = await World.start({ runtimes: registryOf(runtime) });
    const ada = await world.agent("Ada");
    const project = await configured(world, ada.id, world.dataDir);
    const main = (await world.workerChat(project.id, ada.id)).id;
    const first = await world.send({
      conversationId: main,
      text: "the convention is that errors are typed",
    });
    await world.settled(main, expectPresent(first.replies[0]).id, "done");
    expect(told[0]?.resume).toBeUndefined();

    // Another chat in the same directory runs in its own independent session with no carry-over.
    const other = await topic(
      world,
      project.id,
      "Plans",
      (project.directories ?? []).map((one) => one.id),
    );
    const there = await world.send({
      conversationId: other.id,
      text: "keep that in mind",
      mentions: [ada.id],
    });
    await world.settled(other.id, expectPresent(there.replies[0]).id, "done");
    expect(told[1]).toMatchObject({ resume: undefined });
    expect(told[1]?.input).toContain("keep that in mind");
    expect(told[1]?.input).not.toContain("errors are typed");
    expect(told[1]?.input).not.toContain("carried over");

    // Distinct sessions, one per chat.
    const mainSession = sessionOf(world, main, ada.id);
    const otherSession = sessionOf(world, other.id, ada.id);
    expect(mainSession).toBeDefined();
    expect(otherSession).toBeDefined();
    expect(otherSession).not.toBe(mainSession);

    // The main chat resumes its own session without hearing anything from the other chat.
    const back = await world.send({
      conversationId: main,
      text: "so, typed errors?",
    });
    await world.settled(main, expectPresent(back.replies[0]).id, "done");
    expect(told[2]?.input).toContain("so, typed errors?");
    expect(told[2]?.input).not.toContain("keep that in mind");
    expect(told[2]?.input).not.toContain("carried over");
  });

  it("keeps each chat's timeline, name and unread count its own", async () => {
    world = await World.start({ runtimes: registryOf(runtime) });
    const ada = await world.agent("Ada");
    const project = await configured(world, ada.id, world.dataDir);
    const main = (await world.workerChat(project.id, ada.id)).id;
    const first = await world.send({
      conversationId: main,
      text: "the convention is that errors are typed",
    });
    await world.settled(main, expectPresent(first.replies[0]).id, "done");
    const unreadBefore = summaryOf(world, main)?.unread;
    const nameBefore = summaryOf(world, main)?.name;
    const rowsBefore = world.timeline(main).length;

    const other = await topic(
      world,
      project.id,
      "Plans",
      (project.directories ?? []).map((one) => one.id),
    );
    const there = await world.send({
      conversationId: other.id,
      text: "keep that in mind",
      mentions: [ada.id],
    });
    await world.settled(other.id, expectPresent(there.replies[0]).id, "done");

    // Nothing said in the main chat is a row of the topic's, or the other way round.
    expect(
      world.timeline(other.id).map((row) => [row.author, row.text]),
    ).toEqual([
      ["user", "keep that in mind"],
      ["agent", "ok"],
    ]);
    expect(world.timeline(main)).toHaveLength(rowsBefore);
    expect(
      world.timeline(main).some((row) => row.text === "keep that in mind"),
    ).toBe(false);
    // The main chat was not written to, read, or renamed by what happened in the topic.
    expect(summaryOf(world, main)).toMatchObject({
      unread: unreadBefore,
      name: nameBefore,
    });
    expect(summaryOf(world, other.id)).toMatchObject({
      name: "Plans",
      isMain: false,
    });
    // Each is followed on its own, and neither's rows arrive on the other's target.
    const own = section<{ messages: { id: string }[] }>(
      world.client,
      `conversations.${other.id}`,
      "timeline",
    );
    expect(own?.messages.map((row) => row.id)).toEqual(
      world.timeline(other.id).map((row) => row.id),
    );
  });

  it("keeps each agent's context separate in a historical topic and requires naming an agent", async () => {
    world = await World.start({ runtimes: registryOf(runtime) });
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const project = await configured(world, ada.id, world.dataDir);
    const other = await topic(
      world,
      project.id,
      "Plans",
      (project.directories ?? []).map((one) => one.id),
    );
    const named = await world.send({
      conversationId: other.id,
      text: "Bob, a note",
      mentions: [bob.id],
    });
    await world.settled(other.id, expectPresent(named.replies[0]).id, "done");
    expect(named.replies[0]?.agentId).toBe(bob.id);
    // Bob's context in the project is his own: he was told the topic as one new to it, and Ada's
    // later turns are told nothing of what only he was told.
    expect(told.at(-1)?.input).toContain("Bob, a note");
    await refused(
      world.send({
        conversationId: other.id,
        text: "and the convention is?",
      }),
      "leader_required",
    );
    const next = await world.send({
      conversationId: other.id,
      text: "and the convention is?",
      mentions: [ada.id],
    });
    await world.settled(other.id, expectPresent(next.replies[0]).id, "done");
    expect(next.replies.map((reply) => reply.agentId)).toEqual([ada.id]);
    expect(told.at(-1)?.input).not.toContain(
      "This answer runs in a session that holds none",
    );
  });

  it("charges each turn's usage to the chat it was said in", async () => {
    world = await World.start({ runtimes: registryOf(runtime) });
    const ada = await world.agent("Ada");
    const project = await configured(world, ada.id, world.dataDir);
    const main = (await world.workerChat(project.id, ada.id)).id;
    const first = await world.send({ conversationId: main, text: "one" });
    await world.settled(main, expectPresent(first.replies[0]).id, "done");
    const other = await topic(
      world,
      project.id,
      "Plans",
      (project.directories ?? []).map((one) => one.id),
    );
    const there = await world.send({
      conversationId: other.id,
      text: "two",
      mentions: [ada.id],
    });
    await world.settled(other.id, expectPresent(there.replies[0]).id, "done");
    // One session, two chats: each turn's usage is its own chat's, not all of it the session's
    // first chat.
    expect(
      world.host.store
        .readAll(
          rowOf({ conversation_id: sqlText, turns: sqlNumber }),
          "SELECT conversation_id, count(*) AS turns FROM usage GROUP BY conversation_id",
        )
        .map((row) => [row.conversation_id, Number(row.turns)])
        .sort(),
    ).toEqual(
      [
        [main, 1],
        [other.id, 1],
      ].sort(),
    );
  });
});

/* ---------------------------------------------------------------- another directory */

describe("a context across directories", () => {
  let world: World;
  const told: Told[] = [];
  /** What the turn's tools were asked, and what they answered. */
  const made: { text: string; refused: boolean }[] = [];
  const runtime = runtimeOf("claude", async (turn) => {
    told.push({
      input: turn.input,
      cwd: turn.options.cwd ?? "",
      more: turn.options.additionalDirectories ?? [],
      resume: turn.options.resume,
    });
    if (!turn.input.includes("MAKE")) {
      turn.say("ok");
      return;
    }
    const tools = await toolsOf(turn);
    made.push(
      await expectPresent(tools).call("draft_task", {
        title: `Task ${made.length + 1}`,
        goal: "Do it.",
        acceptance: "It is done.",
      }),
    );
    turn.say(expectPresent(made.at(-1)).text);
  });
  afterEach(async () => {
    await world?.stop();
    told.length = 0;
    made.length = 0;
  });

  /** A project working in two repositories, and a second project in the second of them. */
  async function two(world: World, ada: string) {
    const a = join(world.dataDir, "a");
    const b = join(world.dataDir, "b");
    repository(a);
    repository(b);
    // The second project is made on B; the first on A, and works in B too. Both dispatch to Ada.
    const other = await configured(world, ada, b);
    const project = await configured(world, ada, a);
    const added = await world.call<ProjectResults["addDirectory"]>(
      "projects",
      "addDirectory",
      { projectId: project.id, path: b },
    );
    void added;
    expect(project.id).not.toBe(other.id);
    const ids = (projectId: string) =>
      world.projects().find((one) => one.id === projectId)?.directories ?? [];
    const aId = expectPresent(ids(project.id).find((one) => one.path === a)).id;
    const bIdOfP = expectPresent(
      ids(project.id).find((one) => one.path === b),
    ).id;
    return { project, other, a, b, aId, bIdOfP };
  }

  it("keeps chats in different directories in independent sessions without carrying words across chats", async () => {
    world = await World.start({ runtimes: registryOf(runtime) });
    const ada = await world.agent("Ada");
    const { project, a, b, aId, bIdOfP } = await two(world, ada.id);
    // 甲 works in A and B, starting in A; 乙 in B alone.
    const wide = await topic(world, project.id, "Wide", [aId, bIdOfP]);
    const narrow = await topic(world, project.id, "Narrow", [bIdOfP]);

    const one = await world.send({
      conversationId: wide.id,
      text: "ALPHA is the convention",
      mentions: [ada.id],
    });
    await world.settled(wide.id, expectPresent(one.replies[0]).id, "done");
    expect(told[0]).toMatchObject({ cwd: a, more: [b], resume: undefined });

    // In 乙 the agent works from B alone in its own session, hearing nothing from 甲.
    const two_ = await world.send({
      conversationId: narrow.id,
      text: "BRAVO then",
      mentions: [ada.id],
    });
    await world.settled(narrow.id, expectPresent(two_.replies[0]).id, "done");
    expect(told[1]).toMatchObject({ cwd: b, more: [], resume: undefined });
    expect(told[1]?.input).not.toContain("carried over");
    expect(told[1]?.input).not.toContain("ALPHA is the convention");
    const wideSession = sessionOf(world, wide.id, ada.id);
    const narrowSession = sessionOf(world, narrow.id, ada.id);
    expect(wideSession).toBeDefined();
    expect(narrowSession).toBeDefined();
    expect(wideSession).not.toBe(narrowSession);

    // Back in 甲: it continues its own session in A without carrying over 乙's words.
    const three = await world.send({
      conversationId: wide.id,
      text: "CHARLIE to finish",
      mentions: [ada.id],
    });
    await world.settled(wide.id, expectPresent(three.replies[0]).id, "done");
    expect(told[2]).toMatchObject({ cwd: a, more: [b] });
    expect(told[2]?.input).toContain("CHARLIE to finish");
    expect(told[2]?.input).not.toContain("carried over");
    expect(told[2]?.input).not.toContain("BRAVO then");
    expect(told[2]?.input).not.toContain("ALPHA is the convention");
    expect(sessionOf(world, wide.id, ada.id)).toBe(wideSession);
    expect(sessionOf(world, narrow.id, ada.id)).toBe(narrowSession);
    // Each chat's timeline is its own.
    expect(
      world
        .timeline(wide.id)
        .filter((row) => row.author === "user")
        .map((row) => row.text),
    ).toEqual(["ALPHA is the convention", "CHARLIE to finish"]);
    expect(
      world
        .timeline(narrow.id)
        .filter((row) => row.author === "user")
        .map((row) => row.text),
    ).toEqual(["BRAVO then"]);
  });

  it("lets a topic's directories be changed later, in their order: the turn after starts in the first and works in those alone", async () => {
    world = await World.start({
      runtimes: registryOf(runtime),
      taskRuns: false,
    });
    const ada = await world.agent("Ada");
    const { project, a, b, aId, bIdOfP } = await two(world, ada.id);
    const chat = await topic(world, project.id, "Changeable", [aId, bIdOfP]);
    const of = () =>
      world.host.product.engine.conversations.get(chat.id)?.directoryIds;
    const one = await world.send({
      conversationId: chat.id,
      text: "from A and B",
      mentions: [ada.id],
    });
    await world.settled(chat.id, expectPresent(one.replies[0]).id, "done");
    expect(told[0]).toMatchObject({ cwd: a, more: [b] });

    // Narrowed to B: the turn after starts there, and works in B alone.
    await world.call("conversations", "update", {
      conversationId: chat.id,
      directoryIds: [bIdOfP],
    });
    expect(of()).toEqual([bIdOfP]);
    const two_ = await world.send({
      conversationId: chat.id,
      text: "now from B",
      mentions: [ada.id],
    });
    await world.settled(chat.id, expectPresent(two_.replies[0]).id, "done");
    expect(told[1]).toMatchObject({ cwd: b, more: [] });

    // Widened again with B first: the order sent is the order kept.
    await world.call("conversations", "update", {
      conversationId: chat.id,
      directoryIds: [bIdOfP, aId],
    });
    const three = await world.send({
      conversationId: chat.id,
      text: "B then A",
      mentions: [ada.id],
    });
    await world.settled(chat.id, expectPresent(three.replies[0]).id, "done");
    expect(told[2]).toMatchObject({ cwd: b, more: [a] });

    // None at all, and one that is not the project's, are refused and change nothing.
    await refused(
      world.call("conversations", "update", {
        conversationId: chat.id,
        directoryIds: [],
      }),
      "directories_incomplete",
    );
    await refused(
      world.call("conversations", "update", {
        conversationId: chat.id,
        directoryIds: [bIdOfP, "no-such-directory"],
      }),
      "unknown_directory",
    );
    expect(of()).toEqual([bIdOfP, aId]);
    // A free chat is in its agent's own directory, not a project's.
    const { conversation: free } = await world.call<{
      conversation: { id: string };
    }>("conversations", "create", { agentIds: [ada.id] });
    await refused(
      world.call("conversations", "update", {
        conversationId: free.id,
        directoryIds: [aId],
      }),
      "directory_not_in_project",
    );
  });

  it("shares nothing with another project that works in the same directory", async () => {
    world = await World.start({
      runtimes: registryOf(runtime),
      taskRuns: false,
    });
    const ada = await world.agent("Ada");
    const { project, other, b, aId, bIdOfP } = await two(world, ada.id);
    const wide = await topic(world, project.id, "Wide", [aId, bIdOfP]);
    const one = await world.send({
      conversationId: wide.id,
      text: "ALPHA is the convention",
      mentions: [ada.id],
    });
    await world.settled(wide.id, expectPresent(one.replies[0]).id, "done");

    // Project Q works in B, which P works in too. Its chat with Ada starts where P's 乙 would,
    // but its agent's context is Q's own.
    const qChat = (await world.workerChat(other.id, ada.id)).id;
    const first = await world.send({
      conversationId: qChat,
      text: "QUEBEC is elsewhere",
    });
    await world.settled(qChat, expectPresent(first.replies[0]).id, "done");
    expect(told.at(-1)?.cwd).toBe(b);
    expect(told.at(-1)?.input).not.toContain("ALPHA");
    expect(told.at(-1)?.input).not.toContain("carried over");
    const wideSession = sessionOf(world, wide.id, ada.id);
    const qSession = sessionOf(world, qChat, ada.id);
    expect(wideSession).toBeDefined();
    expect(qSession).toBeDefined();
    expect(qSession).not.toBe(wideSession);

    // Back in P: nothing of Q was heard there.
    const back = await world.send({
      conversationId: wide.id,
      text: "back in P",
      mentions: [ada.id],
    });
    await world.settled(wide.id, expectPresent(back.replies[0]).id, "done");
    expect(told.at(-1)?.input).not.toContain("QUEBEC");

    // P's tasks are not Q's, by project and not by directory.
    // Work made in a chat is its project's, not the other project's that shares the directory.
    await world.call("tasks", "setSettings", { createTasksDirectly: true });
    const inP = await world.send({
      conversationId: wide.id,
      text: "MAKE one",
      mentions: [ada.id],
    });
    await world.settled(wide.id, expectPresent(inP.replies[0]).id, "done");
    const inQ = await world.send({ conversationId: qChat, text: "MAKE one" });
    await world.settled(qChat, expectPresent(inQ.replies[0]).id, "done");
    expect(made.map((one) => one.refused)).toEqual([false, false]);
    const board = world.host.store.readAll(
      rowOf({ project_id: sqlText, origin_conversation_id: sqlText }),
      "SELECT project_id, origin_conversation_id FROM task",
    );
    expect(
      board.map((row) => [row.project_id, row.origin_conversation_id]).sort(),
    ).toEqual(
      [
        [project.id, wide.id],
        [other.id, qChat],
      ].sort(),
    );
  });

  it("does a turn's work as the turn's chat says: its project, its origin, and the directories it was given", async () => {
    // The board alone: a task this turn makes is read here, and a run of its own would be another
    // turn told what this one was, in the same list.
    world = await World.start({
      runtimes: registryOf(runtime),
      taskRuns: false,
    });
    const ada = await world.agent("Ada");
    const { project, a, b, aId, bIdOfP } = await two(world, ada.id);
    await world.call("tasks", "setSettings", { createTasksDirectly: true });
    const taskOf = (origin: string) =>
      world.host.store.readOne(
        rowOf({
          id: sqlText,
          project_id: sqlText,
          origin_conversation_id: sqlText,
        }),
        "SELECT id, project_id, origin_conversation_id FROM task WHERE origin_conversation_id = ?",
        origin,
      );
    /** The rows a task's worktrees are kept in, in the order they were given. */
    const workspacesOf = (taskId: string) =>
      world.host.store.readAll(
        rowOf({ directory_id: sqlText, position: sqlNumber }),
        "SELECT directory_id, position FROM task_workspace WHERE task_id = ? ORDER BY position",
        taskId,
      );

    // 乙 works in B alone. The task its turn makes is the project's, started from 乙, and its
    // worktree is made in B — in none of the project's other directories.
    const narrow = await topic(world, project.id, "Narrow", [bIdOfP]);
    const one = await world.send({
      conversationId: narrow.id,
      text: "MAKE one",
      mentions: [ada.id],
    });
    await world.settled(narrow.id, expectPresent(one.replies[0]).id, "done");
    expect(made[0]).toMatchObject({ refused: false });
    expect(told[0]).toMatchObject({ cwd: b, more: [] });
    const inNarrow = taskOf(narrow.id);
    expect(inNarrow).toMatchObject({ project_id: project.id });
    await until(
      () => workspacesOf(expectPresent(inNarrow).id).length > 0,
      "the task made in 乙 to have its worktree",
      10_000,
    );
    expect(
      workspacesOf(expectPresent(inNarrow).id).map((row) => row.directory_id),
    ).toEqual([bIdOfP]);

    // 甲 starts in A with B as well: a task made there is for both, in that order, and the turn
    // was given both directories.
    const wide = await topic(world, project.id, "Wide", [aId, bIdOfP]);
    const two_ = await world.send({
      conversationId: wide.id,
      text: "MAKE one",
      mentions: [ada.id],
    });
    await world.settled(wide.id, expectPresent(two_.replies[0]).id, "done");
    expect(made[1]).toMatchObject({ refused: false });
    expect(told[1]).toMatchObject({ cwd: a, more: [b] });
    const inWide = taskOf(wide.id);
    expect(inWide).toMatchObject({ project_id: project.id });
    await until(
      () => workspacesOf(expectPresent(inWide).id).length === 2,
      "the task made in 甲 to have its worktrees",
      10_000,
    );
    expect(
      workspacesOf(expectPresent(inWide).id).map((row) => row.directory_id),
    ).toEqual([aId, bIdOfP]);

    // The two turns above started where their own chats start, with the directories their own
    // chats gave: the same agent in the same project, and neither chat's range fixed for the
    // other by being the first to open.
  }, 60_000);
});
