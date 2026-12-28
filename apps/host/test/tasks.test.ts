/*
 * The task board over the wire (`tasks/`): tasks made, moved, linked, commented
 * on and put away by hand. The host here is started with runs off, so nothing starts one: runs are
 * `task-runs.test.ts`.
 */
import { sqlNumber, sqlText, rowOf } from "@yuki/host-core/store";
import { expectPresent } from "../../../test/expect-present";
import type {
  BoardTaskDetail,
  ConversationResults,
  ProjectResults,
  ProjectView,
  TaskActivityView,
  TaskBoardSettings,
  TaskDetailSections,
  TaskListSections,
  TaskResults,
} from "@yuki/client-contracts";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Projects } from "../src/projects";
import { connect, section, until } from "./client";
import { CLAUDE, World, refused, registryOf } from "./world";

const DAY = 24 * 60 * 60 * 1000;

/* ---------------------------------------------------------------- reading */

/** The board: the tasks on it, as the client holds them. */
const listed = (world: World) =>
  section<TaskListSections["list"]>(world.client, "tasks", "list") ?? [];

/** The tasks put away, the one archived last first. */
const archived = (world: World) =>
  section<TaskListSections["archived"]>(world.client, "tasks", "archived") ??
  [];

const settings = (world: World) =>
  section<TaskBoardSettings>(world.client, "tasks", "settings");

/** The page the client holds for a task, as it stands now. */
const held = (world: World, id: string): BoardTaskDetail | undefined =>
  section<TaskDetailSections["task"]>(world.client, `tasks.${id}`, "task");

/** A task's page, once the client follows it. */
async function page(world: World, id: string): Promise<BoardTaskDetail> {
  world.client.wire.subscribe(`tasks.${id}`);
  await until(() => held(world, id) !== undefined, `the page of task ${id}`);
  return expectPresent(held(world, id));
}

const activity = (world: World, id: string): TaskActivityView[] =>
  section<TaskDetailSections["activity"]>(
    world.client,
    `tasks.${id}`,
    "activity",
  ) ?? [];

/** Wait until the board shows `count` tasks, and give it. */
async function board(world: World, count: number) {
  await until(
    () => listed(world).length === count,
    `the board to show ${count} task(s) (it shows ${listed(world).length})`,
  );
  return listed(world);
}

/** Wait until `count` tasks are put away, and give them. */
async function putAway(world: World, count: number) {
  await until(
    () => archived(world).length === count,
    `${count} task(s) to be put away (${archived(world).length} are)`,
  );
  return archived(world);
}

/** Wait until the task's page says `status`, and give the page. */
async function statusOf(world: World, id: string, status: string) {
  await until(
    () => held(world, id)?.status === status,
    `task ${id} to read ${status} (it reads ${held(world, id)?.status})`,
  );
  return expectPresent(held(world, id));
}

/** Wait until the task's timeline holds `count` entries, and give it. */
async function timeline(world: World, id: string, count: number) {
  await until(
    () => activity(world, id).length === count,
    `the timeline of task ${id} to hold ${count} entries (it holds ${activity(world, id).length})`,
  );
  return activity(world, id);
}

const ids = (tasks: readonly { id: string }[]) => tasks.map((task) => task.id);

/** How many tasks are put away, as the base knows: what a sweep wrote, before any frame of it. */
const putAwayRows = (world: World) =>
  world.host.store.readValue(
    sqlNumber,
    "SELECT COUNT(*) FROM task WHERE archived_at IS NOT NULL",
  );

/* ---------------------------------------------------------------- writing */

/** The calls a page makes, with what a page may send: a test also sends what it should not. */
const make = (world: World, args: Record<string, unknown>) =>
  world.call<TaskResults["create"]>("tasks", "create", args);
const update = (
  world: World,
  taskId: string,
  fields: Record<string, unknown>,
) =>
  world.call<TaskResults["update"]>("tasks", "update", { taskId, ...fields });
const archive = (world: World, taskId: string) =>
  world.call<TaskResults["archive"]>("tasks", "archive", { taskId });
const where = (world: World, args: Record<string, unknown>) =>
  world.call<TaskResults["workspaceFor"]>("tasks", "workspaceFor", args);

/** An agent, a directory for a project, and a group the agent is in. */
async function place(world: World, name = "Ada") {
  const agent = await world.agent(name);
  const dir = join(world.dataDir, "code");
  mkdirSync(dir, { recursive: true });
  const { project } = await world.project(dir);
  const conversation = await world.conversation(project.id, [agent.id]);
  return { agent, dir, project, conversation };
}

/** Three directories on this machine, as projects: `web`, `api` and `other`. */
async function threeProjects(
  world: World,
): Promise<(ProjectView | undefined)[]> {
  const made: ProjectView[] = [];
  for (const name of ["web", "api", "other"]) {
    const dir = join(world.dataDir, name);
    mkdirSync(dir, { recursive: true });
    made.push((await world.project(dir)).project);
  }
  return made;
}

/** What the board keeps before the user says: a finished task seven days quiet is put away. */
const DEFAULTS: TaskBoardSettings = {
  archiveAfterDays: 7,
  reactToResults: false,
  autoAnswerAsks: false,
  createTasksDirectly: false,
  dispatchTiers: {},
  dispatchTiersByHost: {},
  dispatchPrompt: "",
  branchPrefix: "yuki",
  defaultBugReviewer: null,
  defaultBugReviewerByHost: {},
  draftTimeout: { enabled: false, minutes: 10, action: "discard" },
};

