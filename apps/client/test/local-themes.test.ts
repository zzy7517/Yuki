import type { ThemeColors } from "@eta/client-contracts/themes";
import { expect, test } from "nsh/test";
import { paletteIds } from "../src/components/palettes";
import { ofSet } from "../src/components/palettes";
import { palette } from "../src/components/theme";
import {
  parseThemeFile,
  themeFile,
  themeNameMax,
} from "../src/components/local-themes";
import { rolesOf } from "../src/pages/settings/theme-file";

// A theme file: what one holds, how it is refused, and how a built-in palette reads back into
// one, so a theme can leave a device and arrive on another as data only.

const set = (fill: string) =>
  Object.fromEntries(
    [
      "base",
      "mantle",
      "surface0",
      "surface2",
      "overlay1",
      "overlay2",
      "subtext0",
      "subtext1",
      "text",
      "red",
      "peach",
      "yellow",
      "green",
      "teal",
      "sapphire",
      "blue",
      "mauve",
      "lavender",
      "pink",
    ].map((role) => [role, fill]),
  ) as unknown as ThemeColors;

test("a theme file is read: a name, and the sets it has", () => {
  const read = parseThemeFile(
    JSON.stringify({
      name: "  Dusk  ",
      light: set("#FAF3DD"),
      dark: set("#1F1D2E"),
    }),
  );
  expect("theme" in read && read.theme).toEqual({
    name: "Dusk",
    light: set("#faf3dd"),
    dark: set("#1f1d2e"),
  });
  // One set is enough; the name is cut to what a tile shows; what is not known is ignored.
  const one = parseThemeFile(
    JSON.stringify({
      name: "x".repeat(60),
      dark: set("#1F1D2E"),
      by: "someone",
    }),
  );
  expect("theme" in one && one.theme).toEqual({
    name: "x".repeat(themeNameMax),
    dark: set("#1f1d2e"),
  });
  const unnamed = parseThemeFile(JSON.stringify({ light: set("#faf3dd") }));
  expect("theme" in unnamed && unnamed.theme?.name).toBe("");
});

test("what is not a theme file is refused, with the reason", () => {
  expect(parseThemeFile("{not json")).toEqual({
    problem: "the file is not JSON",
  });
  expect(parseThemeFile("[1, 2]")).toEqual({
    problem: "the file does not hold a theme",
  });
  expect(parseThemeFile(JSON.stringify({ name: "Empty" }))).toEqual({
    problem: "neither a light nor a dark set",
  });
  expect(
    parseThemeFile(
      JSON.stringify({ light: { ...set("#ffffff"), red: "red" } }),
    ),
  ).toEqual({ problem: "light: red is not a #rrggbb color" });
  expect(
    parseThemeFile(JSON.stringify({ dark: { ...set("#000000"), base: 7 } })),
  ).toEqual({ problem: "dark: base is not a #rrggbb color" });
});

test("a theme's file reads back as the theme", () => {
  const theme = {
    id: "local-1",
    name: "Night",
    light: set("#faf3dd") as never,
    dark: set("#1f1d2e") as never,
  };
  const read = parseThemeFile(themeFile(theme));
  expect("theme" in read && read.theme).toEqual({
    name: "Night",
    light: theme.light,
    dark: theme.dark,
  });
});

test("a built-in palette read back into a theme draws the same palette", () => {
  // The roles a file names are fewer than the colors a palette draws; those the file does
  // not name keep the palette's own, so the ones it does name must come out as they went in.
  for (const id of paletteIds) {
    for (const mode of ["light", "dark"] as const) {
      const drawn = palette(mode, id);
      const back = ofSet(rolesOf(drawn), mode);
      for (const key of [
        "canvas",
        "surface",
        "selected",
        "strong",
        "faint",
        "ring",
        "muted",
        "mutedInk",
        "ink",
        "red",
        "warning",
        "green",
        "blue",
        "brand",
        "button",
      ] as const) {
        expect(back[key].toLowerCase()).toBe(drawn[key].toLowerCase());
      }
    }
  }
  // A theme's own file is its table, and reads back to the palette it draws: what one device
  // exports arrives on another as data.
  const own = { name: "Dusk", light: set("#faf3dd"), dark: set("#1f1d2e") };
  const read = parseThemeFile(JSON.stringify(own));
  expect("theme" in read && read.theme?.light).toEqual(own.light);
  expect(ofSet(own.dark, "dark").canvas).toBe("#1f1d2e");
});
