import {
  type light,
  motion,
  radius,
  scrollbar,
  defaultScrollbar,
  type ScrollbarTheme,
} from "../ui";
import type { ViewStyle } from "nsh";

/**
 * The look of every scroll bar in the app, in a palette's colours (DESIGN §8). It is given to
 * `Scrollbar.setTheme` once at the root and again when the palette or the mode changes: nsh
 * then draws this bar over each scroll view and list in place of the platform's indicator,
 * which is the same grey in every theme.
 *
 * A thin pill in `faint`, the palette's quietest mark: a line colour (`strong`) is under 2:1
 * on the page and on the shell, too little to find while scrolling. It shows while the view
 * scrolls and for a moment after, then fades away. It is dragged, and its track pressed, like
 * any other. A view that turned its indicator off (`scrollbar={false}`) still has none.
 */
export function scrollbarTheme(c: typeof light): ScrollbarTheme {
  const thumb: ViewStyle = {
    borderRadius: radius.pill,
    backgroundColor: c.faint,
  };
  const bar: ViewStyle = { position: "absolute", padding: scrollbar.inset };
  return {
    mode: "scrolling",
    motion: motion.scrollbar,
    minThumbLength: scrollbar.thumbMin,
    vertical: {
      style: { ...bar, top: 0, bottom: 0, right: 0, width: scrollbar.bar },
      thumbStyle: [
        defaultScrollbar.vertical?.thumbStyle ?? null,
        { ...thumb, width: "100%" },
      ],
    },
    horizontal: {
      style: { ...bar, left: 0, right: 0, bottom: 0, height: scrollbar.bar },
      thumbStyle: [
        defaultScrollbar.horizontal?.thumbStyle ?? null,
        { ...thumb, height: "100%" },
      ],
    },
  };
}
