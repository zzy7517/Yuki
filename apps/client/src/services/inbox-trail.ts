import type { InboxItemView } from "@eta/client-contracts";
import { signal } from "nsh";
import { isOpenInboxRow } from "./inbox/order";

/** Task ids in the order the inbox was showing when one of them was opened. */
export const inboxTrail = signal<string[] | null>(null);

/**
 * The row to land on after its chat opens: a draft's card, or the reply a question was asked in.
 * Cleared once the timeline scrolls to it.
 */
export const rowFocus = signal<string | null>(null);

const HOUR = 60 * 60 * 1000;

/** The same quiet-hours rule as the host: a day-long snooze landing between 22:00 and 06:00
 * comes back at 09:00. An hour-long one is left as it falls. */
export function snoozeUntil(
  choice: "1h" | "3h" | "1d" | "3d" | "1w",
  now = Date.now(),
): number {
  const hours = { "1h": 1, "3h": 3, "1d": 24, "3d": 72, "1w": 24 * 7 }[choice];
  const until = now + hours * HOUR;
  if (choice === "1h" || choice === "3h") return until;
  const date = new Date(until);
  const hour = date.getHours();
  if (hour >= 22 || hour < 6) {
    if (hour >= 22) date.setDate(date.getDate() + 1);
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
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/.exec(
    text.trim(),
  );
  if (match === null) return undefined;
  const at = new Date(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
  ).getTime();
  if (Number.isNaN(at) || at <= now) return undefined;
  return at;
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
) {
  inboxTrail.set([...ids]);
  open(id);
}

/** What follows a task whose inbox row has just left. */
type InboxNext =
  | { type: "none" }
  | { type: "last" }
  | { type: "next"; taskId: string };

/**
 * Where to go once `current` has left the inbox (archived, snoozed, accepted): to the next task
 * that is still in the inbox, below it in the list that was showing when it was opened, else the
 * nearest one above. The list is the trail as it was, and only rows still in the inbox are
 * candidates, so a row handled earlier is not gone back to. `none` when `current` was not opened
 * from the inbox; `last` when nothing is left.
 */
export function nextInboxTask(
  trail: readonly string[],
  items: readonly InboxItemView[],
  current: string,
  now = Date.now(),
): InboxNext {
  const at = trail.indexOf(current);
  if (at < 0) return { type: "none" };
  const stillIn = new Set(
    items
      .filter((item) => isOpenInboxRow(item, now) && item.taskId !== null)
      .map((item) => item.taskId as string),
  );
  for (let index = at + 1; index < trail.length; index++) {
    const taskId = trail[index];
    if (taskId !== undefined && stillIn.has(taskId))
      return { type: "next", taskId };
  }
  for (let index = at - 1; index >= 0; index--) {
    const taskId = trail[index];
    if (taskId !== undefined && stillIn.has(taskId))
      return { type: "next", taskId };
  }
  return { type: "last" };
}
