import type { TextVariant } from "./theme";
import { colorScheme } from "nsh";

// The design's numbers, said once (#356, the plan in "NSH 客户端设计值盘点与收敛方案" v3).
// Every length is 1, 2 or a multiple of 4. Colours are the palette's (theme.ts `light` / `dark`),
// text sizes the type scale's (theme.ts `typeScale`). What is not a token (a row's height, a
// column's or a dialog's width) is a named constant in its component, on the same grid
// (`dialogWidth`, `const rowHeight = 52`). A number written anywhere else needs a
// `// design-value: <reason>` (scripts/check-design-values.ts).

/** The one scale of lengths: spacing, offsets and the height of a row (its text's line height
 * and the space around it). 1 is the hairline beside a 1px border. */
export const space = {
  1: 1,
  2: 2,
  4: 4,
  8: 8,
  12: 12,
  16: 16,
  20: 20,
  24: 24,
  32: 32,
  40: 40,
  48: 48,
  64: 64,
} as const;

/** The height of a control (a button, an input, a select); `touch` is the least a finger gets on
 * a phone. */
export const control = { sm: 24, md: 28, lg: 32, touch: 44 } as const;

/** An icon's size. */
export const icon = { sm: 12, md: 16, lg: 20 } as const;

/** An avatar's size; `xl` is Captain's card and the avatar editor. */
export const avatar = { sm: 16, md: 24, lg: 32, xl: 40 } as const;

/** The weights the shipped faces draw: Regular; `medium` for what is named inside a row or a
 * list, a group's name, a value beside its label; `strong` for what heads something (a title, a
 * section, a Markdown heading) and for a chosen thing's label. Geist has SemiBold for 600 and
 * JetBrains Mono Bold (700). */
export const weight = { regular: 400, medium: 500, strong: 600 } as const;

/** Letter spacing, in em of the text's size: `code` for pairing codes, `tight` for display
 * text. */
export const tracking = { code: 0.08, tight: -0.02 } as const;

/** A tracking step in pixels, for text of `size` (a `Label` takes `tracking` itself). */
export const tracked = (step: keyof typeof tracking, size: number): number =>
  tracking[step] * size;

/** Border widths. */
export const border = { hair: 1, thick: 2 } as const;

/**
 * Corner radii (the design's own ladder, 4/6/8/12 — the one scale here that is not on the 4 grid,
 * because a corner reads as a corner at this step and not at the next one up): for what floats
 * — a card, a board's column and its cards, a menu, a band — and for the box of a control (a
 * button, an input, a select), never for a row or a table's column head, whose corner would say
 * "this sits above the page" when it does not. A step each: `sm` for a tag and a checkbox's
 * square, `md` for a control, `lg` for a card and what floats over the page, `xl` for a dialog.
 * `pill` is half the height of what it wraps: a status badge, a switch, a radio.
 */
export const radius = { sm: 4, md: 6, lg: 8, xl: 12, pill: 999 } as const;

/** A view drawn faded: `disabled` (what cannot be used now), `muted` (what is there but not the
 * point). */
export const opacity = { disabled: 0.45, muted: 0.7 } as const;

/** What draws over what: a sticky bar, the island, a dialog with its scrim, a toast. Order inside
 * one component (1, 2, 3) is that component's own. */
export const layer = {
  sticky: 10,
  island: 40,
  modal: 100,
  toast: 1000,
} as const;

/** The app's own scroll bar (`components/scrollbar.ts`): how wide the bar is across its axis,
 * the room around the thumb inside it (so the thumb is 6 across and stands 2 off the edge), and
 * the shortest a thumb gets on a long content, so it stays easy to grab. */
export const scrollbar = { bar: 10, inset: 2, thumbMin: 32 } as const;

type ShadowLayer = {
  x: number;
  y: number;
  blur: number;
  color: string;
  /** Grows (or, below zero, pulls in) the shadow's box: a far layer pulled in stays under the
   * thing instead of fogging its sides. */
  spread?: number;
};
type ShadowSet = {
  control: ShadowLayer[];
  primary: ShadowLayer[];
  card: ShadowLayer[];
  popover: ShadowLayer[];
  modal: ShadowLayer[];
  float: ShadowLayer[];
};

/** Light warm paper: a hair of warm ink shade, so a lifted card reads softly above warm paper.
 * Each step up is the step below with one more, farther layer: contact, then key, then ambient. */
