import { type ViewStyle, View, type JSX } from "nsh";
import type { IconName } from "./icons";

import { uiText } from "../i18n";
import { touchSlop } from "./pointer";
import { colors, row } from "./theme";
import { icon, radius, space, weight } from "./tokens";
import { createPressable } from "./behaviors";
import { Icon, Label } from "./text";

/**
 * Interactive or removable tag/chip built on `createPressable` (keyboard focus ring,
 * hover, and optional remove button). Follows Tone UI's neutral surface + semantic text/icon rule.
 */
export function Chip(props: {
  label: string;
  icon?: IconName;
  selected?: boolean;
  tone?: "neutral" | "blue" | "warning" | "red";
  accessibilityLabel?: string;
  removeLabel?: string;
  style?: ViewStyle;
  onPress?: () => void;
  onRemove?: () => void;
}): JSX.Element {
  const c = colors();
  const tone = (): "blue" | "warning" | "red" | "neutral" =>
    props.tone ?? "neutral";
  const press = createPressable({
    label: () => props.accessibilityLabel ?? props.label,
    selected: () => props.selected,
    hoverBackground: () =>
      props.selected === true ? c().selected : c().selectedSoft,
    onPress: props.onPress,
  });
  const removeName = (): string =>
    props.removeLabel ?? uiText("chipRemove", { name: props.label });
  const removePress = createPressable({
    label: removeName,
    focusRingKind: "inset",
    hoverBackground: () => c().selected,
    onPress: props.onRemove,
  });
  const bg = (): string =>
    props.selected === true ? c().selected : c().surface;
  const borderColor = (): string =>
    props.selected === true ? c().ink : c().border;
  const textTone = (): "ink" | "red" | "blue" | "mutedInk" | "warningInk" => {
    if (tone() === "blue") {
      return "blue";
    }
    if (tone() === "warning") {
      return "warningInk";
    }
    if (tone() === "red") {
      return "red";
    }
    return props.selected === true ? "ink" : "mutedInk";
  };
  return (
    <View
      style={{
        ...row,
        gap: space[4],
        height: space[24],
        paddingLeft: space[8],
        paddingRight: props.onRemove ? space[4] : space[8],
        borderWidth: 1,
        borderColor: borderColor(),
        borderRadius: radius.md,
        backgroundColor: bg(),
        flexShrink: 0,
        ...props.style,
      }}
    >
      <If
        when={props.onPress}
        else={
          <View style={{ ...row, gap: space[4], flexShrink: 1 }}>
            <If when={props.icon !== undefined}>
              <Icon name={props.icon!} size={icon.sm} tone={textTone()} />
            </If>
            <Label
              variant="small"
              weight={props.selected === true ? weight.strong : weight.regular}
              tone={textTone()}
              lines={1}
            >
              {props.label}
            </Label>
          </View>
        }
      >
        <View
          role="button"
          accessibilityLabel={props.accessibilityLabel ?? props.label}
          accessibilityState={press.accessibilityState()}
          onMouseEnter={press.onMouseEnter}
          onMouseLeave={press.onMouseLeave}
          onPress={press.press}
          focusVisibleStyle={press.focusVisibleStyle()}
          style={{ ...row, gap: space[4], flexShrink: 1, cursor: "pointer" }}
        >
          <If when={props.icon !== undefined}>
            <Icon name={props.icon!} size={icon.sm} tone={textTone()} />
          </If>
          <Label
            variant="small"
            weight={props.selected === true ? weight.strong : weight.regular}
            tone={textTone()}
            lines={1}
          >
            {props.label}
          </Label>
        </View>
      </If>
      <If when={props.onRemove}>
        <View
          role="button"
          accessibilityLabel={removeName()}
          hitSlop={touchSlop(space[16])}
          accessibilityState={removePress.accessibilityState()}
          onMouseEnter={removePress.onMouseEnter}
          onMouseLeave={removePress.onMouseLeave}
          onPress={removePress.press}
          hoverStyle={removePress.hoverStyle()}
          focusVisibleStyle={removePress.focusVisibleStyle()}
          style={{
            width: space[16],
            height: space[16],
            borderRadius: radius.sm,
            alignItems: "center",
            justifyContent: "center",
            cursor: "pointer",
            ...removePress.fade(),
          }}
        >
          <Icon name="close" size={icon.sm} tone="muted" />
        </View>
      </If>
    </View>
  );
}
