import { type JSX, View } from "nsh";
import { handleThumb, handleThumbStyle } from "shadcn-nsh/resizable";

/** The host hit area stays over the pane edge, independent of the visible thumb. */
export function PaneGrip(): JSX.Element {
  return (
    <View
      accessibilityElementsHidden
      class={handleThumb()}
      style={{ ...handleThumbStyle, pointerEvents: "none" }}
    />
  );
}
