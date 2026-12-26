import type { ResizeEdge, WindowRef, WindowState } from "nsh/desktop";
import type { ViewProps, ViewStyle } from "nsh";
import type { light } from "../components/theme";
import { colorScheme, context, effect, Image, platform, View } from "nsh";
import { currentWindow, isAvailable } from "nsh/desktop";
import { colors, row } from "../components/theme";
import {
  border,
  control,
  icon,
  layer,
  opacity,
  space,
} from "../components/tokens";
import { useText } from "../i18n";
import { hint } from "./tooltip";

const symbols = {
  minimize: "M1 9h7v2H1z",
  maximize: "M1 1h10v10H1zM2 4v6h8V4z",
  restore: "M3 0h9v8H9V7h2V2H4v1H3zM0 4h9v8H0zM1 6v5h7V6z",
  close:
    "M1 2h2v1h1v1h1v1h2V4h1V3h1V2h2v2h-1v1H9v1H8v1h1v1h1v1h1v2H9v-1H8V9H7V8H5v1H4v1H3v1H1V9h1V8h1V7h1V6H3V5H2V4H1z",
};

export const nativeWindowControls = platform.os === "macos";

export function trafficLightWidth(win?: WindowRef) {
  if (!nativeWindowControls || !win || win.state()?.mode === "fullScreen")
    return 0;
  // Keep the tools clear even before AppKit reports the title bar area.
  return win.titleBar().left || space[64];
}

export function trafficLightHeight(win?: WindowRef) {
  if (!nativeWindowControls || !win || win.state()?.mode === "fullScreen")
    return 0;
  return win.titleBar().height || control.lg;
}

export function windowCaption(win?: WindowRef) {
  return nativeWindowControls ? undefined : win;
}

export interface WindowChromeState {
  /** Top headers and the sidebar header drag the window when no separate caption bar exists. */
  drag: boolean;
  /** Height of macOS's traffic-light row inside the left column when windowed/maximized. */
  topInset: number;
  /** Extra left inset for a top-edge header adjacent to a rail narrower than macOS's traffic lights. */
  headerLeftInset: number;
  /** Full width of macOS's traffic lights for full-width top overlays (e.g. reconnecting banner). */
  trafficLights: number;
}

export const noWindowChrome: WindowChromeState = {
  drag: false,
  topInset: 0,
  headerLeftInset: 0,
  trafficLights: 0,
};

export const WindowChrome = context<() => WindowChromeState>(
  () => noWindowChrome,
);

export type WindowBounds = WindowState["bounds"];

/**
 * Clamp any overflowing axis of a normal desktop window into the active display's usable work
 * area (`visibleBounds`). Non-overflowing windows (including user-restored multi-monitor
 * positions) return `null` so startup never overrides saved geometry.
 */
export function fitWindowBounds(
  bounds: WindowBounds,
  visible: WindowBounds,
): WindowBounds | null {
  if (
    bounds.size.width <= 0 ||
    bounds.size.height <= 0 ||
    visible.size.width <= 0 ||
    visible.size.height <= 0
  ) {
    return null;
  }
  const overflowX = bounds.size.width > visible.size.width;
  const overflowY = bounds.size.height > visible.size.height;
  if (!overflowX && !overflowY) return null;
  return {
    origin: {
      x: overflowX ? visible.origin.x : bounds.origin.x,
      y: overflowY ? visible.origin.y : bounds.origin.y,
    },
    size: {
      width: overflowX ? visible.size.width : bounds.size.width,
      height: overflowY ? visible.size.height : bounds.size.height,
    },
  };
}

/**
 * Clamp the initial desktop window once on startup if it overflows the active display's work area
 * (for example, a 1480×920 default window on a 13" laptop, or bounds restored from a detached
 * larger monitor). Never overrides fitting restored bounds or maximized/full-screen modes.
 */
export function useStartupWindowBoundsGuard(
  win: Pick<WindowRef, "state" | "setBounds"> | undefined,
) {
  if (!win) return;
  let checked = false;
  effect(() => {
    if (checked) return;
    const state = win.state();
    if (
      !state?.display ||
      !state.visible ||
      state.minimized ||
      state.bounds.size.width <= 0 ||
      state.bounds.size.height <= 0
    ) {
      return;
    }
    checked = true;
    if (state.mode !== "normal") return;
    const fitted = fitWindowBounds(state.bounds, state.display.visibleBounds);
    if (fitted) win.setBounds(fitted);
  });
}

