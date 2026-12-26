import { expect, open, test } from "nsh/test";
import { signal } from "nsh";
import type { WindowState } from "nsh/desktop";
import manifest from "../nsh.json";
import { dialogWidth } from "../src/components";
import { sizes } from "../src/components/tokens";
import {
  fitWindowBounds,
  useStartupWindowBoundsGuard,
  type WindowBounds,
} from "../src/ui/desktop-frame";

const fixture = "./fixtures/desktop-window.tsx";

function mockWindowState(
  bounds: WindowBounds,
  visibleBounds: WindowBounds,
  mode: WindowState["mode"] = "normal",
): WindowState {
  return {
    mode,
    minimized: false,
    visible: true,
    focused: true,
    bounds,
    contentBounds: bounds,
    placement: { mode, bounds },
    display: {
      id: "d1",
      bounds: visibleBounds,
      visibleBounds,
      primary: true,
      name: "Test Display",
      scaleFactor: 2,
      refreshRate: 60,
      cutouts: [],
    },
    scaleFactor: 2,
  };
}

test("nsh.json declares a roomy default desktop window with bounds restoration", () => {
  expect(manifest.window.defaultSize).toEqual({ width: 1480, height: 920 });
  expect(manifest.window.minSize).toEqual({ width: 640, height: 480 });
  expect(manifest.window.defaultPosition).toBe("center");
  expect(manifest.window.restoreBounds).toBe(true);
});

test("default 1480x920 desktop window keeps its size on a larger display and gives GlobalLeaderHome a 560px column", async () => {
  const { width, height } = manifest.window.defaultSize;
  const app = await open(fixture, {
    platform: "macos",
    width,
    height,
    locale: "en-US",
  });
  await app.waitFor("id:global-leader-home-card");
  expect(app.window("main").state()?.bounds.size).toEqual({
    width: 1480,
    height: 920,
  });
  const card = app.layout("id:global-leader-home-card")!;
  expect(card.width).toBe(dialogWidth.lg);
  expect(card.width).toBe(560);
  // Three-column desktop center net width at default window: 1480 - 288 - 360 = 832.
  expect(width - sizes.sidebar - sizes.panel).toBe(832);
  app.dispose();
});

test("useStartupWindowBoundsGuard clamps an oversized initial window once and never fights later drags or maximized/restored windows", () => {
  const smallDisplay: WindowBounds = {
    origin: { x: 0, y: 25 },
    size: { width: 1440, height: 815 },
  };
  const state = signal<WindowState | null>(null);
  const calls: unknown[] = [];
  useStartupWindowBoundsGuard({
    state,
    setBounds: (next) => calls.push(next),
  });
  // Before display state arrives, nothing is applied.
  expect(calls).toHaveLength(0);
  // Pre-layout 0x0 or hidden/minimized states must not consume the one-shot startup guard.
  state.set(
    mockWindowState(
      { origin: { x: 0, y: 0 }, size: { width: 0, height: 0 } },
      smallDisplay,
    ),
  );
  state.set({
    ...mockWindowState(
      { origin: { x: 0, y: 0 }, size: { width: 1480, height: 920 } },
      smallDisplay,
    ),
    visible: false,
  });
  expect(calls).toHaveLength(0);
  // First visible normal state arrives overflowing the 13" MacBook work area -> clamped once.
  state.set(
    mockWindowState(
      { origin: { x: -20, y: 0 }, size: { width: 1480, height: 920 } },
      smallDisplay,
    ),
  );
  expect(calls).toEqual([
    { origin: { x: 0, y: 25 }, size: { width: 1440, height: 815 } },
  ]);
  // Subsequent user drags are never overridden by the startup guard.
  state.set(
    mockWindowState(
      { origin: { x: 100, y: 100 }, size: { width: 1500, height: 900 } },
      smallDisplay,
    ),
  );
  expect(calls).toHaveLength(1);

  // Maximized or full-screen windows are left untouched.
  for (const mode of ["maximized", "fullScreen"] as const) {
    const modeCalls: unknown[] = [];
    const modeState = signal<WindowState | null>(
      mockWindowState(
        { origin: { x: 0, y: 0 }, size: { width: 1480, height: 920 } },
        smallDisplay,
        mode,
      ),
    );
    useStartupWindowBoundsGuard({
      state: modeState,
      setBounds: (next) => modeCalls.push(next),
    });
    expect(modeCalls).toHaveLength(0);
  }

  // Fitting restored user bounds trigger zero setBounds calls.
  const restoredCalls: unknown[] = [];
  const restoredState = signal<WindowState | null>(
    mockWindowState(
      { origin: { x: 80, y: 60 }, size: { width: 1280, height: 740 } },
      smallDisplay,
    ),
  );
  useStartupWindowBoundsGuard({
    state: restoredState,
    setBounds: (next) => restoredCalls.push(next),
  });
  expect(restoredCalls).toHaveLength(0);
});

