import type { ThemeColors } from "@yuki/client-contracts/themes";

/** A built-in palette as a file carries a theme, read back from what the app draws for each
 * role the shared themes name. */
export function rolesOf(c: {
  canvas: string;
  surface: string;
  selected: string;
  strong: string;
  faint: string;
  ring: string;
  muted: string;
  mutedInk: string;
  ink: string;
  red: string;
  warningInk: string;
  warning: string;
  green: string;
  blue: string;
  brand: string;
}): ThemeColors {
  return {
    base: c.canvas,
    mantle: c.surface,
    surface0: c.selected,
    surface2: c.strong,
    overlay1: c.faint,
    overlay2: c.ring,
    subtext0: c.muted,
    subtext1: c.mutedInk,
    text: c.ink,
    red: c.red,
    peach: c.warningInk,
    yellow: c.warning,
    green: c.green,
    teal: c.green,
    sapphire: c.blue,
    blue: c.blue,
    mauve: c.brand,
    lavender: c.blue,
    pink: c.red,
  };
}
