/*
 * Regression tests for TaskGraph, TaskBoard, TaskQuestions, TaskRunner, and draft confirmation
 * safety invariants (V-51..V-58).
 */
import { sqlText, rowOf } from "@yuki/host-core/store";
import { expectPresent } from "../../../test/expect-present";
import type { ScriptedTurn } from "./fixtures/oar-free-testing";
import {
  statusEntry,
  type BoardTaskDetail,
  type InteractionView,
  type TaskArgs,
  type TaskActivityView,
  type TaskDetailSections,
  type TaskResults,
  type TaskRunView,
} from "@yuki/client-contracts";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assert, describe, expect, it, vi } from "vitest";
import { taskFromDraft } from "../src/tasks/creation";
import { landingStatus, TaskDrafts } from "../src/tasks/drafts";
import { TaskGraph, type GraphEdge, type GraphTask } from "../src/tasks/graph";
import { BugReviews } from "../src/tasks/bug-review";
import { TaskQuestions } from "../src/tasks/questions";
import { TaskRunStore } from "../src/tasks/runs";
import { TaskRunner } from "../src/tasks/runner";
import { TaskStore } from "../src/tasks/store";
import type { SessionRecord } from "../src/sessions/record";
import { toolsOf } from "./tools";
import {
  CLAUDE,
  World,
  gated,
  puppet,
  registryOf,
  runtimeOf,
  section,
  until,
} from "./world";

function initGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "README.md"), "# repo\n");
  for (const args of [
    ["init", "--quiet", "-b", "main"],
    ["add", "."],
    ["commit", "--quiet", "-m", "Initial"],
  ]) {
    execFileSync(
      "git",
      [
        "-C",
        dir,
        "-c",
        "user.name=Tests",
        "-c",
        "user.email=tests@example.invalid",
        ...args,
      ],
      { encoding: "utf8" },
    );
  }
}

function latch(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

const taskDetail = (
  world: World,
  taskId: string,
): BoardTaskDetail | undefined =>
  section<TaskDetailSections["task"]>(world.client, `tasks.${taskId}`, "task");

const taskRuns = (world: World, taskId: string): TaskRunView[] =>
  taskDetail(world, taskId)?.runs ?? [];

const inboxQuestions = (world: World): InteractionView[] =>
  section<InteractionView[]>(world.client, "inbox", "list") ?? [];

const questionsInDb = (
  world: World,
  taskId: string,
): { id: string; status: string }[] =>
  world.host.store.readAll(
    rowOf({ id: sqlText, status: sqlText }),
    "SELECT id, status FROM task_question WHERE task_id = ? ORDER BY rowid ASC",
    taskId,
  );

async function waitRun(
  world: World,
  taskId: string,
  status: TaskRunView["status"],
  index = 0,
): Promise<TaskRunView> {
  await until(
    () => {
      const current = taskRuns(world, taskId)[index];
      if (
        current !== undefined &&
        status === "completed" &&
        current.status === "failed"
      ) {
        throw new Error(
          `run #${index} of ${taskId} failed unexpectedly: ${current.error ?? "unknown error"}`,
        );
      }
      return current?.status === status;
    },
    `run #${index} of ${taskId} to be ${status} (is ${taskRuns(world, taskId)[index]?.status ?? "none"})`,
    20_000,
  );
  return expectPresent(taskRuns(world, taskId)[index]);
}

describe("TaskGraph invariants (V-51, V-58)", () => {
  it("rejects a new edge to a cancelled task but allows changing an existing one", () => {
    const task: GraphTask = {
      id: "a",
      number: 1,
      title: "A",
      status: "todo",
      parentId: null,
      projectId: "proj",
      workspaceMode: "worktree",
    };
    const target: GraphTask = {
      ...task,
      id: "b",
      number: 2,
      title: "B",
      status: "cancelled",
    };
    const graph = new TaskGraph([task, target], []);
    expect(() => {
      graph.checkEdge("a", "b");
    }).toThrow('#2 "B" is cancelled, so #1 "A" cannot wait for it');
    expect(() => {
      graph.checkParent("a", "missing");
    }).toThrow("no such task: missing");
    const existing = new TaskGraph(
      [task, target],
      [{ taskId: "a", dependsOnId: "b", requireDone: false }],
    );
    expect(() => {
      existing.checkEdge("a", "b");
    }).not.toThrow();
  });

  it("preserves ancestor requireDone=true when a descendant also has requireDone=false on the same dependency (V-51)", () => {
    const tasks: GraphTask[] = [
      {
        id: "gp",
        number: 1,
        title: "Grandparent",
        status: "todo",
        projectId: "proj",
        workspaceMode: "worktree",
        parentId: null,
      },
      {
        id: "p",
        number: 2,
        title: "Parent",
        status: "todo",
        projectId: "proj",
        workspaceMode: "worktree",
        parentId: "gp",
      },
      {
        id: "c",
        number: 3,
        title: "Child",
        status: "todo",
        projectId: "proj",
        workspaceMode: "worktree",
        parentId: "p",
      },
      {
        id: "dep",
        number: 4,
        title: "Dependency",
        status: "in_review",
        projectId: "proj",
        workspaceMode: "worktree",
        parentId: null,
      },
    ];
    const edges: GraphEdge[] = [
      { taskId: "c", dependsOnId: "dep", requireDone: false },
      { taskId: "gp", dependsOnId: "dep", requireDone: true },
    ];
    const inReview = new TaskGraph(tasks, edges);
    expect(inReview.gate("gp").state).toBe("waiting");
    expect(inReview.gate("p").state).toBe("waiting");
    expect(inReview.gate("c").state).toBe("waiting");
    expect(inReview.heldBy("c")).toEqual([
      { taskId: "c", dependsOnId: "dep", requireDone: true, inherited: false },
    ]);

    const done = new TaskGraph(
      tasks.map((t) => (t.id === "dep" ? { ...t, status: "done" } : t)),
      edges,
    );
    expect(done.gate("gp").state).toBe("resolved");
    expect(done.gate("p").state).toBe("resolved");
    expect(done.gate("c").state).toBe("resolved");
  });

  it("refuses checkParent when an ancestor/descendant dependency exists even if parent.runsWithChildren is true (V-58)", () => {
    const baseTasks: GraphTask[] = [
      {
        id: "gp",
        number: 1,
        title: "GrandparentWorker",
        status: "in_progress",
        projectId: "proj",
        workspaceMode: "worktree",
        parentId: null,
        runsWithChildren: true,
      },
      {
        id: "p",
        number: 2,
        title: "ParentWorker",
        status: "in_progress",
        projectId: "proj",
        workspaceMode: "worktree",
        parentId: "gp",
        runsWithChildren: true,
      },
      {
        id: "c",
        number: 3,
        title: "Subtask",
        status: "todo",
        projectId: "proj",
        workspaceMode: "worktree",
        parentId: null,
      },
      {
        id: "gc",
        number: 4,
        title: "Grandchild",
        status: "todo",
        projectId: "proj",
        workspaceMode: "worktree",
        parentId: "c",
      },
    ];

    // Child directly depends on parent
    expect(() => {
      new TaskGraph(baseTasks, [
        { taskId: "c", dependsOnId: "p", requireDone: false },
      ]).checkParent("c", "p");
    }).toThrow(/cannot be a subtask of .*: that would close a cycle/u);

    // Parent directly depends on child
    expect(() => {
      new TaskGraph(baseTasks, [
        { taskId: "p", dependsOnId: "c", requireDone: false },
      ]).checkParent("c", "p");
    }).toThrow(/cannot be a subtask of .*: that would close a cycle/u);

    // Child depends on ancestor of parent (gp)
    expect(() => {
      new TaskGraph(baseTasks, [
        { taskId: "c", dependsOnId: "gp", requireDone: false },
      ]).checkParent("c", "p");
    }).toThrow(/cannot be a subtask of .*: that would close a cycle/u);

    // Ancestor of parent (gp) depends on descendant of child (gc)
    expect(() => {
      new TaskGraph(baseTasks, [
        { taskId: "gp", dependsOnId: "gc", requireDone: false },
      ]).checkParent("c", "p");
    }).toThrow(/cannot be a subtask of .*: that would close a cycle/u);
  });
});

async function prepareSubtask(world: World): Promise<{
  parent: BoardTaskDetail;
  request: TaskArgs["createSubtask"];
}> {
  const { project } = await world.project();
  const worker = await world.agent("Worker");
  const {
    tasks: [parent],
  } = await world.call<TaskResults["create"]>("tasks", "create", {
    projectId: project.id,
    tasks: [
      { title: "Deploy", assignee: worker.id, modelOverride: "claude:test" },
    ],
  });
  assert.isDefined(parent);
  assert.isDefined(parent.executionConversationId);
  return {
    parent,
    request: {
      conversationId: parent.executionConversationId,
      expectedAgentId: worker.id,
      description: "  Check staging\nKeep the database intact.  ",
      clientMutationId: "quick-deploy",
    },
  };
}

describe("quick subtasks from an execution chat", () => {
  it("creates one user-owned child on retry and keeps the parent writable", async () => {
    const worker = gated();
    const world = await World.start({
      runtimes: registryOf(runtimeOf("claude", worker.turn)),
    });
    try {
      const { parent, request } = await prepareSubtask(world);
      await world.follow(`tasks.${parent.id}`);
      const original = await waitRun(world, parent.id, "running");
      const create = async (): Promise<TaskResults["createSubtask"]> =>
        world.call("tasks", "createSubtask", request);
      const [{ task }, concurrent] = await Promise.all([create(), create()]);
      expect(concurrent.task.id).toBe(task.id);
      const replay = await create();
      expect(replay.task.id).toBe(task.id);
      expect(task).toMatchObject({
        parentId: parent.id,
        createdBy: { kind: "user" },
        assigneeAgentId: request.expectedAgentId,
        modelOverride: "claude:test",
        title: "Check staging",
        description: request.description.trim(),
        projectId: parent.projectId,
        directoryIds: parent.directoryIds,
        workspaceMode: parent.workspaceMode,
      });
      const board = world.host.product.tasks.board;
      expect(board.detail(parent.id)).toMatchObject({
        status: "in_progress",
        runsWithChildren: true,
        executionConversationId: parent.executionConversationId,
        children: [{ taskId: task.id }],
      });
      expect(board.isPlan(parent.id)).toBe(false);
      expect(
        board.activity(parent.id).filter((entry) => entry.kind === "comment"),
      ).toHaveLength(0);
      worker.release();
      await world.follow(`tasks.${task.id}`);
      const childRun = await waitRun(world, task.id, "completed");
      const finished = await waitRun(world, parent.id, "completed");
      expect(finished.id).toBe(original.id);
      expect(childRun.sessionId).not.toBe(finished.sessionId);
      await world.sendTask(parent.id, { text: "Continue the deployment" });
      const followUp = await waitRun(world, parent.id, "completed", 1);
      expect(followUp.sessionId).toBe(finished.sessionId);
    } finally {
      worker.release();
      await world.stop();
    }
  });

  it("rejects an empty request, stale executor or closed parent without changing the task", async () => {
    const probing = latch();
    const finish = latch();
    let delay = false;
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
      isRepository: async () => {
        if (delay) {
          probing.open();
          await finish.wait;
        }
        return false;
      },
    });
    try {
      const { parent, request } = await prepareSubtask(world);
      await expect(
        world.call("tasks", "createSubtask", { ...request, description: "  " }),
      ).rejects.toThrow(/description/iu);
      await expect(
        world.call("tasks", "createSubtask", {
          ...request,
          expectedAgentId: "other",
        }),
      ).rejects.toThrow(/executor changed/iu);
      delay = true;
      const creating = world.call("tasks", "createSubtask", request);
      await probing.wait;
      world.host.product.tasks.board.update(
        parent.id,
        { status: "cancelled" },
        { kind: "user", agentId: null },
      );
      finish.open();
      await expect(creating).rejects.toThrow(/unavailable/iu);
      expect(world.host.product.tasks.board.list()).toHaveLength(1);
    } finally {
      finish.open();
      await world.stop();
    }
  });
});

