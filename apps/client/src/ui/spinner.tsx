import {
  type MotionSpec,
  type TextStyle,
  cleanup,
  createMotion,
  Easing,
  effect,
  reduceMotion,
  untracked,
  View,
  type JSX,
} from "nsh";
import type { IconName } from "./icons";
import { colors, densityDefaults, type light } from "./theme";
import { Spinner as ElySpinner } from "ely/shadcn";
import { icon } from "./tokens";

import { motion } from "./motion";
import { Icon } from "./text";

const { rampDeg, rampMs, sustainFirstMs, sustainNextMs, finishLinearMs } =
  motion.spinAction;

/** First 18%: accelerates smoothly from rest to 600°/s (36° in 120 ms, quadratic). */
const spinRampUp: MotionSpec = {
  keyframes: { rotate: [0, rampDeg] },
  duration: rampMs,
  easing: Easing.quad,
};

/** Middle of the first turn at a steady 600°/s. */
const spinSustainFirst: MotionSpec = {
  keyframes: { rotate: [rampDeg, 360 - rampDeg] },
  duration: sustainFirstMs,
  easing: "linear",
};

/** Bridges a continuing turn linearly through 360° back to 0° without pausing. */
const spinFinishLinear: MotionSpec = {
  keyframes: { rotate: [360 - rampDeg, 360] },
  duration: finishLinearMs,
  easing: "linear",
};

/** Subsequent turns sustain at 600°/s until the action finishes. */
const spinSustainNext: MotionSpec = {
  keyframes: { rotate: [0, 360 - rampDeg] },
  duration: sustainNextMs,
  easing: "linear",
};

/** Last 18%: decelerates smoothly from 600°/s to rest on a whole turn (360°). */
const spinRampDown: MotionSpec = {
  keyframes: { rotate: [360 - rampDeg, 360] },
  duration: rampMs,
  easing: Easing.out(Easing.quad),
};

/** A spinner: turns for as long as it is drawn. Draw it through `shownWhile` (pending.ts). */
export function Spinner(props: {
  size?: number;
  tone?: keyof typeof light;
}): JSX.Element {
  const c = colors();
  const density = densityDefaults();
  const side = (): number => props.size ?? density().icon;
  const arcStyle = (): TextStyle => ({
    alignSelf: "center",
    flexShrink: 0,
    transform: [{ scale: side() / icon.md }],
    color: c()[props.tone ?? "ink"],
  });
  // ELY draws a 16 pt arc. Scale within the reserved slot for compact rows.
  return (
    <View
      accessibilityElementsHidden
      style={{
        width: side(),
        height: side(),
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
      }}
    >
      <ElySpinner label="" size="small" style={arcStyle()} />
    </View>
  );
}

/**
 * A button's own icon that stands for its action (refresh, check again): it starts turning
 * immediately on press, accelerates over the first ~18%, sustains at ~600°/s while running,
 * and decelerates over the last ~18% to land on a whole turn (at least 640 ms for one full
 * turn). Stays stationary when reduced motion is enabled.
 */
export function SpinningIcon(props: {
  name: IconName;
  running: boolean;
  size?: number;
  tone?: keyof typeof light;
  testID?: string;
}): JSX.Element {
  const spin = createMotion();
  let turning = false;
  let gone = false;
  const isGone = (): boolean => gone;

  async function runCycle(): Promise<void> {
    turning = true;
    try {
      const up = await spin.play(spinRampUp);
      if (!up.finished || gone || reduceMotion()) {
        return;
      }
      const first = await spin.play(spinSustainFirst);
      if (!first.finished || isGone() || reduceMotion()) {
        return;
      }

      while (untracked(() => props.running) && !reduceMotion()) {
        if (isGone()) {
          return;
        }
        const bridge = await spin.play(spinFinishLinear);
        if (!bridge.finished || isGone() || reduceMotion()) {
          return;
        }
        spin.reset();
        const next = await spin.play(spinSustainNext);
        if (!next.finished || isGone() || reduceMotion()) {
          return;
        }
      }

      await spin.play(spinRampDown);
    } finally {
      spin.reset();
      turning = false;
      if (!gone && untracked(() => props.running) && !reduceMotion()) {
        void runCycle();
      }
    }
  }

  effect(() => {
    if (props.running && !turning && !reduceMotion()) {
      void untracked(runCycle);
    }
  });
  cleanup(() => {
    gone = true;
    spin.stop();
  });
  return (
    <View style={spin.style}>
      <Icon
        name={props.name}
        size={props.size}
        tone={props.tone}
        testID={props.testID}
      />
    </View>
  );
}
