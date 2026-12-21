import type { InboxItemView } from "@yuki/client-contracts";
import { expect, test } from "nsh/test";
import {
  compareInboxRows,
  isOpenInboxRow,
  rowTime,
  selectOpenRows,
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

test("the open list leaves out archived and still-snoozed rows, and brings due rows back", () => {
  const open = row({ id: "open", at: 3 });
  const filed = row({ id: "filed", at: 2, archived: true });
  const later = row({ id: "later", at: 1, snoozeUntil: now + 1 });
  const due = row({ id: "due", at: 4, snoozeUntil: now, woke: "due" });
  expect(isOpenInboxRow(open, now)).toBe(true);
  expect(isOpenInboxRow(filed, now)).toBe(false);
  expect(isOpenInboxRow(later, now)).toBe(false);
  expect(isOpenInboxRow(due, now)).toBe(true);
  expect(
    selectOpenRows([open, filed, later, due], now).map((item) => item.id),
  ).toEqual(["due", "open"]);
});
