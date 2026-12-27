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
