import { colorScheme } from "nsh";

// Shared dimensions live here. Component-specific sizes use named constants on the same grid.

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
 * section, a Markdown heading) and for a chosen thing's label. */
export const weight = { regular: 400, medium: 500, strong: 600 } as const;

/** Letter spacing, in em of the text's size: `code` for pairing codes, `tight` for display
 * text. */
export const tracking = { code: 0.08, tight: -0.02 } as const;

/** Border widths. */
export const border = { hair: 1, thick: 2 } as const;

/** Lody's inline code inset stays within the 24pt reading line. */
export const inlineCodeInset = {
  paddingHorizontal: 3,
  paddingVertical: 0.5,
} as const;

/** ELY shadcn radii. Keep Yuki's compact control heights and touch targets. */
export const radius = {
  check: 4,
  sm: 6,
  md: 8,
  lg: 10,
  xl: 14,
  confirmation: 22,
  pill: 999,
} as const;

/** A view drawn faded: `disabled` (what cannot be used now), `muted` (what is there but not the
 * point). */
export const opacity = { disabled: 0.5, muted: 0.7 } as const;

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
  card: ShadowLayer[];
  popover: ShadowLayer[];
  modal: ShadowLayer[];
  float: ShadowLayer[];
};

/** ELY xs, sm, md and lg shadows. Dark surfaces need more contact contrast. */
function elevations(controlInk: string, ink: string): ShadowSet {
  const contact = [{ x: 0, y: 1, blur: 2, color: controlInk }];
  const modal = [
    { x: 0, y: 10, blur: 15, spread: -3, color: ink },
    { x: 0, y: 4, blur: 6, spread: -4, color: ink },
  ];
  return {
    control: contact,
    card: [
      { x: 0, y: 1, blur: 3, color: ink },
      { x: 0, y: 1, blur: 2, spread: -1, color: ink },
    ],
    popover: [
      { x: 0, y: 4, blur: 6, spread: -1, color: ink },
      { x: 0, y: 2, blur: 4, spread: -2, color: ink },
    ],
    modal,
    float: modal,
  };
}

const shadowLight = elevations("#0000000d", "#0000001a");
const shadowDark = elevations("#00000033", "#00000066");

export function shadow(): ShadowSet {
  return colorScheme() === "dark" ? shadowDark : shadowLight;
}

/** A solid outer ring for controls, a solid inset for rows clipped by their parent. */
export const focus = {
  ring: { outlineWidth: 3, outlineOffset: 0 },
  ringInset: { outlineWidth: 1, outlineOffset: -1 },
} as const;

/** The layout's fixed sizes. */
export const sizes = {
  sidebar: 288,
  tabletList: 320,
  /** Width that keeps a full conversation tree and its caption details visible. */
  wideListAt: 960,
  rail: 64,
  panel: 360,
  header: 48,
  sectionHeader: 40,
  phoneNav: 64,
};

/** Each role has a size and line height per layout in theme.ts. */
export type TextVariant =
  | "caption"
  | "small"
  | "body"
  | "reading"
  | "subtitle"
  | "title"
  | "display";

export type DensityName = "compact" | "regular";

/** What a component takes by default in each density, when its caller says nothing. */
interface DensityDefaults {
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
