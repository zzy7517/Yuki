import {
  type TextStyle,
  cleanup,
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
 * Live tool status pulses quietly and stays readable at rest with reduced motion.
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
  cleanup(() => {
    pulse.stop();
  });
  return (
    <View
      style={props.active === false || reduceMotion() ? undefined : pulse.style}
    >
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
