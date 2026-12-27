import { type Point, View, type JSX } from "nsh";
import { type Destination } from "./routes";
import { useText } from "../i18n";
import { useFeatures } from "../services/features";
import { colors, control, space } from "../ui";
import { InboxSection } from "./inbox-section";
import { RailButton } from "./rail-controls";
import type { DesktopSidebarProps, SidebarLayout } from "./sidebar-layout";
import { useNavigationCounts } from "./navigation-inbox";
import { NavItem } from "./nav-item";

/** Desktop sidebar keeps Projects, Artifacts, Schedules, and Inbox above the chat list (ADR-0006). */
const desktopSections: Destination[] = [
  ["projects", "projects", "folder"],
  ["artifacts", "artifacts", "artifact"],
  ["schedules", "schedules", "routines"],
  ["pending", "pending", "bell"],
];

export function SidebarDestinations(input: {
  sidebar: DesktopSidebarProps;
  layout: SidebarLayout;
  onLocate: (id: string) => void;
  onReadMenu: (at: Point) => void;
}): JSX.Element {
  const props = input.sidebar;
  const { extra, navigationHeight } = input.layout;
  const { navCount } = useNavigationCounts();
  const c = colors();
  const text = useText();
  const features = useFeatures();
  // Desktop sidebar never renders Chat or Tasks nav rows: the chat list stands directly below,
  // and the full Tasks list lives in the command palette (phone and tablet keep their own entries).
  const destinations = (): Destination[] =>
    desktopSections.filter(
      ([page]) =>
        (page === "projects" && features.projects()) ||
        (page === "artifacts" && features.artifacts()) ||
        (page === "schedules" && features.schedules()) ||
        (page === "pending" && features.pending()),
    );
  return (
    <View
      web={{ element: "nav" }}
      style={{
        // Expanded, the navigation may be squeezed by a short window: only the inbox section
        // in it has anything to give (`chatListLeast`).
        flexShrink: props.collapsed ? 0 : 1,
        // The sections are one group with one line under it, over the chat list: no line
        // between one section and the next (DESIGN §11).
        borderBottomWidth: 1,
        borderColor: c().border,
        ...(props.collapsed
          ? { alignItems: "center", paddingVertical: space[8], gap: space[4] }
          : {
              minHeight: 0,
              paddingVertical: space[4],
              gap: space[2],
            }),
      }}
    >
      <Each of={destinations()}>
        {(item) => (
          <If
            when={props.collapsed}
            else={
              <If
                when={item()[0] === "pending"}
                else={
                  <NavItem
                    item={item()}
                    layout="desktop"
                    flush="row"
                    compact
                    compactHeight={navigationHeight()}
                    selected={props.page === item()[0]}
                    count={navCount(item()[0])}
                    onPress={() => {
                      props.onNavigate(item()[0]);
                    }}
                  />
                }
              >
                <InboxSection
                  height={navigationHeight()}
                  selected={props.page === "pending"}
                  taskId={props.taskId}
                  onLocate={(id) => {
                    input.onLocate(id);
                  }}
                  onOpenTask={props.onOpenInboxTask}
                  onConversation={
                    props.onOpenInboxConversation ?? props.onConversation
                  }
                />
              </If>
            }
          >
            <RailButton
              size={control.md + Math.max(0, extra())}
              label={text(item()[1])}
              icon={item()[2]}
              selected={props.page === item()[0]}
              count={navCount(item()[0])}
              onPress={() => {
                props.onNavigate(item()[0]);
              }}
              onContextMenu={
                item()[0] === "pending"
                  ? (event): void => {
                      input.onReadMenu(event.position);
                    }
                  : undefined
              }
            />
          </If>
        )}
      </Each>
    </View>
  );
}
