import type { BoardTaskView } from "@yuki/client-contracts";
import { expect, test } from "nsh/test";
import {
  localDay,
  overviewOf,
  taskMatcher,
} from "../src/pages/tasks/overview-model";
import { partitionLeaderTasks } from "../src/pages/chat/leader-tasks-model";

const day = new Date(2026, 11, 24).getTime();
const midnight = new Date(2026, 11, 25).getTime();
const questions = { taskIds: new Set(["t4"]), sessionIds: new Set<string>() };
const names = new Map([
  ["a", "Alpha"],
  ["b", "Beta Web"],
]);
function task(
  number: number,
  patch: Partial<BoardTaskView> = {},
): BoardTaskView {
  return {
    id: `t${number}`,
    number,
    title: "Deploy",
    status: "todo",
    createdBy: { kind: "user", agentId: null },
    assigneeAgentId: null,
    conversationId: null,
    runStatus: null,
    comments: 0,
    createdAt: day - 5000,
    updatedAt: day + 100,
    ...patch,
  };
}

test("an exact number and words can match any associated project, without matching title references", () => {
  const match = taskMatcher("  BETA   dep #12  ", names);
  expect(match(task(12, { projectIds: ["a", "b"] }))).toBe(true);
  expect(match(task(123, { title: "Deploy #12", projectId: "b" }))).toBe(false);
  expect(match(task(12, { projectId: "a" }))).toBe(false);
});

test("pending replies precede runs, paused work and summary parents don't prompt for acceptance", () => {
  const tasks = [
    task(1, { status: "in_progress", runStatus: "completed" }),
    task(2, { status: "in_progress", runStatus: "starting" }),
    task(3, { status: "in_review", subtasks: { total: 2, done: 1 } }),
    task(4, { status: "in_progress", runStatus: "running" }),
    task(5, { status: "cancelled" }),
    task(6, { status: "blocked" }),
    task(7, { status: "in_review" }),
    task(8, { status: "in_review", downstreamBlockCount: 3 }),
    task(9, {
      status: "in_progress",
      runStatus: "running",
      nextAction: "answer_question",
    }),
  ];
  const view = overviewOf(tasks, [], questions, day);
  expect(view.counts).toEqual({
    attention: 4,
    running: 1,
    queued: 3,
    today: 0,
  });
  expect(
    view.results("attention", "", names).map((r) => r.task.number),
  ).toEqual([9, 4, 8, 7]);
  expect(
    view.results("in_review", "", names).map((r) => r.task.number),
  ).toEqual([8, 7, 3]);
  expect(view.results("cancelled", "#5", names).length).toBe(1);
  expect(view.results("all", "", names).length).toBe(tasks.length);
});

test("local midnight, archived deliveries, reopen, and editing yesterday's work cannot double count", () => {
  const done = (id: number, completedAt: number) =>
    task(id, { status: "done", completedAt });
  const archive = [
    done(1, day),
    done(2, midnight - 1),
    done(3, day),
    done(4, day),
  ];
  const items = [
    done(1, day),
    task(3),
    task(4, { status: "cancelled" }),
    done(5, day - 1),
    done(6, midnight),
  ];
  const view = overviewOf(items, archive, questions, localDay(day + 1));
  expect(view.counts.today).toBe(2);
  expect(view.hours[0]).toBe(1);
  expect(view.hours[23]).toBe(1);
  expect(view.results("today", "", names).map((r) => r.task.number)).toEqual([
    2, 1,
  ]);
  expect(view.results("all", "#2", names)[0]?.archived).toBe(true);
  expect(
    overviewOf(items, archive, questions, localDay(midnight)).counts.today,
  ).toBe(1);
});

test("a legacy host never turns an edit or archive time into a completion", () => {
  const view = overviewOf(
    [task(1, { status: "done", lastActivityAt: day + 1 })],
    [task(2, { status: "done", archivedAt: day + 2 })],
    questions,
    day,
  );
  expect(view.missingTime).toBe(true);
  expect(view.results("today", "", names)).toEqual([]);
  expect(view.results("done", "", names).length).toBe(1);
});

test("later tasks stay out of attention even with questions/failures, and running ones count as running", () => {
  const tasks = [
    task(1, { status: "later", runStatus: "completed" }),
    task(2, { status: "later", runStatus: "running" }),
    task(4, { status: "later", runStatus: "failed" }),
  ];
  const view = overviewOf(tasks, [], questions, day);
  expect(view.counts).toEqual({
    attention: 0,
    running: 1,
    queued: 2,
    today: 0,
  });
  expect(view.results("later", "", names).map((r) => r.task.number)).toEqual([
    2, 4, 1,
  ]);
  expect(view.results("running", "", names).map((r) => r.task.number)).toEqual([
    2,
  ]);
  expect(view.results("queued", "", names).map((r) => r.task.number)).toEqual([
    4, 1,
  ]);
});

test("pinned tasks rank first within each status group without breaking attention -> running -> queued -> history order", () => {
  const leaderChatId = "leader-1";
  const agentTask = (number: number, patch: Partial<BoardTaskView> = {}) =>
    task(number, {
      createdBy: { kind: "agent", agentId: "ada" },
      originConversationId: leaderChatId,
      conversationId: leaderChatId,
      ...patch,
    });
  const tasks = [
    agentTask(1, {
      status: "in_progress",
      runStatus: "running",
      nextAction: "answer_question",
    }),
    agentTask(2, {
      status: "in_progress",
      runStatus: "failed",
      pinned: true,
    }),
    agentTask(3, { status: "in_progress", runStatus: "running" }),
    agentTask(4, {
      status: "in_progress",
      runStatus: "starting",
      pinned: true,
    }),
    agentTask(5, { status: "in_progress", runStatus: "queued" }),
    agentTask(6, { status: "backlog", pinned: true }),
    agentTask(7, { status: "done", completedAt: day + 50 }),
  ];

  const overview = overviewOf(
    tasks,
    [],
    { taskIds: new Set(), sessionIds: new Set() },
    day,
  );
  // Group order stays attention (#2 pinned failed before #1 question) -> running (#4 pinned starting before #3 running) -> queued (#6 pinned backlog before #5 queued) -> history (#7)
  expect(overview.results("all", "", names).map((r) => r.task.number)).toEqual([
    2, 1, 4, 3, 6, 5, 7,
  ]);

  const parts = partitionLeaderTasks({
    tasks,
    archived: [],
    conversationId: leaderChatId,
    inboxItems: [],
    pendingInteractions: [],
  });
  expect(parts.attention.map((r) => r.task.number)).toEqual([2, 1]);
  expect(parts.running.map((r) => r.task.number)).toEqual([4, 3]);
  expect(parts.queued.map((r) => r.task.number)).toEqual([6, 5]);
  expect(parts.history.map((r) => r.task.number)).toEqual([7]);
});
