import type { InboxItemView } from "@yuki/client-contracts";
import { expect, test } from "nsh/test";
import { inboxOpenUnread, snoozeUntil } from "../src/services/inbox-trail";

const night = new Date(2026, 11, 9, 23, 0, 0, 0).getTime();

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
  const now = 1_000;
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
