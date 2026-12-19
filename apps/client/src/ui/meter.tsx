import { View } from "nsh";
import { colors, type light } from "../components/theme";
import { space } from "../components/tokens";
import { corner, Skin } from "../components/window-style";

/** Keep small positive shares visible. The adjacent value stays exact. */
export function meterPercent(value: number, max: number): number {
  if (
    !Number.isFinite(value) ||
    !Number.isFinite(max) ||
    value <= 0 ||
    max <= 0
  ) {
    return 0;
  }
  return Math.min(100, Math.max(2, Math.round((value / max) * 100)));
}

/** Visual comparison within a labelled row. A share is not download progress. */
export function Meter(props: {
  value: number;
  max: number;
  tone: keyof typeof light;
}) {
  const c = colors();
  const skin = Skin();
  return (
    <View
      accessibilityElementsHidden
      style={{
        height: space[4],
        borderRadius: corner(skin(), "sm"),
        backgroundColor: c().surface,
        overflow: "hidden",
      }}
    >
      <View
        style={{
          height: space[4],
          width: `${meterPercent(props.value, props.max)}%`,
          backgroundColor: c()[props.tone],
        }}
      />
    </View>
  );
}
