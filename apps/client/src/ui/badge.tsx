import type { JSX, ViewStyle } from "nsh";
import type { IconName } from "../components/icons";
import type { light } from "../components/theme";
import { effect, reduceMotion, untracked, View } from "nsh";
import { motion, passing } from "../components/motion";
import { RollingNumber } from "../components/rolling-number";
import { corner, Skin } from "../components/window-style";
import { colors, row } from "../components/theme";
import { formatUnread, unreadCap } from "../services/unread";
import { icon, space } from "../components/tokens";
import { Icon, Label } from "./text";

export { StatusDot, dotSize } from "../components/status-dot";

const badgeTones = {
  neutral: { text: "mutedInk", icon: undefined },
  blue: { text: "blue", icon: "info" },
  green: { text: "green", icon: "check" },
  warning: { text: "warningInk", icon: "warning" },
  red: { text: "red", icon: "warning" },
} as const;
type BadgeTone = keyof typeof badgeTones;

export function Badge(props: {
  /** What it says: a word, or a count as it is written (`99+`). Assistive technologies hear this
   * where `count` is given, whose digits are drawn and hidden from them. */
  label: string;
  /**
   * A count that changes where it stands (an unread count): its digits roll to a new value
   * (`RollingNumber`) instead of the badge's words being rewritten, so the badge keeps its place
   * and its size while the number passes 9 → 10 → 11. Left out, `label` is the badge's text,
   * written as it is.
   */
  count?: number;
  tone?: BadgeTone;
  /** Override semantic text color when domain status maps to a specific palette key. */
  textTone?: keyof typeof light;
  size?: "caption" | "small";
  icon?: IconName;
  leading?: JSX.Element;
  style?: ViewStyle;
}): JSX.Element {
  const palette = ():
    | { readonly text: "mutedInk"; readonly icon: undefined }
    | { readonly text: "blue"; readonly icon: "info" }
    | { readonly text: "green"; readonly icon: "check" }
    | { readonly text: "warningInk"; readonly icon: "warning" }
    | { readonly text: "red"; readonly icon: "warning" } =>
    badgeTones[props.tone ?? "neutral"];
  const textTone = ():
    | "overlay"
    | "canvas"
    | "input"
    | "surface"
    | "chrome"
    | "selected"
    | "ink"
    | "muted"
    | "mutedInk"
    | "faint"
    | "border"
    | "strong"
    | "button"
    | "buttonInk"
    | "brand"
    | "blue"
    | "blueFill"
    | "green"
    | "greenFill"
    | "warning"
    | "warningInk"
    | "warningFill"
    | "warningLine"
    | "red"
    | "redFill"
    | "ring"
    | "selectedSoft"
    | "scrim"
    | "sheetScrim"
    | "highlight"
    | "chartInput"
    | "chartOutput"
    | "chartCacheWrite"
    | "chartCacheRead" => props.textTone ?? palette().text;
  const mark = ():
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
    | undefined => (props.leading ? undefined : (props.icon ?? palette().icon));
  // A count that comes into being fades in over `motion.badge`, the first one
  // beside a name included. Only while that plays does the badge carry an opacity of its own: at
  // rest it has none to bind, and with less motion asked for it is simply there.
  const entering = passing();
  effect(() => {
    if (untracked(() => reduceMotion())) {
      return;
    }
    void entering.play(
      {
        keyframes: { opacity: [0, 1] },
        duration: motion.badge,
        easing: motion.open,
      },
      true,
    );
  });
  return (
    <View
      accessibilityLabel={props.count !== undefined ? props.label : undefined}
      style={{
        ...row,
        gap: space[4],
        flexShrink: 0,
        ...props.style,
        ...entering.style(),
      }}
    >
      <If when={mark()}>
        {(name) => <Icon name={name()} size={icon.sm} tone={textTone()} />}
      </If>
      {props.leading}
      <If
        when={props.count !== undefined}
        else={
          <Label
            variant={props.size ?? "small"}
            lines={1}
            tone={textTone()}
            style={{ flexShrink: 1, minWidth: 0 }}
          >
            {props.label}
          </Label>
        }
      >
        <RollingNumber
          value={props.count ?? 0}
          variant={props.size ?? "small"}
          tone={textTone()}
        />
      </If>
    </View>
  );
}

/** An unread count's height, and the least it is wide: a round pill for one digit. */
const unreadPillSize = space[16];

/**
 * An unread count on the brand: its ground is `brand` and its digits the primary button's ink
 * (`buttonInk`). With the primary button's ground and the edge of the sidebar's chosen row, this
 * is one of the three places the brand shows (DESIGN §3).
 *
 * The count is written as it is (`3`, `99+` past the cap) and heard as text; with `roll`, it
 * rolls where it stands (`RollingNumber`) up to the cap, and `label` is then what assistive
 * technologies hear in place of the digits. `style` places it, and may loosen its padding.
 */
export function UnreadPill(props: {
  count: number;
  roll?: boolean;
  /** What assistive technologies hear for digits that roll. */
  label?: string;
  testID?: string;
  style?: ViewStyle;
}): JSX.Element {
  const c = colors();
  const skin = Skin();
  const rolling = (): boolean =>
    Boolean(props.roll) && props.count <= unreadCap;
  return (
    <View
      testID={props.testID}
      accessibilityLabel={rolling() ? props.label : undefined}
      style={{
        ...row,
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
        height: unreadPillSize,
        minWidth: unreadPillSize,
        paddingHorizontal: space[2],
        borderRadius: corner(skin(), "pill"),
        backgroundColor: c().brand,
        ...props.style,
      }}
    >
      <If
        when={!rolling()}
        else={
          <RollingNumber
            value={props.count}
            variant="caption"
            tone="buttonInk"
          />
        }
      >
        <Label variant="caption" tone="buttonInk">
          {formatUnread(props.count)}
        </Label>
      </If>
    </View>
  );
}
