import { View } from "nsh";
import { colors } from "./theme";
import { dotSize, StatusDot } from "./status-dot";
import { radius, space } from "./tokens";

/**
 * A status dot on an icon's top-right corner, on a ring of the page's own colour, so it reads
 * over any skin: the mark for something that waits behind a destination (an update to bring).
 * It is placed absolutely inside the icon's own box, which is `position: "relative"`. What it
 * means is said beside it or in the destination's label: a colour is not a state by itself
 * (docs/DESIGN.md §9).
 */
export function CornerMark(props: { color: string; testID?: string }) {
  const c = colors();
  return (
    <View
      testID={props.testID}
      style={{
        position: "absolute",
        top: -space[4],
        right: -space[4],
        width: dotSize,
        height: dotSize,
        borderRadius: radius.pill,
        backgroundColor: c().canvas,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <StatusDot color={props.color} />
    </View>
  );
}
