import { type JSX, type ViewStyle, signal, View } from "nsh";
import type { IconName } from "./icons";
import { type light, colors, focusRing, grow, row, Screen } from "./theme";

import { pickerTarget } from "./element-picker";
import {
  inSheet,
  MenuFrame,
  menuPresentation,
  MenuRow,
  MenuSub,
} from "./menu-frame";
import { canHover, touchRow, touchScreen, touchSlop } from "./pointer";

import {
  control,
  icon,
  opacity,
  radius,
  shadow,
  space,
  weight,
} from "./tokens";
import { useText } from "../i18n";
import { Button } from "./button";
import { Icon, Label } from "./text";

/** A menu's width, unless its caller says. */
const menuWidth = 172;
/** A choice's row in a phone sheet, and in a menu. */
const sheetRowHeight = 52;
const checkRowHeight = 32;
/** A phone action menu stays at least half the screen high. */
const menuSheetMinHeight = "50%";

/**
 * Adaptive action menu: phone bottom sheet (full width, grabber, 52pt rows) or desktop/tablet
 * anchored popup, with keyboard focus ring on its trigger.
 */
export function ActionMenu(props: {
  label: string;
  value?: string | (() => string);
  /** Drawn before the value, such as a status glyph. */
  leading?: JSX.Element;
  /** The colour of the value and its caret. */
  valueTone?: keyof typeof light;
  truncateValue?: boolean;
  triggerStyle?: ViewStyle;
  /** The trigger's hover, for a trigger on a row whose own hover is the default one. */
  triggerHoverStyle?: ViewStyle;
  /** The size of the "more" glyph of a menu without a value. */
  iconSize?: number;
  /** The glyph of a menu without a value, where the "more" sign would not say what it holds: a
   * filter, a view, a sort. */
  icon?: IconName;
  /** As a sheet: a title row with a close button under the grabber. */
  sheetTitle?: string;
  /** Without the caret after the value, or without the fallback "more" glyph when `leading` draws the trigger. */
  noCaret?: boolean;
  /** As a popup: its width, and room above and below its rows (the design's tablet menus). The
   * corner and the shadow of what floats are every menu's (`MenuFrame`). */
  popupWidth?: number;
  /** Horizontal alignment of the desktop/tablet popup relative to its trigger (default `"end"`). */
  align?: "start" | "end";
  lifted?: boolean;
  disabled?: boolean;
  /** What it says while it has no options: pass it only then. */
  empty?: string;
  children?: JSX.Element;
}): JSX.Element {
  const c = colors();
  const picker = pickerTarget("ActionMenu", "apps/client/src/ui/menu.tsx");
  const text = useText();
  const open = signal(false);
  const value = (): string | undefined =>
    typeof props.value === "function" ? props.value() : props.value;
  const hasValue = (): boolean => (value() ?? "") !== "";
  const showIcon = (): boolean =>
    hasValue()
      ? props.noCaret !== true
      : props.icon !== undefined ||
        props.leading === undefined ||
        props.noCaret !== true;
  const ground = (): string | undefined => {
    if (props.disabled !== true && open()) {
      return c().selected;
    }
    return hasValue() ? c().input : undefined;
  };
  const pressed = (): boolean =>
    open() && !hasValue() && props.triggerStyle?.borderWidth === undefined;
  const layout = Screen();
  const titled = (): boolean =>
    menuPresentation(layout()) === "sheet" &&
    props.sheetTitle !== undefined &&
    props.sheetTitle !== "";
  return (
    <MenuFrame
      align={props.align ?? "end"}
      disabled={props.disabled}
      empty={props.empty}
      open={titled() ? open() : undefined}
      onOpenChange={(next) => {
        open.set(next);
      }}
      sheetStyle={{ minHeight: menuSheetMinHeight }}
      popupStyle={{
        width: props.popupWidth ?? menuWidth,
        paddingVertical: space[4],
      }}
      sheetHeader={
        <If when={props.sheetTitle}>
          <View
            style={{
              ...row,
              height: control.touch,
              paddingLeft: space[16],
              paddingRight: space[8],
            }}
          >
            <Label weight={weight.strong} lines={1} style={grow}>
              {props.sheetTitle}
            </Label>
            <Button
              label={text("close")}
              icon="close"
              iconOnly
              iconSize={icon.md}
              tone="ghost"
              size={control.lg}
              onPress={() => {
                open.set(false);
              }}
            />
          </View>
        </If>
      }
      trigger={
        <View
          {...picker}
          // A button by name on a phone too, where the popover's own wrapper around the trigger
          // carries no name of the trigger's (an icon-only "more" had none at all).
          role="button"
          accessibilityLabel={props.label}
          accessibilityState={{ disabled: props.disabled }}
          hitSlop={touchSlop(props.triggerStyle?.height ?? control.lg)}
          hoverStyle={
            canHover && props.disabled !== true
              ? (props.triggerHoverStyle ?? { backgroundColor: c().selected })
              : undefined
          }
          focusVisibleStyle={focusRing(c())}
          style={{
            ...row,
            justifyContent: hasValue() ? "space-between" : "center",
            minWidth: space[32],
            height: control.lg,
            paddingHorizontal: space[8],
            gap: space[8],
            cursor: props.disabled === true ? "default" : "pointer",
            opacity: props.disabled === true ? opacity.disabled : undefined,
            borderWidth: hasValue() ? 1 : 0,
            borderColor: c().strong,
            boxShadow: hasValue() ? shadow().control : undefined,
            borderRadius: radius.md,
            ...(pressed()
              ? {
                  outlineWidth: 1,
                  outlineStyle: "solid" as const,
                  outlineColor: c().strong,
                  outlineOffset: -1,
                }
              : {}),
            backgroundColor: ground(),
            ...props.triggerStyle,
          }}
        >
          {props.leading}
          <If when={value()}>
            <Label
              variant="small"
              tone={props.valueTone}
              lines={props.truncateValue === true ? 1 : undefined}
              style={
                props.truncateValue === true || Boolean(props.leading)
                  ? { flex: 1, minWidth: 0 }
                  : undefined
              }
            >
              {value()}
            </Label>
          </If>
          <If when={showIcon()}>
            <Icon
              name={hasValue() ? "down" : (props.icon ?? "more")}
              size={
                hasValue()
                  ? props.valueTone
                    ? icon.md
                    : icon.sm
                  : (props.iconSize ?? icon.md)
              }
              tone={props.valueTone}
            />
          </If>
        </View>
      }
    >
      {props.children}
    </MenuFrame>
  );
}

