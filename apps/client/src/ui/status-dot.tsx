import { Image, View, type JSX } from "nsh";
import { radius, space } from "./tokens";

export const dotSize = space[8];

/** The mark never changes width. A failure takes priority over an in-flight state. */
export function dotFace(state: {
  failed?: boolean;
  running?: boolean;
  size: number;
}): "ring" | "cross" | "disc" {
  if (state.failed === true) {
    return state.size >= dotSize ? "cross" : "disc";
  }
  return state.running === true ? "ring" : "disc";
}

/** Filled for a steady status, open for activity, crossed for failure. */
function linearGlyph(face: "cross" | "ring" | "disc", color: string): string {
  const stroke = `fill="none" stroke="${color}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"`;
  const body =
    face === "cross"
      ? `<circle cx="8" cy="8" r="6" ${stroke}/><path d="M5.75 5.75L10.25 10.25M10.25 5.75L5.75 10.25" ${stroke}/>`
      : face === "ring"
        ? `<path d="M14 8A6 6 0 1 1 8 2" ${stroke}/>`
        : `<circle cx="8" cy="8" r="7" fill="${color}"/>`;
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
}): JSX.Element {
  const size = (): number => props.size ?? dotSize;
  const face = (): "ring" | "cross" | "disc" =>
    dotFace({ failed: props.failed, running: props.running, size: size() });
  const tiny = (): boolean => size() < dotSize;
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
