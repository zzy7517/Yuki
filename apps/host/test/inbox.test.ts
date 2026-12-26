/**
 * The inbox rules (`tasks/inbox.ts`): which events open a row, how several fold into one, when a
 * snooze comes back early, and when accepting a task archives it.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { Store } from "../src/store";
import {
  eventFromTask,
  TaskInbox,
  type InboxActivity,
  type InboxTaskFacts,
} from "../src/tasks/inbox";

function open(
  onChange?: () => void,
  clock = () => 1_700_000_000_000,
): TaskInbox {
  const db = openDatabase(":memory:");
  onTestFinished(() => db.close());
  applyMigrations(
    db,
    loadMigrations(
      fileURLToPath(new URL("../src/migrations/", import.meta.url)),
    ),
  );
  return new TaskInbox(new Store(db), clock, onChange);
}

function activity(
  id: string,
  kind: string,
  actor: InboxActivity["actor"],
  at: number,
  extra: Partial<InboxActivity> = {},
): InboxActivity {
  return {
    id,
    kind,
    ...(extra.runId === undefined ? {} : { runId: extra.runId }),
    actor,
    agentId: extra.agentId ?? null,
    body: extra.body ?? null,
    data: extra.data ?? {},
    ...(extra.commentKind === undefined
      ? {}
      : { commentKind: extra.commentKind }),
    at,
  };
}

function task(
  partial: Partial<InboxTaskFacts> & Pick<InboxTaskFacts, "activities">,
): InboxTaskFacts {
  return {
    id: "t1",
    number: 12,
    title: "Ship the inbox",
    status: "in_progress",
    archived: false,
    conversationId: "c1",
    executorAgentId: "ada",
    question: null,
    ...partial,
  };
}

const backlogCreated = (
  id: string,
  at: number,
  extra: Partial<InboxActivity> = {},
): InboxActivity =>
  activity(id, "created", "agent", at, {
    ...extra,
    data: { status: "backlog", ...(extra.data ?? {}) },
  });

describe("what opens an inbox row", () => {
  it("takes the seven kinds and skips the person's own actions", () => {
    expect(
      eventFromTask(
        task({
          status: "backlog",
          activities: [backlogCreated("a", 1)],
        }),
      ).type,
    ).toBe("note");
    const kinds = [
      eventFromTask(
        task({ status: "backlog", activities: [backlogCreated("c", 1)] }),
      ),
      eventFromTask(
        task({
          question: { id: "q", prompt: "Which name?" },
          activities: [
            activity("ask", "comment", "agent", 2, {
              body: "Question for the user: Which name?",
            }),
          ],
        }),
      ),
      eventFromTask(
        task({
          status: "in_review",
          activities: [
            activity("r", "status", "agent", 3, {
              data: { from: "in_progress", to: "in_review" },
            }),
          ],
        }),
      ),
      eventFromTask(
        task({
          status: "blocked",
          activities: [
            activity("b", "status", "system", 4, {
              data: {
                from: "todo",
                to: "blocked",
                reason: "dependency_cancelled",
              },
            }),
          ],
        }),
      ),
      eventFromTask(
        task({
          activities: [
            activity("f", "run_failed", "system", 5, { body: "boom" }),
          ],
        }),
      ),
      eventFromTask(
        task({
          activities: [
            activity("m", "comment", "agent", 6, { body: "Done looking" }),
          ],
        }),
      ),
      eventFromTask(
        task({ status: "backlog", activities: [backlogCreated("n", 7)] }),
      ),
    ];
    expect(
      kinds.map((one) => (one.type === "note" ? one.note.kind : one.type)),
    ).toEqual([
      "created",
      "question",
      "review",
      "blocked",
      "failed",
      "comment",
      "created",
    ]);
    expect(
      eventFromTask(
        task({ activities: [activity("u", "created", "user", 1)] }),
      ),
    ).toEqual({ type: "none" });
    expect(
      eventFromTask(
        task({
          activities: [activity("u", "comment", "user", 2, { body: "ok" })],
        }),
      ),
    ).toEqual({ type: "none" });
  });

  it("does not open a row when a new task is created in todo, queued, or started", () => {
    const createdTodo = activity("c", "created", "agent", 1, {
      agentId: "ada",
      data: { status: "todo" },
    });
    expect(
      eventFromTask(task({ status: "todo", activities: [createdTodo] })),
    ).toEqual({ type: "none" });
    expect(
      eventFromTask(
        task({
          status: "todo",
          activities: [
            createdTodo,
            activity("q", "run_queued", "system", 2, { runId: "r1" }),
          ],
        }),
      ),
    ).toEqual({ type: "archive" });
    expect(
      eventFromTask(
        task({
          status: "in_progress",
          activities: [
            createdTodo,
            activity("q", "run_queued", "system", 2, { runId: "r1" }),
            activity("s", "status", "system", 3, {
              data: { from: "todo", to: "in_progress" },
            }),
            activity("go", "run_started", "system", 4, { runId: "r1" }),
          ],
        }),
      ),
    ).toEqual({ type: "archive" });
  });

  it("keeps still-pending questions, failures, agent comments, and reviewer runs while clearing only handled runs", () => {
    // Still-pending question stays open even if a note-only comment arrives.
    const pendingQuestion = eventFromTask(
      task({
        status: "blocked",
        question: { id: "q1", prompt: "Ship it?" },
        activities: [
          activity("ask", "comment", "agent", 1, {
            body: "Question for the user: Ship it?",
          }),
          activity("b", "status", "agent", 2, {
            data: { from: "in_progress", to: "blocked" },
          }),
          activity("note", "comment", "user", 3, {
            body: "internal note",
            data: { delivery: "record" },
          }),
        ],
      }),
    );
    expect(pendingQuestion.type === "note" && pendingQuestion.note.kind).toBe(
      "question",
    );

    // An in_progress task with an unresolved failure stays in the inbox.
    const unresolvedFail = eventFromTask(
      task({
        status: "in_progress",
        activities: [
          activity("q1", "run_queued", "system", 1, { runId: "r1" }),
          activity("s1", "run_started", "system", 2, { runId: "r1" }),
          activity("f1", "run_failed", "system", 3, {
            runId: "r1",
            body: "build failed",
          }),
        ],
      }),
    );
    expect(unresolvedFail.type === "note" && unresolvedFail.note.kind).toBe(
      "failed",
    );

    // An in_progress task with an unaddressed agent comment stays in the inbox.
    const unresolvedComment = eventFromTask(
      task({
        status: "in_progress",
        activities: [
          activity("q1", "run_queued", "system", 1, { runId: "r1" }),
          activity("s1", "run_started", "system", 2, { runId: "r1" }),
          activity("m1", "comment", "agent", 3, {
            agentId: "ada",
            body: "Need confirmation",
          }),
        ],
      }),
    );
    expect(
      unresolvedComment.type === "note" && unresolvedComment.note.kind,
    ).toBe("comment");

    // A reviewer run (actor: agent) starting after finish_task does not clear the review item.
    const reviewerRun = eventFromTask(
      task({
        status: "in_review",
        activities: [
          activity("rep", "comment", "agent", 1, {
            agentId: "ada",
            body: "Summary",
          }),
          activity("rev", "status", "agent", 2, {
            agentId: "ada",
            data: { from: "in_progress", to: "in_review" },
          }),
          activity("rq", "run_queued", "agent", 3, {
            agentId: "bo",
            runId: "rev1",
          }),
          activity("rs", "run_started", "agent", 4, {
            agentId: "bo",
            runId: "rev1",
          }),
        ],
      }),
    );
    expect(reviewerRun.type === "note" && reviewerRun.note.kind).toBe("review");

    // A user comment recorded while idle whose follow-up run failed to queue does not clear a failure.
    const unqueuedReply = eventFromTask(
      task({
        status: "in_progress",
        activities: [
          activity("q1", "run_queued", "system", 1, { runId: "r1" }),
          activity("s1", "run_started", "system", 2, { runId: "r1" }),
          activity("f1", "run_failed", "system", 3, {
            runId: "r1",
            body: "boom",
          }),
          activity("u1", "comment", "user", 4, { body: "try again" }),
        ],
      }),
    );
    expect(unqueuedReply.type === "note" && unqueuedReply.note.kind).toBe(
      "failed",
    );
  });

  it("ignores executor progress notes, worker-to-worker messages, and leader delivery comments while keeping reports, reviews, and record notes", () => {
    const start = [
      activity("c1", "created", "agent", 1, {
        agentId: "ada",
        data: { status: "todo" },
      }),
      activity("q1", "run_queued", "system", 2, { runId: "r1" }),
      activity("st1", "status", "system", 3, {
        data: { from: "todo", to: "in_progress" },
      }),
      activity("s1", "run_started", "system", 4, { runId: "r1" }),
    ];

    // Executor first progress comment (`comment_task`) while running must NOT open an inbox row.
    expect(
      eventFromTask(
        task({
          status: "in_progress",
          activities: [
            ...start,
            activity("p1", "comment", "agent", 5, {
              agentId: "ada",
              body: "Starting investigation...",
              commentKind: "executor_progress",
            }),
          ],
        }),
      ),
    ).toEqual({ type: "archive" });

    // Worker-to-Worker coordination (`message_worker`) must NOT open a user inbox row.
    expect(
      eventFromTask(
        task({
          status: "in_progress",
          activities: [
            ...start,
            activity("w1", "comment", "agent", 5, {
              agentId: "bo",
              body: "[Worker #2 -> #12, not a user instruction]\nAPI schema is ready.",
              commentKind: "worker_message",
            }),
          ],
        }),
      ),
    ).toEqual({ type: "archive" });

    // Leader directing the worker (`steer` / `queue` / `restart`) must NOT open a user inbox row.
    expect(
      eventFromTask(
        task({
          status: "in_progress",
          activities: [
            ...start,
            activity("l1", "comment", "agent", 5, {
              agentId: "leader",
              body: "Focus on the host path first.",
              commentKind: "leader_directive",
            }),
          ],
        }),
      ),
    ).toEqual({ type: "archive" });

    // Worker-to-Worker message arriving while task waits on `ask_user` must NOT shadow the question.
    const pendingQuestionWithWorkerNote = eventFromTask(
      task({
        status: "blocked",
        question: { id: "q1", prompt: "Which branch?" },
        activities: [
          ...start,
          activity("ask", "comment", "agent", 5, {
            agentId: "ada",
            body: "Question for the user: Which branch?",
          }),
          activity("blk", "status", "agent", 6, {
            agentId: "ada",
            data: { from: "in_progress", to: "blocked" },
          }),
          activity("w2", "comment", "agent", 7, {
            agentId: "bo",
            body: "[Worker #2 -> #12, not a user instruction]\nFYI",
            commentKind: "worker_message",
          }),
        ],
      }),
    );
    expect(
      pendingQuestionWithWorkerNote.type === "note" &&
        pendingQuestionWithWorkerNote.note.kind,
    ).toBe("question");

    // `finish_task` report (e.g. status: blocked or delegating plan) STILL notifies the user.
    const blockedReport = eventFromTask(
      task({
        status: "blocked",
        activities: [
          ...start,
          activity("rep", "comment", "agent", 5, {
            agentId: "ada",
            body: "Blocked on missing credentials.",
            commentKind: "report",
          }),
          activity("blk", "status", "agent", 6, {
            agentId: "ada",
            data: { from: "in_progress", to: "blocked" },
          }),
        ],
      }),
    );
    expect(blockedReport.type === "note" && blockedReport.note.kind).toBe(
      "comment",
    );

    // Reviewer comment STILL notifies the user.
    const reviewerComment = eventFromTask(
      task({
        status: "in_review",
        activities: [
          ...start,
          activity("rev", "comment", "agent", 5, {
            agentId: "reviewer",
            body: "Looks good with one minor nit.",
            commentKind: "reviewer",
          }),
        ],
      }),
    );
    expect(reviewerComment.type === "note" && reviewerComment.note.kind).toBe(
      "comment",
    );

    // Leader explicit `delivery: "record"` note STILL notifies the user.
    const leaderRecord = eventFromTask(
      task({
        status: "in_progress",
        activities: [
          ...start,
          activity("lr", "comment", "agent", 5, {
            agentId: "leader",
            body: "Note for user review.",
            commentKind: "leader_note",
            data: { delivery: "record" },
          }),
        ],
      }),
    );
    expect(leaderRecord.type === "note" && leaderRecord.note.kind).toBe(
      "comment",
    );
  });

  it("folds several events into the latest one", () => {
    const decision = eventFromTask(
      task({
        activities: [
          activity("c", "created", "agent", 1),
          activity("m", "comment", "agent", 2, { body: "Started" }),
          activity("f", "run_failed", "system", 3, { body: "tests failed" }),
        ],
      }),
    );
    expect(decision.type === "note" && decision.note.kind).toBe("failed");
    expect(decision.type === "note" && decision.note.detail).toBe(
      "tests failed",
    );
  });

  it("archives a failed row when the task reaches review, and keeps it when the task is only blocked", () => {
    const failed = activity("f", "run_failed", "system", 1, { body: "boom" });
    const review = eventFromTask(
      task({
        status: "in_review",
        activities: [
          failed,
          activity("r", "status", "agent", 2, {
            data: { from: "in_progress", to: "in_review" },
          }),
        ],
      }),
    );
    expect(review.type === "note" && review.note.kind).toBe("review");
    const blocked = eventFromTask(
      task({
        status: "blocked",
        activities: [
          failed,
          activity("b", "status", "system", 2, {
            data: {
              from: "todo",
              to: "blocked",
              reason: "dependency_cancelled",
            },
          }),
        ],
      }),
    );
    expect(blocked.type === "note" && blocked.note.kind).toBe("blocked");
    expect(
      eventFromTask(task({ status: "done", activities: [failed] })),
    ).toEqual({ type: "archive" });
    expect(
      eventFromTask(task({ status: "cancelled", activities: [failed] })),
    ).toEqual({ type: "archive" });
    expect(
      eventFromTask(task({ archived: true, activities: [failed] })),
    ).toEqual({ type: "archive" });
  });
});

describe("the inbox table", () => {
  const now = 1_700_000_000_000;

  it("wakes a snoozed row early for a failure or a question, and holds other news", () => {
    const inbox = open();
    inbox.sync(
      task({
        status: "backlog",
        activities: [backlogCreated("c", now - 10)],
      }),
      now,
    );
    expect(inbox.snooze(["t1"], now, now)).toEqual([]);
    expect(inbox.snooze(["t1"], now - 1, now)).toEqual([]);
    expect(inbox.get("t1")?.snoozeUntil).toBe(null);
    expect(inbox.snooze(["t1"], now + 3_600_000, now)).toEqual(["t1"]);
    expect(inbox.list("open", undefined, now)).toEqual([]);
    expect(inbox.unreadCount(now)).toBe(0);
    inbox.sync(
      task({
        activities: [
          backlogCreated("c", now - 10),
          activity("m", "comment", "agent", now, { body: "still going" }),
        ],
      }),
      now,
    );
    expect(inbox.list("snoozed", undefined, now)).toHaveLength(1);
    expect(inbox.get("t1")?.held).toBe(1);
    expect(inbox.unreadCount(now)).toBe(0);
    inbox.sync(
      task({
        activities: [
          backlogCreated("c", now - 10),
          activity("m", "comment", "agent", now, { body: "still going" }),
          activity("f", "run_failed", "system", now + 1, { body: "boom" }),
        ],
      }),
      now + 1,
    );
    const woken = inbox.list("open", undefined, now + 1);
    expect(woken).toHaveLength(1);
    expect(woken[0]?.kind).toBe("failed");
    expect(woken[0]?.unread).toBe(true);
    expect(woken[0]?.snoozeUntil).toBeNull();
  });

  it("returns a snooze to the top, unread, and says how much arrived", () => {
    const inbox = open();
    inbox.sync(
      task({
        activities: [activity("c", "comment", "agent", now, { body: "hi" })],
      }),
      now,
    );
    inbox.snooze(["t1"], now + 1000, now);
    inbox.sync(
      task({
        activities: [
          activity("c", "comment", "agent", now, { body: "hi" }),
          activity("d", "comment", "agent", now + 10, { body: "more" }),
        ],
      }),
      now + 10,
    );
    expect(inbox.wakeDue(now + 1000)).toEqual(["t1"]);
    const back = inbox.list("open", undefined, now + 1000)[0];
    expect(back?.unread).toBe(true);
    expect(back?.woke).toBe("due");
    expect(back?.held).toBe(1);
    expect(back?.surfacedAt).toBe(now + 1000);
    expect(inbox.list("open", undefined, now + 1000)[0]?.id).toBe("t1");
  });

  it("says whose action the row is, and nobody's when it was not an agent's", () => {
    const inbox = open();
    inbox.sync(
      task({
        status: "backlog",
        activities: [backlogCreated("c", now, { agentId: "ada" })],
      }),
      now,
    );
    expect(inbox.list("open", undefined, now)[0]?.actorAgentId).toBe("ada");
    // The latest event is the system's own: the row is nobody's now.
    inbox.sync(
      task({
        status: "blocked",
        activities: [
          backlogCreated("c", now, { agentId: "ada" }),
          activity("b", "status", "system", now + 1, {
            data: {
              from: "todo",
              to: "blocked",
              reason: "dependency_cancelled",
            },
          }),
        ],
      }),
      now + 1,
    );
    expect(inbox.list("open", undefined, now + 1)[0]?.actorAgentId).toBeNull();
    // And an agent's again after that.
    inbox.sync(
      task({
        status: "blocked",
        activities: [
          backlogCreated("c", now, { agentId: "ada" }),
          activity("b", "status", "system", now + 1, {
            data: {
              from: "todo",
              to: "blocked",
              reason: "dependency_cancelled",
            },
          }),
          activity("n", "comment", "agent", now + 2, {
            agentId: "bo",
            body: "waiting on the other one",
          }),
        ],
      }),
      now + 2,
    );
    expect(inbox.list("open", undefined, now + 2)[0]?.actorAgentId).toBe("bo");
  });

  it("archives the row when the task is accepted, and a later event opens a new unread one", () => {
    const inbox = open();
    inbox.sync(
      task({
        status: "in_review",
        activities: [
          activity("r", "status", "agent", now, {
            data: { from: "in_progress", to: "in_review" },
          }),
        ],
      }),
      now,
    );
    expect(inbox.unreadCount(now)).toBe(1);
    inbox.sync(
      task({
        status: "done",
        activities: [
          activity("r", "status", "agent", now, {
            data: { from: "in_progress", to: "in_review" },
          }),
          activity("d", "status", "user", now + 1, {
            data: { from: "in_review", to: "done" },
          }),
        ],
      }),
      now + 1,
    );
    expect(inbox.list("open", undefined, now + 1)).toEqual([]);
    expect(inbox.list("archived", undefined, now + 1)).toHaveLength(1);
    inbox.sync(
      task({
        status: "in_progress",
        activities: [
          activity("r", "status", "agent", now, {
            data: { from: "in_progress", to: "in_review" },
          }),
          activity("d", "status", "user", now + 1, {
            data: { from: "in_review", to: "done" },
          }),
          activity("m", "comment", "agent", now + 2, { body: "Reopened" }),
        ],
      }),
      now + 2,
    );
    const again = inbox.list("open", undefined, now + 2);
    expect(again).toHaveLength(1);
    expect(again[0]?.unread).toBe(true);
    expect(again[0]?.kind).toBe("comment");
  });

  it("does not mark a row read by listing it, and bulk actions skip what is snoozed", () => {
    const inbox = open();
    inbox.sync(
      task({
        activities: [activity("c", "comment", "agent", now, { body: "hi" })],
      }),
      now,
    );
    inbox.sync(
      task({
        id: "t2",
        status: "backlog",
        activities: [backlogCreated("c2", now)],
      }),
      now,
    );
    expect(inbox.list("unread", undefined, now)).toHaveLength(2);
    expect(inbox.unreadCount(now)).toBe(2);
    inbox.snooze(["t2"], now + 5000, now);
    expect(inbox.markAllRead(now)).toEqual(["t1"]);
    expect(inbox.get("t2")?.unread).toBe(true);
    expect(inbox.get("t2")?.snoozeUntil).toBe(now + 5000);
    inbox.markRead(["t1"], true, now);
    expect(inbox.archiveRead(now)).toEqual([]);
    expect(inbox.archiveAll(now)).toEqual(["t1"]);
    expect(inbox.list("snoozed", undefined, now).map((row) => row.id)).toEqual([
      "t2",
    ]);
  });

  it("archives only matching rows once and clears snoozes without consulting the clock", () => {
    const change = vi.fn();
    const clock = vi.fn(() => now);
    const inbox = open(change, clock);
    inbox.sync(
      task({ status: "backlog", activities: [backlogCreated("create", now)] }),
      now,
    );
    inbox.snooze(["t1"], now + 5000, now);
    change.mockClear();
    clock.mockClear();

    const ids = ["gone", "t1", "t1"];
    expect(inbox.archive(ids)).toEqual(["t1"]);
    expect(inbox.archive(ids)).toEqual([]);
    expect(change).toHaveBeenCalledTimes(1);
    expect(clock).not.toHaveBeenCalled();
    expect(inbox.unarchive(ids)).toEqual(["t1"]);
    expect(inbox.unarchive(ids)).toEqual([]);
    expect(change).toHaveBeenCalledTimes(2);
    expect(inbox.get("t1")).toMatchObject({
      archived: false,
      snoozeUntil: null,
    });
  });

  it("is still there after the inbox is opened again", () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-inbox-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "yuki.sqlite");
    const db = openDatabase(path);
    applyMigrations(
      db,
      loadMigrations(
        fileURLToPath(new URL("../src/migrations/", import.meta.url)),
      ),
    );
    const first = new TaskInbox(new Store(db), () => now);
    first.sync(
      task({
        activities: [activity("c", "comment", "agent", now, { body: "hi" })],
      }),
      now,
    );
    first.markRead(["t1"], false, now);
    db.close();
    const again = openDatabase(path);
    onTestFinished(() => again.close());
    const second = new TaskInbox(new Store(again), () => now);
    expect(second.get("t1")?.unread).toBe(false);
    expect(second.list("open", undefined, now)).toHaveLength(1);
  });

  it("follows the task's current title, number and status when no new event arrives", () => {
    const inbox = open();
    const created = backlogCreated("c", now, { agentId: "ada" });
    inbox.sync(
      task({
        status: "backlog",
        title: "Ship the inbox",
        activities: [created],
      }),
      now,
    );
    inbox.markRead(["t1"], false, now);
    const before = inbox.get("t1");
    expect(before).toBeDefined();
    inbox.sync(
      task({
        status: "blocked",
        title: "Ship the inbox now",
        number: 12,
        activities: [
          created,
          activity("s", "status", "user", now + 1, {
            data: { from: "backlog", to: "blocked" },
          }),
        ],
      }),
      now + 1,
    );
    expect(inbox.get("t1")).toMatchObject({
      title: "Ship the inbox now",
      number: 12,
      status: "blocked",
      kind: "created",
      detail: "Created a task",
      unread: false,
      at: before?.at,
      surfacedAt: before?.surfacedAt,
    });
    expect(inbox.unreadCount(now + 1)).toBe(0);
  });

  it("archives a review row when continued back to work without resurrecting the report comment", () => {
    const inbox = open();
    const report = activity("rep", "comment", "agent", now - 1, {
      agentId: "ada",
      body: "Ready summary",
    });
    const review = activity("r", "status", "agent", now, {
      agentId: "ada",
      data: { from: "in_progress", to: "in_review" },
    });
    inbox.sync(
      task({ status: "in_review", activities: [report, review] }),
      now,
    );
    expect(inbox.unreadCount(now)).toBe(1);
    inbox.sync(
      task({
        status: "in_progress",
        activities: [
          report,
          review,
          activity("s", "status", "user", now + 1, {
            data: { from: "in_review", to: "in_progress" },
          }),
        ],
      }),
      now + 1,
    );
    expect(inbox.list("open", undefined, now + 1)).toEqual([]);
    expect(inbox.unreadCount(now + 1)).toBe(0);
    expect(inbox.get("t1")?.archived).toBe(true);
  });

  it("archives a handled question, comment, or failure when user replies and resumes, without resurrecting older events", () => {
    const inbox = open();
    const olderComment = activity("m0", "comment", "agent", now - 20, {
      agentId: "ada",
      body: "Earlier update",
    });
    const asked = activity("ask", "comment", "agent", now - 10, {
      agentId: "ada",
      body: "Question for the user: Which port?",
    });
    const blocked = activity("b", "status", "agent", now - 9, {
      agentId: "ada",
      data: { from: "in_progress", to: "blocked" },
    });
    inbox.sync(
      task({
        status: "blocked",
        question: { id: "q1", prompt: "Which port?" },
        activities: [olderComment, asked, blocked],
      }),
      now - 9,
    );
    expect(inbox.list("open", undefined, now - 9)[0]?.kind).toBe("question");

    // Question settled (before follow-up run even queues): archives and does not resurrect m0.
    inbox.sync(
      task({
        status: "in_progress",
        question: null,
        activities: [
          olderComment,
          asked,
          blocked,
          activity("u", "status", "user", now, {
            data: { from: "blocked", to: "in_progress" },
          }),
        ],
      }),
      now,
    );
    expect(inbox.list("open", undefined, now)).toEqual([]);
    expect(inbox.unreadCount(now)).toBe(0);

    // Follow-up run queues and starts: still nothing in inbox.
    const q2 = activity("rq2", "run_queued", "system", now + 1, {
      runId: "r2",
    });
    const s2 = activity("rs2", "run_started", "system", now + 2, {
      runId: "r2",
    });
    inbox.sync(
      task({
        status: "in_progress",
        question: null,
        activities: [olderComment, asked, blocked, q2, s2],
      }),
      now + 2,
    );
    expect(inbox.list("open", undefined, now + 2)).toEqual([]);
    expect(inbox.unreadCount(now + 2)).toBe(0);

    // Agent posts a comment during active run r2 -> opens unread row.
    const m2 = activity("m2", "comment", "agent", now + 3, {
      agentId: "ada",
      body: "Confirm port 8080?",
    });
    inbox.sync(
      task({
        status: "in_progress",
        activities: [olderComment, asked, blocked, q2, s2, m2],
      }),
      now + 3,
    );
    expect(inbox.list("open", undefined, now + 3)[0]?.kind).toBe("comment");
    expect(inbox.unreadCount(now + 3)).toBe(1);

    // User steers a reply into active run r2 -> archived, and stays archived after r2 completes.
    const reply = activity("u2", "comment", "user", now + 4, {
      body: "Yes, 8080",
    });
    const done2 = activity("rc2", "run_completed", "system", now + 5, {
      runId: "r2",
    });
    inbox.sync(
      task({
        status: "in_progress",
        activities: [olderComment, asked, blocked, q2, s2, m2, reply],
      }),
      now + 4,
    );
    expect(inbox.list("open", undefined, now + 4)).toEqual([]);
    expect(inbox.unreadCount(now + 4)).toBe(0);
    inbox.sync(
      task({
        status: "in_progress",
        activities: [olderComment, asked, blocked, q2, s2, m2, reply, done2],
      }),
      now + 5,
    );
    expect(inbox.list("open", undefined, now + 5)).toEqual([]);
    expect(inbox.unreadCount(now + 5)).toBe(0);

    // A later run fails -> opens unread failed row; retrying queues r3 -> archives it.
    const fail = activity("f3", "run_failed", "system", now + 6, {
      runId: "r2",
      body: "crash",
    });
    inbox.sync(
      task({
        status: "in_progress",
        activities: [olderComment, asked, blocked, q2, s2, m2, reply, fail],
      }),
      now + 6,
    );
    expect(inbox.list("open", undefined, now + 6)[0]?.kind).toBe("failed");
    inbox.snooze(["t1"], now + 10_000, now + 6);
    const q3 = activity("rq3", "run_queued", "system", now + 7, {
      runId: "r3",
    });
    inbox.sync(
      task({
        status: "in_progress",
        activities: [olderComment, asked, blocked, q2, s2, m2, reply, fail, q3],
      }),
      now + 7,
    );
    expect(inbox.list("open", undefined, now + 7)).toEqual([]);
    expect(inbox.list("snoozed", undefined, now + 7)).toEqual([]);
    expect(inbox.wakeDue(now + 20_000)).toEqual([]);
    expect(inbox.unreadCount(now + 20_000)).toBe(0);
  });

  it("archives a backlog created row once its first run queues", () => {
    const inbox = open();
    const created = backlogCreated("c", now, { agentId: "ada" });
    inbox.sync(task({ status: "backlog", activities: [created] }), now);
    expect(inbox.list("open", undefined, now)).toHaveLength(1);
    expect(inbox.unreadCount(now)).toBe(1);
    inbox.sync(
      task({
        status: "todo",
        activities: [
          created,
          activity("u", "status", "user", now + 1, {
            data: { from: "backlog", to: "todo" },
          }),
          activity("q", "run_queued", "system", now + 2, { runId: "r1" }),
        ],
      }),
      now + 2,
    );
    expect(inbox.list("open", undefined, now + 2)).toEqual([]);
    expect(inbox.unreadCount(now + 2)).toBe(0);
  });

  it("updates a failed or blocked task's current status and keeps the event", () => {
    const inbox = open();
    inbox.sync(
      task({
        status: "in_progress",
        activities: [
          activity("f", "run_failed", "system", now, { body: "boom" }),
        ],
      }),
      now,
    );
    expect(inbox.get("t1")).toMatchObject({
      kind: "failed",
      status: "in_progress",
      detail: "boom",
    });
    inbox.sync(
      task({
        status: "blocked",
        activities: [
          activity("f", "run_failed", "system", now, { body: "boom" }),
          activity("b", "status", "user", now + 1, {
            data: { from: "in_progress", to: "blocked" },
          }),
        ],
      }),
      now + 1,
    );
    expect(inbox.get("t1")).toMatchObject({
      kind: "failed",
      detail: "boom",
      status: "blocked",
      unread: true,
      at: now,
    });
  });

  it("refreshes a snoozed row in place and does not wake it", () => {
    const inbox = open();
    const created = backlogCreated("c", now, { agentId: "ada" });
    inbox.sync(task({ status: "backlog", activities: [created] }), now);
    inbox.snooze(["t1"], now + 3_600_000, now);
    inbox.sync(
      task({
        status: "blocked",
        title: "Still hidden",
        activities: [
          created,
          activity("s", "status", "user", now + 1, {
            data: { from: "backlog", to: "blocked" },
          }),
        ],
      }),
      now + 1,
    );
    expect(inbox.list("open", undefined, now + 1)).toEqual([]);
    expect(inbox.get("t1")).toMatchObject({
      title: "Still hidden",
      status: "blocked",
      kind: "created",
      unread: true,
      held: 0,
      snoozeUntil: now + 3_600_000,
      surfacedAt: now,
    });
    expect(inbox.unreadCount(now + 1)).toBe(0);
  });

  it("keeps two tasks apart when both change at once", () => {
    const inbox = open();
    inbox.sync(
      task({
        id: "t1",
        number: 1,
        title: "One",
        status: "backlog",
        activities: [backlogCreated("c1", now)],
      }),
      now,
    );
    inbox.sync(
      task({
        id: "t2",
        number: 2,
        title: "Two",
        status: "backlog",
        activities: [backlogCreated("c2", now + 1)],
      }),
      now + 1,
    );
    inbox.sync(
      task({
        id: "t1",
        number: 1,
        title: "One renamed",
        status: "backlog",
        activities: [backlogCreated("c1", now)],
      }),
      now + 2,
    );
    inbox.sync(
      task({
        id: "t2",
        number: 2,
        title: "Two blocked",
        status: "blocked",
        activities: [backlogCreated("c2", now + 1)],
      }),
      now + 2,
    );
    expect(inbox.get("t1")).toMatchObject({
      taskId: "t1",
      title: "One renamed",
      status: "backlog",
    });
    expect(inbox.get("t2")).toMatchObject({
      taskId: "t2",
      title: "Two blocked",
      status: "blocked",
    });
    expect(inbox.list("open", undefined, now + 2).map((row) => row.id)).toEqual(
      ["t2", "t1"],
    );
  });

  it("leaves a draft row alone when a task's facts change", () => {
    const inbox = open();
    inbox.draft(
      {
        messageId: "m1",
        conversationId: "c1",
        title: "A draft",
        at: now,
      },
      now,
    );
    inbox.sync(
      task({
        status: "backlog",
        activities: [backlogCreated("c", now + 1)],
      }),
      now + 1,
    );
    inbox.sync(
      task({
        status: "blocked",
        title: "Renamed",
        activities: [backlogCreated("c", now + 1)],
      }),
      now + 2,
    );
    expect(inbox.get("draft:m1")).toMatchObject({
      kind: "draft",
      title: "A draft",
      status: null,
      taskId: null,
    });
    expect(inbox.get("t1")).toMatchObject({
      title: "Renamed",
      status: "blocked",
    });
  });

  it("archives a pre-existing stale comment row once sync sees only routine execution comments", () => {
    const inbox = open();
    // Simulate a row persisted before the fix when an executor progress comment opened the inbox.
    inbox.sync(
      task({
        status: "in_progress",
        activities: [
          activity("p1", "comment", "agent", now, {
            agentId: "ada",
            body: "Starting work...",
          }),
        ],
      }),
      now,
    );
    expect(inbox.list("open", undefined, now)).toHaveLength(1);
    expect(inbox.unreadCount(now)).toBe(1);

    // After upgrade/restart, sync reads the message metadata and archives the stale row.
    inbox.sync(
      task({
        status: "in_progress",
        activities: [
          activity("p1", "comment", "agent", now, {
            agentId: "ada",
            body: "Starting work...",
            commentKind: "executor_progress",
          }),
        ],
      }),
      now + 1,
    );
    expect(inbox.list("open", undefined, now + 1)).toEqual([]);
    expect(inbox.unreadCount(now + 1)).toBe(0);
    expect(inbox.get("t1")?.archived).toBe(true);
  });

  it("archives review/question/failure rows when a task is moved to later and does not resurrect them on leave", () => {
    const inbox = open();
    const reviewMove = activity("r1", "status", "agent", now, {
      agentId: "ada",
      data: { from: "in_progress", to: "in_review" },
    });
    inbox.sync(
      task({
        status: "in_review",
        activities: [reviewMove],
      }),
      now,
    );
    expect(inbox.list("open", undefined, now)).toHaveLength(1);
    expect(inbox.reviews()).toHaveLength(1);

    const toLater = activity("l1", "status", "user", now + 1, {
      data: { from: "in_review", to: "later" },
    });
    inbox.sync(
      task({
        status: "later",
        activities: [reviewMove, toLater],
      }),
      now + 1,
    );
    expect(inbox.list("open", undefined, now + 1)).toEqual([]);
    expect(inbox.reviews()).toEqual([]);
    expect(inbox.unreadCount(now + 1)).toBe(0);

    // Failures and questions while in later stay archived and quiet.
    const failInLater = activity("f1", "run_failed", "system", now + 2, {
      body: "Timed out",
    });
    inbox.sync(
      task({
        status: "later",
        question: { id: "q1", prompt: "Need choice?" },
        activities: [reviewMove, toLater, failInLater],
      }),
      now + 2,
    );
    expect(inbox.list("open", undefined, now + 2)).toEqual([]);

    // Moving back from later does not resurrect earlier pre-later alerts.
    const backToWork = activity("w1", "status", "user", now + 3, {
      data: { from: "later", to: "in_progress" },
    });
    inbox.sync(
      task({
        status: "in_progress",
        activities: [reviewMove, toLater, backToWork],
      }),
      now + 3,
    );
    expect(inbox.list("open", undefined, now + 3)).toEqual([]);
  });
});
