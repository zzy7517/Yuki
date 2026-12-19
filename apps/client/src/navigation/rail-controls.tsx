import type { JSX, Point, ViewRef, ViewStyle } from "nsh";
import type { IconName } from "../components/icons";
import { View } from "nsh";
import { colors, focusRing, Label } from "../components";
import { hoverFade } from "../components/motion";
import { dotSize } from "../components/status-dot";
import { CornerMark } from "../components/corner-mark";
import { uiText } from "../i18n";
import { control, icon, radius, space } from "../components/tokens";
import { corner, Skin } from "../components/window-style";
import { formatUnread } from "../services/unread";
import { NavIcon } from "./explorer";
import { UnreadPill } from "../ui";

/** A rail destination: its icon over its caption. */
const buttonHeight = 40;
const labelWidth = 48;

export function RailButton(props: {
  label: string;
  icon: IconName;
  size?: number;
  width?: number;
  iconSize?: number;
  testID?: string;
  iconTestID?: string;
  selected?: boolean;
  expanded?: boolean;
  count?: number;
  /** Something waits behind this destination (an update to bring): a mark on the icon, named for a reader. */
  dot?: boolean;
  style?: ViewStyle;
  attach?: (node: ViewRef | null) => void;
  onPress: () => void;
  onContextMenu?: (event: { position: Point }) => void;
}): JSX.Element {
  const c = colors();
  const skin = Skin();
  return (
    <View
      testID={props.testID}
      role="button"
      accessibilityLabel={
        props.dot ? `${props.label}, ${uiText("updateAvailable")}` : props.label
      }
      accessibilityHint={formatUnread(props.count ?? 0)}
      accessibilityState={{
        selected: props.selected,
        expanded: props.expanded,
      }}
      ref={props.attach}
      onPress={props.onPress}
      onContextMenu={props.onContextMenu}
      hoverStyle={{
        backgroundColor: props.selected ? c().selected : c().selectedSoft,
      }}
      focusVisibleStyle={focusRing(c())}
      style={{
        width: props.width ?? props.size ?? control.md,
        height: props.size ?? control.md,
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
        borderRadius: corner(skin(), "md"),
        backgroundColor: props.selected ? c().selected : "transparent",
        cursor: "pointer",
        ...hoverFade(),
        ...props.style,
      }}
    >
      <View
        style={{
          width: props.iconSize ?? icon.md,
          height: props.iconSize ?? icon.md,
          position: "relative",
        }}
      >
        <NavIcon
          name={props.icon}
          size={props.iconSize ?? icon.md}
          tone={props.selected ? "ink" : "muted"}
          testID={props.iconTestID}
        />
        <If when={props.dot}>
          <CornerMark
            color={c().warning}
            {...(props.testID ? { testID: `${props.testID}-dot` } : {})}
          />
        </If>
        <If when={(props.count ?? 0) > 0}>
          {/* A line of the palette's own round the pill, where it sits over the icon. */}
          <UnreadPill
            count={props.count ?? 0}
            style={{
              position: "absolute",
              right: -5,
              top: -2,
              borderWidth: 1,
              borderColor: c().border,
            }}
          />
        </If>
      </View>
    </View>
  );
}

export function RailEntry(props: {
  label: string;
  selected?: boolean;
  /** One of its members is at work. */
  active?: boolean;
  /** Unread replies, drawn on the icon. Archived rows pass 0. */
  count?: number;
  onPress: () => void;
  onContextMenu?: (event: { position: Point }) => void;
  onLongPress?: (event: { position: Point }) => void;
  children: JSX.Element;
}): JSX.Element {
  const c = colors();
  const skin = Skin();
  return (
    <View
      role="button"
      accessibilityLabel={props.label}
      accessibilityState={{ selected: props.selected }}
      onPress={props.onPress}
      onContextMenu={props.onContextMenu}
      onLongPress={props.onLongPress}
      hoverStyle={{
        backgroundColor: props.selected ? c().selected : c().selectedSoft,
      }}
      focusVisibleStyle={focusRing(c(), "inset")}
      style={{
        position: "relative",
        height: buttonHeight,
        flexShrink: 0,
        alignItems: "center",
        marginHorizontal: space[4],
        marginVertical: space[2],
        paddingTop: space[4],
        paddingHorizontal: space[4],
        gap: space[2],
        borderRadius: corner(skin(), "md"),
        backgroundColor: props.selected ? c().selected : "transparent",
        cursor: "pointer",
        ...hoverFade(),
      }}
    >
      {props.children}
      <Label
        variant="caption"
        tone={props.selected ? "ink" : "mutedInk"}
        lines={1}
        style={{ maxWidth: labelWidth, textAlign: "center" }}
      >
        {props.label}
      </Label>
      <If when={props.active}>
        <View
          style={{
            position: "absolute",
            top: space[2],
            left: space[2],
            width: dotSize,
            height: dotSize,
            borderRadius: radius.pill,
            backgroundColor: c().green,
          }}
        />
      </If>
      <If when={(props.count ?? 0) > 0}>
        <UnreadPill
          count={props.count ?? 0}
          style={{ position: "absolute", top: 0, right: 0 }}
        />
      </If>
    </View>
  );
}