describe("TaskBoard settle, TaskQuestions, and confirmDraft invariants (V-52, V-54, V-55, V-56, V-57)", () => {
  it("distinguishes an earlier comment from a new answer at the same timestamp", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      const { project } = await world.project(world.dataDir);
      const agent = await world.agent("Worker", "claude");
      const { tasks } = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [{ title: "Deploy", assignee: agent.id }],
        },
      );
      const id = tasks[0]?.id ?? "";
      const board = world.host.product.tasks.board;
      const user = { kind: "user", agentId: null } as const;
      board.update(id, { status: "in_progress" }, user);
      await board.postMessage(id, "Check staging", user, { deliver: false });
      const at = board.activity(id).at(-1)?.createdAt ?? 0;
      expect(at).toBeGreaterThan(0);
      const questions = new TaskQuestions({
        store: world.host.store,
        board,
        now: () => at,
        runner: {
          asked: () => undefined,
          answered: () => undefined,
          tell: async () => undefined,
          workingRunOf: () => undefined,
        },
      });
      const run = new TaskRunStore(world.host.store).create(
        id,
        null,
        null,
        null,
        true,
      );
      const question = await questions.ask({
        taskId: id,
        runId: run.id,
        agentId: agent.id,
        sessionId: "deploy",
        prompt: "Promote staging?",
      });
      expect(question.status).toBe("pending");
      await board.postMessage(id, "Private note", user, { delivery: "record" });
      expect(questions.waiting(id)?.id).toBe(question.id);
      await board.postMessage(id, "Go ahead", user, { deliver: false });
      expect(questions.waiting(id)).toBeNull();
    } finally {
      await world.stop();
    }
  });

  it("does not resurrect a finished task or latch runner.asked if the task finishes during ask() postMessage (V-52)", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      const repoDir = join(world.dataDir, "repo-v52");
      initGitRepo(repoDir);
      const { project } = await world.project(repoDir);
      const worker = await world.agent("Worker", "claude");
      const createdTasks = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [{ title: "Ask race", assignee: worker.id }],
        },
      );
      const created = expectPresent(createdTasks.tasks[0]);
      const board = world.host.product.tasks.board;
      board.update(
        created.id,
        { status: "in_progress" },
        { kind: "user", agentId: null },
      );

      const askedSpy = vi.fn();
      const answeredSpy = vi.fn();
      let postResolve!: () => void;
      const postPaused = new Promise<void>((resolve) => {
        postResolve = resolve;
      });
      const postEntered = latch();

      const wrappedBoard = {
        find: board.find.bind(board),
        isPlan: board.isPlan.bind(board),
        update: board.update.bind(board),
        onChange: board.onChange.bind(board),
        postMessage: async (...args: Parameters<typeof board.postMessage>) => {
          await board.postMessage(...args);
          postEntered.open();
          await postPaused;
        },
      };

      const questions = new TaskQuestions({
        store: world.host.store,
        board: wrappedBoard,
        runner: {
          asked: askedSpy,
          answered: answeredSpy,
          tell: async () => undefined,
          workingRunOf: () => undefined,
        },
      });

      const runs = new TaskRunStore(world.host.store);
      const run = runs.create(created.id, null, null, null, true);

      const askPromise = questions.ask({
        taskId: created.id,
        runId: run.id,
        agentId: worker.id,
        sessionId: "session-v52",
        prompt: "Proceed with option A?",
      });

      await postEntered.wait;
      // User marks the task done while ask() is suspended across await board.postMessage.
      board.update(
        created.id,
        { status: "done" },
        { kind: "user", agentId: null },
      );
      postResolve();

      const result = await askPromise;
      expect(result.status).toBe("canceled");
      expect(board.find(created.id)?.status).toBe("done");
      expect(askedSpy).not.toHaveBeenCalled();
      expect(questions.waiting(created.id)).toBeNull();
    } finally {
      await world.stop();
    }
  });

  it("cancels a pending ask_user question when the task moves out of blocked or becomes a plan (V-54)", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      const repoDir = join(world.dataDir, "repo-v54");
      initGitRepo(repoDir);
      const { project } = await world.project(repoDir);
      const worker = await world.agent("Worker", "claude");
      const board = world.host.product.tasks.board;
      const USER = { kind: "user" as const, agentId: null };

      const answeredSpy = vi.fn();
      const questions = new TaskQuestions({
        store: world.host.store,
        board,
        runner: {
          asked: vi.fn(),
          answered: answeredSpy,
          tell: async () => undefined,
          workingRunOf: () => undefined,
        },
      });

      const runs = new TaskRunStore(world.host.store);

      // 1. Moving out of blocked to todo / backlog / in_review cancels the pending question.
      for (const nextStatus of ["todo", "backlog", "in_review"] as const) {
        const createdTasks = await world.call<TaskResults["create"]>(
          "tasks",
          "create",
          {
            projectId: project.id,
            tasks: [{ title: `Move to ${nextStatus}`, assignee: worker.id }],
          },
        );
        const t = expectPresent(createdTasks.tasks[0]);
        board.update(t.id, { status: "in_progress" }, USER);
        const run = runs.create(t.id, null, null, null, true);
        const view = await questions.ask({
          taskId: t.id,
          runId: run.id,
          agentId: worker.id,
          sessionId: `session-${nextStatus}`,
          prompt: `Question before ${nextStatus}?`,
        });
        expect(view.status).toBe("pending");
        expect(board.find(t.id)?.status).toBe("blocked");

        board.update(t.id, { status: nextStatus }, USER);
        expect(board.find(t.id)?.status).toBe(nextStatus);
        expect(questions.waiting(t.id)).toBeNull();
        expect(questionsInDb(world, t.id)).toEqual([
          { id: view.id, status: "canceled" },
        ]);
        expect(answeredSpy).toHaveBeenCalledWith(run.id);
      }

      // 2. Becoming a plan (even with a blocked child so derived status stays blocked) cancels the question.
      const createdTasks2 = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [{ title: "Becomes plan", assignee: worker.id }],
        },
      );
      const parent = expectPresent(createdTasks2.tasks[0]);
      const createdTasks3 = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [{ title: "Blocked child", assignee: worker.id }],
        },
      );
      const child = expectPresent(createdTasks3.tasks[0]);
      board.update(parent.id, { status: "in_progress" }, USER);
      board.update(child.id, { status: "blocked" }, USER);

      const planRun = runs.create(parent.id, null, null, null, true);
      const q = await questions.ask({
        taskId: parent.id,
        runId: planRun.id,
        agentId: worker.id,
        sessionId: "session-plan",
        prompt: "Question before plan?",
      });
      expect(q.status).toBe("pending");
      expect(board.find(parent.id)?.status).toBe("blocked");

      board.setParent(child.id, parent.id, USER);
      expect(board.isPlan(parent.id)).toBe(true);
      expect(board.find(parent.id)?.status).toBe("blocked");
      expect(questions.waiting(parent.id)).toBeNull();
      expect(questionsInDb(world, parent.id)).toEqual([
        { id: q.id, status: "canceled" },
      ]);
      expect(answeredSpy).toHaveBeenCalledWith(planRun.id);
    } finally {
      await world.stop();
    }
  });

  it("never overwrites a plan status or resurrects an archived task in #settle when a cancelled dependency is removed (V-55, V-56)", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      const repoDir = join(world.dataDir, "repo-v55-v56");
      initGitRepo(repoDir);
      const { project } = await world.project(repoDir);
      const worker = await world.agent("Worker", "claude");
      const board = world.host.product.tasks.board;
      const USER = { kind: "user" as const, agentId: null };

      // Shared cancelled dependency
      const createdTasks = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [{ title: "Cancelled dep", assignee: worker.id }],
        },
      );
      const dep = expectPresent(createdTasks.tasks[0]);

      // V-55: task blocked by dependency_cancelled, then adopted as plan with a blocked child
      const createdTasks2 = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [
            {
              title: "Plan blocked by dep",
              assignee: worker.id,
              dependsOn: [{ task: dep.id }],
            },
          ],
        },
      );
      const planTask = expectPresent(createdTasks2.tasks[0]);
      const createdTasks3 = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [{ title: "Blocked subtask", assignee: worker.id }],
        },
      );
      const blockedChild = expectPresent(createdTasks3.tasks[0]);

      // V-56: task blocked by dependency_cancelled, then archived
      const createdTasks4 = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [
            {
              title: "Archived blocked task",
              assignee: worker.id,
              dependsOn: [{ task: dep.id }],
            },
          ],
        },
      );
      const archivedTask = expectPresent(createdTasks4.tasks[0]);

      board.update(dep.id, { status: "cancelled" }, USER);
      board.blockOnCancelled(planTask.id);
      board.blockOnCancelled(archivedTask.id);
      expect(board.find(planTask.id)?.status).toBe("blocked");
      expect(board.find(archivedTask.id)?.status).toBe("blocked");

      // Turn planTask into a plan whose only child is blocked
      board.update(blockedChild.id, { status: "blocked" }, USER);
      board.setParent(blockedChild.id, planTask.id, USER);
      expect(board.isPlan(planTask.id)).toBe(true);
      expect(board.find(planTask.id)?.status).toBe("blocked");
      const planStatusEntries = board
        .activity(planTask.id)
        .filter((e: TaskActivityView) => e.kind === "status");
      const lastPlanStatus = planStatusEntries.at(-1);
      expect(
        lastPlanStatus === undefined
          ? undefined
          : statusEntry(lastPlanStatus.data)?.reason,
      ).toBe("subtasks");

      // Archive archivedTask
      board.archive(archivedTask.id, USER);
      expect(board.find(archivedTask.id)?.archivedAt).not.toBeNull();

      // Remove cancelled dependency from both tasks (triggers #graphChanged -> #settle)
      board.removeDependency(planTask.id, dep.id, USER);
      board.removeDependency(archivedTask.id, dep.id, USER);

      // V-55: plan stays blocked (matching its blocked child)
      expect(board.find(planTask.id)?.status).toBe("blocked");

      // V-56: archivedTask stays archived and blocked (not resurrected to todo)
      // Note: removeDependency itself records a dependency entry on archivedTask, so test un-cancelling dep instead on a second archived task!
      const createdTasks5 = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [{ title: "Cancelled dep 2", assignee: worker.id }],
        },
      );
      const dep2 = expectPresent(createdTasks5.tasks[0]);
      const createdTasks6 = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [
            {
              title: "Archived blocked task 2",
              assignee: worker.id,
              dependsOn: [{ task: dep2.id }],
            },
          ],
        },
      );
      const archivedTask2 = expectPresent(createdTasks6.tasks[0]);
      board.update(dep2.id, { status: "cancelled" }, USER);
      board.blockOnCancelled(archivedTask2.id);
      board.archive(archivedTask2.id, USER);
      expect(board.find(archivedTask2.id)?.archivedAt).not.toBeNull();

      // Un-cancelling dep2 heals the gate and runs #settle without touching archivedTask2 directly.
      board.update(dep2.id, { status: "todo" }, USER);
      expect(board.find(archivedTask2.id)?.archivedAt).not.toBeNull();
      expect(board.find(archivedTask2.id)?.status).toBe("blocked");
    } finally {
      await world.stop();
    }
  });

  it("keeps a suggested branch for direct or confirmed work until the user overrides it", () => {
    const draft = {
      title: "登录报错",
      description: "Details",
      branchSlug: "fix-login",
    };
    expect(taskFromDraft(draft, "ada").branchSlug).toBe("fix-login");
    expect(taskFromDraft(draft, "bo", { title: "登录异常" }).branchSlug).toBe(
      "fix-login",
    );
    expect(
      taskFromDraft(draft, "bo", { branchSlug: "fix-sso" }).branchSlug,
    ).toBe("fix-sso");
  });

  it("keeps draft defaults on confirmation and scopes model edits to the chosen executor", () => {
    const draft = {
      title: "Fix",
      description: "Details",
      modelOverride: "model-a",
      dependsOn: [{ taskId: "task-a", requireDone: true }],
    };
    expect(taskFromDraft(draft, "proposer")).toMatchObject({
      assignee: "proposer",
      modelOverride: "model-a",
      dependsOn: [{ task: "task-a", requireDone: true }],
    });
    const named = { ...draft, assignee: "ada", status: "backlog" } as const;
    expect(landingStatus(named, "done")).toBe("backlog");
    expect(taskFromDraft(named, "ada", {}).modelOverride).toBe("model-a");
    expect(taskFromDraft(named, "bo", {}).modelOverride).toBeUndefined();
    expect(
      taskFromDraft(named, "ada", { modelOverride: null }).modelOverride,
    ).toBeUndefined();
    expect(
      taskFromDraft(named, "bo", { modelOverride: "model-b" }).modelOverride,
    ).toBe("model-b");
  });

  it("identifies a missing task and a malformed draft in Wire refusals", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      await expect(
        world.call("tasks", "usage", { taskId: "missing" }),
      ).rejects.toMatchObject({
        problem: { code: "unknown_task", params: { id: "missing" } },
      });
      const { agent, conversation } = await world.chat("Ada", "claude");
      const draft = world.host.product.engine.timeline.append({
        conversationId: conversation.id,
        kind: "task_draft",
        author: "agent",
        agentId: agent.id,
        text: "",
        data: { title: " " },
      });
      await expect(
        world.call("tasks", "confirmDraft", {
          conversationId: conversation.id,
          messageId: draft.id,
        }),
      ).rejects.toMatchObject({
        problem: { code: "draft_no_title", params: { id: draft.id } },
      });
    } finally {
      await world.stop();
    }
  });

  it("preserves backlog status when confirming an unedited backlog draft (V-57)", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      const repoDir = join(world.dataDir, "repo-v57");
      initGitRepo(repoDir);
      const { project } = await world.project(repoDir);
      const worker = await world.agent("Worker", "claude");
      const chat = await world.workerChat(project.id, worker.id);

      const drafts = new TaskDrafts(
        world.host.product.engine.timeline,
        () => undefined,
      );

      const draft1 = drafts.propose({
        conversationId: chat.id,
        agentId: worker.id,
        data: {
          title: "Backlog draft unedited",
          description: "Wait in backlog.",
          assignee: worker.id,
          status: "backlog",
        },
      });
      const confirmed1 = await world.call<TaskResults["confirmDraft"]>(
        "tasks",
        "confirmDraft",
        {
          conversationId: chat.id,
          messageId: draft1.id,
        },
      );
      expect(confirmed1.task.status).toBe("backlog");

      // Editing title while omitting edits.status also preserves backlog.
      const draft2 = drafts.propose({
        conversationId: chat.id,
        agentId: worker.id,
        data: {
          title: "Backlog draft renamed",
          description: "Still wait in backlog.",
          assignee: worker.id,
          status: "backlog",
        },
      });
      const confirmed2 = await world.call<TaskResults["confirmDraft"]>(
        "tasks",
        "confirmDraft",
        {
          conversationId: chat.id,
          messageId: draft2.id,
          edits: { title: "Backlog draft renamed (edited)" },
        },
      );
      expect(confirmed2.task.status).toBe("backlog");

      // Explicitly passing edits.status="todo" overrides backlog to todo.
      const draft3 = drafts.propose({
        conversationId: chat.id,
        agentId: worker.id,
        data: {
          title: "Backlog draft promoted",
          description: "Start now.",
          assignee: worker.id,
          status: "backlog",
        },
      });
      const confirmed3 = await world.call<TaskResults["confirmDraft"]>(
        "tasks",
        "confirmDraft",
        {
          conversationId: chat.id,
          messageId: draft3.id,
          edits: { status: "todo" },
        },
      );
      expect(confirmed3.task.status).toBe("todo");
    } finally {
      await world.stop();
    }
  });
});

