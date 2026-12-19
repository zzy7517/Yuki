import type { AccessibilityRole, AccessibilityState, ViewStyle } from "nsh";
import { signal } from "nsh";
import { canHover } from "../../components/menu";
import { hoverFade, pressFade } from "../../components/motion";
import { colors, focusRing } from "../../components/theme";

interface PressableOptions {
  role?: AccessibilityRole;
  label?: () => string | undefined;
  description?: () => string | undefined;
  disabled?: () => boolean;
  busy?: () => boolean;
  selected?: () => boolean | undefined;
  expanded?: () => boolean | undefined;
  checked?: () => boolean | "mixed" | undefined;
  focusRingKind?: "ring" | "inset";
  hoverBackground?: () => string | undefined;
  /** What it becomes while pressed, such as a deeper line or a lighter fill; nothing when it
   * takes no press state (a cancel, a close: §12). */
  pressedStyle?: () => ViewStyle | undefined;
  onPress?: () => void;
  onPressDown?: () => void;
  onPressUp?: () => void;
}

/**
 * Atomic pressable interaction behavior: unifies hover tracking (respecting pointer capability),
 * keyboard focus rings, ARIA accessibility state, and disabled/busy press suppression.
 */
export function createPressable(options: PressableOptions): {
  hovered: () => boolean;
  disabled: () => boolean;
  busy: () => boolean;
  interactive: () => boolean;
  press: () => void;
  pressDown: () => void;
  pressUp: () => void;
  accessibilityState: () => AccessibilityState;
  hoverStyle: () => ViewStyle | undefined;
  focusVisibleStyle: () => ViewStyle;
  fade: () => ViewStyle;
  pressedStyle: () => ViewStyle | undefined;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
  viewProps: () => {
    hoverStyle: ViewStyle | undefined;
    activeStyle: ViewStyle | undefined;
    focusVisibleStyle: ViewStyle;
    onPressUp?: (() => void) | undefined;
    onPressDown?: (() => void) | undefined;
    role: AccessibilityRole;
    accessibilityLabel: string | undefined;
    accessibilityDescription: string | undefined;
    accessibilityState: AccessibilityState;
    onMouseEnter: () => void;
    onMouseLeave: () => void;
    onPress: () => void;
  };
} {
  const c = colors();
  const hovered = signal(false);
  const disabled = (): boolean => Boolean(options.disabled?.());
  const busy = (): boolean => Boolean(options.busy?.());
  const interactive = (): boolean =>
    !disabled() && !busy() && Boolean(options.onPress);

  const accessibilityState = (): AccessibilityState => ({
    disabled: disabled(),
    busy: busy(),
    selected: options.selected?.(),
    expanded: options.expanded?.(),
    checked: options.checked?.(),
  });

  const press = (): void => {
    if (interactive()) {
      options.onPress?.();
    }
  };
  const pressDown = (): void => {
    if (interactive()) {
      options.onPressDown?.();
    }
  };
  const pressUp = (): void => {
    options.onPressUp?.();
  };

  const hoverStyle = (): ViewStyle | undefined => {
    if (!canHover || !interactive()) {
      return undefined;
    }
    const bg = options.hoverBackground
      ? options.hoverBackground()
      : c().selected;
    return bg ? { backgroundColor: bg } : undefined;
  };

  const focusVisibleStyle = (): ViewStyle =>
    focusRing(c(), options.focusRingKind ?? "ring");
  const onMouseEnter = (): void => hovered.set(canHover);
  const onMouseLeave = (): void => hovered.set(false);

  /**
   * The fade of its ground and lines as the pointer comes on it and leaves it, and as it is
   * pressed, for its own `style`; a pressed state says its own, longer duration.
   */
  const fade = (): ViewStyle => hoverFade();
  const pressedStyle = (): ViewStyle | undefined => {
    if (!interactive()) {
      return undefined;
    }
    const style = options.pressedStyle?.();
    return style === undefined ? undefined : pressFade(style);
  };

  return {
    hovered: (): boolean => hovered() && interactive(),
    disabled,
    busy,
    interactive,
    press,
    pressDown,
    pressUp,
    accessibilityState,
    hoverStyle,
    focusVisibleStyle,
    fade,
    pressedStyle,
    onMouseEnter,
    onMouseLeave,
    viewProps: (): {
      hoverStyle: ViewStyle | undefined;
      activeStyle: ViewStyle | undefined;
      focusVisibleStyle: ViewStyle;
      onPressUp?: (() => void) | undefined;
      onPressDown?: (() => void) | undefined;
      role: AccessibilityRole;
      accessibilityLabel: string | undefined;
      accessibilityDescription: string | undefined;
      accessibilityState: AccessibilityState;
      onMouseEnter: () => void;
      onMouseLeave: () => void;
      onPress: () => void;
    } => ({
      role: options.role ?? ("button" as AccessibilityRole),
      accessibilityLabel: options.label?.(),
      accessibilityDescription: options.description?.(),
      accessibilityState: accessibilityState(),
      onMouseEnter,
      onMouseLeave,
      onPress: press,
      ...(options.onPressDown ? { onPressDown: pressDown } : {}),
      ...(options.onPressUp ? { onPressUp: pressUp } : {}),
      hoverStyle: hoverStyle(),
      activeStyle: pressedStyle(),
      focusVisibleStyle: focusVisibleStyle(),
    }),
  };
}
