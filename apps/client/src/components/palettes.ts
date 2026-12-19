import type { ThemeColors } from "@eta/client-contracts/themes";
import type { light } from "./theme";
import { builtInPalettes } from "./built-in-palettes";
import { isLocalId, localTheme } from "./local-themes";

/** Appearance lists the neutral default, both classic windows, then local themes. */
export const paletteIds = ["default", "xp", "win98"] as const;
export type BuiltInPaletteId = (typeof paletteIds)[number];
/** A theme of the user's own (`./local-themes`), as Appearance names it. */
type LocalPaletteId = `local:${string}`;
export type PaletteId = BuiltInPaletteId | LocalPaletteId;

type Colors = typeof light;

/** `color` over `base` at `amount` (0..1), as #rrggbb. */
export function mix(color: string, base: string, amount: number): string {
  const channel = (hex: string, at: number): number =>
    Number.parseInt(hex.slice(at, at + 2), 16);
  return `#${[1, 3, 5]
    .map((at) =>
      Math.round(channel(color, at) * amount + channel(base, at) * (1 - amount))
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

/**
 * A `ThemeColors` set as the whole palette the client draws with: each role of the client's
 * table taken from the role of the same meaning, and a fill mixed into the set's own base. The
 * set's `mauve` is its brand; the primary button is one of the three places the brand shows, so
 * it is the primary button's ground too.
 */
function colors(
  f: ThemeColors,
  extras: Pick<Colors, "scrim" | "sheetScrim" | "chrome">,
): Colors {
  const fill = (color: string): string => mix(color, f.base, 0.15);
  const selected = f.surface0;
  return {
    canvas: f.base,
    input: f.base,
    surface: f.mantle,
    selected,
    ink: f.text,
    muted: f.subtext0,
    mutedInk: f.subtext1,
    faint: f.overlay1,
    border: f.surface0,
    strong: f.surface2,
    brand: f.mauve,
    button: f.mauve,
    buttonInk: f.base,
    blue: f.blue,
    blueFill: fill(f.blue),
    green: f.green,
    greenFill: fill(f.green),
    // What was amber: the warning that reads (a status, a line of text) is yellow; its ink and the
    // warning bar's line stay peach.
    warning: f.yellow,
    warningInk: f.peach,
    warningFill: fill(f.yellow),
    warningLine: `${f.peach}66`,
    red: f.red,
    redFill: fill(f.red),
    ring: f.overlay2,
    selectedSoft: `${selected}80`,
    overlay: `${f.text}08`,
    ...extras,
    highlight: mix(f.yellow, f.base, 0.35),
    chartInput: f.blue,
    chartOutput: f.peach,
    chartCacheWrite: f.teal,
    chartCacheRead: f.lavender,
  };
}

function modeExtras(
  t: ThemeColors,
  mode: "light" | "dark",
): { scrim: string; sheetScrim: string; chrome: string } {
  return mode === "light"
    ? { scrim: "#0000001e", sheetScrim: `${t.text}29`, chrome: t.mantle }
    : {
        scrim: "#00000048",
        sheetScrim: `${t.base}99`,
        chrome: `${t.mantle}a8`,
      };
}

/** A `ThemeColors` set drawn as the palette of `mode`: what a theme of the user's own is. */
export function ofSet(t: ThemeColors, mode: "light" | "dark"): Colors {
  return colors(t, modeExtras(t, mode));
}

type Mode = "light" | "dark";

function setsFor(id: PaletteId) {
  if (id === "default") {
    return undefined;
  }
  return isLocalId(id) ? localTheme(id) : builtInPalettes[id];
}

function singleMode(sets: ReturnType<typeof setsFor>): Mode | undefined {
  if (sets?.light && !sets.dark) {
    return "light";
  }
  if (sets?.dark && !sets.light) {
    return "dark";
  }
  return undefined;
}

/** An absent or still-loading theme places no restriction on the user's preference. */
export function onlyMode(id: PaletteId): Mode | undefined {
  return singleMode(setsFor(id));
}

/** The whole palette follows the available mode, including the dialog scrims. */
export function setPalette(id: PaletteId, preferred: Mode): Colors | undefined {
  const sets = setsFor(id);
  const mode = singleMode(sets) ?? preferred;
  const set = sets?.[mode];
  if (!set) {
    return undefined;
  }
  const palette = ofSet(set, mode);
  return "ui" in set && set.ui ? { ...palette, ...set.ui } : palette;
}
