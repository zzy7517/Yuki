import type { ThemeColors } from "@yuki/client-contracts/themes";
import { signal, Storage } from "nsh";
import { readStored } from "../services/stored";

/**
 * Themes of the user's own, kept on this device: made here, read from a file another device
 * wrote (`parseThemeFile`, `themeFile`), and chosen in Appearance after the built-in ones. A theme
 * is data only (a `ThemeColors` set for light and for dark, as the shared themes are), never
 * code: nothing in it runs, and a set it lacks is drawn with the other (theme.ts `palette`).
 */
export interface LocalTheme {
  /** `local-<random>`, so no built-in palette is ever taken for one of these. */
  id: string;
  name: string;
  light?: ThemeColors;
  dark?: ThemeColors;
}

const key = "yuki.appearance.local-themes.v1";

/** The roles a set names, as `ThemeColors` does. */
const roles = [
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
] as const satisfies readonly (keyof ThemeColors)[];

const hex = /^#[0-9a-f]{6}$/iu;

/** A set as a file gives it: each role a `#rrggbb`. What is wrong with it, or the set. */
function readSet(value: unknown): [string, ThemeColors?] {
  if (!value || typeof value !== "object") {
    return ["a set is missing"];
  }
  const held = value as Record<string, unknown>;
  const set = {} as Record<keyof ThemeColors, string>;
  for (const role of roles) {
    const color = held[role];
    if (typeof color !== "string" || !hex.test(color)) {
      return [`${role} is not a #rrggbb color`];
    }
    set[role] = color.toLowerCase();
  }
  return ["", set];
}

export const localId = (theme: LocalTheme) => `local:${theme.id}` as const;
export const isLocalId = (id: string): id is `local:${string}` =>
  id.startsWith("local:");

/** The most a name keeps, in characters. */
export const themeNameMax = 40;

/**
 * What a theme file holds: `{ name, light, dark }`, the shape `themeFile` writes (the sets are
 * `ThemeColors`, as the shared themes'). Either `light` or `dark` is enough: the other mode is
 * drawn with it. What is not that is refused with the reason, and nothing is kept.
 */
export function parseThemeFile(
  text: string,
): { theme: Omit<LocalTheme, "id"> } | { problem: string } {
  let saved: unknown;
  try {
    saved = JSON.parse(text);
  } catch {
    return { problem: "the file is not JSON" };
  }
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) {
    return { problem: "the file does not hold a theme" };
  }
  const held = saved as Record<string, unknown>;
  const name =
    typeof held.name === "string" && held.name.trim()
      ? held.name.trim().slice(0, themeNameMax)
      : "";
  const [lightProblem, light] = readSet(held.light);
  if (lightProblem && held.light !== undefined) {
    return { problem: `light: ${lightProblem}` };
  }
  const [darkProblem, dark] = readSet(held.dark);
  if (darkProblem && held.dark !== undefined) {
    return { problem: `dark: ${darkProblem}` };
  }
  if (!light && !dark) {
    return { problem: "neither a light nor a dark set" };
  }
  return { theme: { name, light, dark } };
}

/** The theme as a file carries it, pretty-printed, for `parseThemeFile` on another device. */
export function themeFile(theme: LocalTheme): string {
  return JSON.stringify(
    { name: theme.name, light: theme.light, dark: theme.dark },
    null,
    2,
  );
}

const themes = signal<readonly LocalTheme[]>([]);

let loaded = false;
let chosen = false;

function load(): void {
  if (loaded) {
    return;
  }
  loaded = true;
  void readStored(key)
    .then((raw) => {
      // A change made before storage answered is newer than what it held.
      if (chosen || raw === null || raw === "") {
        return;
      }
      const saved: unknown = JSON.parse(raw);
      if (!Array.isArray(saved)) {
        return;
      }
      themes.set(
        saved.flatMap((item) => {
          if (!item || typeof item !== "object") {
            return [];
          }
          const read = parseThemeFile(JSON.stringify(item));
          const id = (item as { id?: unknown }).id;
          return "theme" in read &&
            read.theme &&
            typeof id === "string" &&
            id.startsWith("local-")
            ? [{ ...read.theme, id }]
            : [];
        }),
      );
    })
    .catch(() => {});
}

function keep(next: readonly LocalTheme[]): void {
  themes.set(next);
  void Storage.setItem(key, JSON.stringify(next)).catch(() => {});
}

/** The user's themes, as they were added. */
export function localThemes(): readonly LocalTheme[] {
  load();
  return themes();
}

/** Adds a theme, or replaces the one with its id. The caller names one a file left unnamed. */
export function addLocalTheme(
  theme: Omit<LocalTheme, "id"> & { id?: string },
): LocalTheme {
  load();
  chosen = true;
  const added: LocalTheme = {
    id: theme.id ?? `local-${crypto.randomUUID()}`,
    name: theme.name,
    light: theme.light,
    dark: theme.dark,
  };
  keep([...localThemes().filter((one) => one.id !== added.id), added]);
  return added;
}

export function removeLocalTheme(id: string): void {
  load();
  chosen = true;
  keep(localThemes().filter((one) => one.id !== id));
}

/** The theme `local:<id>` names, or undefined for any other id. */
export function localTheme(id: string): LocalTheme | undefined {
  if (!isLocalId(id)) {
    return undefined;
  }
  return localThemes().find((one) => localId(one) === id);
}
