import { paletteIds } from "../src/components/palettes";
import { palette } from "../src/components/theme";
import { rolesOf } from "../src/pages/settings/theme-file";

// Compare content across the built-in theme and an imported two-mode theme.
const harbor = {
  id: "local-harbor",
  name: "Harbor",
  light: { ...rolesOf(palette("light")), base: "#faf3dd" },
  dark: { ...rolesOf(palette("dark")), base: "#1f1d2e" },
};
export const testThemes = [...paletteIds, "local:local-harbor"] as const;

export function themeStorage(id: string) {
  return {
    "yuki.appearance.palette": id,
    "yuki.appearance.local-themes.v1": JSON.stringify([harbor]),
  };
}
