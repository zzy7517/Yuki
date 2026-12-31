import {
  Button as ShadcnButton,
  IconButton,
  type ButtonVariant,
  type IconButtonVariant,
} from "shadcn-nsh/button";
import {
  type AccessibilityState,
  type ViewRef,
  type ViewStyle,
  keymap,
  View,
  type JSX,
} from "nsh";
import type { IconName } from "./icons";
import {
  type light,
  type TextVariant,
  colors,
  densityDefaults,
  focusRing,
  row,
} from "./theme";

import { pickerTarget } from "./element-picker";
import { touchSlop } from "./pointer";
import { shownWhile } from "./pending";
import { Spinner, SpinningIcon } from "./spinner";

import { contrastingInk, mix } from "./colors";
import { border, icon, opacity, radius, shadow, space, weight } from "./tokens";
import { createPressable } from "./behaviors";
import { Icon, Label } from "./text";
import { hint } from "./tooltip";

/** Yuki's default, outline, secondary, ghost, destructive and link faces.
 * Retain Yuki's names for existing callers, including plain as the default. */
type ButtonTone =
  | "primary"
  | "plain"
  | "secondary"
  | "ghost"
  | "danger"
  | "link";

interface ButtonProps {
  testID?: string;
  label: string;
  /** What a screen reader says when the label alone is ambiguous; `label` by default. */
  accessibilityLabel?: string;
  controlRef?: (node: ViewRef) => void;
  icon?: IconName;
  end?: IconName;
  iconOnly?: boolean;
  iconSize?: number;
  iconTestID?: string;
  tone?: ButtonTone;
  selected?: boolean;
  disabled?: boolean;
  /** Its action is under way: presses do nothing, nothing dims, and after `motion.reveal` a
   * spinner takes the icon's place (or sits over the label, which keeps the button's width). */
  busy?: boolean;
  /** The icon stands for the action (refresh, check again): it turns itself while `busy`, from
   * the press on, and stops on a whole turn. */
  spinIcon?: boolean;
  size?: number;
  /** The label's role; `small` by default. */
  labelVariant?: TextVariant;
  labelWeight?: number;
  /** The colour of the label and icon of a plain or ghost button, such as
   * "muted" for a filter trigger that reads as secondary. */
  labelTone?: keyof typeof light;
  dimDisabled?: boolean;
  /** The colour the label and icon take while the pointer is over the button,
   * such as "ink" for a muted ghost icon that darkens on hover. */
  hoverTone?: keyof typeof light;
  /** Said as a dark hint on hover; an icon-only button's way of naming itself. */
  tooltip?: string;
  /** Whether what the button opens is open, for a screen reader. */
  expanded?: boolean;
  /** The keystroke that does the same (`shortcuts.save`, `mod+s`), written after the label as
   * this platform shows it (`⌘S`, `Ctrl+S`). */
  shortcut?: string;
  /** One way out (Cancel, Close, Back): it takes no press state of its own, so the way on
   * stays the loud one (§12). */
  exit?: boolean;
  /** Keyboard focus ring placement; "inset" keeps the ring inside views flush against an edge. */
  focusRingKind?: "ring" | "inset";
  /** Allow skipping this button in the keyboard Tab order (e.g. inline clear inside SearchField). */
  focusable?: boolean;
  style?: ViewStyle;
  onPress: () => void;
  onPressDown?: () => void;
  onPressUp?: () => void;
}

const buttonVariants: Record<ButtonTone, ButtonVariant> = {
  primary: "default",
  plain: "outline",
  secondary: "secondary",
  danger: "destructive",
  ghost: "ghost",
  link: "ghost",
};

const iconVariants: Partial<Record<ButtonTone, IconButtonVariant>> = {
  plain: "outline",
  secondary: "secondary",
  ghost: "ghost",
};

/** Keep the same focus target for the entire lifetime of a busy or hold action. */
export function Button(props: ButtonProps): JSX.Element {
  const picker = pickerTarget("Button", "apps/client/src/ui/button.tsx");
  const standard = (): boolean =>
    picker.onLongPress === undefined &&
    props.busy === undefined &&
    props.spinIcon !== true &&
    props.onPressDown === undefined &&
    props.onPressUp === undefined &&
    props.shortcut === undefined &&
    props.end === undefined &&
    props.iconTestID === undefined &&
    props.selected === undefined &&
    props.labelVariant === undefined &&
    props.labelWeight === undefined &&
    props.labelTone === undefined &&
    props.hoverTone === undefined &&
    props.dimDisabled !== false &&
    props.style?.glassEffect === undefined &&
    // Destructive actions need a solid fill and contrast-aware ink in both modes.
    props.tone !== "danger" &&
    props.tone !== "link" &&
    (props.iconOnly !== true ||
      (props.icon !== undefined &&
        iconVariants[props.tone ?? "plain"] !== undefined));
  return (
    <If when={standard()} else={<ComposedButton {...props} picker={picker} />}>
      <StandardButton {...props} picker={picker} />
    </If>
  );
}

