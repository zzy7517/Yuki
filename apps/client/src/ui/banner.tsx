import { type JSX, type ViewStyle, View } from "nsh";
import type { IconName } from "./icons";
import { type light, colors, row } from "./theme";

import { border, icon, layer, shadow, space } from "./tokens";
import { Icon, Label } from "./text";

export type BannerTone = "neutral" | "info" | "success" | "warning" | "danger";

const toneStyles: Record<
  BannerTone,
  {
    text: keyof typeof light;
    icon: keyof typeof light;
    border: keyof typeof light;
    defaultIcon?: IconName;
  }
> = {
  neutral: { text: "ink", icon: "mutedInk", border: "border" },
  info: { text: "ink", icon: "blue", border: "border", defaultIcon: "info" },
  success: {
    text: "ink",
    icon: "green",
    border: "border",
    defaultIcon: "check",
  },
  warning: {
    text: "warningInk",
    icon: "warning",
    border: "border",
    defaultIcon: "warning",
  },
  danger: {
    text: "red",
    icon: "red",
    border: "red",
    defaultIcon: "warning",
  },
};

/**
 * Full-width page or section banner aligned with Tone UI v1.3 (`ToneBanner` / `TONE-024`):
 * calm opaque neutral `surface` with a bottom hairline border (red border on `danger`, zero
 * pastel washes, zero left stripe) and a `1.5px` semantic linear icon.
 */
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
  const spec = () => toneStyles[tone()];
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
        gap: space[8],
        flexShrink: 0,
        backgroundColor: c().surface,
        borderBottomWidth: border.hair,
        borderColor: c()[spec().border],
        ...props.style,
      }}
    >
      <If when={iconName()}>
        {(name) => <Icon name={name()} size={icon.md} tone={spec().icon} />}
      </If>
      <If when={props.text}>
        {(text) => (
          <Label variant="small" tone={spec().text} style={{ flex: 1 }}>
            {text()}
          </Label>
        )}
      </If>
      {props.children}
      {props.action}
    </View>
  );
}
