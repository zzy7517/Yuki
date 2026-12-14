/**
 * The inbox rules (`tasks/inbox.ts`): which events open a row, how several fold into one, when a
 * snooze comes back early, and when accepting a task archives it.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { Store } from "../src/store";
import {
  eventFromTask,
  snoozeDeadline,
  TaskInbox,
  type InboxActivity,
  type InboxTaskFacts,
} from "../src/tasks/inbox";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function open(): TaskInbox {
  const dir = mkdtempSync(join(tmpdir(), "yuki-inbox-"));
  dirs.push(dir);
  const db = openDatabase(join(dir, "yuki.sqlite"));
  applyMigrations(
    db,
    loadMigrations(
      fileURLToPath(new URL("../src/migrations/", import.meta.url)),
    ),
  );
  return new TaskInbox(new Store(db), () => 1_700_000_000_000);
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
    actor,
    agentId: extra.agentId ?? null,
    body: extra.body ?? null,
    data: extra.data ?? {},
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
    question: null,
    ...partial,
  };
}

describe("what opens an inbox row", () => {
  it("takes the seven kinds and skips the person's own actions", () => {
    expect(
      eventFromTask(
        task({
          activities: [activity("a", "created", "agent", 1)],
        }),
      ).type,
    ).toBe("note");
    const kinds = [
      eventFromTask(
        task({ activities: [activity("c", "created", "agent", 1)] }),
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
        task({ activities: [activity("n", "created", "agent", 7)] }),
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

  it("moves a day-long snooze that lands overnight to 09:00, and leaves an hour alone", () => {
    const night = new Date(2026, 11, 9, 23, 0, 0, 0).getTime();
    const landed = new Date(snoozeDeadline(night, "1d"));
    expect(landed.getHours()).toBe(9);
    expect(landed.getDate()).toBe(11);
    expect(snoozeDeadline(night, "1h") - night).toBe(60 * 60 * 1000);
  });
});

describe("the inbox table", () => {
  const now = 1_700_000_000_000;

  it("wakes a snoozed row early for a failure or a question, and holds other news", () => {
    const inbox = open();
    inbox.sync(
      task({ activities: [activity("c", "created", "agent", now - 10)] }),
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
          activity("c", "created", "agent", now - 10),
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
          activity("c", "created", "agent", now - 10),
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
        activities: [
          activity("c", "created", "agent", now, { agentId: "ada" }),
        ],
      }),
      now,
    );
    expect(inbox.list("open", undefined, now)[0]?.actorAgentId).toBe("ada");
    // The latest event is the system's own: the row is nobody's now.
    inbox.sync(
      task({
        status: "blocked",
        activities: [
          activity("c", "created", "agent", now, { agentId: "ada" }),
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
          activity("c", "created", "agent", now, { agentId: "ada" }),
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
        activities: [activity("c2", "created", "agent", now)],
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

  it("is still there after the inbox is opened again", () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-inbox-"));
    dirs.push(dir);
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
    const second = new TaskInbox(new Store(again), () => now);
    expect(second.get("t1")?.unread).toBe(false);
    expect(second.list("open", undefined, now)).toHaveLength(1);
    again.close();
  });
});
