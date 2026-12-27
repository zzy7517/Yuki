/** How far a count on a badge is written out; past this it is `99+`. */
export const unreadCap = 99;

/**
 * A chat is read only while the person is looking at its newest messages: the app is in front
 * and focused, this chat is the one open, and the timeline is at its end, so the reply is on
 * screen. A reply still being written is not unread (the host leaves it out of `unread`).
 */
export function shouldMarkRead(input: {
  /** `lifecycle() === "active"`: in front, and the window has the focus. */
  active: boolean;
  /** The timeline is at its end, within the distance it follows a growing reply. */
  atEnd: boolean;
  /** The host is connected, so a read it accepts will stick. */
  connected: boolean;
  /** The last row's seq, or 0 when the timeline has not arrived. */
  seq: number;
  /** What the host still counts as unread. */
  unread: number;
  /** The seq already sent as read for this open chat. */
  markedSeq: number;
}): boolean {
  return (
    input.active &&
    input.atEnd &&
    input.connected &&
    input.seq > 0 &&
    input.seq > input.markedSeq &&
    input.unread > 0
  );
}

/** The badge's text: nothing at zero, `99+` past the cap. */
export function formatUnread(count: number): string | undefined {
  if (count <= 0) {
    return undefined;
  }
  return count > unreadCap ? `${unreadCap}+` : String(count);
}

/** Unread rows across chats, archived ones left out. */
export function chatUnreadTotal(
  rows: readonly { archived: boolean; unread: number }[],
): number {
  let total = 0;
  for (const row of rows) {
    if (!row.archived) {
      total += row.unread;
    }
  }
  return total;
}
