import type { JSX, ViewProps, ViewStyle } from "nsh";
import { context, View } from "nsh";
import {
  selectShown,
  takeShownCopies,
} from "../components/editor/shown-selection";

const InSelectable = context<boolean>(false);

/**
 * A selectable text region wired into the shared copy bridge (`shown-selection`), so ⌘C / Ctrl+C
 * still copies its selection while a `RichEditor` or focusable container keeps keyboard focus.
 * Nested `<Selectable>` regions flatten to a plain `<View>` automatically so an inner wrapper
 * never creates a nested `<View selectable>`. Never wrap `<Markdown>` or `TextSystem.View` in
 * `<Selectable>`: nsh dispatches `onSelectionChange` only on the outermost selectable view.
 */
export function Selectable(props: {
  children?: JSX.Element;
  style?: ViewStyle;
  testID?: string;
  accessibilityLabel?: string;
  onSelectionChange?: ViewProps["onSelectionChange"];
}) {
  if (InSelectable() && !props.onSelectionChange) {
    return (
      <View
        testID={props.testID}
        accessibilityLabel={props.accessibilityLabel}
        style={props.style}
      >
        {props.children}
      </View>
    );
  }
  const self = {};
  takeShownCopies(self);
  return (
    <InSelectable.Provider value={true}>
      <View
        selectable
        testID={props.testID}
        accessibilityLabel={props.accessibilityLabel}
        style={props.style}
        onSelectionChange={(event) => {
          selectShown(self, event.text, () => event.text);
          props.onSelectionChange?.(event);
        }}
      >
        {props.children}
      </View>
    </InSelectable.Provider>
  );
}
