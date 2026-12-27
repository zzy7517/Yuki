import { type JSX, type ViewStyle, reduceMotion, View } from "nsh";

import { Checkbox as BaseCheckbox, Switch as BaseSwitch } from "nsh/base";
import { curve, motion } from "./motion";
import { colors, focusRing, row } from "./theme";
import { icon, opacity, radius, space } from "./tokens";
import { Icon } from "./text";

const trackWidth = { compact: 28, regular: 36 } as const;

// A tick landing in its box and a switch's knob crossing its track take `motion.check` (#46): the
// box filling or emptying, the tick over it, the knob moving and changing colour. They are style
// transitions, so a second press turns them round from where they got to rather than starting
// again; with less motion asked for there is none and the state is the state at once.

/** A state change over `motion.check`, for the properties it changes. */
function checkFade(properties: string): ViewStyle {
  if (reduceMotion()) {
    return {};
  }
  return {
    transitionProperty: properties,
    transitionDuration: motion.check,
    transitionTimingFunction: curve(motion.open),
  };
}

/** How far a switch's knob crosses: the track's inside (its box less its line and its inset on
 * each side), less the knob itself. */
function knobTravel(compact: boolean, knob: number): number {
  const track = compact ? trackWidth.compact : trackWidth.regular;
  return track - 2 * space[1] - 2 * space[2] - knob;
}

export function CheckControl(props: {
  label: string;
  checked: boolean;
  role?: "radio";
  disabled?: boolean;
  size: number;
  markSize?: number;
  outlineOnly?: boolean;
  style?: ViewStyle;
  indicatorStyle?: ViewStyle;
  hoverStyle?: ViewStyle;
  onChange: (checked: boolean) => void;
  children?: JSX.Element;
}): JSX.Element {
  const c = colors();
  const resolveBackgroundColor = (): string => {
    if (props.outlineOnly === true) {
      return "transparent";
    }
    return props.checked ? c().ink : c().canvas;
  };
  return (
    <BaseCheckbox
      accessibilityLabel={props.label}
      checked={props.checked}
      role={props.role ?? "checkbox"}
      disabled={props.disabled}
      onChange={({ checked }) => {
        props.onChange(checked);
      }}
      style={props.style}
      hoverStyle={props.hoverStyle}
      focusVisibleStyle={focusRing(c(), "inset")}
      // A ticked box is the palette's ink, not its brand: the brand shows in three places
      // (DESIGN §3) and a control is not one of them.
      indicatorStyle={{
        width: props.size,
        height: props.size,
        flexShrink: 0,
        borderWidth: 1,
        borderColor: c().strong,
        borderRadius: props.role === "radio" ? radius.pill : radius.sm,
        backgroundColor: resolveBackgroundColor(),
        alignItems: "center",
        justifyContent: "center",
        ...checkFade("background-color, border-color"),
        ...props.indicatorStyle,
      }}
      indicator={
        // The tick is in the box all along and fades in as the box fills: it is decorative, so a
        // box that is not ticked says nothing to a screen reader through it.
        <View
          accessibilityElementsHidden
          style={{
            ...checkFade("opacity"),
            opacity: props.checked ? 1 : 0,
          }}
        >
          <Icon
            name="check"
            size={props.markSize ?? icon.sm}
            tone={props.outlineOnly === true ? "ink" : "buttonInk"}
          />
        </View>
      }
    >
      {props.children}
    </BaseCheckbox>
  );
}

export function ToggleSwitch(props: {
  label: string;
  checked: boolean;
  disabled?: boolean;
  compact?: boolean;
  testID?: string | undefined;
  onChange: (checked: boolean) => void;
}): JSX.Element {
  const c = colors();
  const thumbSize = (): 10 | 14 => (props.compact === true ? 10 : 14);
  const getBackgroundColor = (): string => {
    if (props.checked) {
      return c().buttonInk;
    }
    return props.compact === true ? c().muted : c().strong;
  };
  return (
    <BaseSwitch
      testID={props.testID}
      accessibilityLabel={props.label}
      checked={props.checked}
      disabled={props.disabled}
      onChange={({ checked }) => {
        props.onChange(checked);
      }}
      style={{
        flexShrink: 0,
        cursor: props.disabled === true ? "default" : "pointer",
      }}
      disabledStyle={{ opacity: opacity.disabled }}
      focusVisibleStyle={focusRing(c())}
      trackStyle={{
        ...row,
        width: props.compact === true ? trackWidth.compact : trackWidth.regular,
        height: props.compact === true ? space[16] : space[20],
        paddingHorizontal: space[2],
        // The knob is laid out at the track's start and crosses by `knobTravel`, so it can be
        // drawn on its way across rather than landing at the far end.
        justifyContent: "flex-start",
        borderWidth: 1,
        borderColor: props.checked ? c().ink : c().strong,
        borderRadius: radius.pill,
        backgroundColor: props.checked ? c().ink : c().canvas,
        ...checkFade("background-color, border-color"),
      }}
      thumbStyle={{
        width: thumbSize(),
        height: thumbSize(),
        borderRadius: radius.pill,
        backgroundColor: getBackgroundColor(),
        transform: [
          {
            translateX: props.checked
              ? knobTravel(Boolean(props.compact), thumbSize())
              : 0,
          },
        ],
        ...checkFade("background-color, transform"),
      }}
    />
  );
}
