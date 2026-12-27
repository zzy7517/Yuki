import { type PaletteId, onlyMode } from "../components/palettes";
import {
  chatWidths,
  defaultChatWidth,
  type ChatWidth,
} from "../pages/tasks/reading-column";
import type { Theme } from "../pages/settings/appearance";
import { effect, setColorScheme } from "nsh";
import { isRecord, parseJson } from "@yuki/json";

import { isLocalId } from "../components/local-themes";
import { createStoredSignal } from "../services/stored";

const themeKey = "yuki.appearance";

const chatWidthKey = "yuki.chat.width";

const chatRailKey = "yuki.chat.rail";

const fontsKey = "yuki.appearance.fonts";

const paletteKey = "yuki.appearance.palette";

/** Resolve retired candidates on read, without rewriting the user's original preference. */
export function storedPalette(stored: string | null): PaletteId {
  return stored !== null && stored !== "" && isLocalId(stored)
    ? stored
    : "default";
}

interface FontChoice {
  interface: string;
  mono: string;
}

function normalizedFonts(choice: FontChoice): FontChoice {
  return {
    interface: choice.interface.slice(0, 100),
    mono: choice.mono.slice(0, 100),
  };
}

function readFonts(raw: string): FontChoice | undefined {
  const value = parseJson(raw);
  if (
    !isRecord(value) ||
    typeof value.interface !== "string" ||
    typeof value.mono !== "string"
  ) {
    return undefined;
  }
  return normalizedFonts({ interface: value.interface, mono: value.mono });
}

export interface AppearancePreferences {
  theme: () => Theme;
  fonts: () => FontChoice;
  chatWidth: () => ChatWidth;
  chatRail: () => boolean;
  paletteId: () => PaletteId;
  changeTheme: (value: Theme) => void;
  changeFonts: (value: FontChoice) => void;
  changeChatWidth: (value: ChatWidth) => void;
  changeChatRail: (value: boolean) => void;
  changePalette: (value: PaletteId) => void;
}

export function createAppearancePreferences(): AppearancePreferences {
  const theme = createStoredSignal<Theme>({
    key: themeKey,
    initial: "system",
    eager: true,
    parse: (value) =>
      value === "dark" || value === "light" ? value : "system",
  });
  const paletteId = createStoredSignal<PaletteId>({
    key: paletteKey,
    initial: "default",
    eager: true,
    parse: storedPalette,
  });
  const fonts = createStoredSignal<FontChoice>({
    key: fontsKey,
    initial: { interface: "", mono: "" },
    eager: true,
    parse: readFonts,
  });
  const chatRail = createStoredSignal({
    key: chatRailKey,
    initial: true,
    eager: true,
    parse: (value) => value !== "false",
  });
  const chatWidth = createStoredSignal<ChatWidth>({
    key: chatWidthKey,
    initial: defaultChatWidth,
    eager: true,
    parse: (value) =>
      value === "extra-narrow"
        ? "compact"
        : chatWidths.find((choice) => choice === value),
  });
  // A single-mode theme overrides the native controls, leaving the saved mode intact.
  effect(() => {
    setColorScheme(onlyMode(paletteId.get()) ?? theme.get());
  });
  return {
    theme: theme.get,
    fonts: fonts.get,
    chatWidth: chatWidth.get,
    chatRail: chatRail.get,
    paletteId: paletteId.get,
    changeTheme: theme.set,
    changePalette: paletteId.set,
    changeFonts(next) {
      fonts.set(normalizedFonts(next));
    },
    changeChatWidth: chatWidth.set,
    changeChatRail: chatRail.set,
  };
}
