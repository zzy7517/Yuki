import {
  type light,
  type TextFace,
  type TextVariant,
  colors,
  fontFamily,
  readingFont,
  inlineCodeFont,
  readingFaces,
  Fonts,
  monoFontFamily,
  textFaces,
  textSmoothing,
  textStyle,
} from "../../ui";
import type { TextStyle } from "nsh";
import type {
  RichEditorStyles,
  TextViewClasses,
  TextViewStyles,
} from "nsh/base";

import { border, inlineCodeInset, space, weight } from "../../ui/tokens";

const tokens = { border, space, weight };

// The look of a text, said once for the editor (nsh `RichEditor`) and for the text shown
// (nsh `TextView`). A plugin says it by part (`TextParts`, TextView's names); each side turns the
// parts into its own: the editor's node and mark styles, the view's part styles. What only one
// side has (the editor's list markers and caret, a node's attribute selector; the view's code
// block parts) the plugin says for that side alone.

/** What a text's styles are made of: the theme's colours, type scale, faces and tokens. */
export interface TextTheme {
  colors: typeof light;
  /** The design's numbers (tokens.ts), for a plugin's spacing and rules. */
  tokens: typeof tokens;
  face: (variant: TextVariant) => TextFace;
  /** The interface font's family stack. */
  font: string;
  proseFont: string;
  /** The monospace family stack. */
  mono: string;
  inlineMono: string;
}

/** The theme a text is drawn with, as it changes (in a component). */
export function useTextTheme(): () => TextTheme {
  const c = colors();
  const fonts = Fonts();
  const type = textFaces();
  return () => ({
    colors: c(),
    tokens,
    face: type,
    font: fontFamily(fonts().interface),
    proseFont: fontFamily(fonts().interface, readingFont),
    mono: monoFontFamily(fonts()),
    inlineMono: fontFamily(fonts().mono, inlineCodeFont),
  });
}

/** Input fields and compact tool text use the interface face. */
export function baseText(
  theme: TextTheme,
  variant: "body" | "small" = "body",
): TextStyle {
  return {
    color: theme.colors.foreground,
    fontFamily: theme.font,
    fontSmoothing: textSmoothing(),
    ...textStyle(theme.face(variant), "prose"),
  };
}

// TextView adds both margins to the column gap. Give the heading ownership
// of its spacing so adjacent lists don't trim the same gap a second time.
const blockGap = space[12];
const afterHeading = `mb-[-${blockGap - space[8]}px] last:mb-0`;
const headingGap = (above: number): string =>
  `mt-[${above - blockGap}px] first:mt-0 ${afterHeading}`;

export const readingClasses: TextViewClasses = {
  heading1: headingGap(space[24]),
  heading2: headingGap(space[20]),
  heading3: headingGap(space[16]),
  // A trailing sublist needs 2pt in addition to the next item's 2pt.
  // A standalone list has no outer spacing.
  list: `last:mb-[${space[2]}px] only:mb-0`,
};

// NSH 0.11 reserves 1.4 × 15pt for the marker and widens it for long
// numbers. Add the difference rather than overriding that dynamic width.
const listInset = space[24] - 21;

