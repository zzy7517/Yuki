import { colors, sizes, space } from "../ui";
import { type Point, signal, View, type JSX } from "nsh";
import { type Navigation, sectionsOf } from "./routes";
import { useFeatures } from "../services/features";
import { useHost } from "../services/host";
import {
  chromeBackdrop,
  chromeSurface,
  WindowChrome as useWindowChrome,
} from "../ui/desktop-frame";
import { InboxReadMenu, useNavigationCounts } from "./navigation-inbox";
import { NavItem } from "./nav-item";

export function TabletRail(props: Navigation): JSX.Element {
  const c = colors();
  const host = useHost();
  const features = useFeatures();
  const chrome = useWindowChrome();
  const check = (): number =>
    host.tasks().filter((task) => task.status === "in_review").length;
  const { navCount } = useNavigationCounts();
  const inboxMenu = signal<Point | undefined>();
  return (
    <View
      web={{ element: "nav" }}
      {...chromeBackdrop()}
      style={{
        width: sizes.rail,
        height: "100%",
        flexShrink: 0,
        padding: space[4],
        gap: space[4],
        borderRightWidth: 1,
        borderColor: c().border,
        backgroundColor: chromeSurface(c()),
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
            count={item()[0] === "tasks" ? check() : navCount(item()[0])}
            onPress={() => {
              props.onNavigate(item()[0]);
            }}
            onContextMenu={
              item()[0] === "pending"
                ? (event): void => {
                    inboxMenu.set(event.position);
                  }
                : undefined
            }
          />
        )}
      </Each>
      <If when={inboxMenu()}>
        {(at) => (
          <InboxReadMenu
            at={at()}
            onClose={() => {
              inboxMenu.set(undefined);
            }}
          />
        )}
      </If>
    </View>
  );
}
