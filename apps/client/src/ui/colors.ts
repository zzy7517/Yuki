const channel = (hex: string, at: number): number =>
  Number.parseInt(hex.slice(at, at + 2), 16);
/** `color` over `base` at `amount` (0..1), as #rrggbb. */
export function mix(color: string, base: string, amount: number): string {
  return `#${[1, 3, 5]
    .map((at) =>
      Math.round(channel(color, at) * amount + channel(base, at) * (1 - amount))
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

/** A little less chroma on routine activity, without making it translucent. */
function quietStatus(hex: string): string {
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
    inlineCode: `${ink}12`,
    proseCode: `${ink}0f`,
    tableLine: `${ink}14`,
    tableEdge: `${ink}24`,
    tableOutline: `${ink}0f`,
    tableHeader: `${ink}08`,
    navHover: `${ink}0f`,
    navCurrent: `${ink}1a`,
    referenceFill: `${blue}1a`,
    activityBlue: local ? blue : quietStatus(blue),
    activityGreen: local ? green : quietStatus(green),
  };
}

const luminance = (hex: string): number => {
  const linear = (at: number): number => {
    const v = channel(hex, at) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(1) + 0.7152 * linear(3) + 0.0722 * linear(5);
};

/** The text colour with the better contrast on a fill. */
// design-value: black or white on a solid fill, whichever reads; the same in both themes
export const contrastingInk = (fill: string): string =>
  luminance(fill) > 0.179 ? "#000000" : "#FFFFFF";