describe("TaskRunner ask_user wake guard (V-53)", () => {
  it("does not start a new executor run while an ask_user question is pending when a wake:false queue message arrives during turn unwind (V-53)", async () => {
    const parentAsked = latch();
    const allowParentEnd = latch();
    const peerReported = latch();
    let parentTurnCount = 0;

    const turn = async (said: ScriptedTurn) => {
      const tools = expectPresent(await toolsOf(said));
      if (said.input.includes("PARENT_TASK_V53")) {
        parentTurnCount += 1;
        if (parentTurnCount === 1) {
          const asked = await tools.call("ask_user", {
            question: "Which deployment target should I use?",
          });
          expect(asked.refused).toBe(false);
          parentAsked.open();
          // Keep the turn open while a peer Worker posts a wake:false queued message.
          await allowParentEnd.wait;
          said.say("Waiting for user answer.");
          return;
        }
        await tools.call("finish_task", { summary: "Finished after answer." });
        said.say("Finished.");
        return;
      }

      if (said.input.includes("PEER_TASK_V53")) {
        await parentAsked.wait;
        const sent = await tools.call("message_worker", {
          task: "#1",
          body: "FYI background status update while you wait on the user.",
          delivery: "queue",
        });
        expect(sent.refused).toBe(false);
        peerReported.open();
        await tools.call("finish_task", { summary: "Peer done." });
        said.say("Peer done.");
      }
    };

    const world = await World.start({
      runtimes: registryOf(runtimeOf("claude", turn)),
    });
    try {
      const repoDir = join(world.dataDir, "repo-v53");
      initGitRepo(repoDir);
      const { project } = await world.project(repoDir);
      const workerA = await world.agent("WorkerA", "claude");
      const workerB = await world.agent("WorkerB", "claude");

      const createdTasks = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [
            {
              title: "Parent task",
              description: "PARENT_TASK_V53",
              assignee: workerA.id,
            },
          ],
        },
      );
      const parentTask = expectPresent(createdTasks.tasks[0]);
      const createdTasks2 = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [
            {
              title: "Peer task",
              description: "PEER_TASK_V53",
              assignee: workerB.id,
            },
          ],
        },
      );
      const peerTask = expectPresent(createdTasks2.tasks[0]);

      await world.follow(`tasks.${parentTask.id}`);
      await world.follow(`tasks.${peerTask.id}`);
      await world.follow("inbox");

      // Wait for parent to call ask_user and for peer to send the wake:false queued message while parent is still unwinding.
      await peerReported.wait;
      allowParentEnd.open();

      await waitRun(world, parentTask.id, "completed", 0);
      await waitRun(world, peerTask.id, "completed", 0);

      // Give pump/event loop a brief window to surface any spurious second run.
      await new Promise((resolve) => {
        setTimeout(resolve, 150);
      });

      expect(parentTurnCount).toBe(1);
      expect(taskRuns(world, parentTask.id)).toHaveLength(1);
      expect(taskDetail(world, parentTask.id)?.status).toBe("blocked");
      expect(questionsInDb(world, parentTask.id)).toEqual([
        expect.objectContaining({ status: "pending" }),
      ]);
      expect(
        inboxQuestions(world).some(
          (q) =>
            q.status === "pending" &&
            q.prompt === "Which deployment target should I use?",
        ),
      ).toBe(true);
    } finally {
      parentAsked.open();
      allowParentEnd.open();
      peerReported.open();
      await world.stop();
    }
  }, 20_000);
});

