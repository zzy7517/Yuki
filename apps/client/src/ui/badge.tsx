import { Badge as ElyBadge } from "ely/shadcn";
import {
  type JSX,
  type ViewStyle,
  effect,
  reduceMotion,
  untracked,
  View,
} from "nsh";
import type { IconName } from "./icons";
import { type light, colors, row } from "./theme";

import { motion, passing } from "./motion";
import { RollingNumber } from "./rolling-number";

import { formatUnread, unreadCap } from "../services/unread";
import { icon, radius, space, weight } from "./tokens";
import { Icon, Label } from "./text";

const badgeTones = {
  neutral: { text: "mutedInk", icon: undefined },
  blue: { text: "blue", icon: "info" },
  green: { text: "green", icon: "check" },
  warning: { text: "warningInk", icon: "warning" },
  red: { text: "red", icon: "warning" },
} as const;
type BadgeTone = keyof typeof badgeTones;

export function Badge(props: {
  testID?: string;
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
  const c = colors();
  const palette = () => badgeTones[props.tone ?? "neutral"];
  const textTone = () => props.textTone ?? palette().text;
  const mark = () =>
    props.leading ? undefined : (props.icon ?? palette().icon);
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
    <If
      when={
        props.count === undefined &&
        !mark() &&
        props.leading === undefined &&
        !props.textTone
      }
      else={
        <View
          testID={props.testID}
          accessibilityLabel={
            props.count !== undefined ? props.label : undefined
          }
          style={{
            ...row,
            gap: space[4],
            alignSelf: "center",
            maxWidth: "100%",
            flexShrink: 1,
            minWidth: 0,
            paddingHorizontal: props.size === "caption" ? space[4] : space[8],
            paddingVertical: space[1],
            borderRadius: radius.pill,
            backgroundColor: c().surface,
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
                variant={props.size ?? "caption"}
                lines={1}
                weight={weight.medium}
                tone={textTone()}
                style={{ flexShrink: 1, minWidth: 0 }}
              >
                {props.label}
              </Label>
            }
          >
            <RollingNumber
              value={props.count ?? 0}
              variant={props.size ?? "caption"}
              tone={textTone()}
            />
          </If>
        </View>
      }
    >
      <ElyBadge
        testID={props.testID}
        label={props.label}
        variant="secondary"
        size={props.size === "small" ? "default" : "small"}
        style={{
          alignSelf: "center",
          minWidth: 0,
          flexShrink: 1,
          ...props.style,
          ...entering.style(),
        }}
      />
    </If>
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
        borderRadius: radius.pill,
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
