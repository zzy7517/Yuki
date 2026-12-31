import { expect, open, test } from "nsh/test";
import {
  floatingGlass,
  glassConfirmation,
  glassControl,
  glassMainAction,
  glassMaterial,
  sheetWash,
  windowGlass,
  windowSurface,
} from "../src/ui/glass";
import { dark, light } from "../src/ui/theme";

test("macOS shares one desktop material across the rails and covers it on blur", () => {
  const modern = windowGlass({ os: "macos", version: "26.1" });
  expect(modern).toEqual({
    window: { transparent: true, backdrop: "sidebar" },
  });
  const legacy = windowGlass({ os: "macos", version: "15.6" });
  expect(legacy).toEqual({
    window: { transparent: true },
    macos: {
      backdrop: {
        material: "underWindowBackground",
        blending: "behindWindow",
        state: "active",
      },
    },
  });
  for (const c of [light, dark]) {
    expect(windowSurface(c, true, modern)).toBe(`${c.surface}a8`);
    expect(windowSurface(c, true, legacy)).toBe(`${c.surface}cc`);
    expect(windowSurface(c, false, modern)).toBe(c.surface);
    expect(windowSurface(c, false, legacy)).toBe(c.surface);
  }
});

test("only Windows asks for Acrylic and other platforms leave their window untouched", () => {
  expect(windowGlass({ os: "windows", version: "10.0" })).toEqual({
    window: { backdrop: "popover" },
  });
  for (const os of ["linux", "ios", "android", "web"] as const) {
    expect(windowGlass({ os, version: "26" })).toEqual({ window: {} });
  }
});

test("the desktop app opens the main window with its content in both schemes", async () => {
  for (const colorScheme of ["light", "dark"] as const) {
    const app = await open("../App.tsx", {
      platform: "macos",
      colorScheme,
      width: 1440,
      height: 900,
      clock: {},
    });
    expect(app.shows("id:app-safe-area")).toBe(true);
    const state = app.window("main").state();
    expect(state?.visible).toBe(true);
    const c = colorScheme === "light" ? light : dark;
    // Headless macOS has no release number, so it takes the legacy wash.
    expect(app.viewStyle("id:app-safe-area")?.backgroundColor).toBe(
      c.surface + (state?.focused === false ? "ff" : "cc"),
    );
  }
});

test("desktop sidebars expose the window wash only on material-backed desktops", async () => {
  for (const platform of ["macos", "windows", "linux"] as const) {
    const app = await open("./fixtures/sidebar-alignment.tsx", {
      platform,
      width: 1440,
      height: 900,
      colorScheme: "light",
    });
    const rail = app.viewStyle("id:desktop-sidebar");
    expect(rail).not.toBeNull();
    expect(rail?.backgroundColor).toBe(
      platform === "linux" ? `${light.surface}ff` : undefined,
    );
  }
});

test("floating materials follow OS release, Android API level and browser blur support", () => {
  for (const os of ["ios", "macos"] as const) {
    expect(glassMaterial({ os, version: "26.0.1" })).toBe("liquid");
    expect(glassMaterial({ os, version: "18.6" })).toBe("blur");
    expect(glassMaterial({ os, version: "" })).toBe("blur");
  }
  expect(glassMaterial({ os: "android", version: "33" })).toBe("liquid");
  expect(glassMaterial({ os: "android", version: "31" })).toBe("blur");
  expect(glassMaterial({ os: "android", version: "30" })).toBe("opaque");
  expect(glassMaterial({ os: "linux", version: "6" })).toBe("opaque");
  expect(glassMaterial({ os: "windows", version: "11" })).toBe("denseBlur");
  const web = { os: "web", version: "0.0" } as const;
  expect(glassMaterial(web, false)).toBe("opaque");
  expect(glassMaterial(web, true)).toBe("blur");
});

test("native text surfaces stay transparent with a stronger tint while writing and an inset rim in dark mode", () => {
  const menu = floatingGlass(light, light.canvas, "menu", "liquid", "light");
  expect(menu.backgroundColor).toBe("transparent");
  expect(menu.glassEffect).toBe("regular");
  expect(menu.glassTintColor).toBe("#ffffff57");
  expect(menu.borderWidth).toBe(0);
  expect(menu.backdropFilter).toBeUndefined();
  const bar = floatingGlass(dark, dark.input, "bar", "liquid", "dark");
  const typing = floatingGlass(dark, dark.input, "typing", "liquid", "dark");
  expect(bar.glassTintColor).toBe(`${dark.input}94`);
  expect(typing.glassTintColor).toBe(`${dark.input}a3`);
  expect(typing.boxShadow).toContain("inset");
  expect(menu.boxShadow).not.toContain("inset");
});

