import type { InboxItemView } from "@eta/client-contracts";

/** Which list a row belongs to. */
export type InboxListView = "open" | "archived" | "snoozed";

/** When the row should sort: the host's `surfacedAt`, or `at` on a host that does not send it. */
export function rowTime(item: InboxItemView): number {
  return typeof item.surfacedAt === "number" ? item.surfacedAt : item.at;
}

/** Newest first. Equal times fall back to `at`, then id, so the order is stable. */
export function compareInboxRows(a: InboxItemView, b: InboxItemView): number {
  const bySurface = rowTime(b) - rowTime(a);
  if (bySurface !== 0) return bySurface;
  const byAt = b.at - a.at;
  if (byAt !== 0) return byAt;
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

function sortInboxRows(items: readonly InboxItemView[]): InboxItemView[] {
  return [...items].sort(compareInboxRows);
}

function isSnoozed(item: InboxItemView, now: number): boolean {
  return item.snoozeUntil !== null && item.snoozeUntil > now;
}

export function inInboxView(
  item: InboxItemView,
  view: InboxListView,
  now: number,
): boolean {
  if (view === "archived") return item.archived;
  if (view === "snoozed") return !item.archived && isSnoozed(item, now);
  return !item.archived && !isSnoozed(item, now);
}

interface SelectRowsInput {
  items: readonly InboxItemView[];
  view: InboxListView;
  now: number;
}

/** The rows of one view, newest first. */
export function selectRows(input: SelectRowsInput): InboxItemView[] {
  return sortInboxRows(
    input.items.filter((item) => inInboxView(item, input.view, input.now)),
  );
}
