import { View, type JSX } from "nsh";
import { useText } from "../i18n";
import { PRODUCT } from "../product";
import { SplitViewHeader, row, control, icon, space } from "../ui";
import { FreeChatsControl } from "./free-chats";
import { RailButton } from "./rail-controls";
import type { DesktopSidebarProps, SidebarLayout } from "./sidebar-layout";

/** Negative right margin to align a centered icon-only button's glyph with `space[16]`. */
const collapseButtonRightInset = -(control.md - icon.md) / 2;
export function SidebarHeader(input: {
  sidebar: DesktopSidebarProps;
  layout: SidebarLayout;
  selectedChat: string;
}): JSX.Element {
  const props = input.sidebar;
  const text = useText();
  const { chrome, extra, toggleSidebar, attachToggle } = input.layout;
  return (
    <>
      <If when={chrome().topInset > 0}>
        <View
          testID="sidebar-traffic-lights"
          desktop={{ windowDrag: true }}
          style={{ height: chrome().topInset, flexShrink: 0 }}
        />
      </If>
      <View
        desktop={chrome().drag ? { windowDrag: true } : undefined}
        style={{
          ...row,
          justifyContent: props.collapsed ? "center" : "space-between",
          height: space[40] + extra(),
          paddingHorizontal: props.collapsed ? space[4] : space[16],
          flexShrink: 0,
        }}
      >
        <If when={props.collapsed}>
          <RailButton
            label={text("expandSidebar")}
            icon="sidebar"
            size={control.md}
            iconSize={icon.md}
            expanded={false}
            attach={attachToggle}
            onPress={toggleSidebar}
          />
        </If>
        <If when={!props.collapsed}>
          <SplitViewHeader
            column="sidebar"
            title={PRODUCT}
            style={{
              flex: 1,
              minHeight: 0,
              height: "100%",
              paddingHorizontal: 0,
              paddingVertical: 0,
              marginLeft: -space[4],
              backgroundColor: "transparent",
              borderBottomWidth: 0,
            }}
            trailing={
              <View style={{ ...row, alignItems: "center", gap: space[4] }}>
                <FreeChatsControl
                  taskLinks={props.taskLinks}
                  layout="desktop"
                  selected={input.selectedChat}
                  onConversation={props.onConversation}
                  onCreate={props.onCreate}
                  onArchived={props.onArchived}
                />
                <RailButton
                  label={text("collapseSidebar")}
                  icon="sidebar"
                  size={control.md}
                  iconSize={icon.md}
                  iconTestID="sidebar-collapse-icon"
                  expanded
                  style={{ marginRight: collapseButtonRightInset }}
                  attach={attachToggle}
                  onPress={toggleSidebar}
                />
              </View>
            }
          />
        </If>
      </View>
    </>
  );
}
