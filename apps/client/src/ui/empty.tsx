import { Empty as EmptyRegion } from "shadcn-nsh/empty";
import {
  type JSX,
  type ViewStyle,
  effect,
  reduceMotion,
  untracked,
  View,
} from "nsh";

import { fadeIn, motion, passing } from "./motion";
import { grow, Screen } from "./theme";
import { space } from "./tokens";
import { Label } from "./text";

/** How wide an empty state's description runs: `narrow` by default (320), `wide` (448) in a main
 * column. */
export const emptyWidth = { narrow: 320, wide: 448 } as const;

/**
 * An empty state (DESIGN §10, §13): centred grey text that says what can be done here, and at
 * most one button, passed as its children. No illustration. A region that also loads and fails
 * is drawn by `components/empty-state.tsx`, which uses this for its page size.
 */
export function Empty(props: {
  title: string;
  description?: string;
  /** `ink` when what the region waited for did not load, so a failure does not read as "nothing
   * here"; `muted` when there is nothing. */
  tone?: "ink" | "muted";
  width?: keyof typeof emptyWidth;
  /** A search or a filter's no-result: say it politely to a screen reader as it changes. */
  announce?: boolean;
  /** At most one button. */
  children?: JSX.Element;
  testID?: string;
  style?: ViewStyle;
}): JSX.Element {
  const layout = Screen();
  const phone = (): boolean => layout() === "phone";
  // A list that emptied, or a search that found nothing, is said once: the words come in where
  // they land (`motion.pageSwap`) rather than appearing under the eye. With less motion asked
  // for they are simply there.
  const arriving = passing();
  effect(() => {
    if (untracked(() => reduceMotion())) {
      return;
    }
    void arriving.play(fadeIn("below", motion.pageSwap), true);
  });
  return (
    <EmptyRegion
      selectable={false}
      testID={props.testID}
      accessibilityLiveRegion={props.announce === true ? "polite" : undefined}
      style={{
        ...grow,
        justifyContent: "center",
        alignItems: "center",
        gap: space[8],
        paddingHorizontal: phone() ? space[16] : space[24],
        paddingVertical: phone() ? space[32] : space[48],
        ...arriving.style(),
        ...props.style,
      }}
    >
      <Label
        variant="body"
        tone={props.tone ?? "muted"}
        style={{ textAlign: "center" }}
      >
        {props.title}
      </Label>
      <If when={props.description}>
        <Label
          variant="small"
          tone="muted"
          style={{
            textAlign: "center",
            maxWidth: emptyWidth[props.width ?? "narrow"],
          }}
        >
          {props.description}
        </Label>
      </If>
      {props.children}
    </EmptyRegion>
  );
}

/** A menu without matches has no actions or details. */
export function EmptyMenu(props: {
  title: string;
  announce?: boolean;
  style?: ViewStyle;
}): JSX.Element {
  return (
    <View
      accessibilityLiveRegion={props.announce === true ? "polite" : undefined}
      style={{
        paddingHorizontal: space[8],
        paddingVertical: space[8],
        ...props.style,
      }}
    >
      <Label variant="small" tone="muted">
        {props.title}
      </Label>
    </View>
  );
}
