import type { ViewStyle } from "nsh";
import { View } from "nsh";
import { colors, row } from "../components/theme";
import { border, radius, space } from "../components/tokens";
import { Label } from "./text";

/**
 * Keyboard shortcut hint aligned with Tone UI v1.3 (`ToneKbd`, incl. flattened `plain` variant
 * for inside inputs/menus without nested keycap boxes).
 */
export function Kbd(props: {
  keys: string;
  variant?: "keycap" | "plain";
  style?: ViewStyle;
}) {
  const c = colors();
  const plain = () => props.variant === "plain";
  return (
    <View
      accessibilityElementsHidden
      style={{
        ...row,
        justifyContent: "center",
        flexShrink: 0,
        ...(plain()
          ? {}
          : {
              paddingHorizontal: space[4],
              paddingVertical: space[1],
              borderRadius: radius.sm,
              borderWidth: border.hair,
              borderColor: c().border,
              backgroundColor: c().surface,
            }),
        ...props.style,
      }}
    >
      <Label variant="caption" tone="muted" mono>
        {props.keys}
      </Label>
    </View>
  );
}
