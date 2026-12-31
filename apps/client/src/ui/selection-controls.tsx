import { RadioGroup as ChoiceGroup } from "shadcn-nsh/radio-group";
import { Checkbox } from "shadcn-nsh/checkbox";
import {
  type JSX,
  type ViewRef,
  type ViewStyle,
  colorScheme,
  context,
  computed,
  signal,
  reduceMotion,
  View,
} from "nsh";

import { Checkbox as BaseCheckbox, Switch as BaseSwitch } from "nsh/base";
import { bindListKeys, createRovingFocus } from "./behaviors";
import { canHover } from "./pointer";
import { curve, motion } from "./motion";
import { colors, focusRing, row } from "./theme";
import {
  border,
  control,
  icon,
  opacity,
  radius,
  shadow,
  space,
} from "./tokens";
import { Icon } from "./text";

const trackWidth = { compact: space[24], regular: space[32] } as const;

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

/** Distance between the two thumb positions, measured inside the track border. */
function knobTravel(compact: boolean, knob: number): number {
  const track = compact ? trackWidth.compact : trackWidth.regular;
  return track - 2 * border.hair - knob;
}

/** A labelled shadcn-nsh checkbox for a local form value, with no custom content slot. */
export function FormCheckbox(props: {
  label: string;
  checked: boolean;
  disabled?: boolean;
  style?: ViewStyle;
  onChange: (checked: boolean) => void;
}): JSX.Element {
  return (
    <Checkbox
      accessibilityLabel={props.label}
      checked={props.checked}
      disabled={props.disabled}
      style={props.style}
      onCheckedChange={props.onChange}
    >
      {props.label}
    </Checkbox>
  );
}

export function CheckControl(props: {
  testID?: string | undefined;
  controlRef?: ((node: ViewRef) => void) | undefined;
  focusable?: boolean | undefined;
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
    return props.checked && props.role !== "radio" ? c().ink : c().input;
  };
  return (
    <BaseCheckbox
      testID={props.testID}
      ref={props.controlRef}
      focusable={props.focusable}
      accessibilityLabel={props.label}
      checked={props.checked}
      role={props.role ?? "checkbox"}
      disabled={props.disabled}
      onChange={({ checked }) => {
        props.onChange(checked);
      }}
      style={props.style}
      disabledStyle={{ opacity: opacity.disabled }}
      hoverStyle={props.hoverStyle}
      focusVisibleStyle={focusRing(c(), "inset")}
      // A ticked box is the palette's ink, not its brand: the brand shows in three places
      // (DESIGN §3) and a control is not one of them.
      indicatorStyle={{
        width: props.size,
        height: props.size,
        flexShrink: 0,
        borderWidth: border.hair,
        borderColor: props.checked ? c().ink : c().strong,
        borderRadius: props.role === "radio" ? radius.pill : radius.check,
        boxShadow: props.outlineOnly === true ? undefined : shadow().control,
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
          <If
            when={props.role === "radio"}
            else={
              <Icon
                name="check"
                size={props.markSize ?? icon.sm}
                tone={props.outlineOnly === true ? "ink" : "buttonInk"}
              />
            }
          >
            <View
              style={{
                width: props.size / 2,
                height: props.size / 2,
                borderRadius: radius.pill,
                backgroundColor: c().ink,
              }}
            />
          </If>
        </View>
      }
    >
      {props.children}
    </BaseCheckbox>
  );
}

const radioGroup = context<{
  focus: ReturnType<typeof createRovingFocus>;
  disabled: () => ReadonlySet<string>;
} | null>(null);

/** Commit only on activation. Arrowing through a runtime picker must not close it. */
export function RadioGroup(props: {
  label: string;
  items: readonly { id: string; disabled?: boolean }[];
  style?: ViewStyle;
  children: JSX.Element;
}): JSX.Element {
  const active = signal(false);
  const items = computed(() => props.items);
  const disabled = computed(
    () =>
      new Set(
        items()
          .filter((item) => item.disabled === true)
          .map((item) => item.id),
      ),
  );
  const focus = createRovingFocus({ orientation: "vertical", items });
  bindListKeys(focus, { active });
  return (
    <ChoiceGroup
      axis="vertical"
      accessibilityLabel={props.label}
      onFocusIn={() => {
        active.set(true);
      }}
      onFocusOut={() => {
        active.set(false);
      }}
      style={props.style}
    >
      <radioGroup.Provider value={{ focus, disabled }}>
        {props.children}
      </radioGroup.Provider>
    </ChoiceGroup>
  );
}

/** Choice list or card with a slot for the avatar, label and hint. */
export function RadioOption(props: {
  id: string;
  label: string;
  checked: boolean;
  card?: boolean;
  onSelect: () => void;
  children: JSX.Element;
}): JSX.Element {
  const c = colors();
  const group = radioGroup();
  const disabled = (): boolean => group?.disabled().has(props.id) === true;
  return (
    <CheckControl
      role="radio"
      label={props.label}
      checked={props.checked}
      disabled={disabled()}
      controlRef={(node) => {
        group?.focus.register(props.id, node);
      }}
      focusable={group?.focus.isTabStop(props.id)}
      size={icon.md}
      onChange={() => {
        props.onSelect();
      }}
      hoverStyle={canHover ? { backgroundColor: c().selectedSoft } : undefined}
      style={{
        ...row,
        minHeight: control.touch,
        gap: space[8],
        cursor: disabled() ? "default" : "pointer",
        ...(props.card === true
          ? {
              padding: space[12],
              borderWidth: border.hair,
              borderColor: props.checked ? c().ink : c().border,
              borderRadius: radius.lg,
              backgroundColor: props.checked ? c().selectedSoft : c().canvas,
              boxShadow: shadow().control,
            }
          : { paddingHorizontal: space[8], borderRadius: radius.md }),
      }}
    >
      {props.children}
    </CheckControl>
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
  const thumbSize = (): number => (props.compact === true ? icon.sm : icon.md);
  const thumbColor = (): string => {
    if (props.checked) {
      return c().buttonInk;
    }
    return colorScheme() === "dark" ? c().foreground : c().input;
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
        height: thumbSize() + 2 * border.hair,
        // The knob is laid out at the track's start and crosses by `knobTravel`, so it can be
        // drawn on its way across rather than landing at the far end.
        justifyContent: "flex-start",
        borderWidth: border.hair,
        borderColor: "transparent",
        borderRadius: radius.pill,
        boxShadow: shadow().control,
        backgroundColor: props.checked ? c().ink : c().border,
        ...checkFade("background-color, border-color"),
      }}
      thumbStyle={{
        width: thumbSize(),
        height: thumbSize(),
        borderRadius: radius.pill,
        backgroundColor: thumbColor(),
        boxShadow: shadow().control,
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
