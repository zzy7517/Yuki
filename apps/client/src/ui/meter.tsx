import { View, type JSX } from "nsh";
import { colors, type light } from "./theme";
import { radius, space } from "./tokens";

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
  /** Use the exact fraction on a shared quantitative scale. */
  linear?: boolean;
}): JSX.Element {
  const c = colors();
  return (
    <View
      accessibilityElementsHidden
      style={{
        height: space[4],
        borderRadius: radius.sm,
        backgroundColor: props.linear === true ? c().border : c().surface,
        overflow: "hidden",
      }}
    >
      <View
        style={{
          height: space[4],
          width: `${props.linear === true && props.max > 0 ? Math.min(1, Math.max(0, props.value / props.max)) * 100 : meterPercent(props.value, props.max)}%`,
          backgroundColor: c()[props.tone],
        }}
      />
    </View>
  );
}
