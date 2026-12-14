import type { InboxItemView } from "@eta/client-contracts";
import { expect, test } from "nsh/test";
import {
  compareInboxRows,
  rowTime,
  selectRows,
} from "../src/services/inbox/order";

function row(
  extra: Partial<InboxItemView> & Pick<InboxItemView, "id">,
): InboxItemView {
  return {
    taskId: extra.id,
    kind: "comment",
    unread: true,
    archived: false,
    snoozeUntil: null,
    held: 0,
    woke: null,
    title: extra.id,
    number: 1,
    detail: "",
    status: "in_progress",
    actorAgentId: "ada",
    conversationId: null,
    messageId: null,
    at: 1,
    ...extra,
  };
}

const now = 1_700_000_000_000;

test("a row sorts by surfacedAt, and an old host falls back to at", () => {
  const woken = row({ id: "woken", at: 10, surfacedAt: 50 });
  const fresh = row({ id: "fresh", at: 40, surfacedAt: 40 });
  const legacy = row({ id: "legacy", at: 30 });
  expect(rowTime(legacy)).toBe(30);
  expect(
    [fresh, woken, legacy].sort(compareInboxRows).map((item) => item.id),
  ).toEqual(["woken", "fresh", "legacy"]);
});

test("the three views keep archived and still-snoozed rows apart", () => {
  const items = [
    row({ id: "open", at: 3 }),
    row({ id: "filed", at: 2, archived: true }),
    row({ id: "later", at: 1, snoozeUntil: now + 1 }),
    row({ id: "due", at: 4, snoozeUntil: now, woke: "due" }),
  ];
  const ids = (view: "open" | "archived" | "snoozed") =>
    selectRows({ items, view, now }).map((item) => item.id);
  expect(ids("open")).toEqual(["due", "open"]);
  expect(ids("archived")).toEqual(["filed"]);
  expect(ids("snoozed")).toEqual(["later"]);
});
