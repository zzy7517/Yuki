/*
 * What a Leader sees of the project's tasks (`ADR-0004`, `docs/project-leader.md`): every task of
 * the project that is not finished, from every chat and whoever made it, read whole through the
 * real `list_tasks` tool — pages that neither skip nor repeat — with each task's status, run,
 * what it waits for and whether the person is waited on said apart.
 *
 * - the scope is the host's to give, by the role the agent has in the turn, never the model's ask;
 * - an agent that leads another project, or this one in another chat, leads none in a turn;
 * - the global Leader sees every project, grouped, in the chat that is its door and nowhere else;
 * - a Leader's turn opens with one line of counts, and nobody else's does;
 * - reading wakes nobody and moves no mark.
 *
 * The model is a script; what its tools answer is read from the host.
 */
import type { ScriptedTurn } from "@botiverse/oar/testing";
import type {
  BoardTaskDetail,
  ProjectView,
  TaskArgs,
  TaskResults,
} from "@eta/client-contracts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { STANDING_SAID, standingOf } from "../src/tasks/standing";
import { until } from "./client";
import { toolsOf } from "./tools";
import { World, registryOf, runtimeOf } from "./world";

/* ---------------------------------------------------------------- the model */

/**
 * A model that does what its last line says:
 *
 * - `CALL <tool> [json]` calls that tool of its session and says what it was answered;
 * - `RAW` says its whole prompt back;
 * - anything else is answered with `ok: <that line>`.
 */
function brain() {
  const turn = async (said: ScriptedTurn) => {
    const tools = (await toolsOf(said))!;
    const last = said.input.trimEnd().split("\n").at(-1) ?? "";
    const call = /^CALL (\S+)(?: (.*))?$/.exec(last);
    if (call !== null) {
      const reply = await tools.call(
        call[1]!,
        call[2] === undefined ? {} : JSON.parse(call[2]),
      );
      said.say(reply.text);
      return;
    }
    if (last === "RAW") {
      said.say(said.input);
      return;
    }
    said.say(`ok: ${last}`);
  };
  return { runtime: runtimeOf("claude", turn) };
}

/* ---------------------------------------------------------------- helpers */

const folder = () => mkdtempSync(join(tmpdir(), "yuki-leader-tasks-"));

/** A new topic of a project, followed by the client; with nobody in it until a message names them. */
async function newTopic(
  world: World,
  projectId: string,
  name: string,
): Promise<string> {
  const { conversation } = await world.call<{ conversation: { id: string } }>(
    "conversations",
    "create",
    { projectId, name },
  );
  world.client.wire.subscribe(`conversations.${conversation.id}`);
  return conversation.id;
}

