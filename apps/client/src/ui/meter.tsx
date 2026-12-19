import { View } from "nsh";
import { colors, type light } from "../components/theme";
import { space } from "../components/tokens";
import { corner, Skin } from "../components/window-style";

/** Keep small positive shares visible. The adjacent value stays exact. */
export function meterPercent(value: number, max: number) {
  if (
    !Number.isFinite(value) ||
    !Number.isFinite(max) ||
    value <= 0 ||
    max <= 0
  )
    return 0;
  return Math.min(100, Math.max(2, Math.round((value / max) * 100)));
}

/** Visual comparison within a labelled row. A share is not download progress. */
export function Meter(props: {
  value: number;
  max: number;
  tone: keyof typeof light;
  /** Use the exact fraction on a shared quantitative scale. */
  linear?: boolean;
}) {
  const c = colors();
  const skin = Skin();
  return (
    <View
      accessibilityElementsHidden
      style={{
        height: space[4],
        borderRadius: corner(skin(), "sm"),
        backgroundColor: props.linear ? c().border : c().surface,
        overflow: "hidden",
      }}
    >
      <View
        style={{
          height: space[4],
          width: `${props.linear && props.max > 0 ? Math.min(1, Math.max(0, props.value / props.max)) * 100 : meterPercent(props.value, props.max)}%`,
          backgroundColor: c()[props.tone],
        }}
      />
    </View>
  );
}
