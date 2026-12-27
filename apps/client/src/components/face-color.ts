/*
 * The colour of a member's name: the hue of its face.
 *
 * Every face glowed the same phosphor green — the Terminal preset the faces were drawn in
 * pinned it — and a member still reads the same in a row of the transcript as in its avatar
 * (docs/DESIGN.md §17, member names' colour), so the hue is kept now that faces are chosen,
 * not drawn. The glow's own lightness is no good for text, so the name keeps the hue and walks
 * the lightness until it reads on the canvas it is drawn on, in either theme.
 */

/** The one hue a member's name takes. */
export const nameHue = "#4ade80";

/** The least contrast (WCAG's for text) a name has with the canvas under it. */
const readable = 4.5;

type Rgb = [number, number, number];

const cache = new Map<string, string>();

function channels(hex: string): Rgb {
  return [1, 3, 5].map((at) =>
    Number.parseInt(hex.slice(at, at + 2), 16),
  ) as Rgb;
}

function hexOf([r, g, b]: Rgb): string {
  return `#${[r, g, b]
    .map((value) => Math.round(value).toString(16).padStart(2, "0"))
    .join("")}`;
}

/** WCAG's relative luminance. */
function luminance([r, g, b]: Rgb): number {
  const linear = (value: number): number => {
    const channel = value / 255;
    return channel <= 0.03928
      ? channel / 12.92
      : ((channel + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

function contrast(a: Rgb, b: Rgb): number {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
}

function hslOf([r, g, b]: Rgb): { h: number; s: number; l: number } {
  const max = Math.max(r, g, b) / 255;
  const min = Math.min(r, g, b) / 255;
  const l = (max + min) / 2;
  const spread = max - min;
  if (spread === 0) {
    return { h: 0, s: 0, l };
  }
  const s = spread / (1 - Math.abs(2 * l - 1));
  const [red, green, blue] = [r, g, b].map((value) => value / 255);
  const h =
    max === red
      ? ((green - blue) / spread) % 6
      : max === green
        ? (blue - red) / spread + 2
        : (red - green) / spread + 4;
  return { h: (h * 60 + 360) % 360, s, l };
}

function rgbOf(h: number, s: number, l: number): Rgb {
  const chroma = (1 - Math.abs(2 * l - 1)) * s;
  const second = chroma * (1 - Math.abs(((h / 60) % 2) - 1));
  const [r, g, b] =
    h < 60
      ? [chroma, second, 0]
      : h < 120
        ? [second, chroma, 0]
        : h < 180
          ? [0, chroma, second]
          : h < 240
            ? [0, second, chroma]
            : h < 300
              ? [second, 0, chroma]
              : [chroma, 0, second];
  const match = l - chroma / 2;
  return [r + match, g + match, b + match].map((value) => value * 255) as Rgb;
}

/** A saturation that keeps the hue legible as a colour: a grey face stays a grey name. */
const leastSaturation = 0.35;
const mostSaturation = 0.7;

/** Where the walk starts and stops, as HSL lightness: toward ink on a light canvas, toward white on a dark one. */
const lightStart = 0.4;
const lightLeast = 0.12;
const darkStart = 0.7;
const darkMost = 0.92;
const step = 0.02;

/**
 * The colour of the name of the member whose face is drawn from `seed`, readable on `canvas`
 * (a `#rrggbb` colour, the theme's). The same seed and canvas give the same colour.
 */
export function faceColor(seed: string, canvas: string): string {
  const key = `${seed}\n${canvas}`;
  const known = cache.get(key);
  if (known !== undefined) {
    return known;
  }
  const color = readableHue(nameHue, canvas);
  // Faces seen in one session are few; a draw adds four.
  if (cache.size > 500) {
    cache.clear();
  }
  cache.set(key, color);
  return color;
}

/** `hue` (a `#rrggbb` colour) at a lightness that reads on `canvas`. */
export function readableHue(hue: string, canvas: string): string {
  const ground = channels(canvas);
  const { h, s } = hslOf(channels(hue));
  const saturation = Math.min(mostSaturation, Math.max(leastSaturation, s));
  const towardWhite = luminance(ground) < 0.5;
  let l = towardWhite ? darkStart : lightStart;
  let color = rgbOf(h, saturation, l);
  while (contrast(color, ground) < readable) {
    const next = towardWhite ? l + step : l - step;
    if (next > darkMost || next < lightLeast) {
      break;
    }
    l = next;
    color = rgbOf(h, saturation, l);
  }
  return hexOf(color);
}
