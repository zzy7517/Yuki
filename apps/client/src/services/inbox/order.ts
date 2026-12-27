import type { InboxItemView } from "@yuki/client-contracts";

/** When the row should sort: the host's `surfacedAt`, or `at` on a host that does not send it. */
export function rowTime(item: InboxItemView): number {
  return typeof item.surfacedAt === "number" ? item.surfacedAt : item.at;
}

/** Newest first. Equal times fall back to `at`, then id, so the order is stable. */
export function compareInboxRows(a: InboxItemView, b: InboxItemView): number {
  const bySurface = rowTime(b) - rowTime(a);
  if (bySurface !== 0) {
    return bySurface;
  }
  const byAt = b.at - a.at;
  if (byAt !== 0) {
    return byAt;
  }
  if (a.id < b.id) {
    return -1;
  }
  if (a.id > b.id) {
    return 1;
  }
  return 0;
}

function sortInboxRows(items: readonly InboxItemView[]): InboxItemView[] {
  return [...items].sort(compareInboxRows);
}

function isSnoozed(item: InboxItemView, now: number): boolean {
  return item.snoozeUntil !== null && item.snoozeUntil > now;
}

/**
 * A row of the inbox's open list, the one list the client draws. An archived row is in no list:
 * it comes back only through the undo of the archive. A snoozed row is out until it is due, and
 * is back on its own.
 */
export function isOpenInboxRow(item: InboxItemView, now: number): boolean {
  return !item.archived && !isSnoozed(item, now);
}

/** The rows of the open list, newest first. */
export function selectOpenRows(
  items: readonly InboxItemView[],
  now: number,
): InboxItemView[] {
  return sortInboxRows(items.filter((item) => isOpenInboxRow(item, now)));
}
