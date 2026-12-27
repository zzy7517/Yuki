import { expectPresent } from "../../../test/expect-present";
import type { BoardTaskView } from "@yuki/client-contracts";
import { expect, test } from "nsh/test";
import { dependentsOf, stepOf, taskHint } from "../src/pages/tasks/facts";
import { statusName } from "../src/services/task-facts";
import { uiText } from "../src/i18n";

const task = (id: string, change: Partial<BoardTaskView> = {}) =>
  ({ id, number: 0, title: id, status: "todo", ...change }) as BoardTaskView;

test("the tasks that wait for one are those not over, each once", () => {
  const tasks = [
    task("a"),
    task("b", { dependsOn: [{ taskId: "a" }, { taskId: "a" }] } as never),
    task("c", { dependsOn: [{ taskId: "a" }], status: "done" } as never),
    task("d", { dependsOn: [{ taskId: "a" }], status: "cancelled" } as never),
    task("e", { dependsOn: [{ taskId: "b" }] } as never),
  ];
  expect(dependentsOf(expectPresent(tasks[0]), tasks).map((t) => t.id)).toEqual(
    ["b"],
  );
  expect(dependentsOf(expectPresent(tasks[1]), tasks).map((t) => t.id)).toEqual(
    ["e"],
  );
  expect(dependentsOf(expectPresent(tasks[4]), tasks)).toEqual([]);
  // A new list rebuilds the cached index.
  const next = [
    ...tasks.slice(0, 2),
    task("f", { dependsOn: [{ taskId: "a" }] } as never),
  ];
  expect(dependentsOf(expectPresent(tasks[0]), next).map((t) => t.id)).toEqual([
    "b",
    "f",
  ]);
});

test("a review only counts dependencies the host has released", () => {
  const upstream = task("a", { status: "in_review" });
  const edge = {
    taskId: upstream.id,
    number: upstream.number,
    title: upstream.title,
    status: upstream.status,
  };
  const strict = task("b", {
    dependsOn: [{ ...edge, requireDone: true, state: "waiting" }],
  });
  const ready = task("c", {
    dependsOn: [{ ...edge, requireDone: false, state: "resolved" }],
  });
  const label = statusName(upstream.status);
  expect(taskHint(upstream, [upstream, strict])).toBe(label);
  expect(taskHint(upstream, [upstream, strict, ready])).toBe(
    `${label} · ${uiText("taskLetGo", { count: 1 })}`,
  );
});

test("a subtask's step counts among its siblings only, and a cycle is cut", () => {
  const tasks = [
    task("p"),
    task("a", { parentId: "p" }),
    task("b", { parentId: "p", dependsOn: [{ taskId: "a" }] } as never),
    task("c", {
      parentId: "p",
      dependsOn: [{ taskId: "b" }, { taskId: "x" }],
    } as never),
    task("x", { parentId: "q", dependsOn: [{ taskId: "y" }] } as never),
    task("y", { parentId: "q", dependsOn: [{ taskId: "x" }] } as never),
  ];
  expect(tasks.map((t) => stepOf(t, tasks))).toEqual([
    undefined,
    1,
    2,
    3,
    3,
    2,
  ]);
  // A subtask whose siblings are not in the list is in the first step.
  expect(stepOf(task("z", { parentId: "gone" }), tasks)).toBe(1);
});