/** Both the live reply and its Markdown process notes use the same reading hierarchy. */
export function readingStyles(theme: TextTheme): TextViewStyles {
  const { colors: c, proseFont, mono, inlineMono } = theme;
  const section = {
    color: c.strongInk,
    fontWeight: weight.strong,
    letterSpacing: 0,
  };
  return {
    root: {
      ...textStyle(readingFaces.body),
      fontFamily: proseFont,
      fontSmoothing: textSmoothing("prose"),
      fontWeight: weight.regular,
      color: c.ink,
      gap: blockGap,
    },
    heading1: {
      ...section,
      ...textStyle(readingFaces.title),
    },
    heading2: {
      ...section,
      ...textStyle(readingFaces.section),
    },
    heading3: {
      ...section,
      ...textStyle(readingFaces.body),
    },
    strong: { color: c.strongInk, fontWeight: weight.strong },
    rule: {
      borderTopWidth: border.hair,
      borderColor: c.border,
      marginVertical: space[4],
    },
    blockquote: {
      borderLeftWidth: border.thick,
      borderColor: c.strong,
      paddingLeft: space[12],
      marginVertical: 0,
      gap: blockGap,
      color: c.muted,
    },
    code: {
      fontFamily: inlineMono,
      fontSize: readingFaces.inline.size,
      color: c.ink,
      backgroundColor: c.proseCode,
      ...inlineCodeInset,
    },
    codeBlockCode: { fontFamily: mono, ...textStyle(readingFaces.code) },
    listItem: { marginVertical: 0, gap: 0 },
    listItemContent: { gap: space[4] },
    list: { paddingStart: listInset, gap: space[2] },
  };
}

/** The parts both sides have, by TextView's names. */
export interface TextParts {
  heading1?: TextStyle;
  heading2?: TextStyle;
  heading3?: TextStyle;
  blockquote?: TextStyle;
  /** Bulleted and numbered lists. */
  list?: TextStyle;
  /** A code block: its box and its text. */
  codeBlock?: TextStyle;
  /** A rule (`---`). */
  rule?: TextStyle;
  strong?: TextStyle;
  emphasis?: TextStyle;
  strikethrough?: TextStyle;
  /** Code in text. */
  code?: TextStyle;
  link?: TextStyle;
}

/** The editor's own: its parts (list markers, the task box), and node or mark styles by the
 * editor's selectors (`codeBlock[folded=true]`). */
interface EditorLook
  extends Partial<Omit<RichEditorStyles, "nodes" | "marks">> {
  nodes?: Record<string, TextStyle>;
  marks?: Record<string, TextStyle>;
  /** Classes of its parts, for states only classes reach (`checked:` on the task box). */
  classes?: Record<string, string>;
}

/** A plugin's look, from the theme. */
export interface TextStyles {
  /** The parts both sides draw alike. */
  common?: (theme: TextTheme) => TextParts;
  /** Over them, in the editor. */
  editor?: (theme: TextTheme) => EditorLook;
  /** Over them, where the text is shown. */
  view?: (theme: TextTheme) => TextViewStyles;
}

/** Where each part goes in the editor: the node types, or the mark. */
const EDITOR_NODES: Partial<Record<keyof TextParts, string[]>> = {
  heading1: ["heading[level=1]"],
  heading2: ["heading[level=2]"],
  heading3: ["heading[level=3]"],
  blockquote: ["blockquote"],
  list: ["bulletList", "orderedList"],
  codeBlock: ["codeBlock"],
  rule: ["horizontalRule"],
};
const EDITOR_MARKS: Partial<Record<keyof TextParts, string>> = {
  strong: "bold",
  emphasis: "italic",
  strikethrough: "strike",
  code: "code",
  link: "link",
};

/** The text of a style: what a code block's code takes in the view, the box keeping the rest. */
const TEXT_KEYS = new Set([
  "color",
  "fontFamily",
  "fontSmoothing",
  "fontSize",
  "fontWeight",
  "fontStyle",
  "lineHeight",
  "letterSpacing",
]);

function splitText(style: TextStyle): {
  box: TextStyle;
  text: TextStyle;
} {
  const box: Record<string, unknown> = {};
  const text: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(style)) {
    (TEXT_KEYS.has(key) ? text : box)[key] = value;
  }
  return { box: box as TextStyle, text: text as TextStyle };
}

const over = <T extends object>(base: T | undefined, top: T | undefined): T =>
  ({ ...base, ...top }) as T;

