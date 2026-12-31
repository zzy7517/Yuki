import { textSmoothing } from "../src/ui";
import { setColorScheme } from "nsh";
import { expect, test } from "nsh/test";
import { storedPalette } from "../src/app/appearance-preferences";
import { sidebarStatusColor } from "../src/components/status-dot";
import { onlyMode, paletteIds } from "../src/components/palettes";
import { palette } from "../src/components/theme";

const modes = ["light", "dark"] as const;

test("Appearance offers one built-in palette and resolves legacy IDs on read", () => {
  expect([...paletteIds]).toEqual(["default"]);
  for (const id of paletteIds) {
    expect(storedPalette(id)).toBe(id);
  }
  for (const retired of [
    "sand",
    "win98",
    "xp",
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

test("the built-in pair keeps warm light surfaces and softens dark reading contrast", () => {
  const day = palette("light");
  const night = palette("dark");
  expect([day.canvas, day.surface, day.ink]).toEqual([
    "#fdfdfc",
    "#f6f5f2",
    "#1c1b18",
  ]);
  expect([night.canvas, night.surface, night.ink]).toEqual([
    "#131416",
    "#191a1d",
    "#e4e5e7",
  ]);
  expect(contrast(night.foreground, night.canvas)).toBeLessThanOrEqual(13);
  expect(contrast(night.strongInk, night.canvas)).toBeLessThanOrEqual(16.3);
  expect(luminance(night.mutedInk)).toBeLessThan(luminance(night.foreground));
  expect(luminance(night.foreground)).toBeLessThan(luminance(night.ink));
  expect(luminance(night.ink)).toBeLessThan(luminance(night.strongInk));
  expect(day.foreground).toBe(day.ink);
  expect(day.chrome).toBe(`${day.surface}a8`);
  expect(night.chrome).toBe(`${night.surface}a8`);
  expect(luminance(night.canvas)).toBeLessThan(luminance(night.surface));
  for (const c of [day, night]) {
    for (const role of [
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
    ] as const) {
      const [r, g, b] = [1, 3, 5].map((i) =>
        Number.parseInt(c[role].slice(i, i + 2), 16),
      );
      const spread = Math.max(r, g, b) - Math.min(r, g, b);
      expect(spread).toBeLessThanOrEqual(c === day ? 12 : 10);
      expect(c === day ? r >= b : b >= r).toBe(true);
    }
    const prose = contrast(c.ink, c.canvas);
    expect(prose).toBeLessThan(c === day ? 17 : 15);
    const sidebar = contrast(c.mutedInk, c.surface);
    expect(sidebar).toBeGreaterThanOrEqual(7);
    expect(sidebar).toBeLessThan(prose);
    expect(contrast(c.muted, c.surface)).toBeLessThan(sidebar);
    const later = contrast(c.laterInk, c.surface);
    expect(later).toBeGreaterThanOrEqual(4.5);
    expect(later).toBeLessThan(contrast(c.muted, c.surface));
  }
});

test("only dark macOS prose skips extra stroke darkening", () => {
  try {
    for (const mode of modes) {
      setColorScheme(mode);
      const smoothing = mode === "dark" ? "antialiased" : "auto";
      expect(textSmoothing()).toBe(smoothing);
      expect(textSmoothing("prose", "macos")).toBe(smoothing);
      for (const os of ["ios", "windows", "linux", "android", "web"] as const) {
        expect(textSmoothing("prose", os)).toBe("auto");
      }
    }
  } finally {
    setColorScheme("system");
  }
});

test("sidebar activity icons keep their contrast and leave warnings and failures alone", () => {
  for (const mode of modes) {
    const c = palette(mode);
    for (const tone of ["red", "warning", "faint"] as const) {
      expect(sidebarStatusColor(c, tone)).toBe(c[tone]);
    }
    for (const tone of ["blue", "green"] as const) {
      const quiet = sidebarStatusColor(c, tone);
      expect(quiet).not.toBe(c[tone]);
      expect(quiet.length).toBe(7);
      expect(contrast(quiet, c.surface)).toBeGreaterThan(3);
    }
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
        if (ratio < least) {
          failing.push(
            `${id} ${mode}: ${what} is ${ratio.toFixed(2)}:1 (${ink} on ${ground}), under ${least}`,
          );
        }
      };
      reads("the text in an input", c.ink, c.input, 7);
      reads("the text on the page", c.ink, c.canvas, 7);
      reads("the text on the shell", c.ink, c.surface, 7);
      reads("ranked bar label on heatRank", c.ink, c.heatRank, 7);
      for (const [name, ground] of [
        ["page", c.canvas],
        ["shell", c.surface],
        ["chosen row", c.selected],
      ] as const) {
        reads(`an explanation on the ${name}`, c.muted, ground, 4.5);
      }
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
      ] as const) {
        reads(`${state} on the page`, colour, c.canvas, 4.5);
      }
      reads("destructive action", c.destructiveInk, c.destructiveFill, 4.5);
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

test("The built-in pair follows both color modes", () => {
  expect(onlyMode("default")).toBe(undefined);
  for (const role of ["canvas", "surface", "ink"] as const) {
    expect(palette("light")[role]).not.toBe(palette("dark")[role]);
  }
});
