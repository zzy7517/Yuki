import { expectPresent } from "../../../test/expect-present";
import { expect, test } from "nsh/test";
import { faceColor, nameHue, readableHue } from "../src/components/face-color";
import { palette } from "../src/components/theme";

// A member's name takes one hue — the phosphor green the faces once drawn at random all glowed —
// at a lightness that reads on the canvas of either theme (docs/DESIGN.md §17, member names'
// colour). Faces are chosen now, and the hue stayed.

type Rgb = [number, number, number];
const channels = (hex: string): Rgb =>
  [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16)) as Rgb;
const luminance = ([r, g, b]: Rgb) => {
  const linear = (value: number) => {
    const channel = value / 255;
    return channel <= 0.03928
      ? channel / 12.92
      : ((channel + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
};
const contrast = (a: string, b: string) => {
  const [high, low] = [luminance(channels(a)), luminance(channels(b))].sort(
    (x, y) => y - x,
  );
  return (high + 0.05) / (low + 0.05);
};
/** A colour's hue, in degrees, as HSL reads it. */
const hue = (hex: string) => {
  const [r, g, b] = channels(hex).map((value) => value / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const spread = max - min;
  if (spread === 0) {
    return 0;
  }
  const h =
    max === r
      ? ((g - b) / spread) % 6
      : max === g
        ? (b - r) / spread + 2
        : (r - g) / spread + 4;
  return (h * 60 + 360) % 360;
};

const light = palette("light").canvas;
const dark = palette("dark").canvas;
const seeds = [
  "ada",
  "lin",
  "grace",
  "a-ada",
  "Captain",
  "写手",
  "ada@example.com",
  "x",
];

test("a name's colour is set by its seed alone, and is a colour", () => {
  for (const seed of seeds) {
    const once = faceColor(seed, light);
    expect(once).toMatch(/^#[0-9a-f]{6}$/u);
    expect(faceColor(seed, light)).toBe(once);
  }
  // A seed that is the same to a reader is the same to the hash.
  expect(faceColor("Ada@example.com", light)).toBe(
    faceColor("ada@example.com", light),
  );
});

test("a name reads on the canvas of either theme", () => {
  for (const seed of seeds) {
    const onLight = expectPresent(faceColor(seed, light));
    const onDark = expectPresent(faceColor(seed, dark));
    expect(contrast(onLight, light)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(onDark, dark)).toBeGreaterThanOrEqual(4.5);
  }
});

test("a name keeps the one hue, at whatever lightness reads", () => {
  for (const seed of seeds) {
    const name = expectPresent(faceColor(seed, light));
    // The walk changes lightness only, so the hue stays, give or take rounding.
    expect(Math.abs(hue(name) - hue(nameHue))).toBeLessThanOrEqual(2);
  }
});

test("every name is one colour, whatever the seed", () => {
  const names = new Set(seeds.map((seed) => faceColor(seed, light)));
  expect(names.size).toBe(1);
});

test("a hue is walked toward ink on a light canvas and toward white on a dark one", () => {
  // Yellow, the hue that is brightest at any lightness, has to go dark to read on white.
  expect(luminance(channels(readableHue("#ffff00", light)))).toBeLessThan(0.2);
  // Blue, the darkest, has to go light to read on the dark canvas.
  expect(luminance(channels(readableHue("#0000ff", dark)))).toBeGreaterThan(
    0.2,
  );
  for (const canvas of [light, dark]) {
    for (const hue of ["#ff0000", "#00ff00", "#00ffff", "#ff00ff", "#808080"])
      expect(contrast(readableHue(hue, canvas), canvas)).toBeGreaterThanOrEqual(
        4.5,
      );
  }
});
