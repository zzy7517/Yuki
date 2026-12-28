import { expect, test } from "nsh/test";
import { taskRoute } from "../src/app/task-navigation";

const start: Parameters<typeof taskRoute>[0] = {
  stack: [],
  page: "chat",
  tasksAvailable: true,
};

test("transcript links go to Tasks, Back pops related tasks without navigating to a retired page", () => {
  const first = taskRoute(start, { type: "transcript", id: "a" });
  expect(first).toEqual({ stack: ["a"], show: "tasks" });
  const nested = taskRoute(
    { ...start, ...first },
    { type: "related", id: "b" },
  );
  expect(nested.stack).toEqual(["a", "b"]);
  expect(
    taskRoute({ ...start, ...nested }, { type: "current", id: "c" }),
  ).toEqual({ stack: ["c"], show: "tasks" });
  const previous = taskRoute({ ...start, ...nested }, { type: "back" });
  expect(previous).toEqual({ stack: ["a"] });
  expect(taskRoute({ ...start, ...previous }, { type: "back" })).toEqual({
    stack: [],
  });
  expect(taskRoute({ ...start, ...nested }, { type: "clear" })).toEqual({
    stack: [],
  });
});

test("a task opens in an existing workspace or on Tasks", () => {
  for (const page of ["chat", "schedules", "artifacts", "more"] as const) {
    expect(
      taskRoute({ ...start, page }, { type: "current", id: "a" }).show,
    ).toBe("tasks");
  }
  const project = { ...start, page: "projects" } as const;
  const current = { type: "current", id: "a" } as const;
  expect(
    taskRoute({ ...project, projectDetailOpen: false }, current).show,
  ).toBe("tasks");
  expect(taskRoute({ ...project, projectDetailOpen: true }, current).show).toBe(
    undefined,
  );
  expect(taskRoute({ ...project, settingsOpen: true }, current).show).toBe(
    "tasks",
  );
});
