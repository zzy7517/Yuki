import type { ThemeColors } from "@yuki/client-contracts/themes";
import type { light } from "./theme";
import { localTheme } from "./local-themes";

/** One built-in light/dark pair, followed by themes imported on this device. */
export const paletteIds = ["default"] as const;
type BuiltInPaletteId = (typeof paletteIds)[number];
/** A theme of the user's own (`./local-themes`), as Appearance names it. */
type LocalPaletteId = `local:${string}`;
export type PaletteId = BuiltInPaletteId | LocalPaletteId;

type Colors = typeof light;

/** `color` over `base` at `amount` (0..1), as #rrggbb. */
export function mix(color: string, base: string, amount: number) {
  const channel = (hex: string, at: number) =>
    Number.parseInt(hex.slice(at, at + 2), 16);
  return `#${[1, 3, 5]
    .map((at) =>
      Math.round(channel(color, at) * amount + channel(base, at) * (1 - amount))
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

/** A little less chroma on routine activity, without making it translucent. */
function quietStatus(hex: string) {
  const [r, g, b] = [1, 3, 5].map((i) =>
    Number.parseInt(hex.slice(i, i + 2), 16),
  );
  const gray = Math.round(r * 0.213 + g * 0.715 + b * 0.072)
    .toString(16)
    .padStart(2, "0");
  return mix(hex, `#${gray.repeat(3)}`, 0.55);
}

/** Translucent fills also work inside a user bubble and on a tinted sidebar. */
export function readingColors(
  ink: string,
  blue: string,
  green: string,
  local = false,
) {
  return {
    inlineCode: ink + "12",
    tableLine: ink + "14",
    tableEdge: ink + "24",
    tableOutline: ink + "0f",
    tableHeader: ink + "08",
    navHover: ink + "0f",
    navCurrent: ink + "1a",
    referenceFill: blue + "1a",
    activityBlue: local ? blue : quietStatus(blue),
    activityGreen: local ? green : quietStatus(green),
  };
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
  const fill = (color: string) => mix(color, f.base, 0.15);
  const selected = f.surface0;
  return {
    canvas: f.base,
    input: f.base,
    surface: f.mantle,
    selected,
    ink: f.text,
    foreground: f.text,
    strongInk: f.text,
    ...readingColors(f.text, f.blue, f.green, true),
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
    purple: f.lavender,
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
    heatEmpty: mix(f.text, f.base, 0.07),
    heatFuture: mix(f.text, f.base, 0.03),
    heat1: mix(f.blue, f.base, 0.24),
    heat2: mix(f.blue, f.base, 0.46),
    heat3: mix(f.blue, f.base, 0.72),
    heat4: f.blue,
    heatRank: mix(f.blue, f.base, 0.2),
  };
}

function modeExtras(t: ThemeColors, mode: "light" | "dark") {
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

function singleMode(sets: ReturnType<typeof localTheme>): Mode | undefined {
  if (sets?.light && !sets.dark) return "light";
  if (sets?.dark && !sets.light) return "dark";
  return undefined;
}

/** An absent or still-loading theme places no restriction on the user's preference. */
export function onlyMode(id: PaletteId) {
  return singleMode(localTheme(id));
}

/** The whole palette follows the available mode, including the dialog scrims. */
export function setPalette(id: PaletteId, preferred: Mode): Colors | undefined {
  const sets = localTheme(id);
  const mode = singleMode(sets) ?? preferred;
  const set = sets?.[mode];
  if (!set) return undefined;
  return ofSet(set, mode);
}
