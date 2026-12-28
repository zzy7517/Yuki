import type { InboxItemView } from "@yuki/client-contracts";
import type { useHost } from "./host";
import { signal } from "nsh";
import { isOpenInboxRow } from "./inbox/order";

/**
 * The row to land on after its chat opens: a draft's card, or the reply a question was asked in.
 * Cleared once the timeline scrolls to it.
 */
export const rowFocus = signal<{
  conversationId: string;
  messageId: string;
} | null>(null);

/** Open the source of a system notification, including older notifications. */
export function openInboxRow(
  item: InboxItemView,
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
    onTask(item.draftTaskId);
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
  if (item.taskId === null || item.taskId === "" || !onTask) {
    return false;
  }
  onTask(item.taskId);
  return true;
}

/** Unread rows that are in the list: archived and still-snoozed ones stay out of the count. */
export function inboxOpenUnread(
  items: readonly InboxItemView[],
  now = Date.now(),
): number {
  return items.filter(
    (item) => item.unread && item.report !== true && isOpenInboxRow(item, now),
  ).length;
}

/** Reading a task clears its unread indicator. Questions and reviews keep their own lifecycle. */
export function markTaskRead(
  host: ReturnType<typeof useHost>,
  taskId: string,
): void {
  if (host.status() !== "open" || !host.can("inbox.markRead")) {
    return;
  }
  const now = Date.now();
  const ids = host
    .list<InboxItemView>("inbox", "items")
    .filter(
      (item) =>
        item.taskId === taskId &&
        item.unread &&
        item.report !== true &&
        isOpenInboxRow(item, now),
    )
    .map((item) => item.id);
  if (ids.length > 0) {
    void host.action(async () => {
      await host.call("inbox", "markRead", { ids, unread: false });
    });
  }
}
