import type { InboxItemView } from "@eta/client-contracts";
import type { Point } from "nsh";
import type { Navigation } from "./routes";
import { signal, View } from "nsh";
import { colors, sizes } from "../components";
import { showToast, undoMs } from "../components/toast";
import { space } from "../components/tokens";
import { uiText } from "../i18n";
import { useFeatures } from "../services/features";
import { useHost } from "../services/host";
import { inboxOpenUnread } from "../services/inbox-trail";
import { chatUnreadTotal } from "../services/unread";
import { sectionsOf } from "./routes";
import { InboxReadMenu, NavItem } from "./sidebar";
import {
  chromeBackdrop,
  chromeSurface,
  WindowChrome,
} from "../ui/desktop-frame";
import { Skin } from "../components/window-style";

export function TabletRail(props: Navigation) {
  const c = colors();
  const host = useHost();
  const features = useFeatures();
  const chrome = WindowChrome();
  const skin = Skin();
  const check = (): number =>
    host.tasks().filter((task) => task.status === "in_review").length;
  const chats = (): number => chatUnreadTotal(host.conversations());
  const inbox = (): number =>
    inboxOpenUnread(host.list<InboxItemView>("inbox", "items"));
  const inboxMenu = signal<Point | undefined>(undefined);
  return (
    <View
      web={{ element: "nav" }}
      {...chromeBackdrop(skin())}
      style={{
        width: sizes.rail,
        height: "100%",
        flexShrink: 0,
        padding: space[4],
        gap: space[4],
        borderRightWidth: 1,
        borderColor: c().border,
        backgroundColor: chromeSurface(skin(), c()),
      }}
    >
      <If when={chrome().topInset > 0}>
        <View
          testID="rail-traffic-lights"
          desktop={{ windowDrag: true }}
          style={{ height: chrome().topInset, flexShrink: 0 }}
        />
      </If>
      <Each of={sectionsOf(features)}>
        {(item) => (
          <NavItem
            item={item()}
            layout="tablet"
            selected={props.page === item()[0]}
            count={
              item()[0] === "tasks"
                ? check()
                : item()[0] === "chat"
                  ? chats()
                  : item()[0] === "pending"
                    ? inbox()
                    : 0
            }
            onPress={() => props.onNavigate(item()[0])}
            onContextMenu={
              item()[0] === "pending"
                ? (event): void => inboxMenu.set(event.position)
                : undefined
            }
          />
        )}
      </Each>
      <View style={{ flex: 1 }} />
      <View
        style={{
          borderTopWidth: 1,
          borderColor: c().border,
          paddingBottom: space[8],
          paddingTop: space[4],
        }}
      >
        <NavItem
          item={["settings", "settings", "settings"]}
          layout="tablet"
          selected={props.page === "settings"}
          onPress={() => props.onNavigate("settings")}
        />
      </View>
      <If when={inboxMenu()}>
        {(at) => (
          <InboxReadMenu
            at={at()}
            onClose={() => inboxMenu.set(undefined)}
            onRead={() => {
              void host
                .action(() =>
                  host.call<{ ids: string[] }>("inbox", "markAllRead", {}),
                )
                .then((result) => {
                  const ids = result?.ids ?? [];
                  if (ids.length === 0) {
                    return;
                  }
                  showToast({
                    title: uiText("inboxReadToast"),
                    duration: undoMs,
                    action: {
                      label: uiText("undo"),
                      onPress: () => {
                        void host
                          .call("inbox", "markRead", {
                            ids,
                            unread: true,
                          })
                          .catch(() => {});
                      },
                    },
                  });
                });
            }}
          />
        )}
      </If>
    </View>
  );
}
