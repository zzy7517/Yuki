import { type JSX, type ViewStyle, View } from "nsh";
import type { IconName } from "./icons";
import { type light, colors, row } from "./theme";

import { icon, radius, space, weight } from "./tokens";
import { Selectable } from "./selectable";
import { Icon, Label } from "./text";

type CalloutTone = "info" | "success" | "warning" | "danger" | "neutral";

/**
 * Tone UI-aligned chromeless status surfaces (no heavy pastel status boxes):
 * neutral `surface` ground with a hairline `border` and a semantic linear icon carrying the tone.
 */
const toneStyles: Record<
  CalloutTone,
  {
    text: keyof typeof light;
    icon: keyof typeof light;
    defaultIcon?: IconName;
  }
> = {
  info: { text: "ink", icon: "blue", defaultIcon: "info" },
  success: { text: "ink", icon: "green", defaultIcon: "check" },
  warning: { text: "warningInk", icon: "warning", defaultIcon: "warning" },
  danger: { text: "red", icon: "red", defaultIcon: "warning" },
  neutral: { text: "ink", icon: "mutedInk" },
};

export function Callout(props: {
  tone?: CalloutTone;
  title: string;
  description?: string;
  icon?: IconName;
  /** Announce immediately via `role="alert"` (default true for danger/warning). */
  alert?: boolean;
  /** Compact inline layout without fill/border (e.g. a form error block). */
  inline?: boolean;
  actions?: JSX.Element;
  style?: ViewStyle;
}): JSX.Element {
  const c = colors();
  const tone = (): CalloutTone => props.tone ?? "neutral";
  const palette = () => toneStyles[tone()];
  const glyph = () => props.icon ?? palette().defaultIcon;
  const isAlert = (): boolean =>
    props.alert ?? (tone() === "danger" || tone() === "warning");
  return (
    <View
      role={isAlert() ? "alert" : undefined}
      accessibilityLiveRegion={isAlert() ? "polite" : undefined}
      style={{
        ...row,
        alignItems: "flex-start",
        gap: space[8],
        paddingHorizontal: props.inline === true ? space[16] : space[12],
        paddingVertical: props.inline === true ? space[16] : space[8],
        backgroundColor: props.inline === true ? undefined : c().surface,
        borderWidth: props.inline === true ? 0 : 1,
        borderColor: c().border,
        borderRadius: radius.lg,
        ...props.style,
      }}
    >
      <If when={glyph() !== undefined}>
        <View style={{ height: space[16], justifyContent: "center" }}>
          <Icon name={glyph()!} size={icon.sm} tone={palette().icon} />
        </View>
      </If>
      <If
        when={isAlert()}
        else={
          <View style={{ flex: 1, minWidth: 0, gap: space[4] }}>
            <Label
              variant={props.inline === true ? "body" : "small"}
              weight={
                props.description !== undefined && props.description !== ""
                  ? weight.strong
                  : weight.regular
              }
              tone={palette().text}
            >
              {props.title}
            </Label>
            <If when={props.description}>
              <Label variant="small" tone="muted">
                {props.description}
              </Label>
            </If>
          </View>
        }
      >
        <Selectable style={{ flex: 1, minWidth: 0, gap: space[4] }}>
          <Label
            variant={props.inline === true ? "body" : "small"}
            weight={
              props.description !== undefined && props.description !== ""
                ? weight.strong
                : weight.regular
            }
            tone={palette().text}
          >
            {props.title}
          </Label>
          <If when={props.description}>
            <Label variant="small" tone="muted">
              {props.description}
            </Label>
          </If>
        </Selectable>
      </If>
      {props.actions}
    </View>
  );
}

/**
 * A compact single-line warning callout with the design's 12px Warning mark before it:
 * solid in list rows, or outline where the design draws one.
 */
export function WarningLine(props: {
  text: string;
  outline?: boolean;
}): JSX.Element {
  return (
    <View
      style={{
        ...row,
        alignSelf: "stretch",
        gap: space[4],
        alignItems: "flex-start",
      }}
    >
      <View style={{ height: space[16], justifyContent: "center" }}>
        <Icon
          name={props.outline === true ? "warning" : "warningFill"}
          size={icon.sm}
          tone="warning"
        />
      </View>
      <Selectable style={{ flex: 1, minWidth: 0 }}>
        <Label variant="small" tone="warningInk">
          {props.text}
        </Label>
      </Selectable>
    </View>
  );
}
