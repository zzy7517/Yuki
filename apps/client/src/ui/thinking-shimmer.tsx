import {
  type TextStyle,
  createMotion,
  effect,
  reduceMotion,
  View,
  type JSX,
} from "nsh";

import type { TextVariant } from "./theme";
import { Label } from "./text";

const shimmerDuration = 1400;

/**
 * Monochrome shimmer label aligned with Tone UI v1.3 (`ToneThinkingShimmer`):
 * calm opacity breath for live AI reasoning and tool-execution status labels;
 * holds steady when `reduceMotion()` is enabled.
 */
export function ThinkingShimmer(props: {
  text: string;
  active?: boolean;
  variant?: TextVariant;
  lines?: number;
  style?: TextStyle;
}): JSX.Element {
  const pulse = createMotion();
  effect(() => {
    if (props.active === false || reduceMotion()) {
      pulse.stop();
      return;
    }
    void pulse.play(
      {
        keyframes: { opacity: [1, 0.8, 1] },
        duration: shimmerDuration,
      },
      { iterations: "infinite" },
    );
  });
  return (
    <View style={props.active === false ? undefined : pulse.style}>
      <Label
        variant={props.variant ?? "caption"}
        tone="muted"
        lines={props.lines}
        style={props.style}
      >
        {props.text}
      </Label>
    </View>
  );
}