test("unsupported renderers keep themed surfaces readable without adding a glass layer", () => {
  const solid = floatingGlass(dark, dark.input, "bar", "opaque");
  expect(solid).toEqual({ backgroundColor: dark.input });
  expect(solid.glassEffect).toBeUndefined();
  expect(solid.backdropFilter).toBeUndefined();
  const blur = floatingGlass(dark, dark.input, "bar", "blur");
  expect(blur.backgroundColor).toBe(`${dark.input}c7`);
  expect(blur.backdropFilter).toContain("blur(");
  const popup = floatingGlass(light, light.canvas, "menu", "denseBlur");
  expect(popup.backgroundColor).toBe(`${light.canvas}f5`);
});

for (const mode of ["light", "dark"] as const) {
  test(`quiet controls and the main action leave native feedback exposed in ${mode}`, () => {
    const c = mode === "dark" ? dark : light;
    const pill = floatingGlass(c, c.canvas, "pill", "liquid", mode);
    const main = glassMainAction(false, "liquid", mode);
    expect(pill).toEqual(glassControl(false, "liquid", mode));
    expect(pill.glassTintColor).toBe(
      mode === "dark" ? "#ffffff14" : "#ffffff8f",
    );
    expect(main.glassTintColor).toBe(
      mode === "dark" ? "#ffffffe0" : "#000000e0",
    );
    for (const style of [pill, main]) {
      expect(style.borderCurve).toBe("circular");
      expect(style.glassEffect).toBe("regular interactive");
      expect(style.backgroundColor).toBe("transparent");
      expect(style.borderWidth).toBe(0);
      expect(style.boxShadow).toBe("none");
    }
    for (const render of [glassControl, glassMainAction]) {
      expect(render(true, "liquid", mode).glassEffect).toBe("regular");
      expect(render(false, "blur", mode)).toEqual({});
      expect(render(false, "opaque", mode)).toEqual({});
    }
  });
}

test("an iOS 26 sheet uses its own material under a wash", () => {
  const ios = { os: "ios", version: "26.0" } as const;
  expect(sheetWash(dark, ios, "dark")).toEqual({
    backgroundColor: `${dark.canvas}99`,
  });
  expect(sheetWash(light, ios, "light")).toEqual({
    backgroundColor: `${light.canvas}80`,
  });
  expect(sheetWash(light, { os: "ios", version: "18.0" })).toEqual({});
  expect(sheetWash(light, { os: "android", version: "35" })).toEqual({});
});

test("the toast host paints a dense Windows popup and a solid Linux popup", async () => {
  for (const platform of ["windows", "linux"] as const) {
    const app = await open("./fixtures/notifications.tsx", {
      width: 1280,
      height: 800,
      platform,
      locale: "en-US",
      colorScheme: "light",
      clock: {},
    });
    await app.press("label:Root Toast");
    const toast = app.viewStyle("id:toast");
    expect(toast?.backgroundColor).toBe(
      light.canvas + (platform === "windows" ? "f5" : "ff"),
    );
    expect(toast?.borderWidths?.[0] ?? 0).toBe(platform === "windows" ? 0 : 1);
    // The nested library surface must leave the platform background visible.
    const content = app.viewStyle("id:toast >> role:alert");
    expect(app.count("id:toast >> role:alert")).toBe(1);
    expect(content?.backgroundColor).toBeUndefined();
    expect(content?.borderWidths?.[0] ?? 0).toBe(0);
    await app.press("id:toast");
    expect(app.shows("id:toast")).toBe(false);
  }
});

test("only modern macOS uses glass for compact confirmations", () => {
  expect(glassConfirmation({ os: "macos", version: "26.2" })).toBe(true);
  expect(glassConfirmation({ os: "macos", version: "15.6" })).toBe(false);
  expect(glassConfirmation({ os: "ios", version: "26.2" })).toBe(false);
  expect(glassConfirmation({ os: "android", version: "34" })).toBe(false);
});
