import { expectPresent } from "../../../test/expect-present";
import type { BoardTaskView, InteractionView } from "@yuki/client-contracts";
import { expect, test } from "nsh/test";
import {
  localDay,
  overviewOf,
  taskMatcher,
} from "../src/pages/tasks/overview-model";
import {
  buildQuestionIndex,
  partitionLeaderTasks,
} from "../src/pages/chat/leader-tasks-model";
import { timingRows, timingStats } from "../src/pages/tasks/timing-model";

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

test("an early native question reaches the overview before task usage or the inbox row arrives", () => {
  const pending: InteractionView = {
    id: "ask:r:q",
    questionId: "q",
    replyId: "r",
    sessionId: "s",
    taskId: "t1",
    conversationId: "c",
    agentId: "a",
    prompt: "Ship?",
    options: [],
    multi: false,
    status: "pending",
    answer: null,
    revision: 1,
    createdAt: day,
    updatedAt: day,
  };
  const index = buildQuestionIndex(
    [],
    [pending, { ...pending, taskId: "t2", status: "answered" }],
  );
  const running = { status: "in_progress", runStatus: "running" } as const;
  const view = overviewOf([task(1, running), task(2, running)], [], index, day);
  expect(
    view.results("attention", "", names).map((row) => row.task.id),
  ).toEqual(["t1"]);
  expect(index.sessionIds.has("s")).toBe(false);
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

const hour = 3_600_000;
const now = day + 10 * hour;

test("52 minutes of review, 16 hours later and 8 more minutes count as one hour of review", () => {
  const minute = 60_000;
  const parked = day + 52 * minute;
  const resumed = parked + 16 * hour;
  const finished = resumed + 8 * minute;
  const periods = [
    { status: "in_review", start: day, end: parked },
    { status: "later", start: parked, end: resumed },
  ] as const;
  for (const status of ["in_review", "done"] as const) {
    const { board } = overviewOf(
      [
        task(1, {
          status,
          assigneeAgentId: "kai",
          waitPeriods: [
            ...periods,
            status === "done"
              ? { status: "in_review", start: resumed, end: finished }
              : { status: "in_review", start: resumed },
          ],
          ...(status === "done" ? { completedAt: finished } : {}),
        }),
      ],
      [],
      questions,
      day,
    );
    const stats = timingStats(board, finished);
    expect((status === "done" ? stats.accepted : stats.waiting).mean).toBe(
      hour,
    );
    expect(stats.laterTotal).toBe(16 * hour);
    expect(stats.laterCount).toBe(0);
    const timeline = timingRows(board, finished);
    expect(timeline.ranking[0]?.mean).toBe(
      status === "done" ? undefined : hour,
    );
    expect(timeline.rows[0]?.timing.waits.map((w) => w.duration)).toEqual([
      52 * minute,
      16 * hour,
      8 * minute,
    ]);
  }
});

test("parked tasks have one quiet group even during a run and never advance the review clock", () => {
  const { board } = overviewOf(
    [
      task(1, {
        status: "later",
        runStatus: "running",
        runStartedAt: day,
        waitPeriods: [
          { status: "later", start: day + hour, end: day + 2 * hour },
          { status: "in_review", start: day + 3 * hour, end: day + 4 * hour },
          { status: "later", start: day + 4 * hour },
        ],
      }),
      task(2, { status: "later", updatedAt: day + hour }),
      task(3, { status: "todo" }),
    ],
    [],
    questions,
    day,
  );
  const stats = timingStats(board, now);
  expect(stats.laterCount).toBe(2);
  expect(stats.laterTotal).toBe(7 * hour);
  expect(stats.pendingCount).toBe(0);
  expect(stats.waiting.mean).toBeUndefined();
  const timeline = timingRows(board, now);
  expect(timeline.rows.map((item) => item.group)).toEqual([
    "queued",
    "later",
    "later",
  ]);
  expect(timeline.longestRun).toBeUndefined();
  expect(timeline.ranking).toEqual([]);
  const active = expectPresent(timeline.rows[1]).timing;
  expect(active.run?.duration).toBe(10 * hour);
  expect(active.reviewMs).toBe(hour);
  expect(active.laterMs).toBe(7 * hour);
  expect(expectPresent(timeline.rows[2]).timing.laterMs).toBeUndefined();
  const later = expectPresent(timingRows(board, now + hour).rows[1]).timing;
  expect(later.reviewMs).toBe(hour);
  expect(later.laterMs).toBe(8 * hour);
});

test("timing separates pending and accepted waits, and counts one finished executor run per delivery", () => {
  const delivered = task(1, {
    status: "in_review",
    assigneeAgentId: "kai",
    runStatus: "completed",
    runStartedAt: day,
    runFinishedAt: day + hour,
    waitPeriods: [{ status: "in_review", start: day + 2 * hour }],
    updatedAt: now,
  });
  const accepted = task(2, {
    status: "done",
    runStatus: "completed",
    runStartedAt: day,
    runFinishedAt: day + 3 * hour,
    waitPeriods: [
      { status: "in_review", start: day + 4 * hour, end: day + 7 * hour },
    ],
    completedAt: day + 7 * hour,
  });
  const view = overviewOf(
    [
      delivered,
      delivered,
      accepted,
      task(3, { status: "done", completedAt: now }),
      task(5, {
        status: "in_review",
        subtasks: { total: 1, done: 1 },
        waitPeriods: [{ status: "in_review", start: day }],
      }),
      task(6, {
        status: "in_review",
        assigneeAgentId: "kai",
        waitPeriods: [{ status: "in_review", start: now - 2 * hour }],
      }),
      task(7, {
        status: "in_review",
        assigneeAgentId: "ada",
        waitPeriods: [{ status: "in_review", start: now - 8 * hour }],
      }),
      task(8, { status: "in_review", lastActivityAt: day }),
      task(9, {
        status: "cancelled",
        runStatus: "completed",
        runStartedAt: day,
        runFinishedAt: now,
      }),
    ],
    [
      accepted,
      task(10, {
        status: "done",
        waitPeriods: [{ status: "in_review", start: day, end: now }],
        completedAt: now,
      }),
    ],
    questions,
    day,
  );
  const stats = timingStats(view.board, now);
  expect(stats.pendingCount).toBe(4);
  expect(stats.runs).toEqual({ count: 2, mean: 2 * hour, longest: 3 * hour });
  expect(stats.waiting).toEqual({
    count: 3,
    mean: 6 * hour,
    longest: 8 * hour,
  });
  expect(stats.accepted).toEqual({
    count: 1,
    mean: 3 * hour,
    longest: 3 * hour,
  });
  expect(timingRows(view.board, now).ranking).toEqual([
    { id: "ada", count: 1, mean: 8 * hour },
    { id: "kai", count: 2, mean: 5 * hour },
  ]);
  expect(timingRows(view.results("all", "#6", names), now).ranking).toEqual([
    { id: "kai", count: 1, mean: 2 * hour },
  ]);
});

test("only live execution advances, even when a pending question puts a running task in attention", () => {
  const run = { status: "in_progress", runStartedAt: now - 2 * hour } as const;
  const view = overviewOf(
    [
      task(1, { ...run, runStatus: "queued" }),
      task(2, { ...run, runStatus: "interrupted" }),
      task(3, { ...run, runStatus: "failed", runFinishedAt: now - hour }),
      task(4, { ...run, runStatus: "running" }),
    ],
    [],
    questions,
    day,
  );
  const timeline = timingRows(view.board, now);
  expect(timeline.span).toBe(3 * hour);
  const byId = (id: string) =>
    expectPresent(timeline.rows.find((r) => r.entry.task.id === id)).timing;
  expect(byId("t1").run).toBeUndefined();
  expect(byId("t1").waits).toEqual([]);
  expect(byId("t2").run).toBeUndefined();
  expect(byId("t3").run?.duration).toBe(hour);
  expect(byId("t4").run?.duration).toBe(2 * hour);
  expect(timingStats(view.board, now).runs.mean).toBeUndefined();
});

test("missing or invalid timestamps never turn into zero waits or phantom runs", () => {
  const view = overviewOf(
    [
      task(1, {
        status: "in_review",
        runStatus: "completed",
        runStartedAt: now,
        runFinishedAt: day,
        waitPeriods: [{ status: "in_review", start: now + 1 }],
      }),
      task(2, {
        status: "done",
        completedAt: day,
        waitPeriods: [{ status: "in_review", start: now, end: day }],
      }),
      task(3, {
        status: "done",
        completedAt: now,
        waitPeriods: [{ status: "in_review", start: day - hour }],
      }),
      task(5, {
        status: "in_review",
        runStatus: "completed",
        runStartedAt: day,
      }),
    ],
    [
      task(6, {
        status: "in_review",
        waitPeriods: [{ status: "in_review", start: day }],
      }),
    ],
    questions,
    day,
  );
  const rows = view.results("all", "Deploy", names);
  const stats = timingStats(rows, now);
  expect(stats.pendingCount).toBe(2);
  expect(stats.runs.mean).toBeUndefined();
  expect(stats.waiting.mean).toBeUndefined();
  expect(stats.accepted.mean).toBeUndefined();
  expect(timingRows(rows, now).ranking).toEqual([]);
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
