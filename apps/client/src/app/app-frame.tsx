import {
  computed,
  colorScheme,
  setTheme,
  effect,
  View,
  windowSize,
  type JSX,
} from "nsh";
import { Scrollbar } from "nsh/base";
import { type Layout, Fonts, Palette, SafeArea, Screen } from "../ui";
import { elyTheme, palette } from "../components/theme";
import { scrollbarTheme } from "../components/scrollbar";
import {
  desktopTranslucent,
  trafficLightHeight,
  useDesktopFrame,
  useStartupWindowBoundsGuard,
  useWindowBackdrop,
} from "../ui/desktop-frame";
import { SshPromptDialog } from "../pages/settings/ssh/ssh-prompt-dialog";
import { AppOverlays } from "./app-overlays";
import { type AppearancePreferences } from "./appearance-preferences";

export const layout = (): Layout => {
  const { width } = windowSize();
  if (width < 600) {
    return "phone";
  }
  return width < 1200 ? "tablet" : "desktop";
};

export function AppFrame(props: {
  appearance: AppearancePreferences;
  children: (win: ReturnType<typeof useDesktopFrame>) => JSX.Element;
}): JSX.Element {
  const { paletteId, fonts } = props.appearance;
  const c = computed(() => palette(colorScheme(), paletteId()));
  effect(() => {
    setTheme(elyTheme(paletteId()));
  });
  // The connection and loading screens use the same frame as the workspace.
  const win = useDesktopFrame();
  useStartupWindowBoundsGuard(win);
  const translucent = (): boolean =>
    layout() !== "phone" && desktopTranslucent();
  useWindowBackdrop(win, translucent);
  effect(() => {
    Scrollbar.setTheme(scrollbarTheme(c()));
  });
  return (
    <Palette.Provider value={c}>
      <Fonts.Provider value={fonts}>
        <Screen.Provider value={layout}>
          <SafeArea
            testID="app-safe-area"
            style={{
              backgroundColor: translucent() ? "transparent" : c().canvas,
            }}
          >
            {/* A narrow desktop window can use the phone layout,
                which has no caption to clear the traffic lights. */}
            <If when={layout() === "phone" && trafficLightHeight(win) > 0}>
              <View
                desktop={{ windowDrag: true }}
                style={{
                  height: trafficLightHeight(win),
                  flexShrink: 0,
                }}
              />
            </If>
            {props.children(win)}
            <SshPromptDialog phone={layout() === "phone"} />
          </SafeArea>
          <AppOverlays layout={layout()} />
        </Screen.Provider>
      </Fonts.Provider>
    </Palette.Provider>
  );
}