describe("the task board", () => {
  it("syncs unread task replies across windows without changing review status", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      const { agent, conversation } = await place(world);
      const { tasks } = await make(world, {
        conversationId: conversation.id,
        tasks: ["First", "Second"].map((title) => ({
          title,
          assignee: agent.id,
        })),
      });
      const first = expectPresent(tasks[0]);
      const second = expectPresent(tasks[1]);
      const chat = expectPresent(first.executionConversationId);
      const unread = () =>
        section<Record<string, number>>(world.client, "taskChats", "unread");
      const actor = { kind: "agent", agentId: agent.id } as const;
      const { board: taskBoard } = world.host.product.tasks;
      await taskBoard.postMessage(first.id, "First reply", actor);
      await taskBoard.postMessage(first.id, "Second reply", actor);
      await taskBoard.postMessage(second.id, "Separate reply", actor);
      await update(world, first.id, { status: "in_review" });
      await world.follow("taskChats");
      expect(unread()).toEqual({ [first.id]: 2, [second.id]: 1 });

      await world.follow(`conversations.${chat}`);
      const replies = world
        .timeline(chat)
        .filter((row) => row.author === "agent");
      await world.call("conversations", "read", {
        conversationId: chat,
        seq: expectPresent(replies[0]).seq,
      });
      expect(unread()).toEqual({ [first.id]: 1, [second.id]: 1 });
      // A second window sees the existing counts in hello. Its read must reach this sidebar.
      const reader = connect(
        `${world.host.url.replace("http://", "ws://")}/ws`,
      );
      try {
        await reader.greeted;
        expect(section(reader, "taskChats", "unread")).toEqual(unread());
        await reader.call("conversations", "read", {
          conversationId: chat,
          seq: expectPresent(replies[1]).seq,
        });
        await until(
          () => unread()?.[first.id] === undefined,
          "the other window's read",
        );
      } finally {
        reader.close();
      }
      expect(unread()).toEqual({ [second.id]: 1 });
      expect(listed(world).find((row) => row.id === first.id)?.status).toBe(
        "in_review",
      );
      await archive(world, second.id);
      expect(unread()).toEqual({});
    } finally {
      await world.stop();
    }
  });

  it("keeps distinct PR links on one task across restarts and deletes them with it", async () => {
    const options = { runtimes: registryOf(CLAUDE), taskRuns: false };
    let world = await World.start(options);
    try {
      const { agent, project } = await place(world);
      const { tasks } = await make(world, {
        projectId: project.id,
        tasks: ["First", "Second"].map((title) => ({
          title,
          assignee: agent.id,
        })),
      });
      const taskId = expectPresent(tasks[0]).id;
      const second = expectPresent(tasks[1]).id;
      const one = "https://github.com/org/demo/pull/12";
      const two = "https://github.com/org/lib/pull/12";
      const link = async (url: string, remove = false) =>
        world.call("tasks", "linkPullRequest", { taskId, url, remove });
      const original = await page(world, taskId);
      await page(world, second);
      await refused(
        link("https://user:secret@github.com/org/demo/pull/12"),
        "bad_args",
      );
      expect(
        await link("https://github.com/Org/Demo/pull/12/?x=1#issue"),
      ).toEqual({ url: one });
      await link(two);
      await link(one);
      await until(
        () => held(world, taskId)?.pullRequestLinks?.length === 2,
        "both PRs",
      );
      expect(held(world, taskId)).toEqual({
        ...original,
        pullRequestLinks: [one, two],
      });
      expect(held(world, second)?.pullRequestLinks ?? []).toEqual([]);
      await refused(
        world.call("taskWorkspace", "pullRequest", {
          taskId: second,
          linkedUrl: one,
        }),
        "bad_args",
      );
      await refused(
        world.call("taskWorkspace", "pullRequest", {
          taskId,
          branch: "topic",
          linkedUrl: one,
        }),
        "bad_args",
      );
      await world.halt();
      world = await World.start({ ...options, dataDir: world.dataDir });
      const restored = await page(world, taskId);
      expect(restored.pullRequestLinks).toEqual([one, two]);
      await link(one, true);
      await link(one, true);
      await until(
        () => held(world, taskId)?.pullRequestLinks?.length === 1,
        "one PR",
      );
      expect(held(world, taskId)?.pullRequestLinks).toEqual([two]);
      const { board: taskBoard } = world.host.product.tasks;
      for (let i = 1; i < 32; i += 1) {
        taskBoard.linkPullRequest(
          taskId,
          `https://github.com/org/other/pull/${i}`,
        );
      }
      await link(two);
      await refused(link(one), "limit_reached");
      expect(taskBoard.detail(taskId)?.pullRequestLinks).toHaveLength(32);
      await update(world, taskId, { status: "done" });
      await refused(link(two, true), "read_only");
      await world.call("tasks", "delete", { taskId });
      expect(
        world.host.store.readValue(
          sqlNumber,
          "SELECT count(*) FROM task_pull_request",
        ),
      ).toBe(0);
    } finally {
      await world.stop();
    }
  });

  it("refuses a project archived while probing the task workspace", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      const { agent, project } = await place(world);
      const { tasks } = world.host.product;
      const projects = new Projects(world.host.store);
      vi.spyOn(tasks, "workspaceIn").mockImplementationOnce(async () => {
        projects.update(project.id, { archived: true });
        return "local";
      });
      await refused(
        make(world, {
          projectId: project.id,
          tasks: [{ title: "Late", assignee: agent.id }],
        }),
        "project_required",
      );
      expect(tasks.board.list()).toHaveLength(0);
    } finally {
      await world.stop();
    }
  });

  it("splits review around later, ignores edits and resets intervals on reopening", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      const { agent, project } = await place(world);
      const {
        tasks: [task],
      } = await make(world, {
        projectId: project.id,
        tasks: [{ title: "Review", assignee: agent.id }],
      });
      const id = expectPresent(task).id;
      await page(world, id);
      const move = async (status: "in_review" | "later" | "done" | "todo") => {
        await update(world, id, { status });
        await statusOf(world, id, status);
        await until(
          () => listed(world)[0]?.status === status,
          `board status ${status}`,
        );
        return expectPresent(
          activity(world, id).findLast((a) => a.kind === "status"),
        ).createdAt;
      };
      const first = await move("in_review");
      const parked = await move("later");
      expect(listed(world)[0]?.waitPeriods).toEqual([
        { status: "in_review", start: first, end: parked },
        { status: "later", start: parked },
      ]);
      await update(world, id, { title: "Revised" });
      const resumed = await move("in_review");
      const done = await move("done");
      const expected = [
        { status: "in_review", start: first, end: parked },
        { status: "later", start: parked, end: resumed },
        { status: "in_review", start: resumed, end: done },
      ];
      expect(listed(world)[0]?.waitPeriods).toEqual(expected);
      await archive(world, id);
      expect((await putAway(world, 1))[0]?.waitPeriods).toEqual(expected);
      await move("todo");
      await move("done");
      expect(listed(world)[0]?.waitPeriods).toBeUndefined();
      const latest = await move("in_review");
      expect(listed(world)[0]?.waitPeriods).toEqual([
        { status: "in_review", start: latest },
      ]);
    } finally {
      await world.stop();
    }
  });

  it("keeps the completion timestamp through edits and archive, dropping it on reopen", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      const { agent, project } = await place(world);
      const {
        tasks: [task],
      } = await make(world, {
        projectId: project.id,
        tasks: [{ title: "Ship", assignee: agent.id }],
      });
      const id = expectPresent(task).id;
      await page(world, id);
      await update(world, id, { status: "done" });
      await statusOf(world, id, "done");
      const at = activity(world, id).find(
        (entry) => entry.kind === "status",
      )?.createdAt;
      expect(at).toBeTypeOf("number");
      expect(listed(world)[0]?.completedAt).toBe(at);
      await update(world, id, { title: "Shipped" });
      await archive(world, id);
      expect((await putAway(world, 1))[0]?.completedAt).toBe(at);
      await update(world, id, { status: "todo" });
      expect((await board(world, 1))[0]?.completedAt).toBeUndefined();
    } finally {
      await world.stop();
    }
  });

  it("makes a task only with a project, an executor and a starting status", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      const { agent, project, conversation } = await place(world);
      const one = (title: string, assignee = agent.id) => [{ title, assignee }];
      const inGroup = { conversationId: conversation.id };

      // Nowhere to work in: no conversation in a project, and no parent to take one from.
      await expect(make(world, { tasks: one("Nowhere") })).rejects.toThrow(
        /a task needs a project to work in/u,
      );
      // An executor that is not there, or not named.
      await expect(
        make(world, { ...inGroup, tasks: one("For nobody", "nobody") }),
      ).rejects.toThrow(
        /no agent is "nobody" \(assignee is an agent's name or id\)/u,
      );
      await expect(
        make(world, { ...inGroup, tasks: one("For nobody", " ") }),
      ).rejects.toThrow(/needs assignee/u);
      // An agent that is not the bot's own can still be the one who does the task.
      const outsider = await world.agent("Grace");
      const { tasks: outside } = await make(world, {
        ...inGroup,
        tasks: one("Outsider", outsider.id),
      });
      expect(outside[0]?.assigneeAgentId).toBe(outsider.id);
      // Only todo and backlog are statuses a task can start in.
      for (const status of ["done", "in_progress", "later", "cancelled"]) {
        await expect(
          make(world, { ...inGroup, status, tasks: one(`Not ${status}`) }),
        ).rejects.toThrow(
          new RegExp(`a new task starts in todo or backlog, not ${status}`),
        );
      }
      await expect(
        make(world, { ...inGroup, status: "bogus", tasks: one("Bogus") }),
      ).rejects.toThrow(/status must be one of backlog, todo, in_progress/u);
      // A batch that is not a list, or a task without a title.
      await expect(
        world.call("tasks", "create", { tasks: "one" }),
      ).rejects.toThrow(/tasks must be a list of at least one/u);
      await expect(
        world.call("tasks", "create", {
          ...inGroup,
          tasks: [{ assignee: agent.id }],
        }),
      ).rejects.toThrow(/needs title/u);
      // A task of the batch can only point at one before it.
      await expect(
        make(world, {
          ...inGroup,
          tasks: [
            { title: "First", assignee: agent.id, under: 1 },
            { title: "Second", assignee: agent.id },
          ],
        }),
      ).rejects.toThrow(
        /task 1 can only point at a task before it in the batch, not 2/u,
      );
      // The outsider's task stayed: a refused batch after it adds nothing else.
      expect(listed(world).map((row) => row.title)).toEqual(["Outsider"]);

      // An agent's name names it as its id does, not caring about case or room around it.
      const { tasks } = await make(world, {
        ...inGroup,
        tasks: [
          {
            title: " By name ",
            description: "What is to be done.",
            assignee: "ada",
          },
        ],
      });
      const task = expectPresent(tasks[0]);
      expect(task).toMatchObject({
        number: 2,
        title: "By name",
        description: "What is to be done.",
        status: "todo",
        createdBy: { kind: "user", agentId: null },
        assigneeAgentId: agent.id,
        conversationId: conversation.id,
        originConversationId: conversation.id,
        projectId: project.id,
        // Not a git repository: the executor works in the directory itself, and no worktree is
        // made until a run makes it.
        workspaceMode: "local",
        workspace: { mode: "local", base: null, path: null, branch: null },
        // Nothing has run.
        runStatus: null,
        runStartedAt: null,
        runs: [],
        artifacts: [],
        // Nothing waits for it, it waits for nothing, nothing is under it.
        dependsOn: [],
        waitingOn: [],
        dependents: [],
        children: [],
        ancestors: [],
        parentId: null,
        subtasks: null,
        comments: 0,
        archivedAt: null,
        archivedBy: null,
      });
      expect(task.createdAt).toBeGreaterThan(0);
      expect(task.createdAt).toBe(task.updatedAt);

      // The board shows it, and its page's first entry says it was made, and how.
      expect(ids(await board(world, 2))).toEqual([
        task.id,
        expectPresent(outside[0]).id,
      ]);
      expect(
        (await world.call<TaskResults["list"]>("tasks", "list", {})).tasks,
      ).toEqual(listed(world));
      await page(world, task.id);
      expect(await timeline(world, task.id, 1)).toEqual([
        expect.objectContaining({
          kind: "created",
          runId: null,
          actor: { kind: "user", agentId: null },
          body: null,
          data: { status: "todo" },
        }),
      ]);
    } finally {
      await world.stop();
    }
  });

  it("leaves nothing of a batch that is refused halfway", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      const { agent, conversation } = await place(world);
      // A whole, and a task that waits for it.
      const { tasks } = await make(world, {
        conversationId: conversation.id,
        tasks: [
          { title: "Whole", assignee: agent.id },
          { title: "Waits", assignee: agent.id, after: [0] },
        ],
      });
      const [whole, waits] = tasks;
      await Promise.all(tasks.map((task) => page(world, task.id)));
      const rows = () => [
        world.host.store.readValue(sqlNumber, "SELECT COUNT(*) FROM task"),
        world.host.store.readValue(
          sqlNumber,
          "SELECT COUNT(*) FROM task_activity",
        ),
        world.host.store.readValue(
          sqlNumber,
          "SELECT COUNT(*) FROM task_dependency",
        ),
      ];
      const before = rows();
      const told: string[] = [];
      const hear = world.host.product.tasks.board.onChange((change) => {
        told.push(`${change.kind}:${change.taskId}`);
      });

      // The second task of a batch closes a circle of waiting through the tree, which only shows
      // while the batch is written: a part of the whole waits for what waits for the whole. The
      // first task was made by then, and goes with it.
      await expect(
        make(world, {
          parent: expectPresent(whole).id,
          tasks: [
            { title: "Part one", assignee: agent.id },
            {
              title: "Part two",
              assignee: agent.id,
              dependsOn: [{ task: expectPresent(waits).id }],
            },
          ],
        }),
      ).rejects.toThrow(
        /#4 "Part two" cannot wait for #2 "Waits": that would close a cycle, #4 → #2 → #4/u,
      );
      // No task, no entry, no edge: not of the task that would have gone in first.
      expect(rows()).toEqual(before);
      expect(told).toEqual([]);
      expect(held(world, expectPresent(whole).id)).toMatchObject({
        subtasks: null,
        children: [],
      });
      expect(held(world, expectPresent(waits).id)).toMatchObject({
        dependsOn: [
          expect.objectContaining({ taskId: expectPresent(whole).id }),
        ],
      });
      expect(
        Object.keys(world.client.state().targets).filter((target) =>
          target.startsWith("tasks."),
        ),
      ).toEqual([
        `tasks.${expectPresent(whole).id}`,
        `tasks.${expectPresent(waits).id}`,
      ]);
      // The numbers they would have had are not used up.
      const [next] = (
        await make(world, {
          conversationId: conversation.id,
          tasks: [{ title: "Third", assignee: agent.id }],
        })
      ).tasks;
      expect(expectPresent(next).number).toBe(3);
      hear();
    } finally {
      await world.stop();
    }
  });

  it("shows the board by what was touched last, and what is put away by what was put away last", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      const { agent, conversation } = await place(world);
      const { tasks } = await make(world, {
        conversationId: conversation.id,
        tasks: ["First", "Second", "Third"].map((title) => ({
          title,
          assignee: agent.id,
        })),
      });
      const [first, second, third] = tasks;
      await Promise.all(tasks.map((task) => page(world, task.id)));
      /** Let the clock move on, so that what is written next is written later. */
      const moment = async () => {
        const at = Date.now();
        await until(() => Date.now() > at, "the clock to move on");
      };
      /** Wait until the board reads, first to last, as `order` does. */
      const inOrder = async (...order: readonly { id: string }[]) => {
        const expected = ids([...order]);
        await until(
          () => ids(listed(world)).join() === expected.join(),
          `the board to read ${expected.join()} (it reads ${ids(listed(world)).join()})`,
        );
      };
      const listedWith = async (archived: string) =>
        ids(
          (
            await world.call<TaskResults["list"]>("tasks", "list", {
              archived,
            })
          ).tasks,
        );

      // Made together, the last made is first.
      await inOrder(
        expectPresent(third),
        expectPresent(second),
        expectPresent(first),
      );
      // What was touched last is first: a change…
      await moment();
      await update(world, expectPresent(first).id, { title: "Renamed" });
      await inOrder(
        expectPresent(first),
        expectPresent(third),
        expectPresent(second),
      );
      // …a word on it…
      await moment();
      await world.sendTask(expectPresent(third).id, { text: "Look here." });
      await inOrder(
        expectPresent(third),
        expectPresent(first),
        expectPresent(second),
      );
      // …a step under it, which touches the parent with it: both come ahead of the rest. (They
      // are written in one write, so which of the two is first is the clock's.)
      await moment();
      const [step] = (
        await make(world, {
          parent: expectPresent(second).id,
          tasks: [{ title: "Step", assignee: agent.id }],
        })
      ).tasks;
      await until(
        () =>
          ids(listed(world)).slice(2).join(",") ===
          ids([expectPresent(third), expectPresent(first)]).join(","),
        `the second and its step to come first (the board reads ${ids(listed(world)).join()})`,
      );
      // …and an edge, which touches the one that waits and not the one waited for.
      await moment();
      await update(world, expectPresent(second).id, {
        description: "With a step under it.",
      });
      await inOrder(
        expectPresent(second),
        expectPresent(step),
        expectPresent(third),
        expectPresent(first),
      );
      await moment();
      await world.call("tasks", "addDependency", {
        taskId: expectPresent(first).id,
        dependsOn: expectPresent(third).id,
      });
      await inOrder(
        expectPresent(first),
        expectPresent(second),
        expectPresent(step),
        expectPresent(third),
      );

      // What is put away is the one put away last first; the board keeps its own order.
      await archive(world, expectPresent(third).id);
      await moment();
      await archive(world, expectPresent(first).id);
      await until(
        () =>
          ids(archived(world)).join(",") ===
          ids([expectPresent(first), expectPresent(third)]).join(","),
        "what is put away to read the first, then the third",
      );
      await inOrder(expectPresent(second), expectPresent(step));
      expect(await listedWith("only")).toEqual(
        ids([expectPresent(first), expectPresent(third)]),
      );
      // Both together are one list by what was touched last, put away or not.
      expect(await listedWith("include")).toEqual(
        ids([
          expectPresent(first),
          expectPresent(third),
          expectPresent(second),
          expectPresent(step),
        ]),
      );
    } finally {
      await world.stop();
    }
  });

  it("shows the board, what is put away, and each task's page", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      const { agent, project, conversation } = await place(world);
      const { tasks } = await make(world, {
        conversationId: conversation.id,
        tasks: [
          {
            title: "First",
            assignee: agent.id,
            description: "What is to be done.",
          },
          { title: "Second", assignee: agent.id, after: [0] },
        ],
      });
      const [first, second] = tasks;
      await Promise.all(tasks.map((task) => page(world, task.id)));
      await world.sendTask(expectPresent(first).id, {
        text: "Look here.",
        clientId: "c-1",
        mentions: [agent.id],
      });
      const { task: put } = await archive(world, expectPresent(first).id);
      await putAway(world, 1);
      await until(
        () => held(world, expectPresent(first).id)?.comments === 1,
        "the page to count the comment",
      );

      const at = expect.any(Number);
      const mine = {
        lastActivityAt: at,
        createdBy: { kind: "user", agentId: null },
        assigneeAgentId: agent.id,
        conversationId: conversation.id,
        originConversationId: conversation.id,
        // Said on the board's rows too, so a page can pick a project's tasks out.
        projectId: project.id,
        machineId: project.machineId,
        projectIds: [project.id],
        directoryIds: [project.primaryDirectoryId],
        workspaceMode: "local",
        runId: null,
        runStatus: null,
        runStartedAt: null,
        // Nothing has run, so nothing is waited for.
        queueReason: null,
        parentId: null,
        subtasks: null,
      };
      const firstRef = {
        taskId: expectPresent(first).id,
        number: 1,
        title: "First",
        status: "todo",
      };
      const waits = { ...firstRef, requireDone: false, state: "waiting" };
      const list = (archived?: string) =>
        world
          .call<TaskResults["list"]>(
            "tasks",
            "list",
            archived !== undefined && archived !== "" ? { archived } : {},
          )
          .then((out) => out.tasks);

      // The board is the task still on it, whole; the call gives the same list.
      expect(listed(world)).toEqual([
        {
          ...mine,
          archivedAt: null,
          archivedBy: null,
          id: expectPresent(second).id,
          number: 2,
          title: "Second",
          status: "todo",
          dependsOn: [waits],
          waitingOn: [{ ...firstRef, state: "waiting", via: null }],
          comments: 0,
          createdAt: at,
          updatedAt: at,
          pinned: false,
          downstreamBlockCount: 0,
          nextAction: "queued",
        },
      ]);
      expect(await list()).toEqual(listed(world));

      // What is put away is a list of its own; the call gives it with a filter, or both together.
      expect(archived(world)).toEqual([
        {
          ...mine,
          id: expectPresent(first).id,
          number: 1,
          title: "First",
          status: "todo",
          dependsOn: [],
          waitingOn: [],
          comments: 1,
          createdAt: at,
          updatedAt: at,
          pinned: false,
          downstreamBlockCount: 1,
          nextAction: "in_progress",
          archivedAt: put.archivedAt,
          archivedBy: "user",
        },
      ]);
      expect(await list("only")).toEqual(archived(world));
      expect(ids(await list("include")).sort()).toEqual(ids(tasks).sort());

      // A task's page is its row and what only a page shows. A task that is put away keeps its page.
      const only = {
        executionConversationId: expect.any(String),
        projectId: project.id,
        workspace: { mode: "local", base: null, path: null, branch: null },
        workspaces: [
          {
            projectId: project.id,
            directoryId: project.primaryDirectoryId,
            mode: "local",
            base: null,
            path: null,
            branch: null,
          },
        ],
        artifacts: [],
        runs: [],
        children: [],
        ancestors: [],
      };
      expect(held(world, expectPresent(second).id)).toEqual({
        ...listed(world)[0],
        ...only,
        description: "",
        dependents: [],
      });
      expect(held(world, expectPresent(first).id)).toEqual({
        ...archived(world)[0],
        ...only,
        description: "What is to be done.",
        dependents: [
          {
            taskId: expectPresent(second).id,
            number: 2,
            title: "Second",
            status: "todo",
            requireDone: false,
            state: "waiting",
          },
        ],
      });

      // A timeline, oldest first: made, written to, put away. The other's says what it waits for.
      const user = { kind: "user", agentId: null };
      const entry = {
        id: expect.any(String),
        runId: null,
        actor: user,
        createdAt: at,
      };
      expect(activity(world, expectPresent(first).id)).toEqual([
        { ...entry, kind: "created", body: null, data: { status: "todo" } },
        {
          ...entry,
          kind: "comment",
          body: "Look here.",
          data: { clientId: "c-1" },
        },
        {
          ...entry,
          kind: "archived",
          body: null,
          data: { by: "user", reason: "manual", stoppedRuns: [] },
        },
      ]);
      expect(
        activity(world, expectPresent(second).id).map((each) => each.kind),
      ).toEqual(["created", "dependency"]);

      // The board's settings are a section of the same target.
      expect(settings(world)).toEqual(DEFAULTS);
    } finally {
      await world.stop();
    }
  });

  it("keeps the request in a task's execution chat in step with what the board says", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      const { agent, conversation } = await place(world);
      const { tasks } = await make(world, {
        conversationId: conversation.id,
        tasks: [
          {
            title: "First",
            assignee: agent.id,
            description: "What is to be done.",
          },
        ],
      });
      const task = expectPresent(tasks[0]);
      const chat = expectPresent(
        world.host.store.readValue(
          sqlText,
          "SELECT id FROM conversation WHERE task_id = ?",
          task.id,
        ),
      );
      // The chat's first row is the request as the board wrote it.
      const request = () =>
        world.host.store.readOne(
          rowOf({ text: sqlText, data: sqlText }),
          "SELECT text, data FROM message WHERE conversation_id = ? AND author = 'user' ORDER BY seq LIMIT 1",
          chat,
        );
      expect(request()).toMatchObject({ text: "What is to be done." });

      // The task is renamed and its description edited on the board (or its image finished
      // uploading): the request says what the board says now, and nothing else was written.
      const before = world.host.store.readValue(
        sqlNumber,
        "SELECT COUNT(*) FROM message WHERE conversation_id = ?",
        chat,
      );
      await update(world, task.id, {
        title: "Renamed",
        description: "In other words.",
      });
      expect(request()).toMatchObject({ text: "In other words." });
      expect(
        world.host.store.readValue(
          sqlText,
          "SELECT name FROM conversation WHERE id = ?",
          chat,
        ),
      ).toBe("#1 Renamed");
      expect(
        world.host.store.readValue(
          sqlNumber,
          "SELECT COUNT(*) FROM message WHERE conversation_id = ?",
          chat,
        ),
      ).toBe(before);
    } finally {
      await world.stop();
    }
  });

  it("moves a task between statuses, refuses one that is not a status, and starts nothing", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      const { agent, conversation } = await place(world);
      const [task] = (
        await make(world, {
          conversationId: conversation.id,
          status: "backlog",
          tasks: [{ title: "Kept for later", assignee: agent.id }],
        })
      ).tasks;
      await page(world, expectPresent(task).id);

      // Out of the backlog, a task that may be worked would start its first run: none starts here.
      const updatedTask = await update(world, expectPresent(task).id, {
        status: "todo",
      });
      expect(updatedTask.task.status).toBe("todo");
      expect(
        await statusOf(world, expectPresent(task).id, "todo"),
      ).toMatchObject({
        runStatus: null,
        runStartedAt: null,
        runs: [],
      });
      for (const status of [
        "in_progress",
        "in_review",
        "blocked",
        "done",
        "cancelled",
        "backlog",
      ]) {
        const updatedTask2 = await update(world, expectPresent(task).id, {
          status,
        });
        expect(updatedTask2.task.status).toBe(status);
      }
      await expect(
        update(world, expectPresent(task).id, { status: "finished" }),
      ).rejects.toThrow(/status must be one of/u);
      await expect(
        update(world, expectPresent(task).id, { title: "  " }),
      ).rejects.toThrow(/a task needs a title/u);
      await expect(
        update(world, "no-such-task", { title: "No" }),
      ).rejects.toThrow(/no such task/u);

      // The title and the description change too, and every change leaves its own entry.
      const { task: edited } = await update(world, expectPresent(task).id, {
        title: "Renamed",
        description: "In other words.",
      });
      expect(edited).toMatchObject({
        title: "Renamed",
        description: "In other words.",
      });
      const entries = await timeline(world, expectPresent(task).id, 10);
      expect(entries.map((entry) => entry.kind)).toEqual([
        "created",
        "status",
        "status",
        "status",
        "status",
        "status",
        "status",
        "status",
        "title",
        "description",
      ]);
      expect(entries[1]).toMatchObject({
        actor: { kind: "user", agentId: null },
        data: { from: "backlog", to: "todo" },
      });
      // A change that changes nothing writes nothing.
      await update(world, expectPresent(task).id, {
        title: "Renamed",
        status: "backlog",
      });
      expect(activity(world, expectPresent(task).id).length).toBe(10);

      // The board followed, and no session was ever opened for the task.
      expect((await board(world, 1))[0]).toMatchObject({
        title: "Renamed",
        status: "backlog",
      });
      expect(world.host.store.value("SELECT COUNT(*) FROM session")).toBe(0);
      expect(
        Object.keys(world.client.state().targets).some((target) =>
          target.startsWith("sessions."),
        ),
      ).toBe(false);
    } finally {
      await world.stop();
    }
  });

  it("keeps a parent to the status its subtasks make", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      const { agent, conversation } = await place(world);
      // A stage with two steps under it.
      const { tasks } = await make(world, {
        conversationId: conversation.id,
        tasks: [
          { title: "Stage", assignee: agent.id },
          { title: "Step one", assignee: agent.id, under: 0 },
          { title: "Step two", assignee: agent.id, under: 0 },
        ],
      });
      const [stage, one, two] = tasks;
      await Promise.all(tasks.map((task) => page(world, task.id)));

      // Both steps are to do, so the stage is.
      await statusOf(world, expectPresent(stage).id, "todo");
      expect(held(world, expectPresent(stage).id)).toMatchObject({
        subtasks: { total: 2, done: 0 },
        children: [
          {
            taskId: expectPresent(one).id,
            number: 2,
            title: "Step one",
            status: "todo",
          },
          {
            taskId: expectPresent(two).id,
            number: 3,
            title: "Step two",
            status: "todo",
          },
        ],
        ancestors: [],
        parentId: null,
      });
      const activityRows = await timeline(world, expectPresent(stage).id, 3);
      expect(
        activityRows.map((entry) => [entry.kind, entry.data.action]),
      ).toEqual([
        ["created", undefined],
        ["subtask", "added"],
        ["subtask", "added"],
      ]);
      expect(held(world, expectPresent(one).id)).toMatchObject({
        parentId: expectPresent(stage).id,
        ancestors: [
          {
            taskId: expectPresent(stage).id,
            number: 1,
            title: "Stage",
            status: "todo",
          },
        ],
      });
      const activityRows2 = await timeline(world, expectPresent(one).id, 2);
      expect(activityRows2.map((entry) => entry.kind)).toEqual([
        "created",
        "parent",
      ]);

      // One step done, one to do: the stage is under way.
      await update(world, expectPresent(one).id, { status: "done" });
      expect(
        await statusOf(world, expectPresent(stage).id, "in_progress"),
      ).toMatchObject({
        subtasks: { total: 2, done: 1 },
      });
      // All done: done, and it says the subtasks did it.
      await update(world, expectPresent(two).id, { status: "done" });
      expect(
        await statusOf(world, expectPresent(stage).id, "done"),
      ).toMatchObject({
        subtasks: { total: 2, done: 2 },
      });
      expect(activity(world, expectPresent(stage).id).at(-1)).toMatchObject({
        kind: "status",
        actor: { kind: "system", agentId: null },
        data: { from: "in_progress", to: "done", reason: "subtasks" },
      });
      // A step that is cancelled does not count; one to do brings the stage back to to-do.
      await update(world, expectPresent(two).id, { status: "cancelled" });
      expect(held(world, expectPresent(stage).id)?.status).toBe("done");
      await update(world, expectPresent(one).id, { status: "todo" });
      expect(
        await statusOf(world, expectPresent(stage).id, "todo"),
      ).toMatchObject({
        subtasks: { total: 1, done: 0 },
      });
      // A task cannot go under its own subtask.
      await expect(
        world.call("tasks", "setParent", {
          taskId: expectPresent(stage).id,
          parent: expectPresent(one).id,
        }),
      ).rejects.toThrow(
        /cannot be the parent of .*: a task cannot be its own ancestor/u,
      );

      // A stage whose steps are all cancelled has nothing left to work on: it is blocked for the
      // user to decide, and is not cancelled itself.
      const lone = (
        await make(world, {
          conversationId: conversation.id,
          tasks: [
            { title: "Alone", assignee: agent.id },
            { title: "Only step", assignee: agent.id, under: 0 },
          ],
        })
      ).tasks;
      await Promise.all(lone.map((task) => page(world, task.id)));
      await update(world, expectPresent(lone[1]).id, { status: "cancelled" });
      expect(
        await statusOf(world, expectPresent(lone[0]).id, "blocked"),
      ).toMatchObject({
        subtasks: { total: 0, done: 0 },
      });
      // Its timeline: made, a step under it, nothing left to do, and so blocked.
      const left = await timeline(world, expectPresent(lone[0]).id, 4);
      expect(
        left
          .slice(2)
          .map((entry) => [entry.kind, entry.data.action ?? entry.data.reason]),
      ).toEqual([
        ["subtask", "all_cancelled"],
        ["status", "all_cancelled"],
      ]);
    } finally {
      await world.stop();
    }
  });

  it("lets a parent change only by being cancelled, which cancels what is under it", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      const { agent, conversation } = await place(world);
      // A stage with two steps under it.
      const { tasks } = await make(world, {
        conversationId: conversation.id,
        tasks: [
          { title: "Stage", assignee: agent.id },
          { title: "Step one", assignee: agent.id, under: 0 },
          { title: "Step two", assignee: agent.id, under: 0 },
        ],
      });
      const [stage, one, two] = tasks;
      await Promise.all(tasks.map((task) => page(world, task.id)));

      // A parent does not take a status by hand: only cancelled, with all of them.
      for (const status of [
        "backlog",
        "in_progress",
        "in_review",
        "blocked",
        "done",
      ]) {
        await expect(
          update(world, expectPresent(stage).id, { status }),
        ).rejects.toThrow(
          /#1 takes its status from its subtasks \(#2, #3\); change theirs instead, or cancel it with all of them/u,
        );
      }
      expect(held(world, expectPresent(stage).id)?.status).toBe("todo");
      // Its other fields are still the user's to change, and a step's status is its own.
      const updatedTask = await update(world, expectPresent(stage).id, {
        title: "Stage",
      });
      expect(updatedTask.task).toMatchObject({
        title: "Stage",
        status: "todo",
      });
      const updatedTask2 = await update(world, expectPresent(two).id, {
        status: "in_review",
      });
      expect(updatedTask2.task.status).toBe("in_review");
      await update(world, expectPresent(two).id, { status: "todo" });

      // Cancelled, a stage takes every step under it that is not finished. One that is done, and
      // one that was cancelled already, stay as they were: nothing is written on either.
      await update(world, expectPresent(one).id, { status: "done" });
      await update(world, expectPresent(two).id, { status: "cancelled" });
      expect(held(world, expectPresent(stage).id)?.status).toBe("done");
      const counted = [expectPresent(one).id, expectPresent(two).id].map(
        (id) => activity(world, id).length,
      );
      await update(world, expectPresent(stage).id, { status: "cancelled" });
      expect(held(world, expectPresent(stage).id)).toMatchObject({
        status: "cancelled",
        subtasks: { total: 1, done: 1 },
      });
      expect(
        [expectPresent(one).id, expectPresent(two).id].map(
          (id) => held(world, id)?.status,
        ),
      ).toEqual(["done", "cancelled"]);
      expect(
        [expectPresent(one).id, expectPresent(two).id].map(
          (id) => activity(world, id).length,
        ),
      ).toEqual(counted);

      // A launch with a review under way, and a reading under the review: cancelled, it takes
      // all of it that is not finished, as deep as it goes.
      const launch = (
        await make(world, {
          conversationId: conversation.id,
          tasks: [
            { title: "Launch", assignee: agent.id },
            { title: "Draft", assignee: agent.id, under: 0 },
            { title: "Review", assignee: agent.id, under: 0 },
            { title: "Read", assignee: agent.id, under: 2 },
            { title: "Ship", assignee: agent.id, under: 0 },
            { title: "Party", assignee: agent.id, under: 0 },
          ],
        })
      ).tasks;
      const [, draft, review, read, ship, party] = launch;
      await Promise.all(launch.map((task) => page(world, task.id)));
      await update(world, expectPresent(draft).id, { status: "done" });
      await update(world, expectPresent(read).id, { status: "in_progress" });
      await update(world, expectPresent(party).id, { status: "cancelled" });
      await statusOf(world, expectPresent(launch[0]).id, "in_progress");
      const was = [
        expectPresent(draft),
        expectPresent(review),
        expectPresent(read),
        expectPresent(ship),
        expectPresent(party),
      ].map((step) => activity(world, step.id).length);
      await expect(
        update(world, expectPresent(launch[0]).id, {
          status: "cancelled",
          expectedCancelledIds: [
            expectPresent(review).id,
            expectPresent(ship).id,
          ],
        }),
      ).rejects.toThrow(/subtasks changed/iu);
      expect(held(world, expectPresent(read).id)?.status).toBe("in_progress");
      expect(
        (
          await update(world, expectPresent(launch[0]).id, {
            status: "cancelled",
            expectedCancelledIds: [
              expectPresent(ship).id,
              expectPresent(read).id,
              expectPresent(review).id,
            ],
          })
        ).task,
      ).toMatchObject({ status: "cancelled", subtasks: { total: 1, done: 1 } });
      await Promise.all(
        [expectPresent(review), expectPresent(read), expectPresent(ship)].map(
          async (step) => statusOf(world, step.id, "cancelled"),
        ),
      );
      // Written on: the review, the reading under it, and the shipping still to do.
      expect(
        [
          expectPresent(draft),
          expectPresent(review),
          expectPresent(read),
          expectPresent(ship),
          expectPresent(party),
        ].map((step) => [
          held(world, step.id)?.status,
          activity(world, step.id).length,
        ]),
      ).toEqual([
        ["done", was[0]],
        ["cancelled", expectPresent(was[1]) + 1],
        ["cancelled", expectPresent(was[2]) + 1],
        ["cancelled", expectPresent(was[3]) + 1],
        ["cancelled", was[4]],
      ]);
      for (const step of [
        expectPresent(review),
        expectPresent(read),
        expectPresent(ship),
      ]) {
        expect(activity(world, step.id).at(-1)).toMatchObject({
          kind: "status",
          actor: { kind: "user", agentId: null },
          data: { to: "cancelled" },
        });
      }
    } finally {
      await world.stop();
    }
  });

  it("moves a task in the tree: under another, up to the top, never round a circle", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      const { agent, conversation } = await place(world);
      // A launch with a review under it and two readings under the review; a stage apart, which
      // waits for the launch.
      const { tasks } = await make(world, {
        conversationId: conversation.id,
        tasks: [
          { title: "Launch", assignee: agent.id },
          { title: "Review", assignee: agent.id, under: 0 },
          { title: "Read", assignee: agent.id, under: 1 },
          { title: "Check", assignee: agent.id, under: 1 },
          { title: "Stage", assignee: agent.id, after: [0] },
        ],
      });
      const [launch, review, read, check, stage] = tasks;
      await Promise.all(tasks.map((task) => page(world, task.id)));
      await update(world, expectPresent(read).id, { status: "done" });
      await statusOf(world, expectPresent(review).id, "in_progress");
      await statusOf(world, expectPresent(launch).id, "in_progress");
      const under = (taskId: string, parent: string | null) =>
        world.call<TaskResults["setParent"]>("tasks", "setParent", {
          taskId,
          parent,
        });
      /** Where each task is in the tree, and how much its timeline holds. */
      const shape = () =>
        tasks.map((task) => [
          held(world, task.id)?.parentId,
          activity(world, task.id).length,
        ]);
      const was = shape();

      // Not under itself, nor under its own subtasks…
      const circles: [BoardTaskDetail, BoardTaskDetail][] = [
        [expectPresent(launch), expectPresent(launch)],
        [expectPresent(launch), expectPresent(read)],
        [expectPresent(review), expectPresent(check)],
        [expectPresent(read), expectPresent(read)],
      ];
      for (const [taskId, parent] of circles) {
        await expect(under(taskId.id, parent.id)).rejects.toThrow(
          /cannot be the parent of .*: a task cannot be its own ancestor/u,
        );
      }
      // …nor where it would wait for itself: the stage waits for the launch, so the launch cannot
      // become part of the stage, nor the stage a part of the launch.
      for (const [taskId, parent] of [
        [expectPresent(launch), expectPresent(stage)],
        [expectPresent(stage), expectPresent(launch)],
      ] as const) {
        await expect(under(taskId.id, parent.id)).rejects.toThrow(
          /cannot be a subtask of .*: that would close a cycle/u,
        );
      }
      await expect(
        under(expectPresent(read).id, "no-such-task"),
      ).rejects.toThrow(/no such task: no-such-task/u);
      await expect(under("no-such-task", null)).rejects.toThrow(
        /no such task: no-such-task/u,
      );
      // None of it was written.
      expect(shape()).toEqual(was);

      // Out from under the review and up to the launch. The review, left with a step to do, is to
      // do again; the launch, with a step done and a step to do, is under way as it was.
      const { task: moved } = await under(
        expectPresent(read).id,
        expectPresent(launch).id,
      );
      expect(moved).toMatchObject({
        parentId: expectPresent(launch).id,
        ancestors: [{ taskId: expectPresent(launch).id }],
        status: "done",
      });
      expect(held(world, expectPresent(review).id)).toMatchObject({
        status: "todo",
        children: [{ taskId: expectPresent(check).id }],
        subtasks: { total: 1, done: 0 },
      });
      expect(held(world, expectPresent(launch).id)).toMatchObject({
        status: "in_progress",
        children: [
          { taskId: expectPresent(review).id },
          { taskId: expectPresent(read).id },
        ],
        subtasks: { total: 2, done: 1 },
      });
      // Said on all three: the step, the parent it left, and the one it went to.
      expect(activity(world, expectPresent(read).id).at(-1)).toMatchObject({
        kind: "parent",
        actor: { kind: "user", agentId: null },
        data: {
          from: {
            taskId: expectPresent(review).id,
            number: expectPresent(review).number,
          },
          to: {
            taskId: expectPresent(launch).id,
            number: expectPresent(launch).number,
          },
        },
      });
      const activityRows = await timeline(world, expectPresent(review).id, 7);
      expect(
        activityRows
          .slice(-2)
          .map((entry) => [entry.kind, entry.data.action ?? entry.data.reason]),
      ).toEqual([
        ["subtask", "removed"],
        ["status", "subtasks"],
      ]);
      expect(activity(world, expectPresent(launch).id).at(-1)).toMatchObject({
        kind: "subtask",
        data: { action: "added", taskId: expectPresent(read).id },
      });

      // Up to the top: no parent, no ancestors, and a task like any other. The launch, left with
      // the review under it, is to do again.
      const { task: alone } = await under(expectPresent(read).id, null);
      expect(alone).toMatchObject({
        parentId: null,
        ancestors: [],
        subtasks: null,
        status: "done",
      });
      expect(
        await statusOf(world, expectPresent(launch).id, "todo"),
      ).toMatchObject({
        children: [{ taskId: expectPresent(review).id }],
      });
      expect(activity(world, expectPresent(read).id).at(-1)).toMatchObject({
        kind: "parent",
        data: { from: { taskId: expectPresent(launch).id }, to: null },
      });

      // Under the parent it is under already is no change: nothing is written.
      const heldEntries = activity(world, expectPresent(check).id).length;
      const childTask = await under(
        expectPresent(check).id,
        expectPresent(review).id,
      );
      expect(childTask.task.parentId).toBe(expectPresent(review).id);
      expect(activity(world, expectPresent(check).id).length).toBe(heldEntries);

      // A number names the parent as an id does. The stage, with a done step under it, is done.
      const { task: byNumber } = await under(
        expectPresent(read).id,
        `#${expectPresent(stage).number}`,
      );
      expect(byNumber).toMatchObject({
        parentId: expectPresent(stage).id,
        ancestors: [{ taskId: expectPresent(stage).id }],
        status: "done",
      });
      expect(activity(world, expectPresent(stage).id).at(-1)).toMatchObject({
        kind: "status",
        actor: { kind: "system", agentId: null },
        data: { to: "done", reason: "subtasks" },
      });

      // Nor can a task be made where it would wait for itself: a part of the launch waiting for
      // the stage, which waits for the launch.
      const made = world.host.store.readValue(
        sqlNumber,
        "SELECT COUNT(*) FROM task",
      );
      await expect(
        make(world, {
          parent: expectPresent(launch).id,
          tasks: [
            {
              title: "Part",
              assignee: agent.id,
              dependsOn: [{ task: expectPresent(stage).id }],
            },
          ],
        }),
      ).rejects.toThrow(/cannot wait for .*: that would close a cycle/u);
      expect(
        world.host.store.readValue(sqlNumber, "SELECT COUNT(*) FROM task"),
      ).toBe(made);
    } finally {
      await world.stop();
    }
  });

  it("refuses an edge to itself, to a cancelled task, or one that closes a cycle", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      const { agent, conversation } = await place(world);
      const { tasks } = await make(world, {
        conversationId: conversation.id,
        tasks: [
          { title: "First", assignee: agent.id },
          { title: "Second", assignee: agent.id, after: [0] },
          { title: "Third", assignee: agent.id },
        ],
      });
      const [first, second, third] = tasks;
      await Promise.all(tasks.map((task) => page(world, task.id)));
      const edge = (
        taskId: string,
        dependsOn: string,
        extra: { requireDone?: boolean } = {},
      ) =>
        world.call<TaskResults["addDependency"]>("tasks", "addDependency", {
          taskId,
          dependsOn,
          ...extra,
        });

      // The edge the batch made, with where it stands.
      expect(held(world, expectPresent(second).id)).toMatchObject({
        dependsOn: [
          {
            taskId: expectPresent(first).id,
            number: 1,
            title: "First",
            status: "todo",
            requireDone: false,
            state: "waiting",
          },
        ],
        waitingOn: [
          {
            taskId: expectPresent(first).id,
            number: 1,
            state: "waiting",
            via: null,
          },
        ],
      });
      expect(held(world, expectPresent(first).id)?.dependents).toEqual([
        expect.objectContaining({
          taskId: expectPresent(second).id,
          state: "waiting",
        }),
      ]);

      // Itself, and a task that is not there.
      await expect(
        edge(expectPresent(first).id, expectPresent(first).id),
      ).rejects.toThrow(/#1 "First" cannot wait for itself/u);
      await expect(edge(expectPresent(first).id, "#9")).rejects.toThrow(
        /no such task: #9/u,
      );
      // A cycle: the first would wait for the third, which waits for the second, which waits for
      // the first. Nothing was written.
      await edge(expectPresent(third).id, expectPresent(second).id);
      await expect(
        edge(expectPresent(first).id, expectPresent(third).id),
      ).rejects.toThrow(
        /#1 "First" cannot wait for #3 "Third": that would close a cycle, #1 → #3 → #2 → #1/u,
      );
      expect(held(world, expectPresent(first).id)?.dependsOn).toEqual([]);

      // An edge that is there only has its rule changed.
      const tightened = await edge(
        expectPresent(second).id,
        expectPresent(first).id,
        {
          requireDone: true,
        },
      );
      expect(tightened.task.dependsOn).toEqual([
        expect.objectContaining({
          taskId: expectPresent(first).id,
          requireDone: true,
        }),
      ]);
      expect(activity(world, expectPresent(second).id).at(-1)).toMatchObject({
        kind: "dependency",
        actor: { kind: "user", agentId: null },
        data: {
          action: "required",
          taskId: expectPresent(first).id,
          number: 1,
          requireDone: true,
        },
      });
      // In review resolves an edge, unless only done does.
      await update(world, expectPresent(first).id, { status: "in_review" });
      expect(
        held(world, expectPresent(second).id)?.dependsOn?.[0],
      ).toMatchObject({
        state: "waiting",
      });
      await edge(expectPresent(second).id, expectPresent(first).id, {
        requireDone: false,
      });
      await until(
        () =>
          held(world, expectPresent(second).id)?.dependsOn?.[0]?.state ===
          "resolved",
        "the edge to be resolved",
      );
      expect(held(world, expectPresent(second).id)?.waitingOn).toEqual([]);

      // A task that is cancelled can never be waited for.
      await update(world, expectPresent(third).id, { status: "cancelled" });
      await expect(
        edge(expectPresent(first).id, expectPresent(third).id),
      ).rejects.toThrow(
        /#3 "Third" is cancelled, so #1 "First" cannot wait for it/u,
      );
      await expect(
        make(world, {
          conversationId: conversation.id,
          tasks: [
            {
              title: "Too late",
              assignee: agent.id,
              dependsOn: [{ task: expectPresent(third).id }],
            },
          ],
        }),
      ).rejects.toThrow(/#3 "Third" is cancelled, so nothing can wait for it/u);

      // Taking away an edge that is not there is refused; one that is says so.
      const cut = (taskId: string, dependsOn: string) =>
        world.call<TaskResults["removeDependency"]>(
          "tasks",
          "removeDependency",
          {
            taskId,
            dependsOn,
          },
        );
      await expect(
        cut(expectPresent(first).id, expectPresent(third).id),
      ).rejects.toThrow(/#1 does not wait for #3/u);
      const { task: freed } = await cut(
        expectPresent(second).id,
        expectPresent(first).id,
      );
      expect(freed).toMatchObject({ dependsOn: [], waitingOn: [] });
      expect(activity(world, expectPresent(second).id).at(-1)).toMatchObject({
        kind: "dependency",
        data: {
          action: "removed",
          taskId: expectPresent(first).id,
          number: 1,
          title: "First",
        },
      });
      expect(held(world, expectPresent(first).id)?.dependents).toEqual([]);
      expect((await board(world, 3)).length).toBe(3);
    } finally {
      await world.stop();
    }
  });

  it("brings a put-away task back when anything new happens to it", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      const { agent, conversation } = await place(world);
      const { tasks } = await make(world, {
        conversationId: conversation.id,
        tasks: [
          { title: "Quiet", assignee: agent.id },
          { title: "Open", assignee: agent.id },
          { title: "Stage", assignee: agent.id },
          { title: "Step", assignee: agent.id, under: 2 },
        ],
      });
      const [quiet, open, stage, step] = tasks;
      await Promise.all(tasks.map((task) => page(world, task.id)));
      await update(world, expectPresent(quiet).id, { status: "done" });

      // Any status may be put away, and a parent goes with its subtasks.
      const { task: put } = await archive(world, expectPresent(stage).id);
      expect(put).toMatchObject({ status: "todo", archivedBy: "user" });
      expect(put.archivedAt).toBeGreaterThan(0);
      expect(ids(await putAway(world, 2)).sort()).toEqual(
        [expectPresent(stage).id, expectPresent(step).id].toSorted(),
      );
      expect(ids(await board(world, 2)).sort()).toEqual(
        [expectPresent(quiet).id, expectPresent(open).id].toSorted(),
      );
      // Who did it is on each timeline; the step says which parent it went with.
      expect(activity(world, expectPresent(stage).id).at(-1)).toMatchObject({
        kind: "archived",
        actor: { kind: "user", agentId: null },
        body: null,
        data: { by: "user", reason: "manual", stoppedRuns: [] },
      });
      expect(activity(world, expectPresent(step).id).at(-1)).toMatchObject({
        kind: "archived",
        data: {
          by: "user",
          reason: "manual",
          with: {
            taskId: expectPresent(stage).id,
            number: expectPresent(stage).number,
            title: "Stage",
          },
        },
      });
      // A task that is put away still has its page.
      expect(held(world, expectPresent(stage).id)).toMatchObject({
        status: "todo",
        archivedAt: put.archivedAt,
      });
      // By the list: the archived ones alone, or with the rest. A filter that is not one is refused.
      expect(
        ids(
          (
            await world.call<TaskResults["list"]>("tasks", "list", {
              archived: "only",
            })
          ).tasks,
        ).sort(),
      ).toEqual([expectPresent(stage).id, expectPresent(step).id].toSorted());
      expect(
        (
          await world.call<TaskResults["list"]>("tasks", "list", {
            archived: "include",
          })
        ).tasks,
      ).toHaveLength(4);
      await expect(
        world.call("tasks", "list", { archived: "all" }),
      ).rejects.toThrow(/archived is only or include/u);
      // Putting it away again changes nothing.
      const archivedTask = await archive(world, expectPresent(stage).id);
      expect(archivedTask.task.archivedAt).toBe(put.archivedAt);
      expect(
        activity(world, expectPresent(stage).id).filter(
          (entry) => entry.kind === "archived",
        ).length,
      ).toBe(1);

      // Back by hand, several at once: a number names one and an id another, each comes with its
      // archived subtasks, and a name that is not a task refuses the whole call before anything
      // is written.
      await archive(world, expectPresent(open).id);
      await putAway(world, 3);
      const bringBack = (args: Record<string, unknown>) =>
        world.call<TaskResults["unarchive"]>("tasks", "unarchive", args);
      await expect(
        bringBack({
          taskIds: [`#${expectPresent(stage).number}`, "no-such-task"],
        }),
      ).rejects.toThrow(/no such task: no-such-task/u);
      expect(putAwayRows(world)).toBe(3);
      const { tasks: back } = await bringBack({
        taskIds: [`#${expectPresent(stage).number}`, expectPresent(open).id],
      });
      expect(back.map((task) => [task.id, task.archivedAt])).toEqual([
        [expectPresent(stage).id, null],
        [expectPresent(open).id, null],
      ]);
      expect(held(world, expectPresent(step).id)).toMatchObject({
        archivedAt: null,
        archivedBy: null,
      });
      expect(activity(world, expectPresent(step).id).at(-1)).toMatchObject({
        kind: "unarchived",
        data: { cause: "manual", with: { taskId: expectPresent(stage).id } },
      });
      await putAway(world, 0);
      expect((await board(world, 4)).length).toBe(4);
      await expect(world.call("tasks", "unarchive", {})).rejects.toThrow(
        /needs taskId or taskIds/u,
      );

      // Put away by an agent, the agent is the one named. (Only the user's calls are on the wire,
      // so this one is the board's own.)
      const { board: itself } = world.host.product.tasks;
      const byAgent = itself.archive(expectPresent(quiet).id, {
        kind: "agent",
        agentId: agent.id,
      });
      expect(byAgent).toMatchObject({ archivedBy: agent.id });
      const activityRows = await timeline(world, expectPresent(quiet).id, 3);
      expect(activityRows.at(-1)).toMatchObject({
        kind: "archived",
        actor: { kind: "agent", agentId: agent.id },
        data: { by: agent.id, reason: "manual", stoppedRuns: [] },
      });
      await bringBack({ taskId: expectPresent(quiet).id });
      await putAway(world, 0);

      // Anything new on a task that is put away brings it back, saying what did: a change…
      const { task: putQuiet } = await archive(world, expectPresent(quiet).id);
      expect(putQuiet.archivedAt).toBeGreaterThan(0);
      const { task: retitled } = await update(world, expectPresent(quiet).id, {
        title: "Still quiet",
      });
      expect(retitled).toMatchObject({ archivedAt: null, archivedBy: null });
      const backByTitle = await timeline(world, expectPresent(quiet).id, 7);
      expect(
        backByTitle.slice(-2).map((entry) => [entry.kind, entry.data.cause]),
      ).toEqual([
        ["unarchived", "title"],
        ["title", undefined],
      ]);
      expect(backByTitle.at(-2)).toMatchObject({
        actor: { kind: "system", agentId: null },
      });
      // …or a comment.
      await archive(world, expectPresent(quiet).id);
      await putAway(world, 1);
      await world.host.product.tasks.board.postMessage(
        expectPresent(quiet).id,
        "One more thing.",
        { kind: "user", agentId: null },
        {},
      );
      await until(
        () => held(world, expectPresent(quiet).id)?.comments === 1,
        "the new message to reach the task page",
      );
      expect(
        await statusOf(world, expectPresent(quiet).id, "done"),
      ).toMatchObject({
        archivedAt: null,
        comments: 1,
      });
      expect(activity(world, expectPresent(quiet).id).at(-2)).toMatchObject({
        kind: "unarchived",
        data: { cause: "comment" },
      });
      expect(activity(world, expectPresent(quiet).id).at(-1)).toMatchObject({
        kind: "comment",
        body: "One more thing.",
      });
      // It counts on the board again, and its row counts the comment.
      const boardTasks = await board(world, 4);
      expect(
        boardTasks.find((task) => task.id === expectPresent(quiet).id),
      ).toMatchObject({
        comments: 1,
        archivedAt: null,
      });
    } finally {
      await world.stop();
    }
  });

  it("keeps the board's settings, refusing what they do not offer", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      await place(world);
      const set = (input: Record<string, unknown>) =>
        world.call<TaskResults["setSettings"]>("tasks", "setSettings", input);
      await until(
        () => settings(world) !== undefined,
        "the settings to be sent",
      );
      expect(settings(world)).toEqual(DEFAULTS);

      const custom = await set({ branchPrefix: "team/dev" });
      expect(custom.settings.branchPrefix).toBe("team/dev");
      await expect(set({ branchPrefix: "../escape" })).rejects.toThrow(
        /branchPrefix/u,
      );
      const restored = await set({ branchPrefix: "yuki" });
      expect(restored.settings.branchPrefix).toBe("yuki");
      for (const [input, message] of [
        [
          { archiveAfterDays: 5 },
          /archiveAfterDays is one of 3, 7, 30 or null, not 5/u,
        ],
        [
          { reactToResults: "yes" },
          /reactToResults is true or false, not "yes"/u,
        ],
        [
          { dispatchTiers: { simple: [{ runtime: "unknown" }] } },
          /dispatchTiers/u,
        ],
        [{ autoAnswerAsks: 1 }, /autoAnswerAsks is true or false, not 1/u],
        [
          { createTasksDirectly: "yes" },
          /createTasksDirectly is true or false, not "yes"/u,
        ],
        [
          { draftTimeout: "soon" },
          /draftTimeout is an object of enabled, minutes and action/u,
        ],
        [
          { draftTimeout: { minutes: 5000 } },
          /draftTimeout.minutes is a whole number from 1 to 1440, not 5000/u,
        ],
        [
          { draftTimeout: { action: "later" } },
          /draftTimeout.action is one of accept, discard, not "later"/u,
        ],
        [
          { draftTimeout: { enabled: "on" } },
          /draftTimeout.enabled is true or false, not "on"/u,
        ],
      ] as const) {
        await expect(set(input)).rejects.toThrow(message);
        // Everything is checked before anything is kept, so a refused call changes nothing.
        expect(settings(world)).toEqual(DEFAULTS);
      }
      await expect(
        set({ archiveAfterDays: 7, reactToResults: "yes" }),
      ).rejects.toThrow(/reactToResults is true or false/u);
      expect(settings(world)).toEqual(DEFAULTS);

      const saved = await set({
        archiveAfterDays: 30,
        reactToResults: true,
        createTasksDirectly: true,
        draftTimeout: { enabled: true, minutes: 30, action: "accept" },
      });
      expect(saved.settings).toEqual({
        archiveAfterDays: 30,
        reactToResults: true,
        autoAnswerAsks: false,
        dispatchTiers: {},
        dispatchTiersByHost: {},
        dispatchPrompt: "",
        branchPrefix: "yuki",
        defaultBugReviewer: null,
        defaultBugReviewerByHost: {},
        createTasksDirectly: true,
        draftTimeout: { enabled: true, minutes: 30, action: "accept" },
      });
      // The section moved with it.
      await until(
        () => settings(world)?.archiveAfterDays === 30,
        "the settings to move",
      );
      expect(settings(world)).toEqual(saved.settings);
      // Each field on its own, over what is kept.
      expect((await set({ autoAnswerAsks: true })).settings).toMatchObject({
        autoAnswerAsks: true,
        reactToResults: true,
        draftTimeout: { enabled: true, minutes: 30, action: "accept" },
      });
      expect(
        (await set({ draftTimeout: { minutes: 5 } })).settings,
      ).toMatchObject({
        draftTimeout: { enabled: true, minutes: 5, action: "accept" },
      });
      // Never is a value too.
      expect(
        (await set({ archiveAfterDays: null })).settings.archiveAfterDays,
      ).toBeNull();
    } finally {
      await world.stop();
    }
  });

  it("works a task in every directory of its project, the first first, and says so on its rows", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      const agent = await world.agent("Ada");
      for (const name of ["web", "api"]) {
        mkdirSync(join(world.dataDir, name), { recursive: true });
      }
      const web = (await world.project(join(world.dataDir, "web"))).project;
      // A second directory of the same project: a project works in as many as it lists.
      const { directory: api } = await world.call<
        ProjectResults["addDirectory"]
      >("projects", "addDirectory", {
        projectId: web.id,
        path: join(world.dataDir, "api"),
      });
      const firstDirectory = expectPresent(web.primaryDirectoryId);
      const { conversation } = await world.call<ConversationResults["create"]>(
        "conversations",
        "create",
        {
          projectId: web.id,
          directoryIds: [firstDirectory, api.id],
          agentIds: [agent.id],
        },
      );
      const made = (
        await make(world, {
          conversationId: conversation.id,
          tasks: [{ title: "Both", assignee: agent.id }],
        })
      ).tasks;
      const [task] = made;
      // The task copied the chat's directories, in its order, and belongs to its one project.
      expect(task).toMatchObject({
        projectId: web.id,
        projectIds: [web.id],
        directoryIds: [firstDirectory, api.id],
      });
      const detail = await page(world, expectPresent(task).id);
      expect(detail.projectId).toBe(web.id);
      expect(detail.projectIds).toEqual([web.id]);
      expect(detail.directoryIds).toEqual([firstDirectory, api.id]);
      // Its `workspace` is the first directory's, as it always was, and each has its own.
      expect(detail.workspace).toBeDefined();
      expect(detail.workspaces).toEqual([
        expect.objectContaining({
          projectId: web.id,
          directoryId: firstDirectory,
          path: null,
          branch: null,
        }),
        expect.objectContaining({
          projectId: web.id,
          directoryId: api.id,
          path: null,
          branch: null,
        }),
      ]);
      expect(detail.workspaces?.[0]).toMatchObject(
        expectPresent(detail.workspace),
      );

      // A subtask works where its parent does, and in the same directories.
      const [under] = (
        await make(world, {
          parent: expectPresent(task).id,
          tasks: [{ title: "Under", assignee: agent.id }],
        })
      ).tasks;
      expect(under).toMatchObject({
        projectId: web.id,
        projectIds: [web.id],
        directoryIds: [firstDirectory, api.id],
      });

      // A chat that names no directory works in the project's primary one alone: a chat of a
      // project is what it always was, one directory, one workspace.
      const one = await world.legacyTopic(web.id);
      const [single] = (
        await make(world, {
          conversationId: one.id,
          tasks: [{ title: "One", assignee: agent.id }],
        })
      ).tasks;
      expect(single).toMatchObject({
        projectId: web.id,
        projectIds: [web.id],
        directoryIds: [firstDirectory],
      });
      const taskPage = await page(world, expectPresent(single).id);
      expect(taskPage.workspaces).toEqual([
        expect.objectContaining({
          projectId: web.id,
          directoryId: firstDirectory,
        }),
      ]);

      // A task made from the project's page works in its primary directory alone.
      const [fromPage] = (
        await make(world, {
          projectId: web.id,
          tasks: [{ title: "From the page", assignee: agent.id }],
        })
      ).tasks;
      expect(fromPage).toMatchObject({
        projectId: web.id,
        directoryIds: [firstDirectory],
      });

      // A note, made before tasks had projects: it works in none, and says nothing of them.
      world.host.store.run(
        "INSERT INTO task (id, title, status, created_at, updated_at) VALUES ('note-1', 'A note', 'todo', 0, 0)",
      );
      await make(world, {
        conversationId: one.id,
        tasks: [{ title: "After the note", assignee: agent.id }],
      });
      await until(
        () => listed(world).some((each) => each.id === "note-1"),
        "the note on the board",
      );
      const note = expectPresent(
        listed(world).find((each) => each.id === "note-1"),
      );
      expect(note.projectId).toBeNull();
      expect(note.projectIds).toBeUndefined();
      expect(note.directoryIds).toBeUndefined();
      expect(
        world.host.store.all(
          "SELECT directory_id FROM task_workspace WHERE task_id = 'note-1'",
        ),
      ).toEqual([]);
    } finally {
      await world.stop();
    }
  });

  it("maps the projects an older client names onto directories, and refuses what is not one", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      const agent = await world.agent("Ada");
      const [web, api, other] = await threeProjects(world);
      const create = (args: Record<string, unknown>) =>
        world.call<ConversationResults["create"]>("conversations", "create", {
          agentIds: [agent.id],
          ...args,
        });
      // A project there is not.
      await refused(
        create({
          projectId: expectPresent(web).id,
          projectIds: [expectPresent(web).id, "nope"],
        }),
        "unknown_project",
      );
      // The first of the list has to be the one the call names: an older host reads that one only.
      await expect(
        create({
          projectId: expectPresent(web).id,
          projectIds: [expectPresent(api).id, expectPresent(web).id],
        }),
      ).rejects.toThrow(/the first of projectIds/u);
      expect(world.conversations()).toEqual([]);

      // A group of two, as an older client asks for it: the chat belongs to the first project and
      // works in the second's directory too, which that project now lists.
      const { conversation } = await create({
        projectId: expectPresent(web).id,
        projectIds: [expectPresent(web).id, expectPresent(api).id],
      });
      expect(conversation.projectId).toBe(expectPresent(web).id);
      expect(conversation.projectIds).toEqual([expectPresent(web).id]);
      expect(conversation.directoryIds).toEqual([
        expectPresent(web).primaryDirectoryId,
        expectPresent(api).primaryDirectoryId,
      ]);
      const listedDirectories = () =>
        (
          world.projects().find((one) => one.id === expectPresent(web).id)
            ?.directories ?? []
        ).map((one) => one.id);
      await until(
        () => listedDirectories().length === 2,
        "the second project's directory to join the first's",
      );
      expect(listedDirectories()).toEqual([
        expectPresent(web).primaryDirectoryId,
        expectPresent(api).primaryDirectoryId,
      ]);

      // A task of that chat works in both, unless the call names directories of them.
      const [both] = (
        await make(world, {
          conversationId: conversation.id,
          tasks: [{ title: "Both", assignee: agent.id }],
        })
      ).tasks;
      expect(both).toMatchObject({
        projectId: expectPresent(web).id,
        directoryIds: [
          expectPresent(web).primaryDirectoryId,
          expectPresent(api).primaryDirectoryId,
        ],
      });
      const [partly] = (
        await make(world, {
          conversationId: conversation.id,
          directoryIds: [expectPresent(expectPresent(api).primaryDirectoryId)],
          tasks: [{ title: "In one of them", assignee: agent.id }],
        })
      ).tasks;
      expect(partly).toMatchObject({
        projectId: expectPresent(web).id,
        directoryIds: [expectPresent(api).primaryDirectoryId],
      });
      // A directory the chat does not work in is not one it may name.
      const linkedProject = expectPresent(other);
      await expect(
        make(world, {
          conversationId: conversation.id,
          directoryIds: [expectPresent(linkedProject.primaryDirectoryId)],
          tasks: [{ title: "Nowhere", assignee: agent.id }],
        }),
      ).rejects.toThrow(/does not work in/u);
      // A project's page task names a directory of its own project: another project's is refused
      // before anything is written.
      const linkedProject2 = expectPresent(other);
      await refused(
        make(world, {
          projectId: expectPresent(web).id,
          directoryIds: [expectPresent(linkedProject2.primaryDirectoryId)],
          tasks: [{ title: "Elsewhere", assignee: agent.id }],
        }),
        "directory_not_in_project",
      );
    } finally {
      await world.stop();
    }
  });

  it("says where a task works by the project's own repository, whatever repository the host's environment names", async () => {
    // The host is a coding tool's process: it may have been started with `GIT_DIR` set, as a hook
    // or a wrapper does. The git asked of a project is given no such variable, as every git here.
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      const agent = await world.agent("Ada");
      const groups: Record<string, string> = {};
      for (const name of ["repo", "plain"]) {
        const dir = join(world.dataDir, name);
        mkdirSync(dir, { recursive: true });
        if (name === "repo") {
          execFileSync("git", ["init", "--quiet", dir], { stdio: "ignore" });
        }
        const { project } = await world.project(dir);
        groups[name] = (await world.conversation(project.id, [agent.id])).id;
      }
      const other = join(world.dataDir, "other");
      execFileSync("git", ["init", "--quiet", other], { stdio: "ignore" });
      const before = {
        GIT_DIR: process.env.GIT_DIR,
        GIT_WORK_TREE: process.env.GIT_WORK_TREE,
      };
      try {
        process.env.GIT_DIR = join(other, ".git");
        process.env.GIT_WORK_TREE = other;
        expect(
          await where(world, { conversationId: expectPresent(groups.plain) }),
        ).toEqual({
          mode: "local",
        });
        expect(
          await where(world, { conversationId: expectPresent(groups.repo) }),
        ).toEqual({
          mode: "worktree",
        });
      } finally {
        for (const [name, value] of Object.entries(before)) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
      }
    } finally {
      await world.stop();
    }
  });

  it("says where a task works: a worktree in a git repository, the directory elsewhere", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
      isRepository: async (path) => !path.endsWith("plain"),
    });
    try {
      const agent = await world.agent("Ada");
      const groups: Record<string, string> = {};
      for (const name of ["repo", "plain"]) {
        mkdirSync(join(world.dataDir, name), { recursive: true });
        const { project } = await world.project(join(world.dataDir, name));
        groups[name] = (await world.conversation(project.id, [agent.id])).id;
      }
      const one = (title: string) => [{ title, assignee: agent.id }];
      const directory = {
        mode: "local",
        base: null,
        path: null,
        branch: null,
      };
      const worktree = {
        mode: "worktree",
        base: null,
        path: null,
        branch: null,
      };

      expect(
        await where(world, { conversationId: expectPresent(groups.repo) }),
      ).toEqual({
        mode: "worktree",
      });
      expect(
        await where(world, { conversationId: expectPresent(groups.plain) }),
      ).toEqual({
        mode: "local",
      });
      await expect(where(world, {})).rejects.toThrow(
        /needs a parent or a conversationId/u,
      );
      // Workspace mode is always determined by the host and cannot be overridden: Git repos are
      // always `worktree` (refusing `"local"`) and non-Git folders are always `local` (refusing
      // `"worktree"`). Unknown values are also refused.
      await expect(
        make(world, {
          conversationId: groups.plain,
          workspace: "worktree",
          tasks: one("Worktree refused in plain folder"),
        }),
      ).rejects.toThrow(/workspace cannot be "worktree"/u);
      await expect(
        make(world, {
          conversationId: groups.repo,
          workspace: "local",
          tasks: one("Local refused"),
        }),
      ).rejects.toThrow(/workspace cannot be "local"/u);
      await expect(
        make(world, {
          conversationId: groups.repo,
          workspace: "elsewhere",
          tasks: one("Elsewhere"),
        }),
      ).rejects.toThrow(/workspace is not configurable, got "elsewhere"/u);
      // Asked for nothing, the repository decides. The worktree itself is a run's to make.
      const [inRepo] = (
        await make(world, {
          conversationId: groups.repo,
          tasks: one("In a repository"),
        })
      ).tasks;
      expect(inRepo).toMatchObject({
        workspaceMode: "worktree",
        workspace: worktree,
      });
      const [inPlain] = (
        await make(world, {
          conversationId: groups.plain,
          tasks: one("In a folder"),
        })
      ).tasks;
      expect(inPlain).toMatchObject({
        workspaceMode: "local",
        workspace: directory,
      });
      // A subtask works where its parent does, asked for nothing.
      const [under] = (
        await make(world, {
          parent: expectPresent(inRepo).id,
          tasks: one("Under it"),
        })
      ).tasks;
      expect(under).toMatchObject({
        workspaceMode: "worktree",
        projectId: expectPresent(inRepo).projectId,
      });
      expect(await where(world, { parent: expectPresent(inRepo).id })).toEqual({
        mode: "worktree",
      });
      const [inFolder] = (
        await make(world, {
          parent: expectPresent(inPlain).id,
          tasks: one("Under it, in a folder"),
        })
      ).tasks;
      expect(inFolder).toMatchObject({
        workspaceMode: "local",
        workspace: directory,
      });
      expect(await where(world, { parent: expectPresent(inPlain).id })).toEqual(
        {
          mode: "local",
        },
      );
      // Overriding a non-Git parent's subtask to worktree is refused too.
      await expect(
        make(world, {
          parent: expectPresent(inPlain).id,
          workspace: "worktree",
          tasks: one("Branched, refused"),
        }),
      ).rejects.toThrow(/workspace cannot be "worktree"/u);
      // A base naming another task is that task's branch; a branch is kept as written.
      const [builds] = (
        await make(world, {
          conversationId: groups.repo,
          tasks: [
            {
              title: "Builds on it",
              assignee: agent.id,
              base: `#${expectPresent(inRepo).number}`,
            },
          ],
        })
      ).tasks;
      expect(expectPresent(builds).workspace).toEqual({
        ...worktree,
        base: `#${inRepo?.number}`,
      });
      const [onMain] = (
        await make(world, {
          conversationId: groups.repo,
          tasks: [{ title: "On main", assignee: agent.id, base: "main" }],
        })
      ).tasks;
      expect(expectPresent(onMain).workspace.base).toBe("main");
      for (const base of ["1234567890".repeat(4), "1".padStart(64, "0")]) {
        const onCommit = await make(world, {
          conversationId: groups.repo,
          tasks: [{ title: "On a commit", assignee: agent.id, base }],
        });
        expect(onCommit.tasks[0]?.workspace.base).toBe(base);
      }
      for (const base of ["#0", "#9007199254740993"]) {
        await expect(
          make(world, {
            conversationId: groups.repo,
            tasks: [{ title: "Invalid upstream", assignee: agent.id, base }],
          }),
        ).rejects.toThrow(/invalid base task number/iu);
      }
    } finally {
      await world.stop();
    }

    // The machine's own git is asked when nothing answers for it.
    const real = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    // Not there, once the world above is stopped: a git that cannot be asked.
    const noGit = join(real.dataDir, "no-such-git");
    try {
      const agent = await real.agent("Ada");
      const repo = join(real.dataDir, "repo");
      const plain = join(real.dataDir, "plain");
      mkdirSync(repo, { recursive: true });
      mkdirSync(plain, { recursive: true });
      execFileSync("git", ["init", "--quiet", repo], { stdio: "ignore" });
      const group = async (dir: string) =>
        (
          await real.conversation((await real.project(dir)).project.id, [
            agent.id,
          ])
        ).id;
      expect(await where(real, { conversationId: await group(repo) })).toEqual({
        mode: "worktree",
      });
      expect(await where(real, { conversationId: await group(plain) })).toEqual(
        { mode: "local" },
      );
      // The project's directory gone is a project with no repository in it: the task
      // is made for the directory itself.
      const gone = join(real.dataDir, "gone");
      mkdirSync(gone, { recursive: true });
      const goneGroup = await group(gone);
      rmSync(gone, { recursive: true });
      expect(await where(real, { conversationId: goneGroup })).toEqual({
        mode: "local",
      });
      // A directory that is there and cannot be looked at for any other reason (here a link
      // that leads to itself) is not known to be outside a repository. Not knowing is not taken
      // for knowing: the worktree is chosen, the surer of the two, and a run says what is wrong.
      const stuck = join(real.dataDir, "stuck");
      mkdirSync(stuck, { recursive: true });
      const stuckGroup = await group(stuck);
      rmSync(stuck, { recursive: true });
      symlinkSync("stuck", stuck);
      expect(await where(real, { conversationId: stuckGroup })).toEqual({
        mode: "worktree",
      });
    } finally {
      await real.stop();
    }

    // The git the board asks is the host's option, the one its clones run with: one that is not
    // there is a machine that cannot be asked.
    const unasked = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
      git: noGit,
    });
    try {
      const { conversation } = await place(unasked);
      expect(await where(unasked, { conversationId: conversation.id })).toEqual(
        {
          mode: "worktree",
        },
      );
    } finally {
      await unasked.stop();
    }

    // A machine that cannot be asked does not keep a task from being made: the choice stands.
    const silent = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
      isRepository: async () => {
        throw new Error("no git here");
      },
    });
    try {
      const { conversation } = await place(silent);
      expect(await where(silent, { conversationId: conversation.id })).toEqual({
        mode: "worktree",
      });
    } finally {
      await silent.stop();
    }
  });

  it("takes comments, moves where a task is discussed, and deletes cleanly", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      const { agent, conversation } = await place(world);
      const other = await world.agent("Grace");
      const { tasks } = await make(world, {
        conversationId: conversation.id,
        tasks: [
          { title: "First", assignee: agent.id },
          { title: "Second", assignee: agent.id, after: [0] },
          { title: "Stage", assignee: agent.id },
          { title: "Step", assignee: agent.id, under: 2 },
        ],
      });
      const [first, second, stage, step] = tasks;
      await Promise.all(tasks.map((task) => page(world, task.id)));
      await refused(
        world.sendTask(expectPresent(first).id, { text: " " }),
        "empty",
      );
      await refused(
        world.sendTask(expectPresent(first).id, {
          text: "Look",
          attachments: ["a-file"],
        }),
        "unknown_attachment",
      );
      await refused(
        world.sendTask(expectPresent(first).id, {
          text: "Grace?",
          mentions: [other.id],
        }),
        "task_executor_only",
      );
      const input = { text: "Look here.", clientId: "retry-1" };
      const { message } = await world.sendTask(expectPresent(first).id, input);
      const sentTask = await world.sendTask(expectPresent(first).id, input);
      expect(sentTask.message.id).toBe(message.id);
      expect(
        world.host.store.get(
          "SELECT body, data, message_id FROM task_activity WHERE task_id=? AND kind='comment'",
          expectPresent(first).id,
        ),
      ).toEqual({ body: null, data: "{}", message_id: message.id });
      expect(
        world.host.product.tasks.board.activity(expectPresent(first).id).at(-1),
      ).toMatchObject({ body: input.text, data: { clientId: input.clientId } });
      await world.sendTask(expectPresent(first).id, { text: "And this." });
      const boardTasks = await board(world, 4);
      expect(
        boardTasks.find((t) => t.id === expectPresent(first).id),
      ).toMatchObject({ comments: 2 });

      // Worktree maintenance touches the task row without adding to its timeline.
      const last = expectPresent(
        world.host.product.tasks.board.activity(expectPresent(first).id).at(-1),
      );
      expect(last.kind).toBe("comment");
      world.host.store.run(
        "UPDATE task SET updated_at = ? WHERE id = ?",
        last.createdAt + 1000,
        expectPresent(first).id,
      );
      const refreshed = await world.call<TaskResults["list"]>(
        "tasks",
        "list",
        {},
      );
      expect(
        refreshed.tasks.find((t) => t.id === expectPresent(first).id),
      ).toMatchObject({
        updatedAt: last.createdAt + 1000,
        lastActivityAt: last.createdAt,
      });

      // Where it is discussed moves, or is unlinked; where it came from does not.
      await expect(
        world.call("tasks", "link", { taskId: expectPresent(first).id }),
      ).rejects.toThrow(/tasks\.link needs conversationId \(or null\)/u);
      await expect(
        world.call("tasks", "link", {
          taskId: expectPresent(first).id,
          conversationId: "nope",
        }),
      ).rejects.toThrow(/no such conversation: nope/u);
      const { task: unlinked } = await world.call<TaskResults["link"]>(
        "tasks",
        "link",
        { taskId: expectPresent(first).id, conversationId: null },
      );
      expect(
        listed(world).find((task) => task.id === expectPresent(first).id),
      ).toMatchObject({
        conversationId: null,
        originConversationId: conversation.id,
      });
      expect(unlinked).toMatchObject({
        conversationId: null,
        originConversationId: conversation.id,
      });
      expect(activity(world, expectPresent(first).id).at(-1)).toMatchObject({
        kind: "conversation",
        data: { from: conversation.id, to: null },
      });

      // Deleting a task takes its edges with it, and says so where they were. Its page and its
      // timeline go with it.
      const { taskId } = await world.call<TaskResults["delete"]>(
        "tasks",
        "delete",
        {
          taskId: expectPresent(first).id,
        },
      );
      expect(taskId).toBe(expectPresent(first).id);
      await until(
        () =>
          world.client.state().missing[`tasks.${expectPresent(first).id}`] ===
          true,
        "the page of the deleted task to be gone",
      );
      await until(
        () => held(world, expectPresent(second).id)?.dependsOn?.length === 0,
        "the edge to be gone",
      );
      expect(held(world, expectPresent(second).id)).toMatchObject({
        dependsOn: [],
        waitingOn: [],
      });
      expect(activity(world, expectPresent(second).id).at(-1)).toMatchObject({
        kind: "dependency",
        actor: { kind: "system", agentId: null },
        data: {
          action: "deleted",
          taskId: expectPresent(first).id,
          number: expectPresent(first).number,
          title: "First",
        },
      });
      await expect(
        update(world, expectPresent(first).id, { title: "Gone" }),
      ).rejects.toThrow(/no such task/u);
      expect(
        world.host.store.value(
          "SELECT COUNT(*) FROM task_activity WHERE task_id = ?",
          expectPresent(first).id,
        ),
      ).toBe(0);

      // Its subtasks stay, with no parent, and say so.
      await world.call("tasks", "delete", { taskId: expectPresent(stage).id });
      await until(
        () => held(world, expectPresent(step).id)?.parentId === null,
        "the step to be left without a parent",
      );
      expect(held(world, expectPresent(step).id)).toMatchObject({
        parentId: null,
        ancestors: [],
        subtasks: null,
      });
      expect(activity(world, expectPresent(step).id).at(-1)).toMatchObject({
        kind: "parent",
        actor: { kind: "system", agentId: null },
        data: {
          from: {
            taskId: expectPresent(stage).id,
            number: expectPresent(stage).number,
          },
          to: null,
          deleted: true,
        },
      });
      expect(ids(await board(world, 2)).sort()).toEqual(
        [expectPresent(second).id, expectPresent(step).id].toSorted(),
      );
      // A number is never given out twice.
      const [next] = (
        await make(world, {
          conversationId: conversation.id,
          tasks: [{ title: "Fifth", assignee: agent.id }],
        })
      ).tasks;
      expect(expectPresent(next).number).toBe(5);
    } finally {
      await world.stop();
    }
  });

  it("puts away what is finished and quiet as soon as the setting says, and once as the host starts", async () => {
    // The archiver's own looks are off here, the one at startup and the hourly one: nothing puts
    // a task away but a change of the settings, and the time it reads is the test's.
    let clock = Date.now();
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
      timer: false,
      now: () => clock,
    });
    let openId = "";
    try {
      const { agent, conversation } = await place(world);
      const { tasks } = await make(world, {
        conversationId: conversation.id,
        tasks: [
          { title: "Done", assignee: agent.id },
          { title: "Open", assignee: agent.id },
          { title: "Dropped", assignee: agent.id },
          { title: "Stage", assignee: agent.id },
          { title: "Step", assignee: agent.id, under: 3 },
        ],
      });
      const [done, open, dropped, stage, step] = tasks;
      openId = expectPresent(open).id;
      await Promise.all(tasks.map((task) => page(world, task.id)));
      await update(world, expectPresent(done).id, { status: "done" });
      await update(world, expectPresent(dropped).id, { status: "cancelled" });
      await update(world, expectPresent(step).id, { status: "done" });
      await statusOf(world, expectPresent(stage).id, "done");
      const set = async (
        archiveAfterDays: TaskBoardSettings["archiveAfterDays"],
      ) => {
        await world.call("tasks", "setSettings", { archiveAfterDays });
        await until(
          () => settings(world)?.archiveAfterDays === archiveAfterDays,
          `the setting to read ${archiveAfterDays}`,
        );
      };
      /** Make everything `days` quieter, as time passing does. */
      const age = (days: number) => {
        const old = days * DAY;
        world.host.store.run(
          "UPDATE task_activity SET created_at = created_at - ?",
          old,
        );
        world.host.store.run(
          "UPDATE task SET updated_at = updated_at - ?",
          old,
        );
      };

      // Thirty days, after fifteen quiet ones: not yet.
      age(15);
      await set(30);
      expect(putAwayRows(world)).toBe(0);

      // Ten more, and a word on the step a moment ago: the stage it is under is not quiet, for a
      // parent goes only once everything under it would go with it. Seven days, said now, takes
      // the two that are finished at once: no hour is waited for, and nobody sweeps by hand.
      age(10);
      await world.host.product.tasks.board.postMessage(
        expectPresent(step).id,
        "Still being talked about.",
        { kind: "user", agentId: null },
        {},
      );
      await set(7);
      expect(putAwayRows(world)).toBe(2);
      expect(ids(await putAway(world, 2)).sort()).toEqual(
        [expectPresent(done).id, expectPresent(dropped).id].toSorted(),
      );
      expect(ids(await board(world, 3)).sort()).toEqual(
        [
          expectPresent(open).id,
          expectPresent(stage).id,
          expectPresent(step).id,
        ].toSorted(),
      );
      // Its timeline says the host did it, and after how long.
      expect(held(world, expectPresent(done).id)).toMatchObject({
        archivedBy: "auto",
      });
      expect(activity(world, expectPresent(done).id).at(-1)).toMatchObject({
        kind: "archived",
        actor: { kind: "system", agentId: null },
        data: { by: "auto", reason: "stale", days: 7 },
      });

      // Three days: the step is quiet too, and the stage goes with it; the step says which one.
      age(10);
      await set(3);
      expect(putAwayRows(world)).toBe(4);
      await until(
        () =>
          activity(world, expectPresent(step).id).at(-1)?.kind === "archived",
        "the step's page to say it was put away",
      );
      expect(activity(world, expectPresent(step).id).at(-1)).toMatchObject({
        kind: "archived",
        data: {
          by: "auto",
          reason: "stale",
          days: 3,
          with: {
            taskId: expectPresent(stage).id,
            number: expectPresent(stage).number,
          },
        },
      });
      expect(ids(await board(world, 1))).toEqual([expectPresent(open).id]);

      // The time it reads is the host's clock, here the test's. The same words, said while the
      // open task was finished a moment ago, take nothing…
      await update(world, expectPresent(open).id, { status: "done" });
      await set(3);
      expect(putAwayRows(world)).toBe(4);
      // …and said again with that clock four days on, take it at once.
      clock += 4 * DAY;
      await set(3);
      expect(putAwayRows(world)).toBe(5);
      expect(activity(world, expectPresent(open).id).at(-1)).toMatchObject({
        kind: "archived",
        actor: { kind: "system", agentId: null },
        data: { by: "auto", reason: "stale", days: 3 },
      });

      // Never is a value too: a finished task may stay as long as it likes, with the clock a year
      // on and the setting said again.
      await world.call("tasks", "unarchive", {
        taskId: expectPresent(open).id,
      });
      await set(null);
      clock += 365 * DAY;
      await set(null);
      expect(putAwayRows(world)).toBe(4);
      expect(ids(await board(world, 1))).toEqual([expectPresent(open).id]);

      // What is due when the host starts is put away then, with no setting changed after it:
      // ten days quiet under three, as the next host finds the board.
      clock = Date.now();
      await set(3);
      expect(putAwayRows(world)).toBe(4);
      age(10);
    } finally {
      // The directory stays: the next host keeps everything in it.
      await world.halt();
    }

    const again = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
      dataDir: world.dataDir,
    });
    try {
      expect(ids(await putAway(again, 5))).toContain(openId);
      expect(await board(again, 0)).toEqual([]);
      expect((await page(again, openId)).archivedBy).toBe("auto");
      expect(activity(again, openId).at(-1)).toMatchObject({
        kind: "archived",
        actor: { kind: "system", agentId: null },
        data: { by: "auto", reason: "stale", days: 3 },
      });
    } finally {
      await again.stop();
    }
  });

  it("tells of a change only once its write is in", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      const { agent, conversation } = await place(world);
      const { tasks } = await make(world, {
        conversationId: conversation.id,
        tasks: [
          { title: "Stage", assignee: agent.id },
          { title: "Step", assignee: agent.id, under: 0 },
        ],
      });
      const [stage, step] = tasks;
      await Promise.all(tasks.map((task) => page(world, task.id)));
      const name = (id: string) =>
        id === expectPresent(stage).id ? "stage" : "step";
      const told: string[] = [];
      const hear = world.host.product.tasks.board.onChange((change) => {
        told.push(`${change.kind}:${name(change.taskId)}`);
      });
      const rows = () =>
        world.host.store.value("SELECT COUNT(*) FROM task_activity");
      const before = rows();

      // The base itself refuses one change and every deletion.
      world.host.store.run(`CREATE TRIGGER refuse_title BEFORE UPDATE OF title ON task
        WHEN NEW.title = 'Refused' BEGIN SELECT RAISE(ABORT, 'refused'); END`);
      world.host.store.run(`CREATE TRIGGER refuse_delete BEFORE DELETE ON task
        BEGIN SELECT RAISE(ABORT, 'refused'); END`);

      // A change whose write fails tells nobody, and leaves nothing behind: not the other
      // field of the same call, not the status it would have given the stage.
      await expect(
        update(world, expectPresent(step).id, {
          title: "Refused",
          status: "done",
        }),
      ).rejects.toThrow(/refused/u);
      expect(held(world, expectPresent(step).id)).toMatchObject({
        title: "Step",
        status: "todo",
      });
      expect(held(world, expectPresent(stage).id)?.status).toBe("todo");
      expect(told).toEqual([]);
      expect(rows()).toBe(before);

      // A deletion that fails was writing to the step under the stage first: none of it stands,
      // the step's page is not taken away, and nothing is said.
      await expect(
        world.call("tasks", "delete", { taskId: expectPresent(stage).id }),
      ).rejects.toThrow(/refused/u);
      expect(held(world, expectPresent(step).id)).toMatchObject({
        parentId: expectPresent(stage).id,
        ancestors: [{ taskId: expectPresent(stage).id }],
      });
      expect(
        world.client.state().missing[`tasks.${expectPresent(stage).id}`],
      ).not.toBe(true);
      expect(told).toEqual([]);
      expect(rows()).toBe(before);

      // The next write that goes in tells of itself, and of the stage whose page lists it.
      await update(world, expectPresent(step).id, { title: "Renamed" });
      expect(held(world, expectPresent(step).id)?.title).toBe("Renamed");
      expect(told).toEqual(["changed:step", "changed:stage"]);
      expect(
        world.host.store.readValue(sqlNumber, "SELECT COUNT(*) FROM task"),
      ).toBe(2);
      hear();
    } finally {
      await world.stop();
    }
  });

  it("tells every page that reads a changed task, whether or not its own status moved", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      const { agent, conversation } = await place(world);
      // A stage with two steps, and a task that waits for the first of them.
      const { tasks } = await make(world, {
        conversationId: conversation.id,
        tasks: [
          { title: "Stage", assignee: agent.id },
          { title: "Step one", assignee: agent.id, under: 0 },
          { title: "Step two", assignee: agent.id, under: 0 },
          { title: "Waits", assignee: agent.id, after: [1] },
        ],
      });
      const [stage, one, two, waits] = tasks;
      await Promise.all(tasks.map((task) => page(world, task.id)));
      /** Wait until the page of a task is sent again: what the client held is another object then. */
      const sent = (id: string, before: unknown, what: string) =>
        until(() => held(world, id) !== before, what);

      await update(world, expectPresent(one).id, { status: "in_progress" });
      await statusOf(world, expectPresent(stage).id, "in_progress");

      // The other step under way leaves the stage where it is, under way. Its page shows the
      // step all the same, and is sent again for it.
      const stagePage = held(world, expectPresent(stage).id);
      await update(world, expectPresent(two).id, { status: "in_progress" });
      await sent(
        expectPresent(stage).id,
        stagePage,
        "the stage's page to be sent again",
      );
      expect(held(world, expectPresent(stage).id)).toMatchObject({
        status: "in_progress",
        subtasks: { total: 2, done: 0 },
        children: [
          { taskId: expectPresent(one).id, status: "in_progress" },
          { taskId: expectPresent(two).id, status: "in_progress" },
        ],
      });

      // A step made under it is on the stage's page at once, and on the step's own page.
      const withTwo = held(world, expectPresent(stage).id);
      const [three] = (
        await make(world, {
          parent: expectPresent(stage).id,
          tasks: [{ title: "Step three", assignee: agent.id }],
        })
      ).tasks;
      expect(await page(world, expectPresent(three).id)).toMatchObject({
        parentId: expectPresent(stage).id,
        ancestors: [
          {
            taskId: expectPresent(stage).id,
            title: "Stage",
            status: "in_progress",
          },
        ],
      });
      await sent(
        expectPresent(stage).id,
        withTwo,
        "the stage's page to be sent again",
      );
      expect(held(world, expectPresent(stage).id)).toMatchObject({
        subtasks: { total: 3, done: 0 },
        children: [
          expect.objectContaining({ taskId: expectPresent(one).id }),
          expect.objectContaining({ taskId: expectPresent(two).id }),
          {
            taskId: expectPresent(three).id,
            title: "Step three",
            status: "todo",
          },
        ],
      });

      // What a task shows of the one it waits for is on its page again as that one moves: its
      // title…
      const waitsPage = held(world, expectPresent(waits).id);
      await update(world, expectPresent(one).id, { title: "Renamed" });
      await sent(
        expectPresent(waits).id,
        waitsPage,
        "the page of the task that waits to be sent again",
      );
      expect(held(world, expectPresent(waits).id)).toMatchObject({
        dependsOn: [{ taskId: expectPresent(one).id, title: "Renamed" }],
      });
      // …and its status, which says where the edge stands.
      const waitsKept = held(world, expectPresent(waits).id);
      await update(world, expectPresent(one).id, { status: "in_review" });
      await sent(
        expectPresent(waits).id,
        waitsKept,
        "the page of the task that waits to be sent again",
      );
      expect(held(world, expectPresent(waits).id)).toMatchObject({
        dependsOn: [
          {
            taskId: expectPresent(one).id,
            title: "Renamed",
            status: "in_review",
            state: "resolved",
          },
        ],
        waitingOn: [],
      });

      // The other way round, what a step shows of its parent: the stage's new title is on the
      // page of every step under it. The task that waits shows nothing of the stage, and is sent
      // nothing.
      const waitsHeld = held(world, expectPresent(waits).id);
      const onePage = held(world, expectPresent(one).id);
      const twoPage = held(world, expectPresent(two).id);
      await update(world, expectPresent(stage).id, { title: "Renamed stage" });
      await sent(
        expectPresent(one).id,
        onePage,
        "the first step's page to be sent again",
      );
      await sent(
        expectPresent(two).id,
        twoPage,
        "the second step's page to be sent again",
      );
      for (const step of [
        expectPresent(one),
        expectPresent(two),
        expectPresent(three),
      ]) {
        expect(held(world, step.id)?.ancestors?.at(-1)).toMatchObject({
          taskId: expectPresent(stage).id,
          title: "Renamed stage",
        });
      }
      expect(held(world, expectPresent(waits).id)).toBe(waitsHeld);

      // What a step shows of what its parent waits for, through the parent, is read again when
      // the parent's edge goes.
      await world.call("tasks", "addDependency", {
        taskId: expectPresent(waits).id,
        dependsOn: expectPresent(two).id,
      });
      const [under] = (
        await make(world, {
          parent: expectPresent(waits).id,
          tasks: [{ title: "Under it", assignee: agent.id }],
        })
      ).tasks;
      await page(world, expectPresent(under).id);
      expect(held(world, expectPresent(under).id)?.waitingOn).toEqual([
        {
          taskId: expectPresent(two).id,
          number: expectPresent(two).number,
          title: "Step two",
          status: "in_progress",
          state: "waiting",
          via: expectPresent(waits).number,
        },
      ]);
      const underPage = held(world, expectPresent(under).id);
      await world.call("tasks", "removeDependency", {
        taskId: expectPresent(waits).id,
        dependsOn: expectPresent(two).id,
      });
      await sent(
        expectPresent(under).id,
        underPage,
        "the step's page to be sent again",
      );
      expect(held(world, expectPresent(under).id)?.waitingOn).toEqual([]);
    } finally {
      await world.stop();
    }
  });

  it("makes a parent's status again from its subtasks when the host starts", async () => {
    const before = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    let stageId = "";
    let stepId = "";
    try {
      const { agent, conversation } = await place(before);
      const { tasks } = await make(before, {
        conversationId: conversation.id,
        tasks: [
          { title: "Stage", assignee: agent.id },
          { title: "Step", assignee: agent.id, under: 0 },
        ],
      });
      stageId = expectPresent(tasks[0]).id;
      stepId = expectPresent(tasks[1]).id;
      await update(before, stepId, { status: "done" });
      expect(before.host.product.tasks.board.detail(stageId)?.status).toBe(
        "done",
      );
      // The last process died between the subtask's write and its parent's.
      before.host.store.run(
        "UPDATE task SET status = 'todo' WHERE id = ?",
        stageId,
      );
    } finally {
      // The directory stays: the next host keeps everything in it.
      await before.halt();
    }

    const after = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
      dataDir: before.dataDir,
    });
    try {
      expect(
        after.logs.filter((line) =>
          line.includes(
            "corrected the status of 1 parent task(s) from their subtasks",
          ),
        ).length,
      ).toBe(1);
      const stage = await page(after, stageId);
      expect(stage.status).toBe("done");
      expect(activity(after, stageId).at(-1)).toMatchObject({
        kind: "status",
        actor: { kind: "system", agentId: null },
        data: { from: "todo", to: "done", reason: "recomputed" },
      });
      // The rest is as it was: the step is still under the stage, and still done.
      expect(await page(after, stepId)).toMatchObject({
        parentId: stageId,
        status: "done",
      });
      // A number is never given out twice, not even across a restart.
      const taskList = await make(after, {
        conversationId: expectPresent(stage.conversationId),
        tasks: [
          {
            title: "After the restart",
            assignee: expectPresent(stage.assigneeAgentId),
          },
        ],
      });
      const next = expectPresent(taskList.tasks[0]);
      expect(next.number).toBe(3);
    } finally {
      await after.stop();
    }
  });
});

