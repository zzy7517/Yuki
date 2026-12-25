import type { TextStyle, ViewStyle } from "nsh";
import type { PaletteId } from "./palettes";
import { setPalette } from "./palettes";
import type { DensityName } from "./tokens";
import { colorScheme, context } from "nsh";
import inter from "../../assets/Inter-Variable.woff2";
import instrumentSans from "../../assets/InstrumentSans-Variable.woff2";
import ibmPlexMono from "../../assets/IBMPlexMono-Regular.woff2";
import "../../assets/IBMPlexMono-Medium.woff2";
import "../../assets/IBMPlexMono-SemiBold.woff2";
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

/** Default: Tone UI v1.3 Pure Architectural Neutral surfaces and ink (90/9/1) with WCAG 1.4.11 >= 3:1 control borders. */
export const light = {
  canvas: "#ffffff",
  input: "#ffffff",
  surface: "#fafafa",
  chrome: "#fafafa",
  selected: "#f4f4f5",
  ink: "#09090b",
  muted: "#505056",
  mutedInk: "#323236",
  faint: "#64646b",
  border: "#e8e8eb",
  strong: "#8c8c91",
  button: "#09090b",
  buttonInk: "#ffffff",
  brand: "#09090b",
  blue: "#2563a8",
  blueFill: "#edf4fb",
  green: "#1a7e64",
  greenFill: "#eaf5f2",
  purple: "#6a4ce2",
  warning: "#9a6300",
  warningInk: "#8a5700",
  warningFill: "#f7f1e3",
  warningLine: "#9a630066",
  red: "#ce2d32",
  redFill: "#fbecef",
  ring: "#71717a",
  selectedSoft: "#f4f4f580",
  overlay: "#09090b08",
  scrim: "#09090b1e",
  sheetScrim: "#09090b29",
  highlight: "#f5e6a8",
  // Validated 4-series categorical chart colors (all >= 3:1 vs canvas & surface, CVD Delta E >= 11.5).
  chartInput: "#257de0",
  chartOutput: "#d95d1e",
  chartCacheWrite: "#00917a",
  chartCacheRead: "#6a4ce2",
  // Usage heatmap & matrix intensity ramp derived from chartInput over canvas, plus subtle rank fill.
  heatEmpty: "#f0f0f1",
  heatFuture: "#f8f8f9",
  heat1: "#cfe2f8",
  heat2: "#9dc4f1",
  heat3: "#62a1e9",
  heat4: "#257de0",
  heatRank: "#d8e8f9",
};

/** Tone UI v1.3 Pure Architectural Neutral dark center over translucent smoked-glass chrome. */
const dark: typeof light = {
  canvas: "#0a0a0b",
  input: "#121213",
  surface: "#171719",
  chrome: "#121213a8",
  selected: "#222225",
  ink: "#fafafa",
  muted: "#b4b4ba",
  mutedInk: "#d4d4d8",
  faint: "#94949b",
  border: "#262629",
  strong: "#6d6d73",
  button: "#fafafa",
  buttonInk: "#0a0a0b",
  brand: "#fafafa",
  blue: "#5aa8f5",
  blueFill: "#112233",
  green: "#3cc497",
  greenFill: "#10241a",
  purple: "#9887ef",
  warning: "#ffc53d",
  warningInk: "#f5b831",
  warningFill: "#261e10",
  warningLine: "#ffc53d66",
  red: "#f26368",
  redFill: "#2d1418",
  ring: "#94949b",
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
  // Dark-surface heatmap & matrix intensity ramp derived from chartInput over dark canvas.
  heatEmpty: "#1d1d1f",
  heatFuture: "#121214",
  heat1: "#142b44",
  heat2: "#1e4978",
  heat3: "#286ab2",
  heat4: "#338ced",
  heatRank: "#142941",
};

/** Optional built-in warm-neutral Tone Sand preset (retained from Tone UI v1.2). */
export const sandLight: typeof light = {
  ...light,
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
  strong: "#8c8981",
  button: "#1c1b18",
  buttonInk: "#fdfdfc",
  brand: "#1c1b18",
  ring: "#75726a",
  selectedSoft: "#ebe9e380",
  overlay: "#1c1b1808",
  scrim: "#1c1b181e",
  sheetScrim: "#1c1b1829",
  heatEmpty: "#efeee9",
  heatFuture: "#f7f6f3",
  heat1: "#cfe1f6",
  heat2: "#9dc3ef",
  heat3: "#62a0e8",
  heat4: "#257de0",
  heatRank: "#d7e7f7",
};

export const sandDark: typeof light = {
  ...dark,
  canvas: "#141413",
  input: "#191917",
  surface: "#1f1e1c",
  chrome: "#181816a8",
  selected: "#292825",
  ink: "#f3f2ee",
  muted: "#a9a69d",
  mutedInk: "#d5d2ca",
  faint: "#8e8b82",
  border: "#2e2d29",
  strong: "#716e66",
  button: "#f3f2ee",
  buttonInk: "#141413",
  brand: "#f3f2ee",
  ring: "#8e8b82",
  heatEmpty: "#262523",
  heatFuture: "#1b1a18",
  heat1: "#1c334a",
  heat2: "#244f7b",
  heat3: "#2b6db3",
  heat4: "#338ced",
  heatRank: "#1b3148",
};

export const Palette = context<() => typeof light>(() => light);

/** Use the neutral default until the device has loaded a built-in or imported theme. */
export function palette(
  mode: "light" | "dark",
  paletteId: PaletteId = "default",
): typeof light {
  if (paletteId === "sand") return mode === "dark" ? sandDark : sandLight;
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

// nsh registers the imported faces under their family names. Both families lack Han glyphs.
// Name CJK faces before the final monospace fallback to avoid serif glyphs on Windows
// in Chinese code. Leave emoji and missing glyphs to the platform.
const systemCjk =
  '"MiSans", "HarmonyOS Sans SC", "OPPO Sans", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", "Noto Sans SC", "Source Han Sans SC"';
const systemSans = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto';
const systemMono =
  'ui-monospace, "Cascadia Mono", "SF Mono", Menlo, Consolas, "Liberation Mono", "DejaVu Sans Mono", "Noto Sans Mono"';

/** Display headings (>= 24px) follow Tone UI v1.3 Instrument Sans + Inter + CJK stack. */
export const displayFont = `${instrumentSans}, ${inter}, ${systemSans}, ${systemCjk}, system-ui, sans-serif`;

/** Interface and running text follow Tone UI v1.3 Inter v4.1 + CJK stack. */
export const systemFont = `${inter}, ${systemSans}, ${systemCjk}, system-ui, sans-serif`;

/** Code, paths and aligned numbers follow Tone UI v1.3 IBM Plex Mono + CJK stack. */
export const monospaceFont = `${ibmPlexMono}, ${systemMono}, ${systemCjk}, monospace`;

export const Fonts = context<() => { interface: string; mono: string }>(() => ({
  interface: "",
  mono: "",
}));

export function fontFamily(family: string, fallback = systemFont) {
  if (!family.trim()) return fallback;
  return `${JSON.stringify(family.trim())}, ${fallback}`;
}

/** A monospace surface's stack: the monospace font chosen in Appearance, then, for an empty
 * setting, `monospaceFont`. It does not follow the interface font: what is set in monospace is
 * so for its width, and the interface font may not have one. */
export function monoFontFamily(fonts: { mono: string }) {
  return fontFamily(fonts.mono, monospaceFont);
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
