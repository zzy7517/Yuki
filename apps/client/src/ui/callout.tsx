import type { JSX, ViewStyle } from "nsh";
import type { IconName } from "../components/icons";
import type { light } from "../components/theme";
import { View } from "nsh";
import { colors, row } from "../components/theme";
import { icon, space, weight } from "../components/tokens";
import { corner, Skin } from "../components/window-style";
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
  const skin = Skin();
  const tone = (): CalloutTone => props.tone ?? "neutral";
  const palette = (): {
    text: keyof typeof light;
    icon: keyof typeof light;
    defaultIcon?: IconName;
  } => toneStyles[tone()];
  const glyph = ():
    | "settings"
    | "more"
    | "search"
    | "chat"
    | "tasks"
    | "routines"
    | "plugins"
    | "captain"
    | "back"
    | "close"
    | "sort"
    | "copy"
    | "warning"
    | "warningFill"
    | "file"
    | "lines"
    | "sidebar"
    | "plus"
    | "folder"
    | "collapseAll"
    | "expandAll"
    | "down"
    | "right"
    | "artifact"
    | "clip"
    | "return"
    | "context"
    | "bell"
    | "monitor"
    | "panel"
    | "lock"
    | "arrowUp"
    | "info"
    | "check"
    | "send"
    | "stop"
    | "play"
    | "refresh"
    | "archive"
    | "refreshAll"
    | "link"
    | "terminal"
    | "trash"
    | "scroll"
    | "pencil"
    | "arrowLeft"
    | "arrowRight"
    | "sliders"
    | "funnel"
    | "spinner"
    | "globe"
    | "printer"
    | "external"
    | "download"
    | "appWindow"
    | "linkBreak"
    | "book"
    | "dice"
    | "robot"
    | "plugsConnected"
    | "plug"
    | "palette"
    | "arrowCircleUp"
    | "powerPlug"
    | "cpu"
    | "house"
    | "gitBranch"
    | "hardDrives"
    | "key"
    | "gitDiff"
    | "gitCommit"
    | undefined => props.icon ?? palette().defaultIcon;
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
        paddingHorizontal: props.inline ? space[16] : space[12],
        paddingVertical: props.inline ? space[16] : space[8],
        backgroundColor: props.inline ? undefined : c().surface,
        borderWidth: props.inline ? 0 : 1,
        borderColor: c().border,
        borderRadius: corner(skin(), "lg"),
        ...props.style,
      }}
    >
      <If when={glyph() !== undefined}>
        <View style={{ height: space[16], justifyContent: "center" }}>
          <Icon name={glyph()!} size={icon.sm} tone={palette().icon} />
        </View>
      </If>
      <View style={{ flex: 1, minWidth: 0, gap: space[4] }}>
        <Label
          variant={props.inline ? "body" : "small"}
          weight={props.description ? weight.strong : weight.regular}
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
          name={props.outline ? "warning" : "warningFill"}
          size={icon.sm}
          tone="warning"
        />
      </View>
      <Label variant="small" tone="warningInk" style={{ flex: 1, minWidth: 0 }}>
        {props.text}
      </Label>
    </View>
  );
}