const shadowLight: ShadowSet = {
  control: [{ x: 0, y: 1, blur: 2, color: "#1c1b180d" }],
  primary: [
    { x: 0, y: 1, blur: 2, color: "#1c1b182e" },
    { x: 0, y: 2, blur: 6, spread: -1, color: "#1c1b181a" },
  ],
  card: [
    { x: 0, y: 1, blur: 2, color: "#1c1b1808" },
    { x: 0, y: 2, blur: 8, spread: -2, color: "#1c1b180d" },
  ],
  popover: [
    { x: 0, y: 1, blur: 2, color: "#1c1b180d" },
    { x: 0, y: 4, blur: 12, spread: -2, color: "#1c1b1814" },
    { x: 0, y: 16, blur: 40, spread: -8, color: "#1c1b1822" },
  ],
  modal: [
    { x: 0, y: 2, blur: 4, color: "#1c1b180d" },
    { x: 0, y: 12, blur: 24, spread: -6, color: "#1c1b181c" },
    { x: 0, y: 32, blur: 72, spread: -16, color: "#1c1b1833" },
  ],
  float: [
    { x: 0, y: 1, blur: 3, color: "#1c1b181c" },
    { x: 0, y: 6, blur: 20, spread: -4, color: "#1c1b1822" },
  ],
};

/** Dark ground (`#101820`): a tighter black contact shadow plus a deeper ambient wash. */
const shadowDark: ShadowSet = {
  control: [{ x: 0, y: 1, blur: 2, color: "#00000066" }],
  primary: [
    { x: 0, y: 1, blur: 2, color: "#00000080" },
    { x: 0, y: 2, blur: 6, spread: -1, color: "#00000066" },
  ],
  card: [
    { x: 0, y: 1, blur: 2, color: "#00000080" },
    { x: 0, y: 4, blur: 12, color: "#00000099" },
  ],
  popover: [
    { x: 0, y: 2, blur: 6, color: "#00000099" },
    { x: 0, y: 12, blur: 32, color: "#000000cc" },
  ],
  modal: [
    { x: 0, y: 4, blur: 12, color: "#00000099" },
    { x: 0, y: 24, blur: 64, spread: -8, color: "#000000e6" },
  ],
  float: [
    { x: 0, y: 2, blur: 6, color: "#00000099" },
    { x: 0, y: 8, blur: 24, color: "#000000cc" },
  ],
};

/**
 * A shadow, as a `boxShadow` value (already the list the view takes), from the least lift to the
 * most: `control` for a control that takes a press and has a box (a plain button, a segmented
 * switch), `primary` for the primary button, `card` for what rests on the page (a board's card,
 * a task page's card, the composer's box, a question's card), `popover` for menus and popovers,
 * `modal` for a dialog, `float` for what floats over content (a toast, a floating button). What
 * is typed into (a field, a select's box) takes none.
 * Light and dark are different: slate on white, in layers that reach farther as the thing stands
 * higher; a deeper black contact and ambient wash on the dark ground. Read it in the view, so a
 * theme change redraws it.
 */
export function shadow(): ShadowSet {
  return colorScheme() === "dark" ? shadowDark : shadowLight;
}

/**
 * The light on the primary button's face, a `backgroundImage` over its ground: a wash of white
 * from the top edge that is gone past the middle, and a hair of shade at the foot. Black and
 * white only, so it sits on the brand of any palette, light or dark (on the dark default's
 * near-white button only the shade at the foot shows).
 */
export const sheen =
  "linear-gradient(180deg, #ffffff1a 0%, #ffffff00 60%, #0000000f 100%)";

/** The keyboard focus ring (its colour is the palette's `ring`): `ring` 2px outside the view,
 * `ringInset` 1px inside, for a row against an edge that would cut a ring outside it off. */
export const focus = {
  ring: { outlineWidth: 2, outlineOffset: 2 },
  ringInset: { outlineWidth: 1, outlineOffset: -1 },
} as const;

/** The layout's fixed sizes. */
export const sizes = {
  sidebar: 288,
  tabletList: 320,
  /** Width that keeps a full conversation tree and its caption details visible. */
  wideListAt: 960,
  rail: 64,
  panel: 400,
  header: 48,
  sectionHeader: 40,
  phoneNav: 64,
};

/** How tightly a part of the app is drawn (the `Density` context in theme.ts): `regular` in the
 * main area (chat, a task's page, Settings, routines); `compact` in the side panels, board cards,
 * menus and popovers, sidebar lists. */
export type DensityName = "compact" | "regular";

/** What a component takes by default in each density, when its caller says nothing. */
export interface DensityDefaults {
  /** A `Label`'s role. */
  text: TextVariant;
  /** A `Button`'s height and the size of its icon. */
  button: number;
  buttonIcon: number;
  /** An `Icon`'s size. */
  icon: number;
  /** An `AgentFace`'s size. */
  avatar: number;
  /** The role of an editor's text (`chatText.Editor`). */
  editor: "body" | "small";
}

/**
 * The defaults by density: `regular` takes the main area's steps, `compact` the side panels'
 * (the parts that say `<Compact>` at their root, density.tsx).
 */
export const densities: Record<DensityName, DensityDefaults> = {
  regular: {
    text: "body",
    button: control.sm,
    buttonIcon: icon.sm,
    icon: icon.md,
    avatar: avatar.md,
    editor: "body",
  },
  compact: {
    text: "small",
    button: control.sm,
    buttonIcon: icon.sm,
    icon: icon.sm,
    avatar: avatar.sm,
    editor: "small",
  },
};