describe("TaskRunner lifecycle invariants (T1)", () => {
  it("keeps identical tasks.create and tasks.rerun requests idempotent by clientMutationId", async () => {
    let runAttempts = 0;
    const world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", (turn) => {
          runAttempts += 1;
          turn.say(`Attempt ${String(runAttempts)}.`);
        }),
      ),
    });
    try {
      const repoDir = join(world.dataDir, "repo-t1-idempotent");
      initGitRepo(repoDir);
      const { project } = await world.project(repoDir);
      const worker = await world.agent("Worker", "claude");

      const createArgs = {
        projectId: project.id,
        clientMutationId: "t1-create-once",
        tasks: [{ title: "Idempotent task", assignee: worker.id }],
      };
      const [firstCreate, secondCreate] = await Promise.all([
        world.call<TaskResults["create"]>("tasks", "create", createArgs),
        world.call<TaskResults["create"]>("tasks", "create", createArgs),
      ]);
      const created = expectPresent(firstCreate.tasks[0]);
      expect(expectPresent(secondCreate.tasks[0]).id).toBe(created.id);
      const replayCreate = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        createArgs,
      );
      expect(expectPresent(replayCreate.tasks[0]).id).toBe(created.id);

      await world.follow(`tasks.${created.id}`);
      const run1 = await waitRun(world, created.id, "completed", 0);

      const rerunArgs = {
        taskId: created.id,
        clientMutationId: "t1-rerun-once",
      };
      const firstRerun = await world.call<TaskResults["rerun"]>(
        "tasks",
        "rerun",
        rerunArgs,
      );
      const replayRerun = await world.call<TaskResults["rerun"]>(
        "tasks",
        "rerun",
        rerunArgs,
      );
      expect(replayRerun.run.id).toBe(firstRerun.run.id);

      const run2 = await waitRun(world, created.id, "completed", 1);
      expect(run2.id).toBe(firstRerun.run.id);
      expect(run2.id).not.toBe(run1.id);
      expect(taskRuns(world, created.id)).toHaveLength(2);
      expect(runAttempts).toBe(2);
    } finally {
      await world.stop();
    }
  }, 20_000);

  it("drops stale late transitions and late tool submissions from an older or ended run", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
    });
    try {
      const repoDir = join(world.dataDir, "repo-t1-stale");
      initGitRepo(repoDir);
      const { project } = await world.project(repoDir);
      const worker = await world.agent("Worker", "claude");

      const { tasks } = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [{ title: "Stale run guard", assignee: worker.id }],
        },
      );
      const created = expectPresent(tasks[0]);
      await world.follow(`tasks.${created.id}`);
      const run1 = await waitRun(world, created.id, "completed", 0);

      const runs = new TaskRunStore(world.host.store);
      // Forward-only terminal guards drop every late write from the older run.
      expect(runs.start(run1.id)).toBe(false);
      expect(runs.running(run1.id)).toBe(false);
      expect(
        runs.finish(run1.id, "failed", "stale late error"),
      ).toBeUndefined();
      expect(
        runs.finish(run1.id, "interrupted", "stale cancel"),
      ).toBeUndefined();
      expect(runs.get(run1.id)).toMatchObject({
        id: run1.id,
        status: "completed",
        error: null,
      });

      // Interrupting an already-ended run is refused without altering task/run state.
      await expect(
        world.call("tasks", "interrupt", {
          taskId: created.id,
          runId: run1.id,
        }),
      ).rejects.toThrow(/already ended/iu);

      // A newer run gets a distinct run ID and completes cleanly while run #1 stays intact.
      const rerun = await world.call<TaskResults["rerun"]>("tasks", "rerun", {
        taskId: created.id,
      });
      const run2 = await waitRun(world, created.id, "completed", 1);
      expect(run2.id).toBe(rerun.run.id);
      expect(run2.id).not.toBe(run1.id);
      expect(run2.sessionId).not.toBe(run1.sessionId);
      expect(runs.get(run1.id)?.status).toBe("completed");
    } finally {
      await world.stop();
    }
  }, 20_000);

  it("handles interleaved cancel vs completion cleanly without double-finishing or leaking auto-review", async () => {
    const turnStarted = latch();
    const allowFinish = latch();
    const actor = puppet("claude");
    actor.play(async (emit) => {
      emit({
        type: "message_start",
        messageId: "m-1",
        role: "assistant",
      });
      emit({
        type: "text_delta",
        messageId: "m-1",
        delta: "Working on deliverable.",
      });
      turnStarted.open();
      await allowFinish.wait;
      emit({
        type: "message_end",
        messageId: "m-1",
        role: "assistant",
        stopReason: "stop",
      });
      emit({ type: "turn_end", status: "completed" });
    });
    const world = await World.start({
      runtimes: registryOf(actor.runtime),
    });
    try {
      const repoDir = join(world.dataDir, "repo-t1-interleaved");
      initGitRepo(repoDir);
      const { project } = await world.project(repoDir);
      const worker = await world.agent("Worker", "claude");

      const { tasks } = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [{ title: "Interleaved cancel", assignee: worker.id }],
        },
      );
      const created = expectPresent(tasks[0]);
      await world.follow(`tasks.${created.id}`);
      const run1 = await waitRun(world, created.id, "running", 0);
      await turnStarted.wait;

      // User interrupts while the turn is active; runtime rejects abort and emits completed right after.
      await world.call("tasks", "interrupt", {
        taskId: created.id,
        runId: run1.id,
      });
      allowFinish.open();

      await until(() => {
        const current = taskRuns(world, created.id)[0];
        return (
          current !== undefined &&
          (current.status === "completed" || current.status === "interrupted")
        );
      }, "run #1 to settle once");

      const settled = expectPresent(taskRuns(world, created.id)[0]);
      const board = world.host.product.tasks.board;
      const terminalEvents = board
        .activity(created.id)
        .filter(
          (entry) =>
            entry.runId === run1.id &&
            (entry.kind === "run_completed" ||
              entry.kind === "run_interrupted" ||
              entry.kind === "run_failed"),
        );
      expect(terminalEvents).toHaveLength(1);
      // Interrupted turn must never auto-promote to in_review even if the runtime completed concurrently.
      expect(board.detail(created.id)?.status).toBe("in_progress");
      expect(settled.status).toBe("interrupted");
      await expect(
        world.call("tasks", "interrupt", {
          taskId: created.id,
          runId: run1.id,
        }),
      ).rejects.toThrow(/already ended/iu);
    } finally {
      allowFinish.open();
      await world.stop();
    }
  }, 20_000);

  it("waits on machine_offline via standing(machineId) and resumes remote runs after restart", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      const repoDir = join(world.dataDir, "repo-t1-remote");
      initGitRepo(repoDir);
      const { project } = await world.project(repoDir);
      const worker = await world.agent("Worker", "claude");
      const board = world.host.product.tasks.board;
      const runs = new TaskRunStore(world.host.store);
      const { tasks } = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [{ title: "Remote standing task", assignee: worker.id }],
        },
      );
      const task = expectPresent(tasks[0]);
      const conversationId = expectPresent(task.executionConversationId);

      let remoteStanding: "online" | "trying" | "down" = "down";
      const standingListeners = new Set<() => void>();
      const setStanding = (next: "online" | "trying" | "down"): void => {
        remoteStanding = next;
        for (const listener of standingListeners) {
          listener();
        }
      };

      const resumedRunIds: string[] = [];
      const resumedSessionIds: string[] = [];
      const startedSessions: string[] = [];
      const remoteSessionRecord: SessionRecord = {
        id: "sess-remote-1",
        agentId: worker.id,
        conversationId,
        projectId: null,
        taskId: task.id,
        purpose: "task",
        runtime: "claude",
        nativeId: "native-remote-1",
        cwd: repoDir,
        model: null,
        retired: false,
        createdAt: 0,
        updatedAt: 0,
        lastSeq: 0,
        context: null,
        remoteSeq: null,
      };
      const baseSessions = world.host.product.sessions;

      const runner = new TaskRunner({
        store: world.host.store,
        dataDir: world.dataDir,
        chats: {
          reserveReply: () => undefined,
          reviewChat: () => {
            throw new Error("unused");
          },
        },
        reviews: new BugReviews(world.host.store),
        engine: world.host.product.engine,
        board,
        tasks: new TaskStore(world.host.store),
        branchPrefix: () => "yuki",
        cleanup: {
          releaseTask: async () => ({
            id: "c",
            trigger: "finished",
            startedAt: 0,
            finishedAt: 0,
            counts: { removed: 0, kept: 0, failed: 0 },
            rows: [],
          }),
          run: async () => ({
            id: "c",
            trigger: "linked",
            startedAt: 0,
            finishedAt: 0,
            counts: { removed: 0, kept: 0, failed: 0 },
            rows: [],
          }),
          taking: () => false,
          schedule: () => undefined,
        },
        runs,
        agents: {
          get: (id) =>
            id === worker.id
              ? {
                  id: worker.id,
                  name: "Worker",
                  instructions: "",
                  persona: "",
                  runtime: "claude",
                  model: null,
                  thinkingLevel: null,
                  machineId: "remote-ssh-1",
                  systemRole: null,
                  avatarSeed: null,
                  avatarSeeds: [],
                  createdAt: 0,
                  updatedAt: 0,
                }
              : undefined,
        },
        attachments: world.host.product.attachments,
        machine: () => ({
          id: "primary-local",
          kind: "primary",
          name: "Local",
          status: "online",
          fingerprint: null,
          home: null,
          os: null,
          createdAt: 0,
          lastSeenAt: null,
        }),
        machineOf: (): never => {
          throw new Error("unexpected machineOf");
        },
        projects: {
          get: (id) =>
            id === project.id
              ? {
                  id: project.id,
                  name: project.name,
                  mode: "local",
                  machineId: "remote-ssh-1",
                  archived: false,
                  description: "",
                  directories: [],
                  repos: [],
                  checkouts: [],
                }
              : undefined,
        },
        conversations: {
          get: (id) => world.host.product.engine.conversations.get(id),
        },
        sessions: {
          ensure: baseSessions.ensure.bind(baseSessions),
          open: baseSessions.open.bind(baseSessions),
          get: (id) =>
            id === remoteSessionRecord.id ? remoteSessionRecord : undefined,
          resumeTask: async (session, _agent, runId) => {
            resumedRunIds.push(runId);
            resumedSessionIds.push(session.id);
            return { gone: true, why: "session-ended-on-remote" };
          },
          recoverUsage: async () => undefined,
          runOver: () => undefined,
          detachRemote: () => () => undefined,
          refusedOf: async () => {
            startedSessions.push("refusedOf");
            return { mcpServers: "unsupported" };
          },
          takesImages: async () => false,
          isDaemonHosted: () => false,
          isLocalBrokerOnline: () => false,
        },
        ssh: {
          machineOf: (machineId) =>
            machineId === "remote-ssh-1" ? { id: machineId } : undefined,
          standing: (machineId) =>
            machineId === "remote-ssh-1" ? remoteStanding : "down",
          onChange: (handler) => {
            standingListeners.add(handler);
            return () => {
              standingListeners.delete(handler);
            };
          },
        },
        runtimeLabel: (id) => id,
        isFreeChat: () => false,
        alreadyDelivered: () => false,
        post: () => undefined,
        warn: () => undefined,
        reactToResults: () => false,
      });

      // 1. Offline wait: queued run on remote machine waits while standing is "down" or "trying".
      const offlineRun = runs.create(
        task.id,
        "remote-ssh-1",
        null,
        null,
        false,
      );
      runner.attach();
      expect(runs.get(offlineRun.id)).toMatchObject({
        status: "queued",
        queueReason: "machine_offline",
      });
      setStanding("trying");
      expect(runs.get(offlineRun.id)).toMatchObject({
        status: "queued",
        queueReason: "machine_offline",
      });
      runner.interrupt(task.id, offlineRun.id);
      expect(runs.get(offlineRun.id)?.status).toBe("interrupted");
      expect(startedSessions).toEqual([]);

      // 2. Remote resume after restart: running SSH run survives recover(), waits on "trying",
      // and reattaches via resumeTask once standing becomes "online".
      await runner.detach();
      const remoteRun = runs.create(task.id, "remote-ssh-1", null, null, false);
      runs.start(remoteRun.id);
      runs.setSession(remoteRun.id, remoteSessionRecord.id, repoDir);
      runs.running(remoteRun.id);

      setStanding("trying");
      runner.recover();
      expect(runs.get(remoteRun.id)?.status).toBe("running");

      runner.attach();
      expect(resumedRunIds).toEqual([]);
      expect(runs.get(remoteRun.id)?.status).toBe("running");

      setStanding("online");
      await until(
        () => resumedRunIds.includes(remoteRun.id),
        "remote run to be resumed after SSH standing becomes online",
      );
      expect(resumedRunIds).toEqual([remoteRun.id]);
      expect(resumedSessionIds).toEqual([remoteSessionRecord.id]);
      await runner.settled(remoteRun.id);
      await runner.detach();

      // 3. Remote run whose SSH machine goes "down" after restart settles as interrupted.
      const unreachableRun = runs.create(
        task.id,
        "remote-ssh-1",
        null,
        null,
        false,
      );
      runs.start(unreachableRun.id);
      runs.setSession(unreachableRun.id, remoteSessionRecord.id, repoDir);
      runs.running(unreachableRun.id);
      setStanding("trying");
      runner.recover();
      runner.attach();
      setStanding("down");
      expect(runs.get(unreachableRun.id)?.status).toBe("interrupted");
      expect(resumedRunIds).toEqual([remoteRun.id]);
      await runner.detach();
    } finally {
      await world.stop();
    }
  }, 20_000);

  it("re-reads live detach() and #stop() state after awaiting #verify() on bug_review runs", async () => {
    const runScenario = async (scenario: {
      readonly remote: boolean;
      readonly turnStatus: "completed" | "failed" | "interrupted";
      readonly duringVerify: "detach" | "interrupt";
    }): Promise<{
      readonly status: string | undefined;
      readonly error: string | null | undefined;
    }> => {
      const actor = puppet("claude");
      actor.play((emit) => {
        if (scenario.turnStatus === "completed") {
          emit({ kind: "turn_ended", outcome: { kind: "completed" } });
          return;
        }
        if (scenario.turnStatus === "failed") {
          emit({
            kind: "turn_ended",
            outcome: { kind: "failed", message: "Review crashed" },
          });
          return;
        }
        emit({ kind: "turn_ended", outcome: { kind: "aborted" } });
      });
      const world = await World.start({
        runtimes: registryOf(actor.runtime),
        taskRuns: false,
      });
      const verifyEntered = latch();
      const allowVerify = latch();
      try {
        const repoDir = join(
          world.dataDir,
          `repo-verify-${scenario.remote ? "remote" : "local"}-${scenario.duringVerify}`,
        );
        initGitRepo(repoDir);
        const { project } = await world.project(repoDir);
        const worker = await world.agent("Reviewer", "claude");
        const board = world.host.product.tasks.board;
        const tasks = new TaskStore(world.host.store);
        const runs = new TaskRunStore(world.host.store);
        const { tasks: createdList } = await world.call<TaskResults["create"]>(
          "tasks",
          "create",
          {
            projectId: project.id,
            tasks: [{ title: "Bug review target", assignee: worker.id }],
          },
        );
        const task = expectPresent(createdList[0]);
        const conversationId = expectPresent(task.executionConversationId);
        const dirId = expectPresent(task.directoryIds?.[0]);
        board.update(
          task.id,
          { status: "in_progress" },
          { kind: "user", agentId: null },
        );
        tasks.setWorktree(task.id, dirId, repoDir, "main");

        const machineId = "primary-local";
        const execRun = runs.create(task.id, machineId, null, null, false);
        runs.start(execRun.id);
        runs.setSession(execRun.id, "exec-session", repoDir);
        runs.running(execRun.id);
        runs.finish(execRun.id, "completed", null);

        const reviews = new BugReviews(world.host.store);
        reviews.create(task.id, {
          agentId: worker.id,
          label: "Reviewer",
          spec: { enabled: true },
        });
        reviews.setConversation(task.id, conversationId);
        reviews.begin(task.id, "Please verify this change.");
        reviews.prepare = async () => "Review prompt.";
        reviews.restore = async () => {
          verifyEntered.open();
          await allowVerify.wait;
          return false;
        };

        const warnings: string[] = [];
        const baseSessions = world.host.product.sessions;
        const runner = new TaskRunner({
          store: world.host.store,
          dataDir: world.dataDir,
          chats: {
            reserveReply: (cid, agentId, runId) => {
              const reply = world.host.product.engine.timeline.append({
                conversationId: cid,
                kind: "message",
                author: "agent",
                agentId,
                text: "",
                status: "queued",
                data: { runId },
              });
              return { reply, seen: reply.seq };
            },
            reviewChat: () => conversationId,
          },
          reviews,
          engine: world.host.product.engine,
          board,
          tasks,
          branchPrefix: () => "yuki",
          cleanup: {
            releaseTask: async () => ({
              id: "c",
              trigger: "finished",
              startedAt: 0,
              finishedAt: 0,
              counts: { removed: 0, kept: 0, failed: 0 },
              rows: [],
            }),
            run: async () => ({
              id: "c",
              trigger: "linked",
              startedAt: 0,
              finishedAt: 0,
              counts: { removed: 0, kept: 0, failed: 0 },
              rows: [],
            }),
            taking: () => false,
            schedule: () => undefined,
          },
          runs,
          agents: {
            get: (id) =>
              id === worker.id
                ? {
                    id: worker.id,
                    name: "Reviewer",
                    instructions: "",
                    persona: "",
                    runtime: "claude",
                    model: null,
                    thinkingLevel: null,
                    machineId: null,
                    systemRole: null,
                    avatarSeed: null,
                    avatarSeeds: [],
                    createdAt: 0,
                    updatedAt: 0,
                  }
                : undefined,
          },
          attachments: world.host.product.attachments,
          machine: () => ({
            id: "primary-local",
            kind: "primary",
            name: "Local",
            status: "online",
            fingerprint: null,
            home: null,
            os: null,
            createdAt: 0,
            lastSeenAt: null,
          }),
          machineOf: (): never => {
            throw new Error("unexpected machineOf");
          },
          projects: {
            get: (id) =>
              id === project.id
                ? {
                    id: project.id,
                    name: project.name,
                    mode: "local",
                    machineId,
                    archived: false,
                    description: "",
                    directories: [],
                    repos: [],
                    checkouts: [],
                  }
                : undefined,
          },
          conversations: {
            get: (id) => world.host.product.engine.conversations.get(id),
          },
          sessions: {
            ensure: baseSessions.ensure.bind(baseSessions),
            open: baseSessions.open.bind(baseSessions),
            get: baseSessions.get.bind(baseSessions),
            resumeTask: baseSessions.resumeTask.bind(baseSessions),
            recoverUsage: async () => undefined,
            runOver: () => undefined,
            detachRemote: () => () => undefined,
            refusedOf: async () => ({}),
            takesImages: async () => false,
            isDaemonHosted: () => scenario.remote,
            isLocalBrokerOnline: () => false,
          },
          ssh: {
            machineOf: (id) =>
              id === "remote-ssh-1" ? { id: "remote-ssh-1" } : undefined,
            standing: () => "online",
            onChange: () => () => undefined,
          },
          runtimeLabel: (id) => id,
          isFreeChat: () => false,
          alreadyDelivered: () => false,
          post: () => undefined,
          warn: (message) => {
            warnings.push(message);
          },
          reactToResults: () => false,
        });

        const reviewRun = runs.create(
          task.id,
          machineId,
          null,
          worker.id,
          false,
          "bug_review",
        );
        runner.attach();
        await verifyEntered.wait;

        if (scenario.duringVerify === "detach") {
          const detaching = runner.detach();
          allowVerify.open();
          await detaching;
        } else {
          runner.interrupt(task.id, reviewRun.id);
          allowVerify.open();
          await runner.settled(reviewRun.id);
          await runner.detach();
        }
        const finalRun = runs.get(reviewRun.id);
        expect(warnings).toEqual([]);
        return { status: finalRun?.status, error: finalRun?.error };
      } finally {
        allowVerify.open();
        await world.stop();
      }
    };

    // 1. Local bug_review run receiving detach() during #verify must fail as host restart, not complete.
    expect(
      await runScenario({
        remote: false,
        turnStatus: "completed",
        duringVerify: "detach",
      }),
    ).toEqual({
      status: "failed",
      error: "The host restarted before this run finished.",
    });

    // 2. Local bug_review run receiving #stop() during #verify must settle as interrupted by user.
    expect(
      await runScenario({
        remote: false,
        turnStatus: "failed",
        duringVerify: "interrupt",
      }),
    ).toEqual({
      status: "interrupted",
      error: "Stopped by the user.",
    });

    // 3. Remote bug_review run with interrupted turn receiving detach() during #verify reaches detach_leave_running.
    expect(
      await runScenario({
        remote: true,
        turnStatus: "interrupted",
        duringVerify: "detach",
      }),
    ).toEqual({
      status: "running",
      error: null,
    });
  }, 20_000);

  it("enforces exact launch, delivery, and settlement counts across concurrent retries, stop-during-probe, stale late results, and restart resume", async () => {
    // 1. Concurrent identical tasks.create with same clientMutationId launches exactly 1 run and 1 turn.
    let turnLaunches = 0;
    const workerGate = gated();
    const world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", async (ctx) => {
          turnLaunches += 1;
          return workerGate.turn(ctx);
        }),
      ),
    });
    try {
      const { project } = await world.project();
      const worker = await world.agent("Worker");
      const req = {
        projectId: project.id,
        clientMutationId: "idempotent-create-count-test",
        tasks: [{ title: "Single launch", assignee: worker.id }],
      };
      const [r1, r2, r3] = await Promise.all([
        world.call<TaskResults["create"]>("tasks", "create", req),
        world.call<TaskResults["create"]>("tasks", "create", req),
        world.call<TaskResults["create"]>("tasks", "create", req),
      ]);
      const created = expectPresent(r1.tasks[0]);
      expect(r2.tasks[0]?.id).toBe(created.id);
      expect(r3.tasks[0]?.id).toBe(created.id);
      expect(world.host.product.tasks.board.list()).toHaveLength(1);

      await world.follow(`tasks.${created.id}`);
      const running = await waitRun(world, created.id, "running");
      workerGate.release();
      const completed = await waitRun(world, created.id, "completed");
      expect(completed.id).toBe(running.id);
      expect(turnLaunches).toBe(1);
      expect(taskRuns(world, created.id)).toHaveLength(1);

      // Stale late finish on an already-settled run is strictly dropped (single settlement).
      const runStore = new TaskRunStore(world.host.store);
      const lateFinish = runStore.finish(
        completed.id,
        "failed",
        "stale late callback",
      );
      expect(lateFinish).toBeUndefined();
      expect(runStore.get(completed.id)?.status).toBe("completed");
    } finally {
      workerGate.release();
      await world.stop();
    }

    // 2. Stopping a run while awaiting sessions.refusedOf aborts before opening any session (0 opens, 1 settlement).
    const probeEntered = latch();
    const allowProbe = latch();
    let sessionOpenCount = 0;
    let resumeCount = 0;
    const probeWorld = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      const { project } = await probeWorld.project();
      const worker = await probeWorld.agent("Worker");
      const board = probeWorld.host.product.tasks.board;
      const runs = new TaskRunStore(probeWorld.host.store);
      const tasksStore = new TaskStore(probeWorld.host.store);
      const reviews = new BugReviews(probeWorld.host.store);
      const { tasks: probeCreated } = await probeWorld.call<
        TaskResults["create"]
      >("tasks", "create", {
        projectId: project.id,
        tasks: [{ title: "Stop during probe", assignee: worker.id }],
      });
      const task = expectPresent(probeCreated[0]);

      let standing: "online" | "trying" | "down" = "trying";
      const standingListeners = new Set<() => void>();
      const baseSessions = probeWorld.host.product.sessions;
      const localMachine = {
        id: "primary-local",
        kind: "primary" as const,
        name: "Local",
        status: "online" as const,
        fingerprint: null,
        home: null,
        os: null,
        createdAt: 0,
        lastSeenAt: null,
      };
      const runner = new TaskRunner({
        store: probeWorld.host.store,
        dataDir: probeWorld.dataDir,
        chats: {
          reserveReply: (cid, agentId, runId) => {
            const reply = probeWorld.host.product.engine.timeline.append({
              conversationId: cid,
              kind: "message",
              author: "agent",
              agentId,
              text: "",
              status: "queued",
              data: { runId },
            });
            return { reply, seen: reply.seq };
          },
          reviewChat: () => "",
        },
        reviews,
        engine: probeWorld.host.product.engine,
        board,
        tasks: tasksStore,
        branchPrefix: () => "yuki",
        cleanup: {
          releaseTask: async () => ({
            id: "noop",
            trigger: "finished",
            startedAt: 0,
            finishedAt: 0,
            counts: { removed: 0, kept: 0, failed: 0 },
            rows: [],
          }),
          run: async () => ({
            id: "noop",
            trigger: "run-now",
            startedAt: 0,
            finishedAt: 0,
            counts: { removed: 0, kept: 0, failed: 0 },
            rows: [],
          }),
          taking: () => false,
          schedule: () => undefined,
        },
        runs,
        agents: {
          get: (id) =>
            id === worker.id
              ? {
                  id: worker.id,
                  name: "Worker",
                  instructions: "",
                  persona: "",
                  runtime: "claude",
                  model: null,
                  thinkingLevel: null,
                  machineId: null,
                  systemRole: null,
                  avatarSeed: null,
                  avatarSeeds: [],
                  createdAt: 0,
                  updatedAt: 0,
                }
              : undefined,
        },
        attachments: probeWorld.host.product.attachments,
        machine: () => localMachine,
        machineOf: (): never => {
          throw new Error("unexpected machineOf");
        },
        projects: {
          get: (id) =>
            id === project.id
              ? {
                  id: project.id,
                  name: project.name,
                  mode: "local",
                  machineId: localMachine.id,
                  archived: false,
                  description: "",
                  directories: [
                    {
                      id: expectPresent(task.directoryIds?.[0]),
                      machineId: localMachine.id,
                      path: probeWorld.dataDir,
                      git: false,
                      position: 0,
                      createdAt: 0,
                      updatedAt: 0,
                    },
                  ],
                  repos: [],
                  checkouts: [],
                }
              : undefined,
        },
        conversations: probeWorld.host.product.engine.conversations,
        sessions: {
          ensure: baseSessions.ensure.bind(baseSessions),
          open: async (...args) => {
            sessionOpenCount += 1;
            return baseSessions.open(...args);
          },
          get: baseSessions.get.bind(baseSessions),
          resumeTask: async () => {
            resumeCount += 1;
            return { gone: true, why: "session exited on remote" };
          },
          recoverUsage: async () => undefined,
          runOver: () => undefined,
          detachRemote: () => () => undefined,
          refusedOf: async () => {
            probeEntered.open();
            await allowProbe.wait;
            return {};
          },
          takesImages: async () => false,
          isDaemonHosted: (machineId) => machineId === "remote-ssh-1",
          isLocalBrokerOnline: () => false,
        },
        ssh: {
          machineOf: (id) =>
            id === "remote-ssh-1" ? { id: "remote-ssh-1" } : undefined,
          standing: () => standing,
          onChange: (handler) => {
            standingListeners.add(handler);
            return () => {
              standingListeners.delete(handler);
            };
          },
        },
        runtimeLabel: (id) => id,
        isFreeChat: () => false,
        alreadyDelivered: () => false,
        post: () => undefined,
        warn: () => undefined,
        reactToResults: () => false,
      });

      const run = runs.create(task.id, localMachine.id);
      runner.attach();
      await probeEntered.wait;
      runner.interrupt(task.id, run.id);
      allowProbe.open();
      await runner.settled(run.id);

      expect(sessionOpenCount).toBe(0);
      expect(runs.get(run.id)?.status).toBe("interrupted");
      expect(runs.get(run.id)?.error).toBe("Stopped by the user.");

      // Stale late submit on an already-settled run is refused without mutating task state.
      await expect(
        runner.submit(run.id, {
          summary: "late duplicate report",
          status: "in_review",
        }),
      ).rejects.toThrow(/not going/iu);

      // 3. Restart resume on remote SSH host: trying -> wait (0 resumes), online -> exactly 1 resume.
      const { tasks: remoteCreated } = await probeWorld.call<
        TaskResults["create"]
      >("tasks", "create", {
        projectId: project.id,
        tasks: [{ title: "Remote restart resume", assignee: worker.id }],
      });
      const remoteTask = expectPresent(remoteCreated[0]);
      const remoteChatId = expectPresent(
        probeWorld.host.product.engine.conversations.taskChatId(remoteTask.id),
      );
      const workerSnapshot = {
        id: worker.id,
        name: "Worker",
        instructions: "",
        persona: "",
        runtime: "claude",
        model: null,
        thinkingLevel: null,
        machineId: "remote-ssh-1",
        systemRole: null,
        avatarSeed: null,
        avatarSeeds: [],
        createdAt: 0,
        updatedAt: 0,
      };
      const remoteSession = baseSessions.ensure(
        workerSnapshot,
        remoteChatId,
        probeWorld.dataDir,
        null,
      );
      const remoteRun = runs.create(remoteTask.id, "remote-ssh-1");
      runs.start(remoteRun.id);
      runs.running(remoteRun.id);
      runs.setSession(remoteRun.id, remoteSession.id, probeWorld.dataDir);
      await runner.detach();

      runner.recover();
      runner.attach();
      // While standing is "trying", tracked run waits with 0 resume attempts.
      expect(resumeCount).toBe(0);
      expect(runs.get(remoteRun.id)?.status).toBe("running");

      // Transition standing to "online": resumes exactly once and settles interrupted when remote session is gone.
      standing = "online";
      for (const listener of standingListeners) {
        listener();
      }
      await until(
        () => runs.get(remoteRun.id)?.status === "interrupted",
        "remote run to settle after resume",
      );
      expect(resumeCount).toBe(1);
      await runner.detach();
    } finally {
      allowProbe.open();
      await probeWorld.stop();
    }
  }, 20_000);

  it("aborts pre-launch start, preserves pending inputs, and requeues when a requireDone dependency is added during sessions.refusedOf", async () => {
    let launchCount = 0;
    const receivedInputs: string[] = [];
    const world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", (turn) => {
          launchCount += 1;
          receivedInputs.push(turn.input);
          turn.say(`Completed turn ${String(launchCount)}.`);
        }),
      ),
    });
    const probeEntered = latch();
    const allowProbe = latch();
    const continuationEntered = latch();
    const allowContinuation = latch();
    const sessions = world.host.product.sessions;
    const realRefusedOf = sessions.refusedOf.bind(sessions);
    const realOpen = sessions.open.bind(sessions);
    let refusedOfSpy: { mockRestore: () => void } | undefined = undefined;
    let openSpy: { mockRestore: () => void } | undefined = undefined;
    try {
      const { project } = await world.project();
      const worker = await world.agent("Worker");
      const board = world.host.product.tasks.board;
      const runs = new TaskRunStore(world.host.store);
      const USER = { kind: "user" as const, agentId: null };

      // 1. Create upstream task and let it run to `in_review`.
      const { tasks: upstreamCreated } = await world.call<
        TaskResults["create"]
      >("tasks", "create", {
        projectId: project.id,
        tasks: [{ title: "Upstream task", assignee: worker.id }],
      });
      const upstream = expectPresent(upstreamCreated[0]);
      await world.follow(`tasks.${upstream.id}`);
      await waitRun(world, upstream.id, "completed");
      await until(
        () => board.detail(upstream.id)?.status === "in_review",
        "upstream task to reach in_review",
      );
      expect(launchCount).toBe(1);

      // 2. Pause `sessions.refusedOf()` on the downstream task's about-to-start initial run.
      const openedChatIds: (string | null)[] = [];
      openSpy = vi
        .spyOn(sessions, "open")
        .mockImplementation(async (record, ...rest) => {
          openedChatIds.push(record.conversationId);
          return realOpen(record, ...rest);
        });
      refusedOfSpy = vi
        .spyOn(sessions, "refusedOf")
        .mockImplementationOnce(async (...args) => {
          probeEntered.open();
          await allowProbe.wait;
          return realRefusedOf(...args);
        });

      const { tasks: downstreamCreated } = await world.call<
        TaskResults["create"]
      >("tasks", "create", {
        projectId: project.id,
        tasks: [{ title: "Downstream task", assignee: worker.id }],
      });
      const downstream = expectPresent(downstreamCreated[0]);
      const downstreamChatId = expectPresent(
        downstream.executionConversationId,
      );
      const downstreamOpenCount = (): number =>
        openedChatIds.filter((id) => id === downstreamChatId).length;
      await world.follow(`tasks.${downstream.id}`);
      await probeEntered.wait;

      const initialRun = expectPresent(runs.ofTask(downstream.id)[0]);
      expect(initialRun.status).toBe("starting");

      // Queue a pre-start user input and add a requireDone=true dependency while upstream is in_review.
      await world.sendTask(downstream.id, { text: "Keep this pending input" });
      board.addDependency(
        downstream.id,
        upstream.id,
        { requireDone: true },
        USER,
      );
      expect(board.graph().gate(downstream.id).state).toBe("waiting");

      // 3. Resume `sessions.refusedOf()`: downstream must NOT launch, must requeue as waiting_deps,
      // and must keep the pending input intact without marking the run failed or completed.
      allowProbe.open();

      await until(() => {
        const current = runs.get(initialRun.id);
        if (current?.status === "completed" || launchCount > 1) {
          throw new Error(
            `downstream launched despite unsatisfied requireDone dependency (status=${current?.status ?? "missing"}, launchCount=${String(launchCount)})`,
          );
        }
        return (
          current?.status === "interrupted" &&
          runs
            .ofTask(downstream.id)
            .some(
              (r) => r.status === "queued" && r.queueReason === "waiting_deps",
            )
        );
      }, "downstream run to defer and requeue as waiting_deps");

      expect(launchCount).toBe(1);
      expect(downstreamOpenCount()).toBe(0);
      expect(board.detail(downstream.id)?.status).toBe("todo");
      expect(runs.get(initialRun.id)).toMatchObject({
        status: "interrupted",
        error: null,
        sessionId: null,
      });
      const waitingRun = expectPresent(
        runs
          .ofTask(downstream.id)
          .find(
            (r) => r.status === "queued" && r.queueReason === "waiting_deps",
          ),
      );
      expect(waitingRun.waitsForDeps).toBe(true);

      // 4. Once upstream reaches `done`, downstream launches once, receives the preserved input, and completes cleanly.
      board.update(upstream.id, { status: "done" }, USER);
      await until(
        () => runs.get(waitingRun.id)?.status === "completed",
        "requeued downstream run to complete after upstream is done",
        20_000,
      );
      expect(launchCount).toBe(2);
      expect(downstreamOpenCount()).toBe(1);
      expect(board.detail(downstream.id)?.status).toBe("in_review");
      expect(expectPresent(receivedInputs[1])).toContain(
        "Keep this pending input",
      );

      // 5. A normal follow-up continuation on an already-started session is NOT blocked by a newly added dependency.
      const { tasks: blockerCreated } = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          status: "backlog",
          tasks: [{ title: "Later blocker", assignee: worker.id }],
        },
      );
      const blocker = expectPresent(blockerCreated[0]);
      expect(blocker.status).toBe("backlog");
      refusedOfSpy.mockRestore();
      refusedOfSpy = vi
        .spyOn(sessions, "refusedOf")
        .mockImplementationOnce(async (...args) => {
          continuationEntered.open();
          await allowContinuation.wait;
          return realRefusedOf(...args);
        });
      await world.sendTask(downstream.id, {
        text: "Continue existing session",
      });
      await continuationEntered.wait;
      board.addDependency(
        downstream.id,
        blocker.id,
        { requireDone: true },
        USER,
      );
      expect(board.graph().gate(downstream.id).state).toBe("waiting");
      allowContinuation.open();
      const continuationRun = await waitRun(
        world,
        downstream.id,
        "completed",
        2,
      );
      expect(continuationRun.continuesRunId).toBe(waitingRun.id);
      expect(launchCount).toBe(3);
      expect(expectPresent(receivedInputs[2])).toContain(
        "Continue existing session",
      );
    } finally {
      allowProbe.open();
      allowContinuation.open();
      refusedOfSpy?.mockRestore();
      openSpy?.mockRestore();
      await world.stop();
    }
  }, 20_000);
});
