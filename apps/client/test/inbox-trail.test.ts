import type { InboxItemView } from "@yuki/client-contracts";
import { expect, test } from "nsh/test";
import {
  inboxOpenUnread,
  inboxTrail,
  openInboxRow,
  parseSnoozeTime,
  rowFocus,
  snoozeUntil,
} from "../src/services/inbox-trail";

const night = new Date(2026, 11, 9, 23, 0, 0, 0).getTime();

test("custom snooze rejects impossible local dates instead of rolling over", () => {
  for (const value of [
    "2027-02-29 12:00",
    "2028-02-30 12:00",
    "2028-04-31 12:00",
    "2028-00-01 12:00",
    "2028-13-01 12:00",
    "2028-03-00 12:00",
    "2028-01-01 24:00",
    "2028-01-01 12:60",
    "2026-12-09 23:00",
    "2026-12-09 22:59",
    "",
    "tomorrow",
  ]) {
    expect(parseSnoozeTime(value, night)).toBeUndefined();
  }
  const leap = new Date(2028, 1, 29, 12, 0).getTime();
  expect(parseSnoozeTime(" 2028-02-29 12:00 ", night)).toBe(leap);
  expect(parseSnoozeTime("2028-02-29T12:00", night)).toBe(leap);
});

test("a day-long snooze that lands overnight comes back at 09:00", () => {
  const landed = new Date(snoozeUntil("1d", night));
  expect(landed.getHours()).toBe(9);
  expect(landed.getMinutes()).toBe(0);
  expect(landed.getDate()).toBe(11);
  expect(snoozeUntil("1h", night) - night).toBe(60 * 60 * 1000);
});

function row(extra: Partial<InboxItemView>): InboxItemView {
  return {
    id: "t",
    taskId: "t",
    kind: "comment",
    unread: true,
    archived: false,
    snoozeUntil: null,
    held: 0,
    woke: null,
    title: "Ship",
    number: 1,
    detail: "",
    status: "in_progress",
    actorAgentId: null,
    conversationId: null,
    messageId: null,
    at: 1,
    ...extra,
  };
}

test("the inbox count skips archived rows and rows still snoozed", () => {
  const now = 1000;
  expect(
    inboxOpenUnread(
      [
        row({ id: "open" }),
        row({ id: "read", unread: false }),
        row({ id: "filed", archived: true }),
        row({ id: "later", snoozeUntil: now + 1 }),
        row({ id: "due", snoozeUntil: now }),
      ],
      now,
    ),
  ).toBe(2);
});

test("openInboxRow routes a task-execution draft to its owning task instead of opening the execution chat directly", () => {
  inboxTrail.set(null);
  rowFocus.set(null);
  const openedTasks: string[] = [];
  const openedChats: string[] = [];
  const taskDraft = row({
    id: "draft:msg-1",
    taskId: null,
    kind: "draft",
    number: null,
    status: null,
    conversationId: "exec-chat-1",
    messageId: "msg-1",
    draftTaskId: "task-owner",
  });
  const otherTask = row({ id: "task-other", taskId: "task-other" });

  expect(
    openInboxRow(
      taskDraft,
      [taskDraft, otherTask],
      (id) => {
        openedTasks.push(id);
      },
      (id) => {
        openedChats.push(id);
      },
    ),
  ).toBe(true);
  expect(openedTasks).toEqual(["task-owner"]);
  expect(openedChats).toEqual([]);
  expect(rowFocus()).toEqual({
    conversationId: "exec-chat-1",
    messageId: "msg-1",
  });
  expect(inboxTrail()).toEqual(["task-owner", "task-other"]);

  // Without an onTask handler, a task-execution draft must never fall back to onConversation.
  expect(
    openInboxRow(taskDraft, [taskDraft], undefined, (id) => {
      openedChats.push(id);
    }),
  ).toBe(false);
  expect(openedChats).toEqual([]);
});

test("openInboxRow routes non-task draft, schedule, and report rows to their conversation with rowFocus", () => {
  rowFocus.set(null);
  const openedTasks: string[] = [];
  const openedChats: string[] = [];
  const draft = row({
    id: "draft:msg-2",
    taskId: null,
    kind: "draft",
    number: null,
    status: null,
    conversationId: "archived-chat",
    messageId: "msg-2",
  });

  expect(
    openInboxRow(
      draft,
      [draft],
      (id) => {
        openedTasks.push(id);
      },
      (id) => {
        openedChats.push(id);
      },
    ),
  ).toBe(true);
  expect(openedTasks).toEqual([]);
  expect(openedChats).toEqual(["archived-chat"]);
  expect(rowFocus()).toEqual({
    conversationId: "archived-chat",
    messageId: "msg-2",
  });
});
