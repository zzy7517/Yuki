import {
  type ViewStyle,
  createMotion,
  effect,
  reduceMotion,
  View,
  type JSX,
} from "nsh";

import { colors } from "./theme";
import { radius, space } from "./tokens";
import { uiText } from "../i18n";

export type ProgressTone =
  | "neutral"
  | "info"
  | "success"
  | "warning"
  | "danger";

const indeterminateDuration = 1200;
const indeterminateWidth = "40%";

/**
 * Capsule progress bar aligned with Tone UI v1.3 (`ToneProgress`):
 * rounded capsule track, semantic tones, determinate and reduced-motion-aware indeterminate modes.
 */
export function Progress(props: {
  /** Percentage 0–100; omit for indeterminate mode. */
  value?: number;
  label?: string;
  tone?: ProgressTone;
  monochrome?: boolean;
  style?: ViewStyle;
}): JSX.Element {
  const c = colors();
  const indeterminate = (): boolean => props.value === undefined;
  const clamped = (): number => Math.max(0, Math.min(100, props.value ?? 0));
  const fillColor = (): string => {
    if (props.monochrome === true) {
      return c().ink;
    }
    switch (props.tone ?? "info") {
      case "neutral":
        return c().ink;
      case "success":
        return c().green;
      case "warning":
        return c().warning;
      case "danger":
        return c().red;
      case "info":
      default:
        return c().blue;
    }
  };
  const pulse = createMotion();
  effect(() => {
    if (!indeterminate() || reduceMotion()) {
      pulse.stop();
      return;
    }
    void pulse.play(
      {
        keyframes: { opacity: [0.35, 0.9, 0.35] },
        duration: indeterminateDuration,
      },
      { iterations: "infinite" },
    );
  });
  return (
    <View
      role="progressbar"
      accessibilityLabel={props.label ?? uiText("downloadProgress")}
      accessibilityValue={
        indeterminate() ? undefined : { min: 0, max: 100, now: clamped() }
      }
      style={{
        height: space[4],
        borderRadius: radius.pill,
        overflow: "hidden",
        backgroundColor: c().selected,
        ...props.style,
      }}
    >
      <View
        style={{
          height: space[4],
          borderRadius: radius.pill,
          width: indeterminate() ? indeterminateWidth : `${clamped()}%`,
          backgroundColor: fillColor(),
          ...(indeterminate() ? pulse.style : {}),
        }}
      />
    </View>
  );
}

/** Backwards-compatible wrapper for download/clone progress bars that hide while value is absent. */
export function DownloadProgressBar(props: {
  value?: number;
  monochrome?: boolean;
}): JSX.Element {
  return (
    <If when={props.value !== undefined}>
      <Progress value={props.value} monochrome={props.monochrome} />
    </If>
  );
}
