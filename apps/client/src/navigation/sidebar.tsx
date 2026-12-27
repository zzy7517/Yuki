import { type Point, signal, View, type JSX } from "nsh";
import { PaneHandle } from "../components";
import { ChatList } from "./chat-list";
import { uiText } from "../i18n";
import { colors, sizes, space } from "../ui";
import { chromeBackdrop, chromeSurface } from "../ui/desktop-frame";
import { useSidebarLayout, type DesktopSidebarProps } from "./sidebar-layout";
import { SidebarHeader } from "./sidebar-header";
import { SidebarDestinations } from "./sidebar-destinations";
import { InboxReadMenu, useNavigationCounts } from "./navigation-inbox";

/**
 * Reserve the toolbar and at least two rows of the chat list. What is above it gives way
 * first: the navigation's own items are fixed, and the inbox section among them is the one
 * part that shrinks (`InboxSection`), its rows scrolling inside what is left.
 */
const chatListLeast = space[32] + space[48] * 2 + space[24];

export function DesktopSidebar(props: DesktopSidebarProps): JSX.Element {
  const c = colors();
  const layout = useSidebarLayout(props);
  const { leader, sidebarWidth, attachSidebar, holdsFocus } = layout;
  const counts = useNavigationCounts();
  const selectedChat = (): string => counts.selectedChat(props);
  const locate = signal<{ id: string } | undefined>();
  const inboxMenu = signal<Point | undefined>();
  return (
    <View
      testID="desktop-sidebar"
      role="region"
      focusable
      accessibilityLabel={uiText("sidebarLabel")}
      {...chromeBackdrop()}
      ref={attachSidebar}
      onFocusIn={() => {
        holdsFocus.set(true);
      }}
      onFocusOut={() => {
        holdsFocus.set(false);
      }}
      style={{
        width: props.collapsed ? sizes.rail : sidebarWidth(),
        height: "100%",
        flexShrink: 0,
        borderRightWidth: 1,
        borderColor: c().border,
        backgroundColor: chromeSurface(c()),
      }}
    >
      <SidebarHeader
        sidebar={props}
        layout={layout}
        selectedChat={selectedChat()}
      />
      <SidebarDestinations
        sidebar={props}
        layout={layout}
        onLocate={(id) => {
          locate.set({ id });
        }}
        onReadMenu={(at) => {
          inboxMenu.set(at);
        }}
      />
      {/* The chat list takes what is left, and never less than `chatListLeast` while expanded:
          the box is the column's item, so that floor is its, not the list's own. */}
      <View
        style={{
          flexGrow: 1,
          flexShrink: props.collapsed ? 1 : 0,
          flexBasis: props.collapsed
            ? 0
            : chatListLeast + (leader() ? space[48] * 2 : 0),
          minHeight: 0,
        }}
      >
        <ChatList
          layout="desktop"
          inSidebar
          width={sidebarWidth()}
          collapsed={props.collapsed}
          selected={selectedChat()}
          selectedTask={props.page === "tasks" ? props.taskId : undefined}
          locate={locate()}
          onConversation={props.onConversation}
          onOpenContact={props.onOpenContact}
          onGlobalLeader={props.onGlobalLeader}
          taskLinks={props.taskLinks}
          onCreate={props.onCreate}
          onArchived={props.onArchived}
          onPalette={props.onPalette}
          onManageProject={props.onManageProject}
          onTopicDirectories={props.onTopicDirectories}
        />
      </View>
      <If when={!props.collapsed}>
        <PaneHandle pane="sidebar" />
      </If>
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
