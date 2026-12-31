import {
  type TextStyle,
  type ViewStyle,
  colorScheme,
  context,
  platform,
} from "nsh";
import { contrastingInk, readingColors } from "./colors";
import { type DensityName, type TextVariant, densities, focus } from "./tokens";

import inter from "../../assets/Inter-Variable.woff2";
import instrumentSans from "../../assets/InstrumentSans-Variable.woff2";
import ibmPlexMono from "../../assets/IBMPlexMono-Regular.woff2";
import "../../assets/IBMPlexMono-Medium.woff2";
import "../../assets/IBMPlexMono-SemiBold.woff2";
import jetBrainsMono from "../../assets/JetBrainsMono-Regular.woff2";
// eslint-disable-next-line import/no-unassigned-import -- NSH registers the second weight under the same family.
import "../../assets/JetBrainsMono-SemiBold.woff2";
// eslint-disable-next-line import/no-unassigned-import -- Ship the OFL notice with the font assets.
import "../../assets/JetBrainsMono-OFL.txt?url";

export type { TextVariant } from "./tokens";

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

/** The built-in light mode retains the warm surfaces of the former Sand preset. */
const warm = {
  canvas: "#fdfdfc",
  input: "#ffffff",
  surface: "#f6f5f2",
  chrome: "#f6f5f2a8",
  selected: "#ebe9e3",
  ink: "#1c1b18",
  muted: "#605d56",
  laterInk: "#726f69",
  mutedInk: "#3d3b36",
  faint: "#7a7770",
  border: "#e6e4dd",
  strong: "#8c8981",
  button: "#1c1b18",
  buttonInk: "#fdfdfc",
  brand: "#1c1b18",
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
  // Usage heatmap & matrix intensity ramp derived from chartInput over canvas, plus subtle rank fill.
  heatEmpty: "#efeee9",
  heatFuture: "#f7f6f3",
  heat1: "#cfe1f6",
  heat2: "#9dc3ef",
  heat3: "#62a0e8",
  heat4: "#257de0",
  heatRank: "#d7e7f7",
};

export const light = {
  ...warm,
  destructiveFill: warm.red,
  destructiveInk: contrastingInk(warm.red),
  foreground: warm.ink,
  strongInk: warm.ink,
  ...readingColors(warm.ink, warm.blue, warm.green),
};

/** Keep prose brighter than secondary labels without putting white text on a black canvas. */
const cool: typeof warm = {
  canvas: "#131416",
  input: "#1e2023",
  surface: "#191a1d",
  chrome: "#191a1da8",
  selected: "#292d33",
  ink: "#e4e5e7",
  muted: "#a3a6ad",
  laterInk: "#878a90",
  mutedInk: "#bcbec2",
  faint: "#92959c",
  border: "#2b2d31",
  strong: "#6b6d75",
  button: "#e4e5e7",
  buttonInk: "#131416",
  brand: "#e4e5e7",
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
  ring: "#94979e",
  selectedSoft: "#292d3380",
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
  heatEmpty: "#22252a",
  heatFuture: "#18191c",
  heat1: "#142b44",
  heat2: "#1e4978",
  heat3: "#286ab2",
  heat4: "#338ced",
  heatRank: "#142941",
};

export const dark: typeof light = {
  ...cool,
  destructiveFill: cool.red,
  destructiveInk: contrastingInk(cool.red),
  foreground: "#d7d8da",
  strongInk: "#eff0f2",
  ...readingColors(cool.ink, cool.blue, cool.green),
};

export const Palette = context<() => typeof light>(() => light);

export function colors(): () => typeof light {
  return Palette();
}

