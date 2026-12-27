import { expect, test } from "nsh/test";
import { taskRoute } from "../src/app/task-navigation";

const start: Parameters<typeof taskRoute>[0] = {
  stack: [],
  trail: ["a", "b"],
  page: "pending",
  layout: "tablet",
  collapsed: false,
  tasksAvailable: true,
};

test("tablet transcript links replace the inbox, inbox and palette rows stay beside it", () => {
  expect(taskRoute(start, { type: "transcript", id: "c" })).toEqual({
    stack: ["c"],
    trail: null,
    show: "tasks",
  });
  expect(taskRoute(start, { type: "inbox", id: "a" }).show).toBe("pending");
  expect(taskRoute(start, { type: "current", id: "a" }).show).toBe(undefined);
  for (const layout of ["desktop", "phone"] as const) {
    expect(
      taskRoute({ ...start, layout }, { type: "current", id: "a" }).show,
    ).toBe("tasks");
  }
});

test("Back pops related tasks before checking where the inbox is visible after resize", () => {
  const opened = taskRoute(
    { ...start, layout: "phone" },
    { type: "inbox", id: "a" },
  );
  const tasks = { ...start, ...opened, page: "tasks" } as const;
  const related = taskRoute(tasks, { type: "related", id: "b" });
  expect(related.stack).toEqual(["a", "b"]);
  const previous = taskRoute({ ...tasks, ...related }, { type: "back" });
  expect(previous).toEqual({ stack: ["a"], trail: ["a", "b"] });
  const desktop = { ...tasks, ...previous, layout: "desktop" } as const;
  expect(taskRoute(desktop, { type: "back" }).show).toBe(undefined);
  expect(taskRoute({ ...desktop, collapsed: true }, { type: "back" })).toEqual({
    stack: [],
    trail: null,
    show: "pending",
  });
});

test("leaving the inbox trail and replacing the task discard distinct history", () => {
  const tasks = { ...start, stack: ["a"], page: "tasks" } as const;
  const outside = taskRoute(tasks, { type: "related", id: "c" });
  expect(outside).toEqual({ stack: ["a", "c"], trail: null });
  const previous = taskRoute({ ...tasks, ...outside }, { type: "back" });
  expect(taskRoute({ ...tasks, ...previous }, { type: "back" }).show).toBe(
    undefined,
  );
  expect(
    taskRoute({ ...tasks, ...outside }, { type: "current", id: "b" }).stack,
  ).toEqual(["b"]);
  expect(taskRoute(tasks, { type: "clear" })).toEqual({
    stack: [],
    trail: null,
  });
});

test("opening a current task from non-task pages, closed project lists, or open settings switches to tasks", () => {
  for (const page of ["chat", "schedules", "artifacts", "more"] as const) {
    for (const layout of ["desktop", "tablet", "phone"] as const) {
      expect(
        taskRoute({ ...start, page, layout }, { type: "current", id: "a" })
          .show,
      ).toBe("tasks");
    }
  }
  expect(
    taskRoute(
      {
        ...start,
        page: "projects",
        layout: "desktop",
        projectDetailOpen: false,
      },
      { type: "current", id: "a" },
    ).show,
  ).toBe("tasks");
  expect(
    taskRoute(
      {
        ...start,
        page: "projects",
        layout: "desktop",
        projectDetailOpen: true,
      },
      { type: "current", id: "a" },
    ).show,
  ).toBe(undefined);
  expect(
    taskRoute(
      { ...start, page: "pending", layout: "tablet", settingsOpen: true },
      { type: "current", id: "a" },
    ).show,
  ).toBe("tasks");
});
