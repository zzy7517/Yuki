import type { TextStyle, ViewStyle } from "nsh";
import type { PaletteId } from "./palettes";
import { setPalette } from "./palettes";
import type { DensityName } from "./tokens";
import { colorScheme, context } from "nsh";
import jetbrains from "../../assets/JetBrainsMono-Regular.woff2";
// JetBrains Mono's Bold (700) joins its Regular so a `fontWeight` of 600 draws Bold instead of a
// bold the platform synthesizes.
import "../../assets/JetBrainsMono-Bold.woff2";
import { border, densities, focus } from "./tokens";

/** Media stays on a dark backing even when the surrounding UI is light. */
export const media = {
  backdrop: "#0a0b0c",
  foreground: "#ffffff",
  credit: "#ffffffbf",
  headlineShade:
    "linear-gradient(0deg, #000000c7 0%, #00000080 40%, #00000000 70%)",
  topShade:
    "linear-gradient(180deg, #00000099 0%, #00000040 14%, #00000000 28%)",
  creditShade: "linear-gradient(0deg, #00000099 0%, #00000000 30%)",
} as const;

/** Default: Tone Sand warm-neutral surfaces and ink (90/9/1); color is reserved for states. */
export const light = {
  canvas: "#fdfdfc",
  input: "#ffffff",
  surface: "#f6f5f2",
  chrome: "#f6f5f2",
  selected: "#ebe9e3",
  ink: "#1c1b18",
  muted: "#605d56",
  mutedInk: "#3d3b36",
  faint: "#7a7770",
  border: "#e6e4dd",
  strong: "#cfccc3",
  button: "#1c1b18",
  buttonInk: "#fdfdfc",
  brand: "#1c1b18",
  blue: "#006cb5",
  blueFill: "#ebf3f9",
  green: "#0d7441",
  greenFill: "#ebf4ef",
  warning: "#8f5900",
  warningInk: "#804f00",
  warningFill: "#f5efe2",
  warningLine: "#8f590066",
  red: "#b81f2b",
  redFill: "#f7eaec",
  ring: "#75726a",
  selectedSoft: "#ebe9e380",
  overlay: "#1c1b1808",
  scrim: "#1c1b181e",
  sheetScrim: "#1c1b1829",
  highlight: "#f5e6a8",
  // Validated 4-series categorical chart colors (all >= 3:1 vs canvas & surface, CVD Delta E >= 11.5).
  chartInput: "#257de0",
  chartOutput: "#d95d1e",
  chartCacheWrite: "#00917a",
  chartCacheRead: "#6a4ce2",
};

/** Obsidian center over translucent smoked-glass chrome, with crisp high-contrast ink. */
const dark: typeof light = {
  canvas: "#080809",
  input: "#0e0e10",
  surface: "#161619",
  chrome: "#131316a8",
  selected: "#232328",
  ink: "#fafafa",
  muted: "#a0a0aa",
  mutedInk: "#dadade",
  faint: "#787882",
  border: "#ffffff20",
  strong: "#45454f",
  button: "#fafafa",
  buttonInk: "#080809",
  brand: "#fafafa",
  blue: "#68b5f8",
  blueFill: "#112233",
  green: "#4cc98a",
  greenFill: "#10241a",
  warning: "#e8b85c",
  warningInk: "#f0aa38",
  warningFill: "#261e10",
  warningLine: "#f0aa3866",
  red: "#ff6b78",
  redFill: "#2d1418",
  ring: "#9898a2",
  selectedSoft: "#ffffff14",
  overlay: "#ffffff0a",
  scrim: "#00000066",
  sheetScrim: "#000000a6",
  highlight: "#453a12",
  // Dark-surface stepped chart series (all >= 3:1 vs dark canvas & surface, CVD Delta E >= 12.8).
  chartInput: "#338ced",
  chartOutput: "#e76624",
  chartCacheWrite: "#00a888",
  chartCacheRead: "#9887ef",
};

export const Palette = context<() => typeof light>(() => light);

