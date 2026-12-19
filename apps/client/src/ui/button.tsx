import { buttonFace, classic, corner, Skin } from "../components/window-style";
import type { ViewRef, ViewStyle } from "nsh";
import type { IconName } from "../components/icons";
import type { light, TextVariant } from "../components/theme";
import { View } from "nsh";
import { pickerTarget } from "../components/element-picker";
import { touchSlop } from "../components/menu";
import { shownWhile } from "../components/pending";
import { Spinner, SpinningIcon } from "../components/spinner";
import { colors, densityDefaults, row } from "../components/theme";
import {
  icon,
  opacity,
  shadow,
  sheen,
  space,
  weight,
} from "../components/tokens";
import { useText } from "../i18n";
import { createPressable } from "./behaviors";
import { Icon, Label } from "./text";
import { hint } from "./tooltip";

export { hint } from "./tooltip";

export function Button(props: {
  label: string;
  /** What a screen reader says when the label alone is ambiguous; `label` by default. */
  accessibilityLabel?: string;
  controlRef?: (node: ViewRef) => void;
  icon?: IconName;
  end?: IconName;
  iconOnly?: boolean;
  iconSize?: number;
  iconTestID?: string;
  tone?: "primary" | "plain" | "ghost" | "danger";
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
  /** The key that does the same, after the label (`⌘⏎` on a form's button). */
  shortcut?: string;
  /** One way out (Cancel, Close, Back): it takes no press state of its own, so the way on
   * stays the loud one (§12). */
  exit?: boolean;
  /** Keyboard focus ring placement; "inset" keeps the ring inside views flush against an edge. */
  focusRingKind?: "ring" | "inset";
  style?: ViewStyle;
  onPress: () => void;
  onPressDown?: () => void;
  onPressUp?: () => void;
}) {
  const color = colors();
  const skin = Skin();
  const density = densityDefaults();
  const size = (): number => props.size ?? density().button;
  const picker = pickerTarget("Button", "apps/client/src/ui/button.tsx");
  const primary = (): boolean => props.tone === "primary";
  const ghost = (): boolean => props.tone === "ghost";
  const press = createPressable({
    label: () => props.accessibilityLabel ?? props.label,
    disabled: () => Boolean(props.disabled),
    busy: () => Boolean(props.busy),
    selected: () => props.selected,
    expanded: () => props.expanded,
    focusRingKind: props.focusRingKind,
    hoverBackground: () => (primary() ? color().ink : color().selected),
    pressedStyle: () => pressed(),
    onPress: () => props.onPress(),
    onPressDown: () => props.onPressDown?.(),
    onPressUp: () => props.onPressUp?.(),
  });
  /** The fill and line a press takes: a primary button's ground one step off the resting one,
   * the others' line at its strongest. */
  const pressed = (): ViewStyle | undefined => {
    if (props.exit || ghost()) {
      return undefined;
    }
    if (classic(skin())) {
      return buttonFace(skin(), color(), primary(), true);
    }
    if (primary()) {
      return {
        backgroundColor: color().mutedInk,
        borderColor: color().mutedInk,
      };
    }
    return { borderColor: color().ink };
  };
  const waiting = shownWhile(() => !!props.busy && !props.spinIcon);
  const iconSize = (): number => props.iconSize ?? density().buttonIcon;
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
    | "chartCacheRead" =>
    primary()
      ? "buttonInk"
      : props.tone === "danger"
        ? "red"
        : press.hovered() && props.hoverTone
          ? props.hoverTone
          : (props.labelTone ?? "ink");
  return (
    <View
      {...picker}
      ref={(node) => {
        picker.ref(node);
        props.controlRef?.(node);
      }}
      role="button"
      hitSlop={touchSlop(props.style?.height ?? size())}
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      accessibilityState={press.accessibilityState()}
      tooltip={hint(props.tooltip, color)}
      onMouseEnter={press.onMouseEnter}
      onMouseLeave={press.onMouseLeave}
      onPress={press.press}
      onPressDown={props.onPressDown ? press.pressDown : undefined}
      onPressUp={props.onPressUp ? press.pressUp : undefined}
      hoverStyle={press.hoverStyle()}
      activeStyle={press.pressedStyle()}
      focusVisibleStyle={press.focusVisibleStyle()}
      style={{
        ...row,
        justifyContent: "center",
        gap: space[4],
        flexShrink: 0,
        height: size(),
        minWidth: size(),
        paddingHorizontal: props.iconOnly ? space[4] : space[8],
        borderWidth: ghost() ? 0 : 1,
        borderColor: props.selected
          ? color().ink
          : primary()
            ? color().brand
            : color().border,
        // A primary button's ground is the brand: one of the three places it shows (DESIGN §3).
        // A ghost button is bare text on whatever it sits on.
        backgroundColor: primary()
          ? color().brand
          : props.selected
            ? color().selected
            : ghost()
              ? undefined
              : color().canvas,
        borderRadius: corner(skin(), "md"),
        // A button stands a hair above what it sits on (DESIGN §8): the primary one takes the
        // light on its face, a boxed one a contact shadow. A chosen one is pressed in, and a
        // ghost has no box to lift. A classic skin draws its own face (`buttonFace`), a bevel
        // or a gradient, and takes neither.
        backgroundImage: primary() && !classic(skin()) ? sheen : undefined,
        boxShadow: classic(skin())
          ? undefined
          : primary()
            ? shadow().primary
            : ghost() || props.selected
              ? undefined
              : shadow().control,
        opacity:
          props.disabled && props.dimDisabled !== false ? opacity.disabled : 1,
        cursor: press.interactive() ? "pointer" : "default",
        ...press.fade(),
        ...(!ghost()
          ? buttonFace(
              skin(),
              color(),
              primary(),
              !!props.selected,
              press.hovered(),
            )
          : {}),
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
            running={!!props.busy}
            tone={textTone()}
            size={iconSize()}
          />
        </If>
      </If>
      <If when={!props.iconOnly}>
        <Label
          variant={props.labelVariant ?? "small"}
          weight={
            props.labelWeight ??
            (props.selected ? weight.strong : weight.regular)
          }
          tone={textTone()}
          style={{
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
      <If when={props.shortcut}>
        <Label
          variant="caption"
          tone={textTone()}
          style={{ opacity: opacity.disabled, marginLeft: space[4] }}
        >
          {props.shortcut}
        </Label>
      </If>
      <If when={props.end !== undefined}>
        <Icon
          name={props.end!}
          tone={primary() ? "buttonInk" : "muted"}
          size={icon.sm}
        />
      </If>
    </View>
  );
}

interface NavigationButtonProps {
  onPress: () => void;
  disabled?: boolean;
  size?: number;
  iconSize?: number;
  /** Replaces the default glyph, such as an arrow on desktop task pages. */
  icon?: IconName;
  style?: ViewStyle;
}

export function BackButton(props: NavigationButtonProps) {
  const text = useText();
  return (
    <Button
      label={text("back")}
      icon={props.icon ?? "back"}
      iconOnly
      tone="ghost"
      exit
      onPress={props.onPress}
      disabled={props.disabled}
      size={props.size}
      iconSize={props.iconSize}
      style={props.style}
    />
  );
}

export function CloseButton(props: NavigationButtonProps) {
  const text = useText();
  return (
    <Button
      label={text("close")}
      icon={props.icon ?? "close"}
      iconOnly
      tone="ghost"
      exit
      onPress={props.onPress}
      disabled={props.disabled}
      size={props.size}
      iconSize={props.iconSize}
      style={props.style}
    />
  );
}
