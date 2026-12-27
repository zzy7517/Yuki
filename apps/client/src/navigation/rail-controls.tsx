import { type JSX, type Point, type ViewRef, type ViewStyle, View } from "nsh";
import type { IconName } from "../ui/icons";

import { CornerMark } from "../components/corner-mark";
import { uiText } from "../i18n";

import { formatUnread } from "../services/unread";
import {
  hint,
  UnreadPill,
  colors,
  focusRing,
  Icon,
  hoverFade,
  control,
  icon,
  radius,
  space,
} from "../ui";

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
  return (
    <View
      testID={props.testID}
      role="button"
      accessibilityLabel={
        props.dot === true
          ? `${props.label}, ${uiText("updateAvailable")}`
          : props.label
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
        backgroundColor:
          props.selected === true ? c().selected : c().selectedSoft,
      }}
      focusVisibleStyle={focusRing(c())}
      style={{
        width: props.width ?? props.size ?? control.md,
        height: props.size ?? control.md,
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
        borderRadius: radius.md,
        backgroundColor: props.selected === true ? c().selected : "transparent",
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
        <Icon
          name={props.icon}
          size={props.iconSize ?? icon.md}
          tone={props.selected === true ? "ink" : "muted"}
          testID={props.iconTestID}
        />
        <If when={props.dot}>
          <CornerMark
            color={c().warning}
            {...(props.testID !== undefined && props.testID !== ""
              ? { testID: `${props.testID}-dot` }
              : {})}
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
  testID: string;
  label: string;
  selected: boolean;
  onPress?: () => void;
  children: JSX.Element;
}): JSX.Element {
  const c = colors();
  return (
    <View
      testID={props.testID}
      role="button"
      accessibilityLabel={props.label}
      tooltip={hint(props.label, c)}
      accessibilityState={{ selected: props.selected }}
      onPress={props.onPress}
      hoverStyle={{
        backgroundColor: props.selected ? c().selected : c().selectedSoft,
      }}
      focusVisibleStyle={focusRing(c(), "inset")}
      style={{
        height: space[40],
        flexShrink: 0,
        alignItems: "center",
        justifyContent: "center",
        marginHorizontal: space[4],
        marginVertical: space[2],
        borderRadius: radius.md,
        backgroundColor: props.selected ? c().selected : "transparent",
        cursor: "pointer",
        ...hoverFade(),
      }}
    >
      {props.children}
    </View>
  );
}