/** Use the neutral default until the device has loaded an imported theme. */
export function palette(
  mode: "light" | "dark",
  paletteId: PaletteId = "default",
): typeof light {
  const fallback = mode === "dark" ? dark : light;
  return setPalette(paletteId, mode) ?? fallback;
}

export function colors() {
  return Palette();
}

/** The design's keyboard focus, in `ring`: 2px outside the view, or `inset` 1px inside it for a
 * row against an edge that would cut a ring outside it off (tokens.ts `focus`).
 * Only keyboard focus shows it (`focusVisibleStyle`); a press shows none. */
export function focusRing(
  c: typeof light,
  kind: "ring" | "inset" = "ring",
): ViewStyle {
  return {
    ...(kind === "inset" ? focus.ringInset : focus.ring),
    outlineColor: c.ring,
  };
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

export const row: ViewStyle = { flexDirection: "row", alignItems: "center" };

export const grow: ViewStyle = { flex: 1, minWidth: 0, minHeight: 0 };

export const fill: ViewStyle = {
  position: "absolute",
  top: 0,
  right: 0,
  bottom: 0,
  left: 0,
};

/*
 * What the app is drawn in.
 *
 * The interface and monospace surfaces share JetBrains Mono (Regular and Bold, 187 KB, under the
 * SIL Open Font License in VENDORED.md), matching the crisp technical look across labels, codes,
 * paths, branches, hashes and shortcuts. It has Latin, Greek and Cyrillic, arrows, box-drawing
 * and terminal signs (1,363 codepoints), and its code ligatures (`calt`) are on: `=>`, `!=`,
 * `>=` and `->` are each drawn as one glyph. Neither has Chinese, Chinese punctuation or emoji:
 * a glyph it lacks comes from the system's own monospace faces next, then from what the system
 * draws Chinese with (`systemCjk`). Appearance still allows overriding interface and monospace
 * fonts separately.
 *
 * To ship another face: put a font file that may be redistributed (with its licence) under
 * `assets/`, import it above as these are (`import face from "../../assets/<file>.woff2"` names
 * its family), and name that family first in `systemFont` or `monospaceFont`. Nothing else has
 * to change, except the frame a widget is drawn in (`pages/chat/widgets/widget.tsx`): it is a
 * document of its own and cannot load a font itself. Nothing sends it the faces, so a widget is
 * drawn in the system's fonts.
 */

/** The system's monospace faces, by what they are called where one exists. */
const systemMono =
  'ui-monospace, "Cascadia Mono", "SF Mono", Menlo, Consolas, "Liberation Mono", "DejaVu Sans Mono", monospace';

/**
 * What a system draws Chinese with when the face before it has none: a face on each system
 * (macOS, Windows, then the ones Linux distributions install), and the system's own last.
 */
const systemCjk =
  '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", "Source Han Sans SC", sans-serif';

/** The shipped monospace stack, shared by `systemFont` and `monospaceFont` unless overridden in
 * Appearance. */
export const monospaceFont = `${jetbrains}, ${systemMono}, ${systemCjk}`;

export const systemFont = monospaceFont;

const defaultFont = systemFont;

const defaultMonoFont = monospaceFont;

export const Fonts = context<() => { interface: string; mono: string }>(() => ({
  interface: "",
  mono: "",
}));

export function fontFamily(family: string, fallback = defaultFont) {
  if (!family.trim()) return fallback;
  return `${JSON.stringify(family.trim())}, ${fallback}`;
}

/** A monospace surface's stack: the monospace font chosen in Appearance, then, for an empty
 * setting, `monospaceFont`. It does not follow the interface font: what is set in monospace is
 * so for its width, and the interface font may not have one. */
export function monoFontFamily(fonts: { mono: string }) {
  return fontFamily(fonts.mono, defaultMonoFont);
}

export type Layout = "desktop" | "tablet" | "phone";

/** The layout the app is drawn in, for what follows it everywhere (the type scale). */
export const Screen = context<() => Layout>(() => "desktop");

/**
 * How tightly the part of the app around is drawn (tokens.ts `densities`): `regular` unless a
 * part says `compact` at its root. `Label`, `Button`, `Icon`, `AgentFace` and the editors take
 * their defaults from it.
 * @public
 */
export const Density = context<() => DensityName>(() => "regular");

/** The defaults of the density around, inside a reactive scope: `const d = densityDefaults();`
 * then `props.size ?? d().icon`. */
export function densityDefaults() {
  const density = Density();
  return () => densities[density()];
}

/** A role of text. Text takes one of these, never a number: each role's size
 * and line height per layout are set once, in `typeScale`. */
export type TextVariant =
  | "caption"
  | "small"
  | "body"
  | "subtitle"
  | "title"
  | "display";

/** `line` is the line height of interface text (labels, rows, buttons);
 * `prose` the roomier one of running text (Markdown: messages, descriptions). */
export interface TextFace {
  size: number;
  line: number;
  prose: number;
}

const face = (size: number, line: number, prose: number): TextFace => ({
  size,
  line,
  prose,
});

/**
 * The type scale. Each step is readable as a step from the one before it: a caption is a step
 * under a row's text, a title two over it. Running text in Chinese has the roomier `prose` line
 * (1.7), Hanzi needing more than the 1.4 that suits Latin. Phones read one step larger in the
 * two smallest roles.
 * - caption: times, counts, badges, metadata
 * - small: list rows, buttons, secondary text, help
 * - body: running text, inputs
 * - subtitle: section and dialog titles, Markdown headings
 * - title: page and detail titles
 * - display: only the connection page's and empty states' artwork */
const typeScale: Record<TextVariant, Record<Layout, TextFace>> = {
  caption: {
    desktop: face(12, 16, 18),
    tablet: face(12, 16, 18),
    phone: face(12, 16, 18),
  },
  small: {
    desktop: face(13, 18, 22),
    tablet: face(13, 18, 22),
    phone: face(14, 20, 24),
  },
  body: {
    desktop: face(14, 20, 24),
    tablet: face(14, 20, 24),
    phone: face(15, 22, 26),
  },
  subtitle: {
    desktop: face(16, 24, 26),
    tablet: face(16, 24, 26),
    phone: face(16, 24, 26),
  },
  title: {
    desktop: face(20, 28, 30),
    tablet: face(20, 28, 30),
    phone: face(20, 28, 30),
  },
  display: {
    desktop: face(30, 36, 36),
    tablet: face(30, 36, 36),
    phone: face(30, 36, 36),
  },
};

/** Whether the part of the app around is compact, inside a reactive scope, for a component whose
 * regular look is not the regular defaults (a 28px control): `const compact = inCompact();`. */
export function inCompact() {
  const density = Density();
  return () => density() === "compact";
}

/** The type scale in the current layout: `const type = textFaces();` then
 * `fontSize: type("small").size`, inside a reactive scope. */
export function textFaces() {
  const layout = Screen();
  return (variant: TextVariant): TextFace => typeScale[variant][layout()];
}

/** `{ fontSize, lineHeight }` of a role, for a style that is not a `Label`
 * (a text input, a TextView's styles). */
export function textStyle(face: TextFace, leading: "line" | "prose" = "line") {
  return { fontSize: face.size, lineHeight: face[leading] };
}

/** Grayscale antialiasing in dark mode prevents heavy subpixel stroke dilation on dark grounds. */
export function textSmoothing(): TextStyle["fontSmoothing"] {
  return colorScheme() === "dark" ? "antialiased" : "auto";
}

/** The text style of a grouped `Select`'s group header. NSH draws its own text there, so without
 * the style it falls back to the platform default font; this gives a group title the client's
 * interface font and a section label's colour and size (`Label variant="caption" tone="muted"`).
 * Shared by `LayoutSelect` and `ModelSelect` so every grouped select inherits it. */
export function groupHeaderStyle(
  face: TextFace,
  fonts: { interface: string; mono: string },
  c: typeof light,
): TextStyle {
  return {
    fontFamily: fontFamily(fonts.interface),
    fontSmoothing: textSmoothing(),
    color: c.muted,
    fontSize: face.size,
    lineHeight: face.line,
  };
}