/** The plugins' common parts, over one another in their order. */
export function partsOf(
  plugins: readonly { styles?: TextStyles }[],
  theme: TextTheme,
): TextParts {
  const parts: Record<string, TextStyle> = {};
  for (const plugin of plugins) {
    for (const [key, value] of Object.entries(
      plugin.styles?.common?.(theme) ?? {},
    ))
      parts[key] = over(parts[key], value as TextStyle);
  }
  return parts as TextParts;
}

/** The plugins' look in the editor: node and mark styles, and the editor's own parts. */
export function editorLook(
  plugins: readonly { styles?: TextStyles }[],
  theme: TextTheme,
): {
  nodes: Record<string, TextStyle>;
  marks: Record<string, TextStyle>;
  own: Partial<RichEditorStyles>;
  classes: Record<string, string>;
} {
  const nodes: Record<string, TextStyle> = {};
  const marks: Record<string, TextStyle> = {};
  const common: Record<string, TextStyle> = { ...partsOf(plugins, theme) };
  for (const [part, style] of Object.entries(common)) {
    const key = part as keyof TextParts;
    for (const node of EDITOR_NODES[key] ?? []) {
      nodes[node] = over(nodes[node], style);
    }
    const mark = EDITOR_MARKS[key];
    if (mark !== undefined && mark !== "") {
      marks[mark] = over(marks[mark], style);
    }
  }
  let own: Partial<RichEditorStyles> = {};
  const classes: Record<string, string> = {};
  for (const plugin of plugins) {
    const {
      nodes: n,
      marks: m,
      classes: c,
      ...rest
    } = plugin.styles?.editor?.(theme) ?? {};
    for (const [key, value] of Object.entries(c ?? {})) {
      classes[key] = classes[key] ? `${classes[key]} ${value}` : value;
    }
    for (const [key, value] of Object.entries(n ?? {})) {
      nodes[key] = over(nodes[key], value);
    }
    for (const [key, value] of Object.entries(m ?? {})) {
      marks[key] = over(marks[key], value);
    }
    own = { ...own, ...rest };
  }
  return { nodes, marks, own, classes };
}

/** nsh draws the grid's top and left edges, and each cell's right and bottom.
 * A 6% inset line over the 8% grid brings all four outer edges to about 14%. */
export function tableStyles(
  c: typeof light,
  fit: TextStyle = {},
): TextViewStyles {
  return {
    tableGrid: {
      borderTopColor: c.tableLine,
      borderLeftColor: c.tableLine,
      outlineWidth: tokens.border.hair,
      outlineOffset: -tokens.border.hair,
      outlineColor: c.tableOutline,
    },
    tableHead: { backgroundColor: c.tableHeader },
    tableCell: {
      ...fit,
      color: c.ink,
      fontWeight: tokens.weight.regular,
      borderRightColor: c.tableLine,
      borderBottomColor: c.tableLine,
    },
    tableHeaderCell: {
      ...fit,
      color: c.ink,
      fontWeight: tokens.weight.regular,
      borderRightColor: c.tableLine,
      borderBottomColor: c.tableEdge,
    },
  };
}

/** The plugins' look where the text is shown: TextView's part styles. */
export function viewLook(
  plugins: readonly { styles?: TextStyles }[],
  theme: TextTheme,
): TextViewStyles {
  const { codeBlock, ...parts } = partsOf(plugins, theme);
  const styles: Record<string, unknown> = {
    ...parts,
    ...tableStyles(theme.colors),
  };
  // The marker of a list's item is quieter than the item's text: it says where the item starts.
  styles.listMarker = { color: theme.colors.muted };
  // Each highlight supplies its own fill (search matches and GitHub links).
  styles.highlight = { color: theme.colors.ink };
  if (codeBlock) {
    const { box, text } = splitText(codeBlock);
    styles.codeBlock = box;
    styles.codeBlockCode = text;
  }
  for (const plugin of plugins) {
    for (const [key, value] of Object.entries(
      plugin.styles?.view?.(theme) ?? {},
    ))
      styles[key] = over(styles[key] as object, value as object);
  }
  return styles as TextViewStyles;
}
