import type { JSX } from "nsh";
import { View } from "nsh";
import { colors, focusRing, row } from "./theme";
import { Icon, Label } from "./text";
import { icon, radius, space, weight } from "./tokens";

/** The height of a section's name, and of a row that says one thing about what the page is of. */
const railHeadHeight = 24;
export const propertyHeight = 32;

/**
 * A section of a page's rail: its name, a chevron, and what it holds when it is open. Folded, only
 * the name stands — the way what a project or a task is sits together in one column without a tab
 * each. The rail is where a page's facts are looked up, so its sections are named as a form's
 * fields are, and the page beside it is left to what is read.
 */
export function RailSection(props: {
  label: string;
  folded: boolean;
  onToggle: () => void;
  children?: JSX.Element;
}): JSX.Element {
  const c = colors();
  return (
    <View style={{ paddingTop: space[4] }}>
      <View
        role="button"
        accessibilityLabel={props.label}
        accessibilityState={{ expanded: !props.folded }}
        onPress={props.onToggle}
        hoverStyle={{ backgroundColor: c().selected }}
        focusVisibleStyle={focusRing(c(), "inset")}
        style={{
          ...row,
          alignItems: "center",
          gap: space[4],
          height: railHeadHeight,
          paddingHorizontal: space[4],
          marginLeft: -space[4],
          borderRadius: radius.sm,
          cursor: "pointer",
        }}
      >
        <Label
          variant="small"
          weight={weight.strong}
          tone={props.folded ? "muted" : "ink"}
          lines={1}
        >
          {props.label}
        </Label>
        <Icon
          name={props.folded ? "right" : "down"}
          size={icon.sm}
          tone="faint"
        />
      </View>
      <If when={!props.folded}>{props.children}</If>
    </View>
  );
}
