import type { App } from "nsh/test";
import type { InboxItemView } from "@yuki/client-contracts";
import type { createHost } from "../../src/services/host";

/**
 * Answers the inbox's actions on the rows the state holds, as the host does on its own: an
 * archive, a snooze, a mark read and each one's undo change the rows in place, and answer with
 * the ids they changed, which is what the client's undo plays back (`pages/chat/pending.tsx`).
 */
export function answerInbox(host: ReturnType<typeof createHost>) {
  const rows = () => host.list<InboxItemView>("inbox", "items");
  const put = (items: InboxItemView[]) => {
    host.state.update((state) => ({
      ...state,
      targets: {
        ...state.targets,
        inbox: { sections: { items }, revisions: {}, version: 0 },
      },
    }));
  };
  /** Changes the rows `ids` names and answers those it found. */
  const change = (ids: string[], patch: Partial<InboxItemView>) => {
    const found = rows().filter((item) => ids.includes(item.id));
    put(
      rows().map((item) =>
        ids.includes(item.id) ? { ...item, ...patch } : item,
      ),
    );
    return found.map((item) => item.id);
  };
  host.call = (async (target: string, action: string, args?: unknown) => {
    if (target !== "inbox") {
      return undefined;
    }
    const {
      ids = [],
      unread,
      until,
    } = (args ?? {}) as {
      ids?: string[];
      unread?: boolean;
      until?: number;
    };
    switch (action) {
      case "archive":
        return { ids: change(ids, { archived: true }) };
      case "unarchive":
        return { ids: change(ids, { archived: false }) };
      case "snooze":
        return {
          ids: change(ids, { snoozeUntil: until ?? Date.now() + 3_600_000 }),
        };
      case "wake":
        return { ids: change(ids, { snoozeUntil: null }) };
      case "markRead":
        return { ids: change(ids, { unread: Boolean(unread) }) };
      case "markAllRead": {
        // Every row the open list holds and that is unread, as on the host.
        const now = Date.now();
        const open = rows()
          .filter(
            (item) =>
              item.unread &&
              !item.archived &&
              (item.snoozeUntil === null || item.snoozeUntil <= now),
          )
          .map((item) => item.id);
        return { ids: change(open, { unread: false }) };
      }
    }
    return undefined;
  }) as typeof host.call;
}

/** A rectangle as `app.layout` gives it. */
export type Rect = NonNullable<ReturnType<App["layout"]>>;

/** Every button on the window, where each is drawn. */
export function buttons(app: App): Rect[] {
  const out: Rect[] = [];
  for (let at = 0; ; at++) {
    const rect = app.layout(`role:button >> nth=${at}`);
    if (!rect) {
      return out;
    }
    out.push(rect);
  }
}

/** Whether two things share a line: one's top is above the other's bottom, and the other way. */
export function onLine(a: Rect, b: Rect): boolean {
  return a.y < b.y + b.height && b.y < a.y + a.height;
}
