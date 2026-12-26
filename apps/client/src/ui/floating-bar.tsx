import type { JSX, ViewStyle } from "nsh";
import { View } from "nsh";
import { touchScreen } from "../components/pointer";
import { colors, row } from "../components/theme";
import {
  border,
  control,
  icon,
  radius,
  shadow,
  space,
  weight,
} from "../components/tokens";
import { createDismissable } from "./behaviors";
import { Button } from "./button";
import { Label } from "./text";

const floatingBarHeight = 40;

/**
 * Floating or inline batch action bar aligned with Tone UI v1.3 (`ToneFloatingBar`):
 * opaque elevated surface, rolling selection count, Escape dismissal, and action slot.
 */
export function FloatingBar(props: {
  /** Number of selected items; when provided alongside `label`, renders a rolling count or label. */
  count: number;
  /** Accessible / displayed summary text (e.g. "3 selected"). */
  label: string;
  /** Render inline as a full-width strip instead of floating above the bottom edge. */
  inline?: boolean;
  leading?: JSX.Element;
  clearLabel?: string;
  onClear?: () => void;
  children?: JSX.Element;
  style?: ViewStyle;
}) {
  const c = colors();
  createDismissable({
    enabled: () => !props.inline && props.count > 0 && Boolean(props.onClear),
    onDismiss: () => props.onClear?.(),
  });
  if (props.inline) {
    return (
      <View
        role="region"
        accessibilityLabel={props.label}
        style={{
          ...row,
          minHeight: touchScreen ? control.touch : space[32],
          gap: space[8],
          paddingHorizontal: space[12],
          paddingVertical: space[4],
          borderBottomWidth: border.hair,
          borderColor: c().border,
          backgroundColor: c().surface,
          ...props.style,
        }}
      >
        {props.leading}
        <Label
          variant="small"
          tone="muted"
          style={{ flex: 1, minWidth: 0 }}
          lines={1}
        >
          {props.label}
        </Label>
        {props.children}
      </View>
    );
  }
  return (
    <View
      style={{
        position: "absolute",
        left: 0,
        right: 0,
        bottom: space[16],
        alignItems: "center",
        pointerEvents: "none",
      }}
    >
      <View
        role="region"
        accessibilityLabel={props.label}
        style={{
          ...row,
          alignItems: "center",
          gap: space[8],
          height: floatingBarHeight,
          paddingLeft: space[12],
          paddingRight: space[8],
          borderRadius: radius.lg,
          borderWidth: border.hair,
          borderColor: c().border,
          backgroundColor: c().canvas,
          boxShadow: shadow().popover,
          pointerEvents: "auto",
          ...props.style,
        }}
      >
        {props.leading}
        <Label variant="small" weight={weight.strong}>
          {props.label}
        </Label>
        <If when={props.onClear && props.clearLabel}>
          <Button
            label={props.clearLabel!}
            icon="close"
            iconOnly
            iconSize={icon.md}
            tone="ghost"
            exit
            size={control.sm}
            onPress={() => props.onClear?.()}
          />
        </If>
        <If when={props.children}>
          <View
            style={{
              width: border.hair,
              height: space[16],
              backgroundColor: c().border,
            }}
          />
          {props.children}
        </If>
      </View>
    </View>
  );
}
