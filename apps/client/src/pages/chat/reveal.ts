import { type ViewStyle, computed, signal } from "nsh";

import { canHover } from "../../ui/pointer";

/**
 * Whether a thing that shows on hover is shown now. Where the pointer can rest over a view (a
 * mouse) it stays out of sight until the row is hovered or the keyboard focus is inside it; a
 * touch screen cannot hover, and a narrow layout has no room to spare for a row that comes and
 * goes, so there it is always shown (docs/DESIGN.md §12).
 */
export function revealed(state: {
  canHover: boolean;
  narrow: boolean;
  hovered: boolean;
  focused: boolean;
}): boolean {
  return !state.canHover || state.narrow || state.hovered || state.focused;
}

/**
 * Tracks a row for the actions it shows on hover: whether they are shown now (`shown`), and the
 * handlers a view takes for them (`onMouseEnter`, `onMouseLeave`, `onFocusIn`, `onFocusOut`).
 * `narrow` says whether the row is drawn in a layout that shows them always.
 */
export function createReveal(props: { narrow?: () => boolean }) {
  const hovered = signal(false);
  const focused = signal(false);
  const shown = computed(() =>
    revealed({
      canHover,
      narrow: props.narrow?.() ?? false,
      hovered: hovered(),
      focused: focused(),
    }),
  );
  return {
    shown,
    onMouseEnter: (): void => {
      hovered.set(canHover);
    },
    onMouseLeave: (): void => {
      hovered.set(false);
    },
    onFocusIn: (): void => {
      focused.set(true);
    },
    onFocusOut: (): void => {
      focused.set(false);
    },
  };
}

/**
 * How a thing shown by a row is drawn while the row does not show it: in place and still a stop
 * of the keyboard (so Tab reaches it, and the focus shows it), only invisible and out of the
 * pointer's way. It keeps its room, so showing it moves nothing.
 */
export function hiddenUntilRevealed(shown: boolean): ViewStyle {
  return shown ? {} : { opacity: 0, pointerEvents: "none" };
}
