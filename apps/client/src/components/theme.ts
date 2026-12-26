import type { ViewStyle } from "nsh";
import type { PaletteId } from "./palettes";
import { setPalette } from "./palettes";
import { dark, light } from "../ui/theme";
import { border } from "../ui/tokens";

export {
  colors,
  densityDefaults,
  fill,
  focusRing,
  fontFamily,
  Fonts,
  groupHeaderStyle,
  inCompact,
  type Layout,
  light,
  media,
  monoFontFamily,
  monospaceFont,
  Palette,
  row,
  Screen,
  systemFont,
  type TextFace,
  textFaces,
  textSmoothing,
  textStyle,
  type TextVariant,
} from "../ui/theme";

/** A missing or still-loading local theme uses the built-in pair. */
export function palette(
  mode: "light" | "dark",
  paletteId: PaletteId = "default",
): typeof light {
  const fallback = mode === "dark" ? dark : light;
  return setPalette(paletteId, mode) ?? fallback;
}

/**
 * The edge of a row chosen in the sidebar: 2px of `brand` down its left side, one of the three
 * places the brand shows (DESIGN §3). A row that is not chosen keeps that room, clear, so
 * choosing a row moves nothing in any of them: the edge comes out of the row's own left padding,
 * `padding`, which its content keeps whole.
 */
export function chosenEdge(
  c: typeof light,
  chosen: boolean,
  padding: number,
): ViewStyle {
  return {
    borderLeftWidth: border.thick,
    borderLeftColor: chosen ? c.brand : "transparent",
    paddingLeft: padding - border.thick,
  };
}
