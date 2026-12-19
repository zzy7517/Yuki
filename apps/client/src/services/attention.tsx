import type { ConversationSummary, InboxItemView } from "@eta/client-contracts";
import { cleanup, effect, lifecycle, Notifications, platform } from "nsh";
import { currentWindow } from "nsh/desktop";
import { PRODUCT } from "../product";
import { uiText } from "../i18n";
import { playChime } from "./chime";
import { useHost } from "./host";
import { rowFocus, inboxOpenUnread, inboxTrail } from "./inbox-trail";
import { NotificationPreferences } from "./notification-preferences";
import { chatUnreadTotal, formatUnread } from "./unread";

/**
 * What nsh offers the app, checked against its types before this was written:
 *
 * - `Notifications.permission` / `requestPermission` / `show` / `close` / `on("press")` /
 *   `setBadge`. Banners exist on the signed desktop bundles, iOS, Android and the web (a page
 *   has to be granted, and Android's browser only shows them from a service worker, which the
 *   bridge already skips). `setBadge` draws on the macOS Dock, the Windows taskbar, an
 *   installed web app, and the iOS home screen once notifications are allowed. Android has no
 *   count. Elsewhere the call does nothing. Each rejects with `ERR_ACCESS_DENIED` without the
 *   `notifications` capability, and with `ERR_FEATURE_UNAVAILABLE_ON_PLATFORM` where the build
 *   shows none (the terminal, an unsigned macOS bundle).
 * - The window title is `WindowRef.set({ title })` from `currentWindow()` on the desktops.
 *   On the web that call throws (there is no window; a `<Window>` is the page itself), so the
 *   document title is set directly. Off the desktops there is no window title, so those are skipped.
 * - A chime is `Sound.load` of a short clip, then `play`. `Sound.available` is false where
 *   nothing plays audio.
 *
 * Anything a platform refuses is ignored. A missing capability or an unsupported call must not
 * surface as an error.
 */

const desktop =
  platform.os === "macos" ||
  platform.os === "windows" ||
  platform.os === "linux";

function quietly(work: () => unknown): void {
  try {
    void Promise.resolve(work()).catch(() => {});
  } catch {
    // This platform has no such call.
  }
}

/** The document or window title: the unread count while the app is not in front. */
export function attentionTitle(active: boolean, total: number): string {
  const badge = formatUnread(total);
  return !active && badge ? `(${badge}) ${PRODUCT}` : PRODUCT;
}

function raise(id: string, title: string, body: string): void {
  const text = body.trim() || uiText("newReply");
  quietly(() =>
    Notifications.show({
      id,
      title,
      body: text,
      silent: true,
    }),
  );
}

/**
 * Banners, the chime, the icon badge and the window title for replies that finish while the
 * person is not looking. Mounted once for the workspace. The first snapshot is history, not
 * news. A muted chat still counts, and does not banner or chime.
 */
const inboxAlert = new Set(["question", "failed", "review"]);

export function Attention(props: {
  onTitle?: (title: string) => void;
  onOpenConversation: (id: string) => void;
  onOpenTask: (id: string) => void;
}): null {
  const host = useHost();
  const notes = NotificationPreferences();
  try {
    cleanup(
      Notifications.on("press", ({ id }) => {
        if (id.startsWith("chat:")) {
          props.onOpenConversation(id.slice("chat:".length));
          return;
        }
        if (!id.startsWith("inbox:")) {
          return;
        }
        const item = host
          .list<InboxItemView>("inbox", "items")
          .find((row) => row.id === id.slice("inbox:".length));
        if (!item) {
          return;
        }
        if (item.kind === "draft" && item.conversationId) {
          if (item.messageId) {
            rowFocus.set({
              conversationId: item.conversationId,
              messageId: item.messageId,
            });
          }
          props.onOpenConversation(item.conversationId);
          return;
        }
        if (item.taskId) {
          inboxTrail.set([item.taskId]);
          props.onOpenTask(item.taskId);
        }
      }),
    );
  } catch {
    // No banners on this build.
  }
  let origin = "";
  const seen = new Map<string, number>();
  const seenInbox = new Map<string, string>();
  let baselined = false;
  effect(() => {
    const active = lifecycle() === "active";
    const rows = host.conversations();
    const items = host.list<InboxItemView>("inbox", "items");
    const total = chatUnreadTotal(rows) + inboxOpenUnread(items);
    const title = attentionTitle(active, total);
    props.onTitle?.(title);
    if (platform.os === "web") {
      // DOM typings are not available to the shared native entry point.
      const { document } = globalThis as { document?: { title: string } };
      if (document) {
        document.title = title;
      }
    } else if (desktop) {
      quietly(() => currentWindow().set({ title }));
    }
    const badgeOn = notes.badge();
    quietly(() => Notifications.setBadge(badgeOn ? total : 0));
    if (host.state().status !== "open" || !host.state().targets.conversations) {
      return;
    }
    const nextOrigin = host.address()?.origin ?? "";
    if (nextOrigin !== origin) {
      origin = nextOrigin;
      seen.clear();
      seenInbox.clear();
      baselined = false;
    }
    if (!baselined) {
      for (const row of rows) {
        seen.set(row.id, row.unread);
      }
      for (const item of items) {
        seenInbox.set(item.id, stamp(item));
      }
      baselined = true;
      return;
    }
    const system = notes.system();
    const sound = notes.sound();
    let chime = false;
    for (const row of rows) {
      announce(row, active, system, sound);
    }
    for (const item of items) {
      announceInbox(item, active, system, sound);
    }
    if (chime) {
      playChime();
    }

    function announce(
      row: ConversationSummary,
      inFront: boolean,
      banners: boolean,
      chimes: boolean,
    ): void {
      const before = seen.get(row.id) ?? 0;
      seen.set(row.id, row.unread);
      if (row.archived || inFront || row.unread <= before) {
        return;
      }
      if (notes.muted(row.id)) {
        return;
      }
      if (banners) {
        raise(`chat:${row.id}`, row.name, row.preview);
      }
      if (chimes) {
        chime = true;
      }
    }

    function announceInbox(
      item: InboxItemView,
      inFront: boolean,
      banners: boolean,
      chimes: boolean,
    ): void {
      const before = seenInbox.get(item.id);
      const next = stamp(item);
      seenInbox.set(item.id, next);
      const waiting =
        item.unread &&
        !item.archived &&
        (item.snoozeUntil === null || item.snoozeUntil <= Date.now());
      if (!waiting || inFront || before === next) {
        return;
      }
      if (!inboxAlert.has(item.kind)) {
        return;
      }
      const title =
        item.number == null ? item.title : `#${item.number} ${item.title}`;
      if (banners) {
        raise(`inbox:${item.id}`, title, item.detail);
      }
      if (chimes) {
        chime = true;
      }
    }
  });
  return null;
}

function stamp(item: InboxItemView): string {
  return `${item.unread ? 1 : 0}:${item.archived ? 1 : 0}:${item.kind}:${item.at}:${item.snoozeUntil ?? ""}`;
}
