import { View, type JSX } from "nsh";
import { PaneHandle } from "../components";
import { ChatList } from "./chat-list";
import { uiText } from "../i18n";
import { colors, sizes } from "../ui";
import { chromeBackdrop, chromeSurface } from "../ui/desktop-frame";
import { useSidebarLayout, type DesktopSidebarProps } from "./sidebar-layout";
import { SidebarHeader } from "./sidebar-header";
import { SidebarDestinations } from "./sidebar-destinations";

export function DesktopSidebar(props: DesktopSidebarProps): JSX.Element {
  const c = colors();
  const layout = useSidebarLayout(props);
  const { sidebarWidth, attachSidebar, holdsFocus } = layout;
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
        selectedChat={props.selected}
      />
      <SidebarDestinations sidebar={props} layout={layout} />
      <View style={{ flex: 1, minHeight: 0 }}>
        <ChatList
          layout="desktop"
          inSidebar
          width={sidebarWidth()}
          collapsed={props.collapsed}
          selected={props.selected}
          selectedTask={props.page === "tasks" ? props.taskId : undefined}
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
    </View>
  );
}