/** An item's row in an action menu: 52 in a phone's sheet, the design's 32 in a roomy popup,
 * else a compact 32 (44 under a finger). */
function itemStyle(roomy: boolean): ViewStyle {
  const c = colors();
  return inSheet()
    ? {
        ...row,
        minHeight: sheetRowHeight,
        paddingHorizontal: space[16],
        gap: space[12],
        borderTopWidth: 1,
        borderColor: c().border,
      }
    : roomy
      ? {
          ...row,
          minHeight: touchScreen ? touchRow : space[32],
          paddingHorizontal: space[12],
          gap: space[8],
        }
      : {
          ...row,
          minHeight: touchScreen ? touchRow : checkRowHeight,
          paddingHorizontal: space[12],
          gap: space[8],
        };
}

export function ActionItem(props: {
  label: string;
  /** Muted text at the end of the row, such as a count. */
  detail?: string;
  /** The design's tablet menu row: `body` text in a 32px row. */
  roomy?: boolean;
  disabled?: boolean;
  checked?: boolean | (() => boolean);
  multiple?: boolean;
  tone?: "red";
  onSelect: () => void;
}): JSX.Element {
  const checked = (): boolean | undefined =>
    typeof props.checked === "function" ? props.checked() : props.checked;
  return (
    <MenuRow
      label={props.label}
      disabled={props.disabled}
      closeOnSelect={props.multiple !== true}
      role={
        checked() === undefined || props.multiple === true
          ? "menuitem"
          : "menuitemradio"
      }
      checked={checked()}
      style={itemStyle(props.roomy === true)}
      onSelect={props.onSelect}
    >
      <Label
        variant={props.roomy === true ? "body" : "small"}
        weight={checked() === true ? weight.medium : weight.regular}
        tone={props.disabled === true ? "muted" : props.tone}
        style={{ flex: 1 }}
      >
        {props.label}
      </Label>
      <If when={props.detail}>
        <Label variant="small" tone="muted" style={{ flexShrink: 0 }}>
          {props.detail}
        </Label>
      </If>
      <If when={checked()}>
        <Icon name="check" size={icon.sm} />
      </If>
    </MenuRow>
  );
}

/** A decision with its current value on the root row and choices in a submenu. */
export function ActionSub(props: {
  /** Names the page; unique in its menu. */
  id: string;
  label: string;
  /** The value chosen, after the label; the row then reads as the answer. */
  value?: string | (() => string);
  disabled?: boolean;
  children?: JSX.Element;
}): JSX.Element {
  const value = (): string | undefined =>
    typeof props.value === "function" ? props.value() : props.value;
  return (
    <MenuSub
      id={props.id}
      title={props.label}
      trigger={(open) => (
        <MenuRow
          label={props.label}
          description={value()}
          disabled={props.disabled}
          closeOnSelect={false}
          style={itemStyle(false)}
          onSelect={open}
        >
          <Label variant="small" style={{ flex: 1 }}>
            {props.label}
          </Label>
          <If when={value()}>
            {(inputValue) => (
              <Label
                variant="small"
                tone="muted"
                lines={1}
                style={{ flexShrink: 1 }}
              >
                {inputValue()}
              </Label>
            )}
          </If>
          <Icon name="right" size={icon.sm} tone="muted" />
        </MenuRow>
      )}
    >
      {props.children}
    </MenuSub>
  );
}
