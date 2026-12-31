import type { WindowAttributes } from "nsh/desktop";
import { colorScheme, platform, type ViewProps, type ViewStyle } from "nsh";
import type { light } from "./theme";

type Material = "liquid" | "blur" | "denseBlur" | "opaque";
type Surface = "menu" | "bar" | "typing" | "pill";
type System = Pick<typeof platform, "os" | "version">;
// design-value: NSH #9376 uses a gentler saturation for pre-Liquid Glass macOS.
const blur =
  platform.os === "macos"
    ? "blur(24px) saturate(1.4)"
    : "blur(24px) saturate(1.6)";

function browserBlur(): boolean {
  const browser: typeof globalThis & {
    CSS?: { supports?: (key: string, value: string) => boolean };
    matchMedia?: (query: string) => { matches: boolean };
  } = globalThis;
  return (
    browser.CSS?.supports?.("backdrop-filter", blur) === true &&
    browser.matchMedia?.("(prefers-reduced-transparency: reduce)").matches !==
      true
  );
}

/** NSH reports Android's API level and Apple's OS version. A test host can lack either. */
export function glassMaterial(system: System, webBlur = false): Material {
  const version = Number(system.version.split(".", 1)[0]);
  if (system.os === "macos" || system.os === "ios") {
    return version >= 26 ? "liquid" : "blur";
  }
  if (system.os === "android") {
    if (version >= 33) {
      return "liquid";
    }
    return version >= 31 ? "blur" : "opaque";
  }
  if (system.os === "windows") {
    // A separate popup window may have no backdrop for the renderer to sample.
    return "denseBlur";
  }
  return system.os === "web" && webBlur ? "blur" : "opaque";
}

const material = glassMaterial(
  platform,
  platform.os === "web" && browserBlur(),
);

// The light line belongs on the inside. An outer one refracts into dark glass.
const glassEdge = {
  light: "0 0 0 0.5px rgba(0,0,0,0.16), 0 6px 20px rgba(0,0,0,0.10)",
  dark: "0 0 0 0.5px rgba(0,0,0,0.48), 0 6px 20px rgba(0,0,0,0.42), inset 0 0 0 0.5px rgba(255,255,255,0.14)",
};
const tint = {
  light: { menu: 0.34, bar: 0.32, typing: 0.5, pill: 0.56, sheet: 0.5 },
  dark: { menu: 0.42, bar: 0.58, typing: 0.64, pill: 0.08, sheet: 0.6 },
};
function wash(color: string, alpha: number): string {
  return (
    color.slice(0, 7) +
    Math.round(255 * alpha)
      .toString(16)
      .padStart(2, "0")
  );
}

interface WindowGlass {
  window: Partial<Pick<WindowAttributes, "transparent" | "backdrop">>;
  macos?: ViewProps["macos"];
}

/** Set the system material when opening the window. Only older Macs need a view backdrop. */
export function windowGlass(system: System): WindowGlass {
  if (system.os === "macos") {
    return glassMaterial(system) === "liquid"
      ? { window: { transparent: true, backdrop: "sidebar" } }
      : {
          window: { transparent: true },
          macos: {
            backdrop: {
              material: "underWindowBackground",
              blending: "behindWindow",
              state: "active",
            },
          },
        };
  }
  return { window: system.os === "windows" ? { backdrop: "popover" } : {} };
}

export const desktopGlass = windowGlass(platform);

/** A single wash behind both rails. Cover it with the unmodified theme on blur. */
export function windowSurface(
  c: typeof light,
  focused: boolean,
  glass = desktopGlass,
): string {
  if (!focused) {
    return c.surface;
  }
  return glass.macos ? wash(c.surface, 0.8) : c.chrome;
}

export const nativeGlass = material === "liquid";

/** Only simple macOS confirmations float as one glass card. */
export function glassConfirmation(system: System = platform): boolean {
  return system.os === "macos" && glassMaterial(system) === "liquid";
}

// design-value: nsh #9376 uses neutral white for quiet glass in both schemes.
const white = "#ffffff";
// design-value: the composer's main action uses black glass on a light canvas.
const black = "#000000";

function interactiveGlass(disabled: boolean, color: string): ViewStyle {
  return {
    backgroundColor: "transparent",
    borderWidth: 0,
    borderCurve: "circular",
    boxShadow: "none",
    glassEffect: disabled ? "regular" : "regular interactive",
    glassTintColor: color,
  };
}

/** Applied directly to the press target, only on systems that draw interactive glass. */
export function glassControl(
  disabled: boolean,
  on = material,
  mode = colorScheme(),
): ViewStyle {
  return on === "liquid"
    ? interactiveGlass(disabled, wash(white, tint[mode].pill))
    : {};
}

/** One surface per floating region. Callers supply shape and spacing. */
export function floatingGlass(
  c: typeof light,
  ground = c.canvas,
  surface: Surface = "menu",
  on = material,
  mode = colorScheme(),
): ViewStyle {
  if (on === "opaque") {
    return { backgroundColor: ground };
  }
  const edge = {
    borderWidth: 0,
    borderCurve: "continuous",
    boxShadow: glassEdge[mode],
  } as const;
  if (on === "liquid") {
    if (surface === "pill") {
      return glassControl(false, on, mode);
    }
    return {
      ...edge,
      backgroundColor: "transparent",
      glassEffect: "regular",
      glassTintColor: wash(
        mode === "light" ? white : ground,
        tint[mode][surface],
      ),
    };
  }
  return {
    ...edge,
    backgroundColor: wash(ground, on === "denseBlur" ? 0.96 : 0.78),
    // design-value: NSH blur fallback for small floating surfaces without native glass.
    backdropFilter: blur,
  };
}

/** Leave interactive glass exposed on hover. A fallback needs its original solid hover. */
export function floatingHover(c: typeof light): ViewStyle | undefined {
  return material === "liquid" ? undefined : { backgroundColor: c.surface };
}

/** Only the composer's primary action can take glass inside another glass surface. */
export function glassMainAction(
  disabled: boolean,
  on = material,
  mode = colorScheme(),
): ViewStyle {
  return on === "liquid"
    ? interactiveGlass(disabled, wash(mode === "dark" ? white : black, 0.88))
    : {};
}

/** Below full height iOS already supplies a glass sheet. Keep full-height sheets solid. */
export function sheetWash(
  c: typeof light,
  system: System = platform,
  mode = colorScheme(),
): ViewStyle {
  return system.os === "ios" && glassMaterial(system) === "liquid"
    ? { backgroundColor: wash(c.canvas, tint[mode].sheet) }
    : {};
}
