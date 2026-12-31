import { dark, light, border } from "../ui";
import type { Theme, ViewStyle } from "nsh";
import { type PaletteId, setPalette } from "./palettes";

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

/** ELY reads NSH tokens directly. Keep imported palettes in sync with Yuki's typed colors. */
export function elyColors(c: typeof light): Record<string, string> {
  return {
    background: c.canvas,
    foreground: c.ink,
    primary: c.brand,
    "primary-foreground": c.buttonInk,
    secondary: c.surface,
    "secondary-foreground": c.ink,
    accent: c.selected,
    "accent-foreground": c.ink,
    muted: c.surface,
    "muted-foreground": c.muted,
    card: c.canvas,
    "card-foreground": c.ink,
    popover: c.canvas,
    "popover-foreground": c.ink,
    destructive: c.red,
    "destructive-fill": c.destructiveFill,
    "destructive-foreground": c.destructiveInk,
    border: c.border,
    input: c.strong,
    field: c.input,
    ring: c.ring,
    thumb: c.input,
    success: c.green,
    warning: c.warning,
    info: c.blue,
    overlay: c.scrim,
    stage: c.ink,
    "stage-foreground": c.canvas,
    "chart-1": c.chartInput,
    "chart-2": c.chartOutput,
    "chart-3": c.chartCacheWrite,
    "chart-4": c.chartCacheRead,
    "chart-5": c.green,
  };
}

export function elyTheme(id: PaletteId): Theme | null {
  if (id === "default") {
    return null;
  }
  return {
    cssVars: {
      light: elyColors(palette("light", id)),
      dark: elyColors(palette("dark", id)),
    },
  };
}
