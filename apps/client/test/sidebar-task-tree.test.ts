import type { BoardTaskView } from "@yuki/client-contracts";
import { expect, test } from "nsh/test";
import { expandedTasks, taskTree } from "../src/navigation/task-tree";

function row(number: number, more: Partial<BoardTaskView> = {}): BoardTaskView {
  return {
    id: String(number),
    number,
    title: String(number),
    status: "todo",
    projectId: "Setsuna",
    runStatus: null,
    createdAt: number,
    updatedAt: number,
    comments: 0,
    createdBy: { kind: "user", agentId: null },
    assigneeAgentId: null,
    conversationId: null,
    ...more,
  };
}

const defaults = {
  history: false,
  backlog: false,
  sort: "recent",
  excluded: new Set<string>(),
} as const;
const numbers = (tree: ReturnType<typeof taskTree>, folded: string[] = []) =>
  expandedTasks(tree.roots, new Set(folded)).map((item) => item.number);

test("a completed research task keeps five related tasks with their own project and status", () => {
  const tasks = [
    row(331, { projectId: "hahaha", status: "done" }),
    row(343, { originTaskId: "331", status: "blocked" }),
    row(347, { originTaskId: "331", status: "backlog" }),
    row(345, { parentId: "331", status: "in_progress", runStatus: "running" }),
    row(344, { parentId: "331", status: "in_progress", runStatus: "running" }),
    row(346, { originTaskId: "331", status: "backlog" }),
    row(340),
    row(350, { status: "backlog" }),
  ];
  const tree = taskTree(tasks, defaults);
  expect(numbers(tree)).toEqual([331, 343, 344, 345, 346, 347, 340]);
  expect(numbers(tree, ["331"])).toEqual([331, 340]);
  expect(tree.nodes.get("331")?.active).toBe(2);
  expect(tree.nodes.get("331")?.alerts).toBe(1);
  expect(numbers(taskTree(tasks, { ...defaults, backlog: true }))[0]).toBe(350);
});

test("only active rows and their ancestry stay, explicit parent beats origin, archived parents do not hide work", () => {
  const tasks = [
    row(1, { archivedAt: 1 }),
    row(2, { parentId: "1" }),
    row(3, { parentId: "2", status: "done" }),
    row(4, { parentId: "3", originTaskId: "2" }),
    row(5, { status: "cancelled" }),
    row(6, { status: "done" }),
  ];
  const tree = taskTree(tasks, defaults);
  expect(numbers(tree)).toEqual([2, 3, 4]);
  expect(numbers(tree, ["3"])).toEqual([2, 3]);
  // Selecting a completed or cancelled task with no active children does not pin it into the default active list.
  expect(numbers(taskTree(tasks, { ...defaults, selected: "6" }))).toEqual([
    2, 3, 4,
  ]);
  expect(numbers(taskTree(tasks, { ...defaults, selected: "5" }))).toEqual([
    2, 3, 4,
  ]);
  expect(numbers(taskTree(tasks, { ...defaults, history: true }))).toEqual([
    6, 5, 2, 3, 4,
  ]);
});

test("selected backlog stays visible while parked later tasks keep their original sort position", () => {
  const tasks = [
    row(10, {
      status: "later",
      createdAt: 100,
      updatedAt: 100,
      lastActivityAt: 100,
    }),
    row(20, {
      status: "in_progress",
      createdAt: 200,
      updatedAt: 200,
      lastActivityAt: 200,
    }),
    row(30, {
      status: "backlog",
      createdAt: 50,
      updatedAt: 50,
      lastActivityAt: 50,
    }),
    row(40, {
      status: "todo",
      createdAt: 150,
      updatedAt: 150,
      lastActivityAt: 150,
    }),
    row(41, {
      parentId: "40",
      status: "later",
      createdAt: 120,
      updatedAt: 120,
      lastActivityAt: 120,
    }),
  ];
  expect(numbers(taskTree(tasks, defaults))).toEqual([20, 40, 41, 10]);
  expect(numbers(taskTree(tasks, { ...defaults, selected: "30" }))).toEqual([
    20, 40, 41, 10, 30,
  ]);
});

test("a later reparent wins over a legacy cycle and every row occurs once", () => {
  const tree = taskTree(
    [
      row(1, { parentId: "2" }),
      row(2, { originTaskId: "1" }),
      row(3, { parentId: "3" }),
    ],
    defaults,
  );
  expect(numbers(tree)).toEqual([3, 2, 1]);
});

test("an unavailable parent cannot hide an unscheduled child or pull it into another project", () => {
  const tasks = [
    row(1, { projectId: "hidden" }),
    row(2, { status: "backlog", parentId: "1" }),
    row(3, { originTaskId: "missing", status: "backlog" }),
  ];
  const tree = taskTree(tasks, { ...defaults, excluded: new Set(["hidden"]) });
  expect(numbers(tree)).toEqual([3, 2]);
});

test("pinned tasks and parents with pinned children float to top while ignoring unpinnable stale pins", () => {
  const tasks = [
    row(10, { title: "Alpha", updatedAt: 100 }),
    row(20, { title: "Beta", updatedAt: 50, pinned: true }),
    row(30, { title: "Gamma parent", updatedAt: 20 }),
    row(31, {
      title: "Pinned child",
      parentId: "30",
      updatedAt: 10,
      pinned: true,
    }),
    row(40, {
      title: "Stale later pin",
      status: "later",
      updatedAt: 90,
      pinned: true,
    }),
    row(50, {
      title: "Stale done pin",
      status: "done",
      updatedAt: 95,
      pinned: true,
    }),
  ];
  const recentTree = taskTree(tasks, defaults);
  expect(numbers(recentTree)).toEqual([20, 30, 31, 10, 40]);
  // Parent bubbles up because of pinned child, without marking the parent task itself as pinned.
  expect(recentTree.nodes.get("30")?.pinned).toBe(true);
  expect(recentTree.nodes.get("30")?.task.pinned).toBeUndefined();
  expect(recentTree.nodes.get("40")?.pinned).toBe(false);

  const azTree = taskTree(tasks, { ...defaults, sort: "az", history: true });
  expect(numbers(azTree)).toEqual([20, 30, 31, 10, 50, 40]);
});

test("Bug Review subtask stays visible under an open parent even after passing, and hides once parent closes", () => {
  const openParent = [
    row(477, { title: "Remove branch sync", status: "in_review" }),
    row(478, {
      title: "Bug Review #477",
      parentId: "477",
      bugReviewTargetId: "477",
      status: "done",
    }),
  ];
  expect(numbers(taskTree(openParent, defaults))).toEqual([477, 478]);

  const closedParent = [
    row(477, { title: "Remove branch sync", status: "done" }),
    row(478, {
      title: "Bug Review #477",
      parentId: "477",
      bugReviewTargetId: "477",
      status: "done",
    }),
  ];
  expect(numbers(taskTree(closedParent, defaults))).toEqual([]);
  expect(
    numbers(taskTree(closedParent, { ...defaults, history: true })),
  ).toEqual([477, 478]);
});