/** The task numbers a tool's answer lists (`- #12 [status] …`). */
const listed = (text: string): number[] =>
  [...text.matchAll(/(?:^|\n)- #(\d+) \[/g)].map((one) => Number(one[1]));

/** Say something in a chat and give the reply's text, when it is done. */
async function askIn(
  world: World,
  conversationId: string,
  text: string,
  mentions?: string[],
): Promise<string> {
  const sent = await world.send({
    conversationId,
    text,
    ...(mentions === undefined ? {} : { mentions }),
  });
  const reply = sent.replies.at(-1)!;
  await world.settled(conversationId, reply.id, "done");
  return (
    world.timeline(conversationId).find((row) => row.id === reply.id)?.text ??
    ""
  );
}

/** Read every page of a `list_tasks` listing, and give the pages' texts in order. */
async function readAll(
  world: World,
  args: Record<string, unknown>,
  conversationId: string,
  mentions?: string[],
): Promise<string[]> {
  const pages: string[] = [];
  let cursor: string | undefined;
  for (let at = 0; at < 20; at++) {
    const page = await askIn(
      world,
      conversationId,
      `CALL list_tasks ${JSON.stringify({
        view: "open",
        limit: 50,
        ...args,
        ...(cursor === undefined ? {} : { cursor }),
      })}`,
      mentions,
    );
    pages.push(page);
    const next = /call again with cursor "(\d+)"/.exec(page);
    if (next === null) return pages;
    cursor = next[1]!;
  }
  throw new Error("the list never ended");
}

interface Staged {
  ada: string;
  bob: string;
  cal: string;
  grace: string;
  p: ProjectView;
  q: ProjectView;
  repo: string;
  main: string;
  topic: string;
  qTopic: string;
  free: string;
  /** P's tasks by where they came from. */
  mainTasks: BoardTaskDetail[];
  topicTasks: BoardTaskDetail[];
  children: BoardTaskDetail[];
  direct: BoardTaskDetail[];
  backlog: BoardTaskDetail[];
  /** Q's. */
  elsewhere: BoardTaskDetail[];
  /** The ones of P that are finished or put away, and so are not work under way. */
  done: BoardTaskDetail[];
  cancelled: BoardTaskDetail[];
  archived: BoardTaskDetail[];
  parent: BoardTaskDetail;
  /** Every open task of P, by number. */
  open: Set<number>;
}

const titles = (prefix: string, count: number): string[] =>
  Array.from({ length: count }, (_, at) => `${prefix} ${at + 1}`);

/**
 * Two projects on one repository, P led by Ada and Q led by Bob; P with a main chat, a second
 * topic and more than 120 tasks from every kind of place; Cal a worker; Grace's free chat.
 */
async function stage(world: World): Promise<Staged> {
  const ada = (await world.agent("Ada")).id;
  const bob = (await world.agent("Bob")).id;
  const cal = (await world.agent("Cal")).id;
  const grace = (await world.agent("Grace")).id;
  const repo = folder();
  const create = (path: string, leaderAgentId: string) =>
    world.call<{ project: ProjectView }>("projects", "create", {
      path,
      leaderAgentId,
    });
  const { project: p } = await create(repo, ada);
  // Q is another project that works in the same repository.
  const { project: q } = await world.call<{ project: ProjectView }>(
    "projects",
    "createEmpty",
    { name: "Q", leaderAgentId: bob },
  );
  await world.call("projects", "addDirectory", { projectId: q.id, path: repo });
  const main = (
    await world.call<{ conversation: { id: string; name: string } }>(
      "conversations",
      "create",
      { projectId: p.id, name: "Main" },
    )
  ).conversation;
  const topic = (
    await world.call<{ conversation: { id: string; name: string } }>(
      "conversations",
      "create",
      { projectId: p.id, name: "Second topic" },
    )
  ).conversation;
  const qTopic = (
    await world.call<{ conversation: { id: string; name: string } }>(
      "conversations",
      "create",
      { projectId: q.id, name: "Q's topic" },
    )
  ).conversation;
  const free = (
    await world.call<{ conversation: { id: string; name: string } }>(
      "conversations",
      "create",
      { agentIds: [grace] },
    )
  ).conversation;
  for (const id of [main.id, topic.id, qTopic.id, free.id])
    world.client.wire.subscribe(`conversations.${id}`);

  const batch = async (args: TaskArgs["create"]) =>
    (await world.call<TaskResults["create"]>("tasks", "create", args)).tasks;
  const of = (prefix: string, count: number, assignee: string) =>
    titles(prefix, count).map((title) => ({ title, assignee }));
  const mainTasks = [
    ...(await batch({ conversationId: main.id, tasks: of("main", 40, ada) })),
    ...(await batch({ conversationId: main.id, tasks: of("cal", 20, cal) })),
  ];
  const topicTasks = await batch({
    conversationId: topic.id,
    tasks: of("topic", 30, ada),
  });
  const parent = topicTasks[1]!;
  const children = await batch({
    conversationId: topic.id,
    parent: parent.id,
    tasks: of("child", 3, cal),
  });
  const direct = await batch({ projectId: p.id, tasks: of("direct", 30, ada) });
  const backlog = await batch({
    projectId: p.id,
    status: "backlog",
    tasks: of("backlog", 10, ada),
  });
  const elsewhere = await batch({ projectId: q.id, tasks: of("q", 8, bob) });
  // Four made on the project's page, then said in a free chat: of this project, from elsewhere.
  for (const one of direct.slice(0, 4))
    await world.call("tasks", "link", {
      taskId: one.id,
      conversationId: free.id,
    });

  const move = async (tasks: BoardTaskDetail[], status: string) => {
    for (const one of tasks)
      await world.call("tasks", "update", { taskId: one.id, status });
  };
  await move(mainTasks.slice(0, 5), "in_progress");
  await move(mainTasks.slice(5, 9), "in_review");
  await move(mainTasks.slice(9, 11), "blocked");
  const done = mainTasks.slice(11, 16);
  const cancelled = mainTasks.slice(16, 19);
  await move(done, "done");
  await move(cancelled, "cancelled");
  const archived = [mainTasks[19]!, topicTasks[0]!];
  for (const one of archived)
    await world.call("tasks", "archive", { taskId: one.id });

  const open = new Set(
    [...mainTasks, ...topicTasks, ...children, ...direct, ...backlog]
      .filter(
        (one) =>
          !done.includes(one) &&
          !cancelled.includes(one) &&
          !archived.includes(one),
      )
      .map((one) => one.number),
  );
  return {
    ada,
    bob,
    cal,
    grace,
    p,
    q,
    repo,
    main: main.id,
    topic: topic.id,
    qTopic: qTopic.id,
    free: free.id,
    mainTasks,
    topicTasks,
    children,
    direct,
    backlog,
    elsewhere,
    done,
    cancelled,
    archived,
    parent,
    open,
  };
}

describe("a Leader's view of the project's tasks", () => {
  let world: World;
  const model = brain();
  afterEach(async () => {
    await world?.stop();
  });

  it("lists every open task of the project through pages that neither skip nor repeat, whoever made them and from which chat", async () => {
    world = await World.start({
      runtimes: registryOf(model.runtime),
      taskRuns: false,
    });
    const staged = await stage(world);
    expect(staged.open.size).toBeGreaterThan(120);

    const pages = await readAll(world, { scope: "leading" }, staged.main);
    // More than one page, none longer than asked, and each ends by saying how to read on.
    expect(pages.length).toBeGreaterThan(2);
    const numbers = pages.flatMap(listed);
    expect(pages.every((page) => listed(page).length <= 50)).toBe(true);
    expect(
      pages
        .slice(0, -1)
        .every((page) => /call again with cursor "\d+"/.test(page)),
    ).toBe(true);
    expect(pages.at(-1)).not.toMatch(/call again with cursor/);
    // Every open task once, and nothing else: not Q's, not what is finished or put away.
    expect(numbers.length).toBe(staged.open.size);
    expect(new Set(numbers)).toEqual(staged.open);
    for (const one of [
      ...staged.elsewhere,
      ...staged.done,
      ...staged.cancelled,
      ...staged.archived,
    ])
      expect(numbers).not.toContain(one.number);
    // The order is stable — by where the work stands, and there newest first — so reading it
    // all again gives the same pages.
    expect(await readAll(world, { scope: "leading" }, staged.main)).toEqual(
      pages,
    );
    expect(pages[0]).toMatch(
      new RegExp(
        `^Open tasks of the project "${staged.p.name}", from every chat of it and whoever made them: ${staged.open.size} \\(`,
      ),
    );
    expect(pages[0]).toMatch(new RegExp(`Showing 50, newest first\\.`));

    // The project's scope reads the same whole project; nothing of it is the Leader's own only.
    const byProject = (
      await readAll(world, { scope: "project" }, staged.main)
    ).flatMap(listed);
    expect(new Set(byProject)).toEqual(staged.open);
  }, 60000);

  it("keeps a chat's own list its own, and gives the whole project only to a Leader, by the role of the turn", async () => {
    world = await World.start({
      runtimes: registryOf(model.runtime),
      taskRuns: false,
    });
    const staged = await stage(world);
    const { main, topic, qTopic, free } = staged;

    // In a chat, a list with no scope is the chat's own: as it always was.
    const own = listed(
      await askIn(world, main, 'CALL list_tasks {"view":"open","limit":100}'),
    );
    const mainOpen = staged.mainTasks
      .filter((one) => staged.open.has(one.number))
      .map((one) => one.number);
    expect(own.sort((a, b) => a - b)).toEqual(mainOpen.sort((a, b) => a - b));
    const topicOwn = listed(
      await askIn(world, topic, 'CALL list_tasks {"view":"open","limit":100}'),
    );
    expect(topicOwn.sort((a, b) => a - b)).toEqual(
      [...staged.topicTasks, ...staged.children]
        .filter((one) => staged.open.has(one.number))
        .map((one) => one.number)
        .sort((a, b) => a - b),
    );
    // The Leader in another topic of the project still sees the whole project.
    expect(
      new Set(
        (await readAll(world, { scope: "leading" }, topic)).flatMap(listed),
      ),
    ).toEqual(staged.open);

    // A worker does not: in this project's chats it has what any agent there has, and no more.
    const refused = await askIn(
      world,
      topic,
      'CALL list_tasks {"scope":"leading","view":"open"}',
      [staged.cal],
    );
    expect(refused).toContain("you are not the Leader");
    expect(refused).toContain(
      "scope conversation, project or all is what you have",
    );
    expect(
      new Set(
        (
          await readAll(world, { scope: "project" }, topic, [staged.cal])
        ).flatMap(listed),
      ),
    ).toEqual(staged.open);

    // An agent that leads P is a worker in Q: there it has Q's, and not as a Leader.
    const inQ = await askIn(
      world,
      qTopic,
      'CALL list_tasks {"scope":"leading","view":"open"}',
      [staged.ada],
    );
    expect(inQ).toContain("you are not the Leader");
    const qOwn = listed(
      await askIn(
        world,
        qTopic,
        'CALL list_tasks {"scope":"project","view":"open"}',
        [staged.ada],
      ),
    );
    expect(qOwn.sort((a, b) => a - b)).toEqual(
      staged.elsewhere.map((one) => one.number).sort((a, b) => a - b),
    );

    // A free chat that is nobody's door gives no Leader's view; set as the global Leader's, it
    // gives every project's, grouped, each under the one who leads it.
    expect(
      await askIn(
        world,
        free,
        'CALL list_tasks {"scope":"leading","view":"open"}',
      ),
    ).toContain("you are nobody's Leader in this turn");
    await world.call("conversations", "setGlobalLeader", {
      conversationId: free,
    });
    const whole = await readAll(world, { scope: "leading" }, free);
    expect(whole[0]).toContain("Open tasks of the 2 projects you lead");
    expect(whole[0]).toContain(`Project "${staged.p.name}", led by Ada:`);
    expect(whole[0]).toContain(`Project "${staged.q.name}", led by Bob:`);
    // The projects' groups come in the order the host lists the projects, not mixed by number.
    expect(whole[0]!.indexOf(`Project "${staged.p.name}"`)).toBeLessThan(
      whole[0]!.indexOf(`Project "${staged.q.name}"`),
    );
    const every = new Set(whole.flatMap(listed));
    expect(every).toEqual(
      new Set([...staged.open, ...staged.elsewhere.map((one) => one.number)]),
    );

    // The Leader changed: a message that names nobody is Cal's now, and what was Ada's as Leader
    // is refused her, in the same chat, at once.
    await world.call("projects", "setLeader", {
      projectId: staged.p.id,
      agentId: staged.cal,
    });
    const now = await askIn(
      world,
      main,
      'CALL list_tasks {"scope":"leading","view":"open"}',
    );
    expect(listed(now).length).toBeGreaterThan(0);
    expect(now).toMatch(/^Open tasks of the project /);
    expect(
      await askIn(
        world,
        main,
        'CALL list_tasks {"scope":"leading","view":"open"}',
        [staged.ada],
      ),
    ).toContain("you are not the Leader");
  }, 60000);

  it("says status, run, what a task waits for and whether the person is waited on, each apart, and leaves what is finished out", async () => {
    world = await World.start({
      runtimes: registryOf(model.runtime),
      taskRuns: false,
    });
    const staged = await stage(world);
    const { main } = staged;

    // Strictly in progress: the status alone, with nothing of the other standings among them.
    const strict = await askIn(
      world,
      main,
      'CALL list_tasks {"scope":"leading","view":"open","status":"in_progress","limit":100}',
    );
    expect(listed(strict).sort((a, b) => a - b)).toEqual(
      staged.mainTasks
        .slice(0, 5)
        .map((one) => one.number)
        .sort((a, b) => a - b),
    );
    expect(strict).toContain("(in progress with no run under way 5)");
    // A task in progress with no run is not said to be running.
    expect(strict).toContain("In progress with no run under way");
    expect(strict).not.toContain("Running (");

    const all = (await readAll(world, { scope: "leading" }, main)).join("\n");
    // Grouped by where the work stands, in the order of the standings. The main chat's tasks
    // hold one of each standing in one page.
    const mainPage = await askIn(
      world,
      main,
      'CALL list_tasks {"scope":"leading","view":"open","search":"main","limit":100}',
    );
    const at = (standing: keyof typeof STANDING_SAID) =>
      mainPage.indexOf(`${STANDING_SAID[standing]} (`);
    // What waits on something comes before work merely not started: waiting, then acceptance,
    // then in progress with no run, then to do.
    for (const standing of ["idle", "review", "waiting", "todo"] as const)
      expect(at(standing)).toBeGreaterThan(0);
    expect(at("waiting")).toBeLessThan(at("review"));
    expect(at("review")).toBeLessThan(at("idle"));
    expect(at("idle")).toBeLessThan(at("todo"));
    expect(mainPage).not.toContain("Backlog (");
    expect(all).toContain("Backlog (");
    // Within a group, newest first.
    const todoAt = at("todo");
    expect(listed(mainPage.slice(todoAt))).toEqual(
      [...listed(mainPage.slice(todoAt))].sort((a, b) => b - a),
    );
    // Blocked is said as what it waits for, apart from the status.
    const blocked = all
      .split("\n")
      .find((line) => line.startsWith(`- #${staged.mainTasks[9]!.number} [`));
    expect(blocked).toContain("[blocked]");
    expect(blocked).toMatch(/ — blocked — /);
    // A parent does not run, and counts its subtasks; each says whose it is.
    expect(all).toMatch(
      new RegExp(
        `- #${staged.parent.number} \\[todo\\] .* — does not run itself: its status is its subtasks' — subtasks 0/3 done — `,
      ),
    );
    for (const one of staged.children)
      expect(all).toContain(`subtask of #${staged.parent.number}`);
    // One made on the project's page and said in a free chat is the project's, and says where.
    const linked = all
      .split("\n")
      .find((line) => line.startsWith(`- #${staged.direct[0]!.number} [`));
    expect(linked).toContain(`said in the chat "`);

    // Asking for closed work in this view is a refusal, and finished work never gets in.
    expect(
      await askIn(
        world,
        main,
        'CALL list_tasks {"scope":"leading","view":"open","include_closed":true}',
      ),
    ).toContain('view "open" lists work that is not finished');
    expect(
      await askIn(world, main, 'CALL list_tasks {"view":"bogus"}'),
    ).toContain('view is "open"');
    // A cursor past the end says so, and one that is no number is refused.
    expect(
      await askIn(
        world,
        main,
        'CALL list_tasks {"scope":"leading","view":"open","cursor":"1"}',
      ),
    ).toContain("Nothing comes after that cursor");
    expect(
      await askIn(
        world,
        main,
        'CALL list_tasks {"scope":"leading","view":"open","cursor":"x"}',
      ),
    ).toContain("cursor is the number a page of this list ended with");
    expect(
      await askIn(world, main, 'CALL list_tasks {"scope":"mine"}'),
    ).toContain("scope is conversation, project, leading or all");

    // The plain list is as it was, and says when it is not all of what matches.
    const plain = await askIn(
      world,
      main,
      'CALL list_tasks {"scope":"project"}',
    );
    expect(plain).toMatch(/^20 tasks:\n/);
    expect(plain).toContain(
      `(${staged.open.size - 20} more match and are not listed: call again with view "open"`,
    );
    const some = await askIn(
      world,
      main,
      'CALL list_tasks {"scope":"project","search":"main 2","status":"todo","limit":100}',
    );
    // (The plain list's lines have no dash in front.)
    const plainNumbers = [...some.matchAll(/(?:^|\n)#(\d+) \[/g)].map((one) =>
      Number(one[1]),
    );
    expect(plainNumbers.sort((a, b) => a - b)).toEqual(
      staged.mainTasks
        .slice(20, 29)
        .map((one) => one.number)
        .sort((a, b) => a - b),
    );
  }, 60000);

  it("opens a Leader's turns with one line of counts and no other turn's, and the lists say who leads what and who is busy", async () => {
    world = await World.start({
      runtimes: registryOf(model.runtime),
      taskRuns: false,
    });
    const staged = await stage(world);
    const { main, free, qTopic } = staged;
    // Chats of their own for each turn read whole: a prompt repeats what was said in the chat
    // before, and an echoed prompt would be read as the next one's.
    const adaTopic = await newTopic(world, staged.p.id, "Ada's second");
    const calTopic = await newTopic(world, staged.p.id, "Cal's own");

    // The Leader's turn, in the main chat and in another topic of the project.
    for (const chat of [main, adaTopic]) {
      const prompt = await askIn(world, chat, "RAW");
      expect(prompt).toContain(
        `[project tasks — "${staged.p.name}": every open task of the project`,
      );
      expect(prompt).toContain(
        `${staged.open.size} open: in progress 5, in review 4, blocked 2`,
      );
      expect(prompt).toContain(
        "runs under way 0, queued 0, last run failed or interrupted 0",
      );
      expect(prompt).toContain(
        'call list_tasks with view "open" and scope "leading"',
      );
    }
    // A worker's turn in the same chats: nothing of it.
    expect(await askIn(world, calTopic, "RAW", [staged.cal])).not.toContain(
      "[project tasks",
    );
    // A free chat that is not the door; and the door, for the global Leader: every project.
    expect(await askIn(world, free, "RAW")).not.toContain("[project tasks");
    expect(await askIn(world, free, "RAW")).not.toContain("[projects —");
    await world.call("conversations", "setGlobalLeader", {
      conversationId: free,
    });
    const door = await askIn(world, free, "RAW");
    expect(door).toContain("[projects — you are the global Leader");
    expect(door).toContain(`"${staged.p.name}" (led by Ada)`);
    expect(door).toContain(`"${staged.q.name}" (led by Bob)`);
    expect(door).toContain(`In all: ${staged.open.size + 8} open, 0 running`);
    // Who leads what, and where each is working: read while Ada's own turn is under way.
    const agents = await askIn(world, qTopic, "CALL list_agents {}", [
      staged.ada,
    ]);
    const adaLine = agents
      .split("\n")
      .find((line) => line.includes(`(${staged.ada})`));
    expect(adaLine).toContain(`Leader of "${staged.p.name}"`);
    expect(adaLine).toMatch(/working in the chat "Q's topic" of ".*" now/);
    expect(agents).toContain(
      "global Leader, in the free chat that is its door",
    );
    const projects = await askIn(world, qTopic, "CALL list_projects {}", [
      staged.ada,
    ]);
    expect(projects).toContain(`led by Ada (${staged.ada})`);

    // Reading wakes nobody and moves no mark: the board and the person's inbox are as they were.
    const tasksNow =
      "SELECT id, status, archived_at, updated_at FROM task ORDER BY id";
    const before = world.host.store.all(tasksNow);
    const inbox =
      "SELECT id, unread, archived, snooze_until, held FROM inbox_item ORDER BY id";
    const inboxBefore = JSON.stringify(world.host.store.all(inbox));
    await readAll(world, { scope: "project" }, main);
    expect(world.host.store.all(tasksNow)).toEqual(before);
    expect(JSON.stringify(world.host.store.all(inbox))).toBe(inboxBefore);

    // The Leader changed: the line follows the project's setting, not the session. A message that
    // names nobody is Cal's now, and Ada — still in the chat, no longer its Leader — gets none.
    await world.call("projects", "setLeader", {
      projectId: staged.p.id,
      agentId: staged.cal,
    });
    const after = await newTopic(world, staged.p.id, "After the change");
    expect(await askIn(world, after, "RAW")).toContain(
      `[project tasks — "${staged.p.name}"`,
    );
    const afterNamed = await newTopic(
      world,
      staged.p.id,
      "After the change, Ada named",
    );
    expect(await askIn(world, afterNamed, "RAW", [staged.ada])).not.toContain(
      "[project tasks",
    );
  }, 60000);

  it("reads a task's standing off its status, its run and what it waits for", () => {
    const task = (fields: object) =>
      standingOf({ status: "todo", runStatus: null, ...fields });
    // Finished is finished, whatever its last run did.
    expect(task({ status: "done", runStatus: "failed" })).toBeUndefined();
    expect(task({ status: "cancelled" })).toBeUndefined();
    // The run says running, not the status alone.
    expect(task({ status: "in_progress", runStatus: "running" })).toBe(
      "running",
    );
    expect(task({ status: "in_progress", runStatus: "starting" })).toBe(
      "running",
    );
    expect(task({ status: "in_progress", runStatus: null })).toBe("idle");
    expect(task({ status: "in_progress", runStatus: "completed" })).toBe(
      "idle",
    );
    expect(task({ status: "in_progress", runStatus: "queued" })).toBe("queued");
    // Waiting comes before the rest: a task queued behind a dependency waits.
    expect(
      task({ status: "in_progress", runStatus: "queued", waitingOn: [{}] }),
    ).toBe("queued");
    expect(task({ status: "todo", waitingOn: [{}] })).toBe("waiting");
    expect(task({ status: "blocked" })).toBe("waiting");
    expect(task({ status: "in_review" })).toBe("review");
    // A run that ended badly says so, until something moves the task on.
    expect(task({ status: "in_progress", runStatus: "failed" })).toBe("failed");
    expect(task({ status: "todo", runStatus: "interrupted" })).toBe("failed");
    expect(task({ status: "in_review", runStatus: "failed" })).toBe("review");
    expect(task({ status: "todo", runStatus: "completed" })).toBe("todo");
    expect(task({ status: "backlog" })).toBe("backlog");
  });
});
