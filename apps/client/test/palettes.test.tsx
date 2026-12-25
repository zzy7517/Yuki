import { setColorScheme } from "nsh";
import { expect, test } from "nsh/test";
import { storedPalette } from "../src/app/appearance-preferences";
import { onlyMode, paletteIds } from "../src/components/palettes";
import { palette, textSmoothing } from "../src/components/theme";

const modes = ["light", "dark"] as const;

test("Appearance offers Pure Neutral default and optional Tone Sand", () => {
  expect([...paletteIds]).toEqual(["default", "sand"]);
  for (const id of paletteIds) expect(storedPalette(id)).toBe(id);
  for (const retired of [
    "win98",
    "xp",
    "mono",
    "ironfire",
    "dusk",
    "vercel",
    "unknown",
    null,
  ])
    expect(storedPalette(retired)).toBe("default");
  expect(storedPalette("local:local-paper")).toBe("local:local-paper");
});

test("default uses Pure Architectural Neutral surfaces and ink, and Tone Sand stays warm-neutral", () => {
  const channels = (hex: string) =>
    [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16));
  const neutrals = [
    "canvas",
    "surface",
    "selected",
    "ink",
    "muted",
    "mutedInk",
    "faint",
    "border",
    "strong",
    "button",
    "buttonInk",
    "brand",
    "ring",
  ] as const;
  for (const mode of modes) {
    const c = palette(mode, "default");
    for (const role of neutrals) {
      const [r, g, b] = channels(c[role]);
      const spread = Math.max(r, g, b) - Math.min(r, g, b);
      expect([mode, role, spread <= 10]).toEqual([mode, role, true]);
    }
    const sand = palette(mode, "sand");
    for (const role of neutrals) {
      const [r, g, b] = channels(sand[role]);
      const spread = Math.max(r, g, b) - Math.min(r, g, b);
      expect([
        "sand",
        mode,
        role,
        mode === "light" ? spread <= 12 && r >= b : spread <= 12,
      ]).toEqual(["sand", mode, role, true]);
    }
  }
  const lightPalette = palette("light", "default");
  expect(lightPalette.chrome).toBe(lightPalette.surface);
  const darkPalette = palette("dark", "default");
  expect(luminance(darkPalette.canvas)).toBeLessThan(
    luminance(darkPalette.surface),
  );
  expect(darkPalette.chrome).toMatch(/^#[0-9a-f]{8}$/i);
});

test("textSmoothing uses antialiased in dark mode and auto in light mode", () => {
  try {
    setColorScheme("dark");
    expect(textSmoothing()).toBe("antialiased");
    setColorScheme("light");
    expect(textSmoothing()).toBe("auto");
  } finally {
    setColorScheme("system");
  }
});

/** WCAG 2.x's relative luminance of an opaque colour. */
function luminance(hex: string) {
  const channel = (at: number) => {
    const s = Number.parseInt(hex.slice(at, at + 2), 16) / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

/** WCAG 2.x's contrast ratio of two opaque colours, 1 to 21. */
function contrast(a: string, b: string) {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

test("every palette reads, in both modes: its text, its four states and its brand", () => {
  // What docs/DESIGN.md §3 holds a palette to. The brand is held to it where it is drawn: the
  // ground of the primary button and of an unread count with the button's ink on it (the same
  // pair hovered and pressed), and the edge of a chosen row, which has only to be seen.
  const failing: string[] = [];
  for (const id of paletteIds) {
    for (const mode of modes) {
      const c = palette(mode, id);
      const reads = (
        what: string,
        ink: string,
        ground: string,
        least: number,
      ) => {
        const ratio = contrast(ink, ground);
        if (ratio < least)
          failing.push(
            `${id} ${mode}: ${what} is ${ratio.toFixed(2)}:1 (${ink} on ${ground}), under ${least}`,
          );
      };
      reads("the text in an input", c.ink, c.input, 7);
      reads("the text on the page", c.ink, c.canvas, 7);
      reads("the text on the shell", c.ink, c.surface, 7);
      reads("ranked bar label on heatRank", c.ink, c.heatRank, 7);
      for (const [name, ground] of [
        ["page", c.canvas],
        ["shell", c.surface],
        ["chosen row", c.selected],
      ] as const)
        reads(`an explanation on the ${name}`, c.muted, ground, 4.5);
      reads("the faint on the page", c.faint, c.canvas, 3);
      reads(
        "tactile control border on page (WCAG 1.4.11)",
        c.strong,
        c.canvas,
        3,
      );
      reads(
        "tactile control border on shell (WCAG 1.4.11)",
        c.strong,
        c.surface,
        3,
      );
      for (const [state, colour] of [
        ["blue", c.blue],
        ["green", c.green],
        ["purple", c.purple],
        ["warning", c.warning],
        ["warning text", c.warningInk],
        ["red", c.red],
      ] as const)
        reads(`${state} on the page`, colour, c.canvas, 4.5);
      reads("the button's ink on the brand", c.buttonInk, c.brand, 4.5);
      reads("the primary button hovered", c.buttonInk, c.ink, 4.5);
      reads("the primary button pressed", c.buttonInk, c.mutedInk, 4.5);
      reads("the brand on a chosen row", c.brand, c.selected, 3);
      // What sits on the brand is one colour in a palette, whichever name it is drawn under.
      expect([id, mode, c.button]).toEqual([id, mode, c.brand]);
    }
  }
  expect(failing).toEqual([]);
});

test("Mono follows both color modes", () => {
  expect(onlyMode("default")).toBe(undefined);
  for (const role of ["canvas", "surface", "ink"] as const)
    expect(palette("light")[role]).not.toBe(palette("dark")[role]);
});
