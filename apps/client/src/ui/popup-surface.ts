import type { ViewStyle } from "nsh";
import { floatingGlass, sheetWash } from "./glass";
import type { light } from "./theme";
import { border, radius, shadow } from "./tokens";

/** Shared by MenuFrame, anchored popovers and the pickers using nsh/base directly. */
export function popupSurface(
  c: typeof light,
  elevation: "popover" | "float" = "popover",
): ViewStyle {
  return {
    borderWidth: border.hair,
    borderColor: c.border,
    borderRadius: radius.md,
    boxShadow: shadow()[elevation],
    ...floatingGlass(c),
  };
}

/** Only for height-limited sheets. Full-page dialogs keep their opaque canvas. */
export function menuSheetSurface(c: typeof light): ViewStyle {
  return {
    borderTopWidth: border.hair,
    borderColor: c.border,
    backgroundColor: c.canvas,
    ...sheetWash(c),
  };
}