describe("later status", () => {
  it("allows only the user to move a task to later, keeps parents unchanged, and wakes only on user messages", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      const { agent, conversation } = await place(world);
      const { tasks } = await make(world, {
        conversationId: conversation.id,
        tasks: [
          { title: "Plan", assignee: agent.id },
          { title: "Child one", assignee: agent.id, under: 0 },
          { title: "Child two", assignee: agent.id, under: 0 },
        ],
      });
      const plan = expectPresent(tasks[0]);
      const childOne = expectPresent(tasks[1]);
      const childTwo = expectPresent(tasks[2]);

      // Move both children to in_review so the plan derives in_review.
      await update(world, childOne.id, { status: "in_review" });
      await update(world, childTwo.id, { status: "in_review" });
      expect(world.host.product.tasks.board.detail(plan.id)?.status).toBe(
        "in_review",
      );

      // An agent cannot move a task to later.
      expect(() =>
        world.host.product.tasks.board.update(
          childOne.id,
          { status: "later" },
          { kind: "agent", agentId: agent.id },
        ),
      ).toThrow(/Only the user/u);

      // User moves both children to later: the plan parent's status is unaffected.
      await update(world, childOne.id, { status: "later" });
      expect(world.host.product.tasks.board.detail(childOne.id)?.status).toBe(
        "later",
      );
      expect(world.host.product.tasks.board.detail(plan.id)?.status).toBe(
        "in_review",
      );
      await update(world, childTwo.id, { status: "later" });
      expect(world.host.product.tasks.board.detail(plan.id)?.status).toBe(
        "in_review",
      );
      expect(world.host.product.tasks.board.reconcile()).toEqual([]);
      expect(world.host.product.tasks.board.detail(plan.id)?.status).toBe(
        "in_review",
      );

      // Non-user comments do not change a later task's status.
      await world.host.product.tasks.board.postMessage(
        childOne.id,
        "Agent note while parked",
        { kind: "agent", agentId: agent.id },
        { deliver: false },
      );
      expect(world.host.product.tasks.board.detail(childOne.id)?.status).toBe(
        "later",
      );

      // A user message moves the later task back to in_progress.
      await world.host.product.tasks.board.postMessage(
        childOne.id,
        "Back to this now",
        { kind: "user", agentId: null },
        { deliver: false },
      );
      expect(world.host.product.tasks.board.detail(childOne.id)?.status).toBe(
        "in_progress",
      );
    } finally {
      await world.stop();
    }
  });

  it("preserves updatedAt, lastActivityAt, and list order when parking to later or closing to done/cancelled without breaking live sync or archiveStale", async () => {
    const DAY = 24 * 60 * 60 * 1000;
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      const { agent, conversation } = await place(world);
      const { tasks } = await make(world, {
        conversationId: conversation.id,
        tasks: [
          { title: "Old parked", assignee: agent.id },
          { title: "Old finished", assignee: agent.id },
          { title: "Old cancelled", assignee: agent.id },
          { title: "Old parent", assignee: agent.id },
          { title: "Old child", assignee: agent.id, under: 3 },
          { title: "Recent active", assignee: agent.id },
        ],
      });
      const [parked, doneTask, cancelledTask, parentTask, childTask, recent] =
        tasks;
      await Promise.all(tasks.map((task) => page(world, task.id)));

      // Age the older tasks by 30 days (both task.updated_at and task_activity.created_at).
      const oldAt = Date.now() - 30 * DAY;
      const olderIds = [
        expectPresent(parked).id,
        expectPresent(doneTask).id,
        expectPresent(cancelledTask).id,
        expectPresent(parentTask).id,
        expectPresent(childTask).id,
      ];
      for (const [index, id] of olderIds.entries()) {
        const at = oldAt + index * 1000;
        world.host.store.run(
          "UPDATE task SET created_at = ?, updated_at = ? WHERE id = ?",
          at,
          at,
          id,
        );
        world.host.store.run(
          "UPDATE task_activity SET created_at = ? WHERE task_id = ?",
          at,
          id,
        );
      }
      // Push refreshed snapshot so the client sees the aged timestamps and ordering.
      await update(world, expectPresent(recent).id, {
        title: "Recent active!",
      });
      await until(
        () => listed(world)[0]?.id === expectPresent(recent).id,
        "recent task to lead the board",
      );

      const snapshotOf = (id: string) => {
        const row = world.host.product.tasks.board
          .list()
          .find((item) => item.id === id);
        expect(row).toBeDefined();
        return {
          updatedAt: expectPresent(row).updatedAt,
          lastActivityAt: expectPresent(row).lastActivityAt,
        };
      };
      const parkedBefore = snapshotOf(expectPresent(parked).id);
      const doneBefore = snapshotOf(expectPresent(doneTask).id);
      const cancelledBefore = snapshotOf(expectPresent(cancelledTask).id);
      const parentBefore = snapshotOf(expectPresent(parentTask).id);
      const childBefore = snapshotOf(expectPresent(childTask).id);
      const orderBefore = listed(world).map((item) => item.id);

      // 1. Moving an old task to later keeps updatedAt & lastActivityAt intact, keeps list order,
      //    still pushes live wire state with status/nextAction = 'later', and logs status activity.
      await update(world, expectPresent(parked).id, { status: "later" });
      await until(
        () =>
          listed(world).find((item) => item.id === expectPresent(parked).id)
            ?.status === "later",
        "live wire sync to deliver later status without updatedAt change",
      );
      const parkedAfter = expectPresent(
        listed(world).find((item) => item.id === expectPresent(parked).id),
      );
      expect(parkedAfter.status).toBe("later");
      expect(parkedAfter.nextAction).toBe("later");
      expect(parkedAfter.updatedAt).toBe(parkedBefore.updatedAt);
      expect(parkedAfter.lastActivityAt).toBe(parkedBefore.lastActivityAt);
      expect(listed(world).map((item) => item.id)).toEqual(orderBefore);
      expect(activity(world, expectPresent(parked).id).at(-1)).toMatchObject({
        kind: "status",
        data: { from: "todo", to: "later" },
      });

      // 2. Moving a subtask to later leaves both child and parent timestamps & order unchanged.
      await update(world, expectPresent(childTask).id, { status: "later" });
      await until(
        () =>
          listed(world).find((item) => item.id === expectPresent(childTask).id)
            ?.status === "later",
        "subtask later status to sync",
      );
      expect(snapshotOf(expectPresent(childTask).id)).toEqual(childBefore);
      expect(snapshotOf(expectPresent(parentTask).id)).toEqual(parentBefore);
      expect(listed(world)[0]?.id).toBe(expectPresent(recent).id);

      // 3. Moving old tasks to done / cancelled preserves updatedAt & lastActivityAt and does not
      //    jump them to the top, while recording completedAt and fresh status activity.
      await update(world, expectPresent(doneTask).id, { status: "done" });
      await update(world, expectPresent(cancelledTask).id, {
        status: "cancelled",
      });
      await until(
        () =>
          listed(world).find((item) => item.id === expectPresent(doneTask).id)
            ?.status === "done" &&
          listed(world).find(
            (item) => item.id === expectPresent(cancelledTask).id,
          )?.status === "cancelled",
        "done and cancelled statuses to sync",
      );
      const doneAfter = expectPresent(
        listed(world).find((item) => item.id === expectPresent(doneTask).id),
      );
      const cancelledAfter = expectPresent(
        listed(world).find(
          (item) => item.id === expectPresent(cancelledTask).id,
        ),
      );
      expect(doneAfter.updatedAt).toBe(doneBefore.updatedAt);
      expect(doneAfter.lastActivityAt).toBe(doneBefore.lastActivityAt);
      expect(doneAfter.completedAt).toBeGreaterThan(doneBefore.updatedAt);
      expect(cancelledAfter.updatedAt).toBe(cancelledBefore.updatedAt);
      expect(cancelledAfter.lastActivityAt).toBe(
        cancelledBefore.lastActivityAt,
      );
      expect(listed(world).map((item) => item.id)).toEqual(orderBefore);

      // 4. archiveStale MUST NOT immediately archive old tasks that were just marked done/cancelled
      //    (or parked in later), because task_activity records the status transition timestamp.
      const now = Date.now();
      expect(world.host.product.tasks.board.archiveStale(3, now)).toEqual([]);
      // Four days after closing, done and cancelled tasks archive normally, while later never does.
      const archivedIds = world.host.product.tasks.board.archiveStale(
        3,
        now + 4 * DAY,
      );
      expect(archivedIds.sort()).toEqual(
        [
          expectPresent(cancelledTask).id,
          expectPresent(doneTask).id,
        ].toSorted(),
      );

      // 5. Leaving later (manual status change or user comment) DOES refresh updatedAt & lastActivityAt.
      await update(world, expectPresent(parked).id, { status: "in_progress" });
      await until(
        () => listed(world)[0]?.id === expectPresent(parked).id,
        "resumed task to jump to the top",
      );
      const resumed = expectPresent(
        listed(world).find((item) => item.id === expectPresent(parked).id),
      );
      expect(resumed.updatedAt).toBeGreaterThan(parkedBefore.updatedAt);
      expect(resumed.lastActivityAt).toBeGreaterThan(
        expectPresent(parkedBefore.lastActivityAt),
      );

      await world.host.product.tasks.board.postMessage(
        expectPresent(childTask).id,
        "Picking this back up",
        { kind: "user", agentId: null },
        { deliver: false },
      );
      await until(
        () => listed(world)[0]?.id === expectPresent(childTask).id,
        "commented later task to wake and move to top",
      );
      const commented = expectPresent(
        listed(world).find((item) => item.id === expectPresent(childTask).id),
      );
      expect(commented.status).toBe("in_progress");
      expect(commented.updatedAt).toBeGreaterThan(childBefore.updatedAt);
      expect(commented.lastActivityAt).toBeGreaterThan(
        expectPresent(childBefore.lastActivityAt),
      );
    } finally {
      await world.stop();
    }
  });

  it("migration 0070 preserves existing tasks, foreign keys, and AUTOINCREMENT high-water mark", async () => {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { fileURLToPath } = await import("node:url");
    const { applyMigrations, loadMigrations, openDatabase } = await import(
      "../src/db"
    );

    const dir = mkdtempSync(join(tmpdir(), "yuki-mig-0070-"));
    try {
      const db = openDatabase(join(dir, "yuki.sqlite"));
      const all = loadMigrations(
        fileURLToPath(new URL("../src/migrations/", import.meta.url)),
      );
      const before = all.filter((m) => m.id < "0070-");
      const target = all.filter((m) => m.id >= "0070-");
      applyMigrations(db, before);

      db.prepare(
        "INSERT INTO task (id, title, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      ).run("t1", "Keep me", "in_review", 1000, 1000);
      db.prepare(
        "INSERT INTO task (id, title, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      ).run("t2", "Deleted highest", "todo", 1001, 1001);
      db.prepare(
        "INSERT INTO task_activity (id, task_id, kind, actor, data, created_at) VALUES (?, ?, 'created', 'user', '{}', 1000)",
      ).run("a1", "t1");
      db.prepare("DELETE FROM task WHERE id = ?").run("t2");

      // Before 0070, 'later' violates the CHECK constraint.
      expect(() =>
        db.prepare("UPDATE task SET status = 'later' WHERE id = ?").run("t1"),
      ).toThrow();

      applyMigrations(db, target);

      // Existing row and foreign-key child stay intact, and 'later' is now accepted.
      db.prepare("UPDATE task SET status = 'later' WHERE id = ?").run("t1");
      expect(
        db.prepare("SELECT status FROM task WHERE id = ?").get("t1"),
      ).toEqual({ status: "later" });
      expect(
        db
          .prepare("SELECT COUNT(*) AS n FROM task_activity WHERE task_id = ?")
          .get("t1"),
      ).toEqual({ n: 1 });

      // Next inserted task must get #3, never reusing deleted #2.
      db.prepare(
        "INSERT INTO task (id, title, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      ).run("t3", "Fresh", "todo", 1002, 1002);
      expect(
        db.prepare("SELECT number FROM task WHERE id = ?").get("t3"),
      ).toEqual({ number: 3 });
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces pin invariants without touching updatedAt, auto-clears on later/done/cancelled/archive, and self-heals dirty rows", async () => {
    const DAY = 24 * 60 * 60 * 1000;
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      const { agent, conversation } = await place(world);
      const { tasks } = await make(world, {
        conversationId: conversation.id,
        tasks: [
          { title: "Pin toggle", assignee: agent.id },
          { title: "To later", assignee: agent.id },
          { title: "To done", assignee: agent.id },
          { title: "To cancelled", assignee: agent.id },
          { title: "To archive", assignee: agent.id },
          { title: "Newest active", assignee: agent.id },
        ],
      });
      const [
        toggleTask,
        laterTask,
        doneTask,
        cancelledTask,
        archiveTask,
        newestTask,
      ] = tasks;
      await Promise.all(tasks.map((task) => page(world, task.id)));

      // Age the first five tasks so newestTask leads the chronological list.
      const oldAt = Date.now() - 10 * DAY;
      for (const [index, task] of [
        expectPresent(toggleTask),
        expectPresent(laterTask),
        expectPresent(doneTask),
        expectPresent(cancelledTask),
        expectPresent(archiveTask),
      ].entries()) {
        const at = oldAt + index * 1000;
        world.host.store.run(
          "UPDATE task SET created_at = ?, updated_at = ? WHERE id = ?",
          at,
          at,
          task.id,
        );
        world.host.store.run(
          "UPDATE task_activity SET created_at = ? WHERE task_id = ?",
          at,
          task.id,
        );
      }
      await update(world, expectPresent(newestTask).id, {
        title: "Newest active!",
      });
      await until(
        () => listed(world)[0]?.id === expectPresent(newestTask).id,
        "newest task to lead the board",
      );

      const snapshotOf = (id: string) => {
        const row = world.host.product.tasks.board
          .list()
          .find((item) => item.id === id);
        expect(row).toBeDefined();
        return {
          updatedAt: expectPresent(row).updatedAt,
          lastActivityAt: expectPresent(row).lastActivityAt,
          activityCount: activity(world, id).length,
        };
      };
      const orderBefore = listed(world).map((item) => item.id);
      const toggleBefore = snapshotOf(expectPresent(toggleTask).id);

      // 1. Pin and unpin keep updatedAt, lastActivityAt, and list order intact, with zero activity noise.
      await update(world, expectPresent(toggleTask).id, { pinned: true });
      await until(
        () =>
          listed(world).find((item) => item.id === expectPresent(toggleTask).id)
            ?.pinned === true,
        "pinned: true to sync live without touching updatedAt",
      );
      expect(snapshotOf(expectPresent(toggleTask).id)).toEqual(toggleBefore);
      expect(listed(world).map((item) => item.id)).toEqual(orderBefore);

      await update(world, expectPresent(toggleTask).id, { pinned: false });
      await until(
        () =>
          listed(world).find((item) => item.id === expectPresent(toggleTask).id)
            ?.pinned === false,
        "pinned: false to sync live without touching updatedAt",
      );
      expect(snapshotOf(expectPresent(toggleTask).id)).toEqual(toggleBefore);
      expect(listed(world).map((item) => item.id)).toEqual(orderBefore);

      // 2. Pinning then transitioning to later / done / cancelled clears pinned and preserves updatedAt.
      for (const [task, nextStatus] of [
        [expectPresent(laterTask), "later"],
        [expectPresent(doneTask), "done"],
        [expectPresent(cancelledTask), "cancelled"],
      ] as const) {
        const before = snapshotOf(task.id);
        await update(world, task.id, { pinned: true });
        await until(
          () =>
            listed(world).find((item) => item.id === task.id)?.pinned === true,
          `${task.id} to be pinned`,
        );
        await update(world, task.id, { status: nextStatus });
        await until(
          () =>
            listed(world).find((item) => item.id === task.id)?.status ===
              nextStatus &&
            listed(world).find((item) => item.id === task.id)?.pinned === false,
          `${task.id} to clear pinned on ${nextStatus}`,
        );
        const after = expectPresent(
          listed(world).find((item) => item.id === task.id),
        );
        expect(after.pinned).toBe(false);
        expect(after.updatedAt).toBe(before.updatedAt);
        expect(after.lastActivityAt).toBe(before.lastActivityAt);
        expect(
          world.host.store.readValue(
            sqlNumber,
            "SELECT pinned FROM task WHERE id = ?",
            task.id,
          ),
        ).toBe(0);
      }

      // 3. Archiving a pinned task clears pinned in SQLite so unarchiving never resurrects it.
      await update(world, expectPresent(archiveTask).id, { pinned: true });
      await until(
        () =>
          listed(world).find(
            (item) => item.id === expectPresent(archiveTask).id,
          )?.pinned === true,
        "archiveTask to be pinned",
      );
      await archive(world, expectPresent(archiveTask).id);
      await putAway(world, 1);
      expect(
        world.host.store.readValue(
          sqlNumber,
          "SELECT pinned FROM task WHERE id = ?",
          expectPresent(archiveTask).id,
        ),
      ).toBe(0);
      expect(archived(world)[0]?.pinned).toBe(false);

      // Concurrent pinned: true on an archived task silently normalizes to false and does not revive it.
      const archivedPin = await update(world, expectPresent(archiveTask).id, {
        pinned: true,
      });
      expect(archivedPin.task.pinned).toBe(false);
      expect(archivedPin.task.archivedAt).not.toBeNull();

      await world.call<TaskResults["unarchive"]>("tasks", "unarchive", {
        taskId: expectPresent(archiveTask).id,
      });
      await until(
        () =>
          listed(world).some(
            (item) => item.id === expectPresent(archiveTask).id,
          ),
        "unarchived task to return to board",
      );
      expect(
        listed(world).find((item) => item.id === expectPresent(archiveTask).id)
          ?.pinned,
      ).toBe(false);

      // 4. Concurrent pinned: true on later / done / cancelled tasks silently normalizes to false without throwing.
      for (const task of [
        expectPresent(laterTask),
        expectPresent(doneTask),
        expectPresent(cancelledTask),
      ]) {
        const res = await update(world, task.id, { pinned: true });
        expect(res.task.pinned).toBe(false);
        expect(
          world.host.store.readValue(
            sqlNumber,
            "SELECT pinned FROM task WHERE id = ?",
            task.id,
          ),
        ).toBe(0);
      }

      // 5. Historical dirty SQLite rows (pinned = 1 on later/archived) self-heal on read and stay unpinned on unarchive.
      world.host.store.run(
        "UPDATE task SET pinned = 1 WHERE id = ?",
        expectPresent(laterTask).id,
      );
      expect(
        world.host.product.tasks.board.detail(expectPresent(laterTask).id)
          ?.pinned,
      ).toBe(false);

      await archive(world, expectPresent(doneTask).id);
      await putAway(world, 1);
      world.host.store.run(
        "UPDATE task SET pinned = 1 WHERE id = ?",
        expectPresent(doneTask).id,
      );
      expect(
        world.host.product.tasks.board.detail(expectPresent(doneTask).id)
          ?.pinned,
      ).toBe(false);
      await world.call<TaskResults["unarchive"]>("tasks", "unarchive", {
        taskId: expectPresent(doneTask).id,
      });
      expect(
        world.host.product.tasks.board.detail(expectPresent(doneTask).id)
          ?.pinned,
      ).toBe(false);
      expect(
        world.host.store.readValue(
          sqlNumber,
          "SELECT pinned FROM task WHERE id = ?",
          expectPresent(doneTask).id,
        ),
      ).toBe(0);
    } finally {
      await world.stop();
    }
  });
});