type ButtonTarget = ButtonProps & { picker: ReturnType<typeof pickerTarget> };

function StandardButton(props: ButtonTarget): JSX.Element {
  const c = colors();
  const density = densityDefaults();
  const side = (): number => props.size ?? density().button;
  const tone = (): ButtonTone => props.tone ?? "plain";
  const host = {
    get testID(): string | undefined {
      return props.testID;
    },
    ref(node: ViewRef): void {
      props.picker.ref(node);
      props.controlRef?.(node);
    },
    onMouseEnter: props.picker.onMouseEnter,
    onMouseLeave: props.picker.onMouseLeave,
    get focusable(): boolean | undefined {
      return props.focusable;
    },
    get accessibilityLabel(): string {
      return props.accessibilityLabel ?? props.label;
    },
    get accessibilityState(): AccessibilityState {
      return { disabled: props.disabled, expanded: props.expanded };
    },
    get tooltip(): JSX.Element {
      return hint(props.tooltip, c);
    },
    get disabled(): boolean | undefined {
      return props.disabled;
    },
    get focusVisibleStyle(): ViewStyle {
      return focusRing(c(), props.focusRingKind);
    },
    get style(): ViewStyle {
      return {
        height: side(),
        minHeight: side(),
        minWidth: side(),
        width: props.iconOnly === true ? side() : undefined,
        flexShrink: 0,
        paddingHorizontal: props.iconOnly === true ? 0 : space[8],
        borderWidth: tone() === "plain" ? border.hair : 0,
        ...props.style,
      };
    },
    onPress(): void {
      if (props.disabled !== true) {
        props.onPress();
      }
    },
  };
  const mark = (): JSX.Element => (
    <If when={props.icon}>
      {(name) => (
        <Icon
          name={name()}
          size={props.iconSize ?? icon.md}
          tone={tone() === "primary" ? "buttonInk" : "ink"}
        />
      )}
    </If>
  );
  return (
    <If
      when={props.iconOnly}
      else={
        <ShadcnButton {...host} variant={buttonVariants[tone()]} size="sm">
          {mark()}
          {props.label}
        </ShadcnButton>
      }
    >
      <IconButton {...host} variant={iconVariants[tone()]} size="sm">
        {mark()}
      </IconButton>
    </If>
  );
}

