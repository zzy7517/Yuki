import type { InboxItemView } from "@yuki/client-contracts";
import { signal } from "nsh";
import { isOpenInboxRow } from "./inbox/order";

/** Task ids in the order the inbox was showing when one of them was opened. */
export const inboxTrail = signal<string[] | null>(null);

/**
 * The row to land on after its chat opens: a draft's card, or the reply a question was asked in.
 * Cleared once the timeline scrolls to it.
 */
export const rowFocus = signal<{
  conversationId: string;
  messageId: string;
} | null>(null);

/** A report belongs to a task but opens its own message. It is never a second task row. */
export function inboxTaskId(item: InboxItemView): string | null {
  return item.report === true ? null : item.taskId;
}

/** The sidebar, Inbox page and notifications follow the same source. */
export function openInboxRow(
  item: InboxItemView,
  rows: readonly InboxItemView[],
  onTask?: (id: string) => void,
  onConversation?: (id: string) => void,
): boolean {
  const { kind, conversationId, messageId } = item;
  if (
    kind === "draft" &&
    item.draftTaskId !== undefined &&
    item.draftTaskId !== ""
  ) {
    if (!onTask) {
      return false;
    }
    if (
      conversationId !== null &&
      conversationId !== "" &&
      messageId !== null &&
      messageId !== ""
    ) {
      rowFocus.set({ conversationId, messageId });
    }
    const ids = rows.map(inboxTaskId).filter((id): id is string => id !== null);
    openFromInbox(
      ids.includes(item.draftTaskId) ? ids : [item.draftTaskId, ...ids],
      item.draftTaskId,
      onTask,
    );
    return true;
  }
  if (
    conversationId !== null &&
    conversationId !== "" &&
    (kind === "draft" || kind === "schedule" || item.report === true)
  ) {
    if (!onConversation) {
      return false;
    }
    if (messageId !== null && messageId !== "") {
      rowFocus.set({ conversationId, messageId });
    }
    onConversation(conversationId);
    return true;
  }
  const taskId = inboxTaskId(item);
  if (taskId === null || taskId === "" || !onTask) {
    return false;
  }
  const ids = rows.map(inboxTaskId).filter((id): id is string => id !== null);
  openFromInbox(ids, taskId, onTask);
  return true;
}

const HOUR = 60 * 60 * 1000;

/** Client quiet-hours rule: a day-long snooze landing between 22:00 and 06:00
 * comes back at 09:00. An hour-long one is left as it falls. */
export function snoozeUntil(
  choice: "1h" | "3h" | "1d" | "3d" | "1w",
  now = Date.now(),
): number {
  const hours = { "1h": 1, "3h": 3, "1d": 24, "3d": 72, "1w": 24 * 7 }[choice];
  const until = now + hours * HOUR;
  if (choice === "1h" || choice === "3h") {
    return until;
  }
  const date = new Date(until);
  const hour = date.getHours();
  if (hour >= 22 || hour < 6) {
    if (hour >= 22) {
      date.setDate(date.getDate() + 1);
    }
    date.setHours(9, 0, 0, 0);
    return date.getTime();
  }
  return until;
}

/** `2026-12-10 09:00`, in local time. Undefined when it is not that shape, or not in the future. */
export function parseSnoozeTime(
  text: string,
  now = Date.now(),
): number | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/u.exec(
    text.trim(),
  );
  if (match === null) {
    return undefined;
  }
  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const local = new Date(year, month, day, hour, minute);
  // Date normalizes overflows and nonexistent local times during DST changes.
  if (
    local.getFullYear() !== year ||
    local.getMonth() !== month ||
    local.getDate() !== day ||
    local.getHours() !== hour ||
    local.getMinutes() !== minute ||
    local.getTime() <= now
  ) {
    return undefined;
  }
  return local.getTime();
}

/** Unread rows that are in the list: archived and still-snoozed ones stay out of the count. */
export function inboxOpenUnread(
  items: readonly InboxItemView[],
  now = Date.now(),
): number {
  return items.filter((item) => item.unread && isOpenInboxRow(item, now))
    .length;
}

/** Remember the list, then open the task. Opening a task from anywhere else clears it. */
export function openFromInbox(
  ids: readonly string[],
  id: string,
  open: (id: string) => void,
): void {
  inboxTrail.set([...ids]);
  open(id);
}
