import type { light } from "./theme";
import type { MotionSpec } from "nsh";
import { cleanup, createMotion, effect, Image, reduceMotion, View } from "nsh";
import { motion } from "./motion";
import { icon, radius, space } from "./tokens";

export const dotSize = space[8];

const spinSpec: MotionSpec = {
  keyframes: { rotate: [0, 360] },
  duration: motion.spin,
  easing: "linear",
};

/** The mark never changes width. A failure takes priority over an in-flight state. */
export function dotFace(state: {
  failed?: boolean;
  running?: boolean;
  size: number;
}) {
  if (state.failed) return state.size >= dotSize ? "cross" : "disc";
  return state.running ? "ring" : "disc";
}

/**
 * Optical 1.5px linear status SVG aligned with Tone UI v1.3 Lock 6 (`TONE-024`):
 * replaces legacy solid status dots with crisp 1.5px stroke glyphs (cross-circle for failed,
 * 270° open arc for running, hollow status ring for steady/idle).
 */
function linearGlyph(face: "cross" | "ring" | "disc", color: string): string {
  const stroke = `fill="none" stroke="${color}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"`;
  const body =
    face === "cross"
      ? `<circle cx="8" cy="8" r="6" ${stroke}/><path d="M5.75 5.75L10.25 10.25M10.25 5.75L5.75 10.25" ${stroke}/>`
      : face === "ring"
        ? `<path d="M14 8A6 6 0 1 1 8 2" ${stroke}/>`
        : `<circle cx="8" cy="8" r="5.5" ${stroke}/><circle cx="8" cy="8" r="2" ${stroke}/>`;
  return `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16">${body}</svg>`,
  )}`;
}

export function StatusDot(props: {
  color: string;
  size?: number;
  opacity?: number;
  testID?: string;
  /** The state is under way (running, connecting, starting): an open 1.5px arc ring. */
  running?: boolean;
  /** The state failed or is blocked: a 1.5px linear cross-circle, not colour alone. */
  failed?: boolean;
}) {
  const size = () => props.size ?? dotSize;
  const face = () =>
    dotFace({ failed: props.failed, running: props.running, size: size() });
  const tiny = () => size() < dotSize;
  return (
    <View
      testID={props.testID}
      accessibilityElementsHidden
      style={{
        width: size(),
        height: size(),
        borderRadius: radius.pill,
        backgroundColor: tiny() ? props.color : undefined,
        opacity: props.opacity ?? 1,
        flexShrink: 0,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <If when={!tiny()}>
        <Image
          src={linearGlyph(face(), props.color)}
          fadeDuration={0}
          style={{ width: size(), height: size() }}
        />
      </If>
    </View>
  );
}

export type LinearStatusKind =
  | "running"
  | "review"
  | "later"
  | "question"
  | "failed"
  | "blocked"
  | "queued"
  | "paused"
  | "stopped"
  | "todo"
  | "done"
  | "cancelled";

/** Tone UI v1.3 Lock 6 (1.5px linear status icons) rendered on a 16×16 optical grid. */
export function linearStatusSvg(kind: LinearStatusKind, color: string): string {
  let body: string;
  switch (kind) {
    case "running":
      body =
        `<circle cx="8" cy="8" r="5.5" fill="none" stroke="${color}" stroke-opacity="0.22" stroke-width="1.5"/>` +
        `<path d="M13.5 8A5.5 5.5 0 1 1 8 2.5" fill="none" stroke="${color}" stroke-width="1.5" stroke-linecap="round"/>`;
      break;
    case "review":
      body =
        `<path d="M1.8 8C3.3 5 5.5 3.6 8 3.6s4.7 1.4 6.2 4.4c-1.5 3-3.7 4.4-6.2 4.4S3.3 11 1.8 8Z" fill="none" stroke="${color}" stroke-width="1.5" stroke-linejoin="round"/>` +
        `<circle cx="8" cy="8" r="2" fill="${color}"/>`;
      break;
    case "later":
      body =
        `<circle cx="8" cy="8" r="5.75" fill="none" stroke="${color}" stroke-width="1.4"/>` +
        `<path d="M8 5v3.2l2.2 1.3" fill="none" stroke="${color}" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>`;
      break;
    case "question":
      body =
        `<circle cx="8" cy="8" r="5.75" fill="none" stroke="${color}" stroke-width="1.5"/>` +
        `<path d="M6.4 6.4a1.65 1.65 0 1 1 2.3 1.5c-.45.22-.7.5-.7 1.05" fill="none" stroke="${color}" stroke-width="1.4" stroke-linecap="round"/>` +
        `<circle cx="8" cy="11.2" r="0.8" fill="${color}"/>`;
      break;
    case "failed":
      body =
        `<circle cx="8" cy="8" r="5.75" fill="none" stroke="${color}" stroke-width="1.5"/>` +
        `<path d="M5.8 5.8l4.4 4.4M10.2 5.8l-4.4 4.4" fill="none" stroke="${color}" stroke-width="1.5" stroke-linecap="round"/>`;
      break;
    case "blocked":
      body =
        `<circle cx="8" cy="8" r="5.75" fill="none" stroke="${color}" stroke-width="1.5"/>` +
        `<path d="M4.2 11.8l7.6-7.6" fill="none" stroke="${color}" stroke-width="1.5" stroke-linecap="round"/>`;
      break;
    case "queued":
      body = `<circle cx="8" cy="8" r="5.5" fill="none" stroke="${color}" stroke-width="1.4" stroke-dasharray="2.4 2.4"/>`;
      break;
    case "paused":
      body =
        `<circle cx="8" cy="8" r="5.75" fill="none" stroke="${color}" stroke-width="1.4"/>` +
        `<path d="M6.5 5.8v4.4M9.5 5.8v4.4" fill="none" stroke="${color}" stroke-width="1.4" stroke-linecap="round"/>`;
      break;
    case "stopped":
      body =
        `<circle cx="8" cy="8" r="5.75" fill="none" stroke="${color}" stroke-width="1.4"/>` +
        `<rect x="6" y="6" width="4" height="4" rx="0.7" fill="${color}"/>`;
      break;
    case "todo":
      body = `<circle cx="8" cy="8" r="5.5" fill="none" stroke="${color}" stroke-width="1.4"/>`;
      break;
    case "done":
      body =
        `<circle cx="8" cy="8" r="5.75" fill="none" stroke="${color}" stroke-width="1.4" stroke-opacity="0.75"/>` +
        `<path d="M5.4 8.2l1.7 1.7 3.5-3.6" fill="none" stroke="${color}" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>`;
      break;
    case "cancelled":
      body =
        `<circle cx="8" cy="8" r="5.75" fill="none" stroke="${color}" stroke-width="1.4" stroke-opacity="0.55"/>` +
        `<path d="M5.5 8h5" fill="none" stroke="${color}" stroke-width="1.4" stroke-linecap="round"/>`;
      break;
  }
  return `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16">${body}</svg>`,
  )}`;
}

/** Keep failures, questions and decisions at their full semantic colour. */
export function sidebarStatusColor(c: typeof light, tone: keyof typeof light) {
  return tone === "blue"
    ? c.activityBlue
    : tone === "green"
      ? c.activityGreen
      : c[tone];
}

/**
 * 1.5px linear status icon for the Leader task rail and status strip.
 * Spins smoothly when `kind === "running"` and reduced motion is off; stays still otherwise.
 */
export function LinearStatusIcon(props: {
  kind: LinearStatusKind;
  color: string;
  size?: number;
  testID?: string;
}) {
  const size = () => props.size ?? icon.md;
  const spin = createMotion();
  effect(() => {
    if (props.kind !== "running" || reduceMotion()) {
      spin.stop();
      spin.reset();
      return;
    }
    void spin.play({ ...spinSpec, iterations: "infinite" });
  });
  cleanup(() => spin.stop());

  return (
    <View
      testID={props.testID}
      accessibilityElementsHidden
      style={{
        width: size(),
        height: size(),
        flexShrink: 0,
        alignItems: "center",
        justifyContent: "center",
        ...(props.kind === "running" ? spin.style : {}),
      }}
    >
      <Image
        src={linearStatusSvg(props.kind, props.color)}
        fadeDuration={0}
        style={{ width: size(), height: size() }}
      />
    </View>
  );
}
