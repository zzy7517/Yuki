import { View, type JSX } from "nsh";
import { sectionsOf, type Destination } from "./routes";
import { useText } from "../i18n";
import { useFeatures } from "../services/features";
import { colors, control, space } from "../ui";
import { RailButton } from "./rail-controls";
import type { DesktopSidebarProps, SidebarLayout } from "./sidebar-layout";
import { NavItem } from "./nav-item";

export function SidebarDestinations(input: {
  sidebar: DesktopSidebarProps;
  layout: SidebarLayout;
}): JSX.Element {
  const props = input.sidebar;
  const { extra, navigationHeight } = input.layout;
  const c = colors();
  const text = useText();
  const features = useFeatures();
  const destinations = (): Destination[] =>
    sectionsOf(features).filter(
      ([page]) => page !== "chat" && page !== "tasks",
    );
  return (
    <View
      web={{ element: "nav" }}
      style={{
        flexShrink: 0,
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
              <NavItem
                item={item()}
                layout="desktop"
                flush="row"
                compact
                compactHeight={navigationHeight()}
                selected={props.page === item()[0]}
                onPress={() => {
                  props.onNavigate(item()[0]);
                }}
              />
            }
          >
            <RailButton
              size={control.md + Math.max(0, extra())}
              label={text(item()[1])}
              icon={item()[2]}
              selected={props.page === item()[0]}
              onPress={() => {
                props.onNavigate(item()[0]);
              }}
            />
          </If>
        )}
      </Each>
    </View>
  );
}
