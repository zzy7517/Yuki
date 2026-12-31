import { type JSX, type ViewStyle, View } from "nsh";
import type { IconName } from "./icons";
import { colors, row } from "./theme";

import { border, icon, layer, shadow, space, weight } from "./tokens";
import { Icon, Label } from "./text";

import { noticeStyles, type NoticeStyle, type NoticeTone } from "./notice";

export type BannerTone = NoticeTone;

/** The full-width alert shares the page edge and keeps a danger rule for failures. */
export function Banner(props: {
  tone?: BannerTone;
  text?: string;
  icon?: IconName | false;
  phone?: boolean;
  /** Float above the workspace top edge with `layer.sticky` and `shadow().float`. */
  floating?: boolean;
  /** Announce immediately via `role="alert"` (defaults true for warning/danger when not polite). */
  alert?: boolean;
  polite?: boolean;
  testID?: string;
  action?: JSX.Element;
  children?: JSX.Element;
  style?: ViewStyle;
}): JSX.Element {
  const c = colors();
  const tone = (): BannerTone => props.tone ?? "neutral";
  const spec = (): NoticeStyle => noticeStyles[tone()];
  const iconName = () =>
    props.phone === true || props.icon === false
      ? undefined
      : (props.icon ?? spec().defaultIcon);
  const urgent = (): boolean =>
    props.polite === true
      ? false
      : (props.alert ?? (tone() === "danger" || tone() === "warning"));
  return (
    <View
      testID={props.testID}
      role={urgent() ? "alert" : undefined}
      accessibilityLiveRegion={props.polite === true ? "polite" : undefined}
      style={{
        ...(props.floating === true
          ? {
              position: "absolute",
              top: 0,
              left: 0,
              right: 0,
              zIndex: layer.sticky,
              boxShadow: shadow().float,
            }
          : {}),
        ...(props.phone === true && props.floating !== true
          ? { flexDirection: "column", alignItems: "stretch" }
          : { ...row, alignItems: "center" }),
        paddingVertical:
          props.phone === true && props.floating === true
            ? space[12]
            : space[8],
        paddingHorizontal: space[16],
        gap: space[12],
        flexShrink: 0,
        backgroundColor: c().surface,
        borderBottomWidth: border.hair,
        borderColor: tone() === "danger" ? c().red : c().border,
        ...props.style,
      }}
    >
      <If when={iconName()}>
        {(name) => <Icon name={name()} size={icon.md} tone={spec().icon} />}
      </If>
      <If when={props.text}>
        {(text) => (
          <Label
            variant="small"
            weight={weight.medium}
            tone={spec().text}
            style={{ flex: 1 }}
          >
            {text()}
          </Label>
        )}
      </If>
      {props.children}
      {props.action}
    </View>
  );
}
