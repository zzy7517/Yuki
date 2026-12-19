import type { ViewStyle } from "nsh";
import { View } from "nsh";
import { border, radius, space } from "./tokens";
import { Skin } from "./window-style";
import { Screen } from "./theme";

export const dotSize = space[8];

/** The mark never changes width. A failure takes priority over an in-flight state. */
export function dotFace(state: {
  failed?: boolean;
  running?: boolean;
  size: number;
}): "ring" | "cross" | "disc" {
  if (state.failed) {
    return state.size >= dotSize ? "cross" : "disc";
  }
  return state.running ? "ring" : "disc";
}

/** A cross of two bars in the dot's room, each a little in from the dot's edge. */
function Cross(props: { size: number; color: string }) {
  const inset = Math.max(1, Math.round(props.size / 8));
  const thick = props.size >= space[16] ? border.thick : border.hair;
  const top = (props.size - thick) / 2;
  const bar = (turn: number): ViewStyle => ({
    position: "absolute",
    left: inset,
    right: inset,
    top,
    height: thick,
    borderRadius: radius.pill,
    backgroundColor: props.color,
    rotate: turn,
  });
  return (
    <>
      <View style={bar(45)} />
      <View style={bar(-45)} />
    </>
  );
}

export function StatusDot(props: {
  color: string;
  size?: number;
  opacity?: number;
  testID?: string;
  /** The state is under way (running, connecting, starting): an open ring. */
  running?: boolean;
  /** The state failed or is blocked: a cross in the same colour, so it is not told by colour alone. */
  failed?: boolean;
}) {
  const skin = Skin();
  const layout = Screen();
  const size = (): number => props.size ?? dotSize;
  const face = (): "ring" | "cross" | "disc" =>
    dotFace({ failed: props.failed, running: props.running, size: size() });
  return (
    <View
      testID={props.testID}
      accessibilityElementsHidden
      style={{
        width: size(),
        height: size(),
        borderRadius:
          layout() !== "phone" && skin() === "win98" ? 0 : radius.pill,
        backgroundColor: face() === "disc" ? props.color : undefined,
        borderWidth: face() === "ring" ? border.hair : 0,
        borderColor: props.color,
        opacity: props.opacity ?? 1,
        flexShrink: 0,
      }}
    >
      <If when={face() === "cross"}>
        <Cross size={size()} color={props.color} />
      </If>
    </View>
  );
}
