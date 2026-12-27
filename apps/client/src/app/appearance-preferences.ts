import { type PaletteId, onlyMode } from "../components/palettes";
import {
  chatWidths,
  defaultChatWidth,
  type ChatWidth,
} from "../pages/tasks/reading-column";
import type { Theme } from "../pages/settings/appearance";
import { effect, setColorScheme, signal, Storage } from "nsh";

import { isLocalId } from "../components/local-themes";
import { readStored } from "../services/stored";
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

export function createAppearancePreferences() {
  const theme = signal<Theme>("system");
  const chatRail = signal(true);
  let railChosen = false;
  const paletteId = signal<PaletteId>("default");
  // Apply single-mode themes to native controls too, without replacing the saved preference.
  effect(() => {
    setColorScheme(onlyMode(paletteId()) ?? theme());
  });
  void readStored(paletteKey)
    .then((stored) => {
      paletteId.set(storedPalette(stored));
    })
    .catch(() => {});
  function changePalette(next: PaletteId): void {
    paletteId.set(next);
    void Storage.setItem(paletteKey, next).catch(() => {});
  }
  const fonts = signal({ interface: "", mono: "" });
  void readStored(chatRailKey)
    .then((value) => {
      if (!railChosen && value === "false") {
        chatRail.set(false);
      }
    })
    .catch(() => {});
  void readStored(fontsKey)
    .then((value) => {
      if (value === null || value === "") {
        return;
      }
      const saved = JSON.parse(value);
      if (
        typeof saved.interface === "string" &&
        typeof saved.mono === "string"
      ) {
        fonts.set({
          interface: saved.interface.slice(0, 100),
          mono: saved.mono.slice(0, 100),
        });
      }
    })
    .catch(() => {});
  function changeChatRail(next: boolean): void {
    railChosen = true;
    chatRail.set(next);
    void Storage.setItem(chatRailKey, String(next)).catch(() => {});
  }
  function changeFonts(next: { interface: string; mono: string }): void {
    const normalized = {
      interface: next.interface.slice(0, 100),
      mono: next.mono.slice(0, 100),
    };
    fonts.set(normalized);
    void Storage.setItem(fontsKey, JSON.stringify(normalized)).catch(() => {});
  }
  const chatWidth = signal<ChatWidth>(defaultChatWidth);
  let widthChosen = false;
  void readStored(chatWidthKey)
    .then((stored) => {
      const width =
        stored === "extra-narrow"
          ? "compact"
          : chatWidths.find((choice) => choice === stored);
      if (width && !widthChosen) {
        chatWidth.set(width);
      }
    })
    .catch(() => {});
  function changeChatWidth(width: ChatWidth): void {
    widthChosen = true;
    chatWidth.set(width);
    void Storage.setItem(chatWidthKey, width).catch(() => {});
  }
  void readStored(themeKey)
    .then((stored) => {
      if (stored === "dark" || stored === "light") {
        theme.set(stored);
      }
    })
    .catch(() => {});
  function changeTheme(next: Theme): void {
    theme.set(next);
    void Storage.setItem(themeKey, next).catch(() => {});
  }
  return {
    theme,
    fonts,
    chatWidth,
    chatRail,
    paletteId,
    changeTheme,
    changePalette,
    changeFonts,
    changeChatWidth,
    changeChatRail,
  };
}