test("GlobalLeaderHome stays within narrow phone viewports without overflow", async () => {
  const app = await open(fixture, {
    width: 390,
    height: 844,
    locale: "en-US",
  });
  await app.waitFor("id:global-leader-home-card");
  const card = app.layout("id:global-leader-home-card")!;
  expect(card.x).toBeGreaterThanOrEqual(0);
  expect(card.x + card.width).toBeLessThanOrEqual(390);
  expect(card.width).toBe(342);
  app.dispose();
});

test("fitWindowBounds preserves fitting default and restored user bounds", () => {
  const largeDisplay = {
    origin: { x: 0, y: 25 },
    size: { width: 1920, height: 1015 },
  };
  expect(
    fitWindowBounds(
      { origin: { x: 220, y: 72 }, size: { width: 1480, height: 920 } },
      largeDisplay,
    ),
  ).toBeNull();
  // User-restored custom bounds (including intentional multi-monitor placement) are untouched.
  expect(
    fitWindowBounds(
      { origin: { x: 1600, y: 60 }, size: { width: 1320, height: 800 } },
      largeDisplay,
    ),
  ).toBeNull();
  // Zero-sized pre-layout bounds or empty visible areas never mutate bounds.
  expect(
    fitWindowBounds(
      { origin: { x: 0, y: 0 }, size: { width: 0, height: 0 } },
      largeDisplay,
    ),
  ).toBeNull();
  expect(
    fitWindowBounds(
      { origin: { x: 0, y: 0 }, size: { width: 1480, height: 920 } },
      { origin: { x: 0, y: 0 }, size: { width: 0, height: 0 } },
    ),
  ).toBeNull();
});

test("fitWindowBounds clamps oversized default or restored windows into small-screen work areas", () => {
  // 13" MacBook usable work area below menu bar and above Dock.
  expect(
    fitWindowBounds(
      { origin: { x: -20, y: -10 }, size: { width: 1480, height: 920 } },
      { origin: { x: 0, y: 25 }, size: { width: 1440, height: 815 } },
    ),
  ).toEqual({
    origin: { x: 0, y: 25 },
    size: { width: 1440, height: 815 },
  });

  // 14" MacBook Pro usable work area: keeps 1480 width, trims height to 874.
  expect(
    fitWindowBounds(
      { origin: { x: 16, y: 15 }, size: { width: 1480, height: 920 } },
      { origin: { x: 0, y: 38 }, size: { width: 1512, height: 874 } },
    ),
  ).toEqual({
    origin: { x: 16, y: 38 },
    size: { width: 1480, height: 874 },
  });

  // Left-docked display with oversized bounds restored from an unplugged 4K monitor.
  expect(
    fitWindowBounds(
      { origin: { x: 400, y: 200 }, size: { width: 1800, height: 1100 } },
      { origin: { x: 64, y: 25 }, size: { width: 1376, height: 875 } },
    ),
  ).toEqual({
    origin: { x: 64, y: 25 },
    size: { width: 1376, height: 875 },
  });
});
