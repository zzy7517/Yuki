import { setColorScheme } from "nsh";
import { expect, test } from "nsh/test";
import { storedPalette } from "../src/app/appearance-preferences";
import { onlyMode, paletteIds } from "../src/components/palettes";
import { palette, textSmoothing } from "../src/components/theme";
import { captionControls, captionStyle } from "../src/components/window-style";

const modes = ["light", "dark"] as const;

test("Appearance offers just the neutral default and the two classic windows", () => {
  expect([...paletteIds]).toEqual(["default", "xp", "win98"]);
  for (const id of paletteIds) {
    expect(storedPalette(id)).toBe(id);
  }
  for (const retired of [
    "mono",
    "ironfire",
    "dusk",
    "vercel",
    "unknown",
    null,
  ]) {
    expect(storedPalette(retired)).toBe("default");
  }
  expect(storedPalette("local:local-paper")).toBe("local:local-paper");
});

test("default uses restrained neutral surfaces and ink, with obsidian dark center over elevated chrome", () => {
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
      // Light keeps Tone Sand warm-neutral; dark uses crisp neutral/obsidian.
      expect([
        mode,
        role,
        mode === "light" ? spread <= 12 && r >= b : spread <= 10,
      ]).toEqual([mode, role, true]);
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

test("classic caption focus, hovered icons and their hints keep contrast", () => {
  for (const id of ["xp", "win98"] as const) {
    const c = palette("light", id);
    const bar = String(captionStyle(id, c).backgroundColor);
    for (const close of [false, true]) {
      const controls = captionControls(id, c, close);
      expect(contrast(controls.ring, bar)).toBeGreaterThanOrEqual(3);
      expect(
        contrast(controls.buttonInk, controls.selected),
      ).toBeGreaterThanOrEqual(3);
      expect(contrast(controls.canvas, controls.ink)).toBeGreaterThanOrEqual(
        4.5,
      );
    }
  }
});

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
        if (ratio < least) {
          failing.push(
            `${id} ${mode}: ${what} is ${ratio.toFixed(2)}:1 (${ink} on ${ground}), under ${least}`,
          );
        }
      };
      reads("the text in an input", c.ink, c.input, 7);
      reads("the text on the page", c.ink, c.canvas, 7);
      reads("the text on the shell", c.ink, c.surface, 7);
      for (const [name, ground] of [
        ["page", c.canvas],
        ["shell", c.surface],
        ["chosen row", c.selected],
      ] as const) {
        reads(`an explanation on the ${name}`, c.muted, ground, 4.5);
      }
      reads("the faint on the page", c.faint, c.canvas, 3);
      for (const [state, colour] of [
        ["blue", c.blue],
        ["green", c.green],
        ["warning", c.warning],
        ["warning text", c.warningInk],
        ["red", c.red],
      ] as const) {
        reads(`${state} on the page`, colour, c.canvas, 4.5);
      }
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

test("only Mono switches colors; classic windows always draw the full light palette", () => {
  expect(onlyMode("default")).toBe(undefined);
  for (const id of ["xp", "win98"] as const) {
    expect(onlyMode(id)).toBe("light");
    expect(palette("dark", id)).toEqual(palette("light", id));
  }
  for (const role of ["canvas", "surface", "ink"] as const) {
    expect(palette("light")[role]).not.toBe(palette("dark")[role]);
  }
});

test("each palette is drawn apart from the others", () => {
  for (const mode of modes) {
    const drawn = paletteIds.map((id) => ({ id, c: palette(mode, id) }));
    for (const { id, c } of drawn) {
      for (const { id: rest, c: r } of drawn) {
        if (rest === id) {
          continue;
        }
        const same = (
          ["canvas", "surface", "selected", "ink", "brand"] as const
        ).every((role) => r[role].toLowerCase() === c[role].toLowerCase());
        expect([id, rest, same]).toEqual([id, rest, false]);
      }
    }
  }
});