// Restoring a removed frame at
// runtime crashes AppKit. A hidden title bar keeps its traffic lights, native
// resizing and full-screen behavior while letting the app draw underneath.
export function useDesktopFrame(): WindowRef | undefined {
  if (!isAvailable) return undefined;
  const win = currentWindow();
  effect(() => {
    if (nativeWindowControls)
      win.set({ titleBar: { style: "hidden", height: control.lg } });
    else win.set({ frame: "none" });
  });
  return win;
}

export function desktopTranslucent(): boolean {
  return isAvailable && colorScheme() === "dark";
}

export function useWindowBackdrop(
  win: WindowRef | undefined,
  translucent: () => boolean,
) {
  if (!win) return;
  effect(() => {
    const glass = translucent();
    win.set({
      transparent: glass,
      backdrop: glass && platform.os === "linux" ? "sidebar" : "none",
    });
  });
}

export function chromeBackdrop(
  enabled = true,
): Pick<ViewProps, "macos" | "windows"> {
  if (!enabled || !desktopTranslucent()) return {};
  return {
    macos: {
      backdrop: {
        material: "sidebar",
        blending: "behindWindow",
        state: "followsWindowActiveState",
      },
    },
    windows: {
      backdrop: { material: "blur" },
    },
  };
}

export function chromeSurface(c: typeof light, enabled = true): string {
  return enabled && desktopTranslucent() ? c.chrome : c.surface;
}

/** Let the OS handle each press, including snap layouts, zoom and close requests.
 * Browser windows and in-app dialogs never get these desktop hit targets. */
export function WindowControls(props: { win: WindowRef }) {
  const text = useText();
  const c = colors();
  const restore = () => {
    const mode = props.win.state()?.mode;
    return mode === "maximized" || mode === "fullScreen";
  };
  return (
    <View style={{ ...row, flexShrink: 0, gap: space[1] }}>
      <Each of={["minimize", "maximize", "close"] as const}>
        {(action) => {
          const symbol = () =>
            action() === "maximize" && restore() ? "restore" : action();
          const label = () =>
            text(
              action() === "minimize"
                ? "windowMinimize"
                : action() === "close"
                  ? "windowClose"
                  : restore()
                    ? "windowRestore"
                    : "windowMaximize",
            );
          return (
            <View
              testID={`window-${action()}`}
              desktop={{ windowDrag: false, windowControl: action() }}
              accessibilityLabel={label()}
              tooltip={hint(label(), c)}
              hoverStyle={{ backgroundColor: c().selected }}
              activeStyle={{ opacity: opacity.muted }}
              style={{
                width: space[24],
                height: space[20],
                alignItems: "center",
                justifyContent: "center",
                marginLeft: action() === "close" ? space[2] : 0,
              }}
            >
              <Image
                accessibilityElementsHidden
                fadeDuration={0}
                src={`data:image/svg+xml,${encodeURIComponent(
                  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 12 12"><path fill="${c().ink}" fill-rule="evenodd" d="${symbols[symbol()]}"/></svg>`,
                )}`}
                style={{
                  width: icon.sm,
                  height: icon.sm,
                  pointerEvents: "none",
                }}
              />
            </View>
          );
        }}
      </Each>
    </View>
  );
}

// An absolute child starts inside the frame. Reach back across the frame border, not
// into the buttons or the sidebar's own divider. Corners own both adjacent ends.
const edge = -border.thick;
const inset = space[8];
const side = { top: inset, bottom: inset, width: space[4] };
const end = { left: inset, right: inset, height: space[4] };
const corner = { width: inset - edge, height: inset - edge };
const grips: Record<ResizeEdge, ViewStyle> = {
  left: { ...side, left: edge },
  right: { ...side, right: edge },
  top: { ...end, top: edge },
  bottom: { ...end, bottom: edge },
  topLeft: { ...corner, top: edge, left: edge },
  topRight: { ...corner, top: edge, right: edge },
  bottomLeft: { ...corner, bottom: edge, left: edge },
  bottomRight: { ...corner, bottom: edge, right: edge },
};

export function WindowResizeEdges(props: { win: WindowRef }) {
  return (
    <If when={props.win.state()?.mode === "normal"}>
      <Each of={Object.keys(grips) as ResizeEdge[]}>
        {(edge) => (
          <View
            desktop={{ windowResize: edge() }}
            accessibilityElementsHidden
            style={{
              position: "absolute",
              zIndex: layer.sticky,
              ...grips[edge()],
            }}
          />
        )}
      </Each>
    </If>
  );
}