/** The design's keyboard focus, in `ring`: 3px outside the view, or `inset` 1px inside it for a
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

export const row: ViewStyle = { flexDirection: "row", alignItems: "center" };

export const grow: ViewStyle = { flex: 1, minWidth: 0, minHeight: 0 };

export const fill: ViewStyle = {
  position: "absolute",
  top: 0,
  right: 0,
  bottom: 0,
  left: 0,
};

// nsh registers the imported faces under their family names. The bundled Latin faces lack Han glyphs.
// Name CJK faces before the final monospace fallback to avoid serif glyphs on Windows
// in Chinese code. Leave emoji and missing glyphs to the platform.
const systemCjk =
  '"MiSans", "HarmonyOS Sans SC", "OPPO Sans", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", "Noto Sans SC", "Source Han Sans SC"';
// NSH treats the Apple aliases as generic system faces on every native OS.
// On the web the browser resolves the aliases when available.
const preferAppleSystem =
  platform.os === "macos" || platform.os === "ios" || platform.os === "web";
const systemSans = preferAppleSystem
  ? `-apple-system, BlinkMacSystemFont, ${inter}, "Segoe UI", Roboto`
  : `${inter}, "Segoe UI", Roboto`;
const systemMono =
  'ui-monospace, "Cascadia Mono", "SF Mono", Menlo, Consolas, "Liberation Mono", "DejaVu Sans Mono", "Noto Sans Mono"';

/** Prefer Apple system faces where supported, then the bundled Inter face. */
export const systemFont = `${systemSans}, ${systemCjk}, system-ui, sans-serif`;
/** Keep the user's chosen face first. Prefer PingFang over optional CJK fonts on Apple. */
export const readingFont = preferAppleSystem
  ? `${systemSans}, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", system-ui, sans-serif`
  : systemFont;
export const displayFont = `${instrumentSans}, ${systemFont}`;

/** Code, paths and aligned numbers use the IBM Plex Mono + CJK stack. */
export const monospaceFont = `${ibmPlexMono}, ${systemMono}, ${systemCjk}, monospace`;

/** Chat inline code only. Other monospace roles keep their metrics. */
export const inlineCodeFont = `${jetBrainsMono}, ${monospaceFont}`;

export const Fonts = context<() => { interface: string; mono: string }>(() => ({
  interface: "",
  mono: "",
}));

export function fontFamily(family: string, fallback = systemFont): string {
  if (!family.trim()) {
    return fallback;
  }
  return `${JSON.stringify(family.trim())}, ${fallback}`;
}

/** A monospace surface's stack: the monospace font chosen in Appearance, then, for an empty
 * setting, `monospaceFont`. It does not follow the interface font: what is set in monospace is
 * so for its width, and the interface font may not have one. */
export function monoFontFamily(fonts: { mono: string }): string {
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

/** The reading column keeps its own measure, including in a narrow pane. */
export const readingFaces = {
  body: face(14, 24, 24),
  title: face(18, 24, 24),
  section: face(16, 24, 24),
  code: face(13, 18, 18),
  inline: face(12, 16, 16),
};

/**
 * The type scale. Each step is readable as a step from the one before it: a caption is a step
 * under a row's text, a title two over it. Running text in Chinese has the roomier `prose` line
 * (1.7), Hanzi needing more than the 1.4 that suits Latin. Phones read one step larger in the
 * two smallest roles.
 * - caption: times, counts, badges, metadata
 * - small: list rows, buttons, secondary text, help
 * - body: interface text, inputs
 * - reading: transcript prose (including notes inside an open work log)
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
  reading: {
    desktop: readingFaces.body,
    tablet: readingFaces.body,
    phone: readingFaces.body,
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
  return (): boolean => density() === "compact";
}

/** The type scale in the current layout: `const type = textFaces();` then
 * `fontSize: type("small").size`, inside a reactive scope. */
export function textFaces() {
  const layout = Screen();
  return (variant: TextVariant): TextFace => typeScale[variant][layout()];
}

/** `{ fontSize, lineHeight }` of a role, for a style that is not a `Label`
 * (a text input, a TextView's styles). */
export function textStyle(
  typeface: TextFace,
  leading: "line" | "prose" = "line",
): { fontSize: number; lineHeight: number } {
  return { fontSize: typeface.size, lineHeight: typeface[leading] };
}

/** Core Text darkens stems with auto. Keep regular prose distinct from emphasis on a dark Mac. */
export function textSmoothing(
  usage: "ui" | "prose" = "ui",
  os = platform.os,
): TextStyle["fontSmoothing"] {
  return (usage === "ui" || os === "macos") && colorScheme() === "dark"
    ? "antialiased"
    : "auto";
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
