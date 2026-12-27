import {
  type JSX,
  type ViewStyle,
  cleanup,
  createMotion,
  effect,
  Image,
  reduceMotion,
  signal,
  untracked,
  View,
} from "nsh";

import { motion } from "./motion";
import { colors, fill } from "./theme";
import { hint } from "./tooltip";

export type ProgressRingSize = "xs" | "sm" | "md" | "lg";

export type ProgressRingTone =
  | "neutral"
  | "accent"
  | "info"
  | "success"
  | "warning"
  | "destructive"
  | "completion"
  | "usage";

/** Tone UI optical ring presets (`ToneProgressRing`: xs 16 / sm 24 / md 42 / lg 64). */
const ringMetrics: Record<ProgressRingSize, { px: number; stroke: number }> = {
  xs: { px: 16, stroke: 1.5 },
  sm: { px: 24, stroke: 1.5 },
  md: { px: 42, stroke: 2 },
  lg: { px: 64, stroke: 2.5 },
};

/** Keep the shorter arc visible and fade the longer arc in or out as the reading changes. */
export function crossfade(
  from: number,
  to: number,
): { under: number; over: number; fade: [number, number] } {
  const grew = to > from;
  return {
    under: Math.min(from, to),
    over: Math.max(from, to),
    fade: [grew ? 0 : 1, grew ? 1 : 0] as [number, number],
  };
}

function resolveTone(
  tone: ProgressRingTone,
  pct: number,
): Exclude<ProgressRingTone, "completion" | "usage"> {
  if (tone === "completion") {
    if (pct >= 75) {
      return "success";
    }
    if (pct >= 40) {
      return "warning";
    }
    return "destructive";
  }
  if (tone === "usage") {
    if (pct >= 90) {
      return "destructive";
    }
    if (pct >= 70) {
      return "warning";
    }
    return "neutral";
  }
  return tone;
}

function ringSvg(
  box: number,
  strokeWidth: number,
  parts: { track?: string; arc?: { color: string; fraction: number } },
): string {
  const center = box / 2;
  const radius = Math.max(1, (box - strokeWidth) / 2);
  const circumference = 2 * Math.PI * radius;
  const length = (parts.arc?.fraction ?? 0) * circumference;
  const base = `<circle cx="${center}" cy="${center}" r="${radius}" fill="none" stroke-width="${strokeWidth}"`;
  const track =
    parts.track !== undefined && parts.track !== ""
      ? `${base} stroke="${parts.track}" stroke-opacity="0.18"/>`
      : "";
  const arc =
    parts.arc && length > 0
      ? `<g transform="rotate(-90 ${center} ${center})">${base} stroke="${parts.arc.color}" stroke-linecap="round" stroke-dasharray="${length} ${circumference}"/></g>`
      : "";
  return `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${box} ${box}">${track}${arc}</svg>`,
  )}`;
}

/**
 * Calibrated optical circular progress ring adapted from Tone UI `ToneProgressRing`
 * (`/r/tone/api/progress-ring.md`) for nsh's cross-platform renderer.
 */
export function ProgressRing(props: {
  value: number;
  max?: number;
  size?: ProgressRingSize;
  tone?: ProgressRingTone;
  strokeWidth?: number;
  label?: string;
  tooltip?: string;
  style?: ViewStyle;
  children?: JSX.Element;
}): JSX.Element {
  const c = colors();
  const metric = (): { px: number; stroke: number } =>
    ringMetrics[props.size ?? "md"];
  const box = (): number => metric().px;
  const stroke = (): number => props.strokeWidth ?? metric().stroke;
  const max = (): number =>
    props.max !== undefined && Boolean(props.max) && props.max > 0
      ? props.max
      : 100;
  const fraction = (): number => Math.min(1, Math.max(0, props.value / max()));
  const pct = (): number => Math.round(fraction() * 100);

  const strokeColor = (): string => {
    const resolved = resolveTone(props.tone ?? "neutral", pct());
    if (resolved === "accent") {
      return c().brand;
    }
    if (resolved === "info") {
      return c().blue;
    }
    if (resolved === "success") {
      return c().green;
    }
    if (resolved === "warning") {
      return c().warning;
    }
    if (resolved === "destructive") {
      return c().red;
    }
    return c().mutedInk;
  };

  const track = (): string => ringSvg(box(), stroke(), { track: c().ink });
  const arcImage = (f: number): string =>
    ringSvg(box(), stroke(), {
      arc: { color: strokeColor(), fraction: f },
    });

  const under = signal(untracked(fraction));
  const over = signal(untracked(fraction));
  const fade = createMotion();
  const fading = signal(false);
  let shown = untracked(fraction);
  let runs = 0;

  effect(() => {
    const to = fraction();
    if (to === shown) {
      return;
    }
    const run = ++runs;
    const from = shown;
    shown = to;
    if (reduceMotion()) {
      fading.set(false);
      under.set(to);
      over.set(to);
      return;
    }
    const steps = crossfade(from, to);
    fade.opacity.set(steps.fade[0]);
    fading.set(true);
    if (steps.over !== from) {
      over.set(steps.over);
    }
    if (steps.under !== from) {
      under.set(steps.under);
    }
    void fade
      .play({
        keyframes: { opacity: steps.fade },
        duration: motion.ring,
        easing: steps.fade[0] === 0 ? motion.open : motion.close,
      })
      .then(({ finished }) => {
        if (run !== runs || !finished) {
          return;
        }
        under.set(to);
        over.set(to);
        fading.set(false);
      });
  });
  cleanup(() => {
    fade.stop();
  });

  return (
    <View
      role={
        props.label !== undefined && props.label !== ""
          ? "progressbar"
          : undefined
      }
      accessibilityLabel={props.label}
      accessibilityValue={
        props.label !== undefined && props.label !== ""
          ? { min: 0, max: max(), now: Math.round(fraction() * max()) }
          : undefined
      }
      tooltip={
        props.tooltip !== undefined && props.tooltip !== ""
          ? hint(props.tooltip, c)
          : undefined
      }
      style={{
        // design-value: optical size preset from Tone UI ToneProgressRing (xs 16 / sm 24 / md 42 / lg 64)
        width: box(),
        // design-value: optical size preset from Tone UI ToneProgressRing (xs 16 / sm 24 / md 42 / lg 64)
        height: box(),
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
        ...props.style,
      }}
    >
      <Image src={track()} fadeDuration={0} style={fill} />
      <Image src={arcImage(under())} fadeDuration={0} style={fill} />
      <If when={fading()}>
        <Image
          src={arcImage(over())}
          fadeDuration={0}
          style={{ ...fill, opacity: fade.opacity }}
        />
      </If>
      {props.children}
    </View>
  );
}
