import { computed, colorScheme, effect, View, windowSize, type JSX } from "nsh";
import { Scrollbar } from "nsh/base";
import { type Layout, Fonts, Palette, SafeArea, Screen } from "../ui";
import { applyClientTheme, palette } from "../components/theme";
import { scrollbarTheme } from "../components/scrollbar";
import {
  desktopTranslucent,
  trafficLightHeight,
  useDesktopFrame,
  useStartupWindowBoundsGuard,
} from "../ui/desktop-frame";
import { desktopGlass, windowSurface } from "../ui/glass";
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
    applyClientTheme(
      palette("light", paletteId()),
      palette("dark", paletteId()),
    );
  });
  // The connection and loading screens use the same frame as the workspace.
  const win = useDesktopFrame();
  // NSH merges synchronous set() calls into the implicit main window's launch
  // options. An effect runs too late for the Windows composition surface.
  if (desktopTranslucent()) {
    win?.set(desktopGlass.window);
  }
  useStartupWindowBoundsGuard(win);
  const translucent = (): boolean =>
    layout() !== "phone" && desktopTranslucent();
  effect(() => {
    Scrollbar.setTheme(scrollbarTheme(c()));
  });
  return (
    <Palette.Provider value={c}>
      <Fonts.Provider value={fonts}>
        <Screen.Provider value={layout}>
          <SafeArea
            testID="app-safe-area"
            macos={translucent() ? desktopGlass.macos : undefined}
            style={{
              backgroundColor: translucent() ? "transparent" : c().canvas,
            }}
            contentStyle={
              translucent()
                ? {
                    backgroundColor: windowSurface(
                      c(),
                      win?.state()?.focused !== false,
                    ),
                  }
                : undefined
            }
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