/** Keep Yuki's hold, busy, selected and glass feedback on one focus target. */
function ComposedButton(props: ButtonTarget): JSX.Element {
  const color = colors();
  const density = densityDefaults();
  const size = (): number => props.size ?? density().button;
  const tone = (): ButtonTone => props.tone ?? "plain";
  const outline = (): boolean => tone() === "plain";
  const background = (): string | undefined => {
    if (tone() === "primary") {
      return color().brand;
    }
    if (tone() === "danger") {
      return color().destructiveFill;
    }
    if (tone() === "secondary") {
      return color().surface;
    }
    if (tone() === "link") {
      return undefined;
    }
    if (props.selected === true) {
      return color().selected;
    }
    return outline() ? color().input : undefined;
  };
  const hover = (): string | undefined => {
    if (tone() === "primary") {
      return mix(color().brand, color().canvas, 0.9);
    }
    if (tone() === "danger") {
      return mix(
        color().destructiveFill,
        contrastingInk(color().destructiveInk),
        0.9,
      );
    }
    return tone() === "link" ? undefined : color().selected;
  };
  const press = createPressable({
    label: () => props.accessibilityLabel ?? props.label,
    disabled: () => Boolean(props.disabled),
    busy: () => Boolean(props.busy),
    selected: () => props.selected,
    expanded: () => props.expanded,
    focusRingKind: props.focusRingKind,
    hoverBackground: hover,
    pressedStyle: () =>
      props.exit === true || tone() === "link"
        ? undefined
        : { backgroundColor: hover() },
    onPress: () => {
      props.onPress();
    },
    onPressDown: () => props.onPressDown?.(),
    onPressUp: () => props.onPressUp?.(),
  });
  const waiting = shownWhile(
    () => props.busy === true && props.spinIcon !== true,
  );
  /** The shortcut's key as this platform writes it; nsh throws on a keystroke it does not know. */
  const shortcutLabel = (): string | undefined =>
    props.shortcut === undefined ? undefined : keymap.label(props.shortcut);
  const iconSize = (): number => props.iconSize ?? density().buttonIcon;
  const textTone = (): keyof typeof light => {
    if (tone() === "primary") {
      return "buttonInk";
    }
    if (tone() === "danger") {
      return "destructiveInk";
    }
    return press.hovered() && props.hoverTone
      ? props.hoverTone
      : (props.labelTone ?? "foreground");
  };
  return (
    <View
      onLongPress={props.picker.onLongPress}
      testID={props.testID}
      ref={(node) => {
        props.picker.ref(node);
        props.controlRef?.(node);
      }}
      role="button"
      focusable={props.focusable}
      hitSlop={touchSlop(props.style?.height ?? size())}
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      accessibilityState={press.accessibilityState()}
      tooltip={hint(props.tooltip, color)}
      onMouseEnter={() => {
        props.picker.onMouseEnter();
        press.onMouseEnter();
      }}
      onMouseLeave={() => {
        props.picker.onMouseLeave();
        press.onMouseLeave();
      }}
      onPress={press.press}
      onPressDown={props.onPressDown ? press.pressDown : undefined}
      onPressUp={props.onPressUp ? press.pressUp : undefined}
      hoverStyle={
        props.style?.glassEffect !== undefined ? undefined : press.hoverStyle()
      }
      activeStyle={
        props.style?.glassEffect !== undefined
          ? undefined
          : press.pressedStyle()
      }
      focusVisibleStyle={press.focusVisibleStyle()}
      style={{
        ...row,
        justifyContent: "center",
        gap: space[4],
        flexShrink: 0,
        height: size(),
        minWidth: size(),
        paddingHorizontal: props.iconOnly === true ? space[4] : space[8],
        borderWidth: outline() ? border.hair : 0,
        borderColor: props.selected === true ? color().ink : color().strong,
        backgroundColor: background(),
        borderRadius: radius.md,
        boxShadow: outline() ? shadow().control : undefined,
        opacity:
          props.disabled === true && props.dimDisabled !== false
            ? opacity.disabled
            : 1,
        cursor: press.interactive() ? "pointer" : "default",
        ...press.fade(),
        ...props.style,
      }}
    >
      <If when={props.icon !== undefined}>
        <If
          when={props.spinIcon}
          else={
            <If
              when={waiting()}
              else={
                <Icon
                  name={props.icon!}
                  tone={textTone()}
                  size={iconSize()}
                  testID={props.iconTestID}
                />
              }
            >
              <Spinner tone={textTone()} size={iconSize()} />
            </If>
          }
        >
          <SpinningIcon
            name={props.icon!}
            running={props.busy === true}
            tone={textTone()}
            size={iconSize()}
            testID={props.iconTestID}
          />
        </If>
      </If>
      <If when={props.iconOnly !== true}>
        <Label
          variant={props.labelVariant ?? "small"}
          weight={props.labelWeight ?? weight.medium}
          tone={textTone()}
          lines={1}
          style={{
            minWidth: 0,
            flexShrink: 1,
            textDecorationLine:
              tone() === "link" && press.hovered() ? "underline" : undefined,
            opacity: waiting() && props.icon === undefined ? 0 : 1,
          }}
        >
          {props.label}
        </Label>
      </If>
      <If when={waiting() && props.icon === undefined}>
        {/* No icon to take the place of: the spinner sits over the label, which keeps its
         * room so the button's width does not change. */}
        <View
          style={{
            position: "absolute",
            top: 0,
            bottom: 0,
            left: 0,
            right: 0,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Spinner tone={textTone()} size={iconSize()} />
        </View>
      </If>
      <If when={shortcutLabel()}>
        <Label
          variant="caption"
          tone={textTone()}
          style={{ opacity: opacity.disabled, marginLeft: space[4] }}
        >
          {shortcutLabel()}
        </Label>
      </If>
      <If when={props.end !== undefined}>
        <Icon
          name={props.end!}
          tone={
            tone() === "primary" || tone() === "danger" ? textTone() : "muted"
          }
          size={icon.sm}
        />
      </If>
    </View>
  );
}
