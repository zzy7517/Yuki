import { expect, test } from "nsh/test";
import { signal } from "nsh";
import type { WindowState } from "nsh/desktop";
import manifest from "../nsh.json";
import {
  fitWindowBounds,
  useStartupWindowBoundsGuard,
  type WindowBounds,
} from "../src/ui/desktop-frame";

const box = (
  x: number,
  y: number,
  width: number,
  height: number,
): WindowBounds => ({
  origin: { x, y },
  size: { width, height },
});

const winState = (
  bounds: WindowBounds,
  visibleBounds: WindowBounds,
  overrides: Partial<WindowState> = {},
): WindowState => ({
  mode: "normal",
  minimized: false,
  visible: true,
  focused: true,
  bounds,
  contentBounds: bounds,
  placement: { mode: overrides.mode ?? "normal", bounds },
  display: {
    id: "d1",
    bounds: visibleBounds,
    visibleBounds,
    primary: true,
    name: "Display",
    scaleFactor: 2,
    refreshRate: 60,
    cutouts: [],
  },
  scaleFactor: 2,
  ...overrides,
});

test("nsh.json declares 1480x920 default desktop window with bounds restoration", () => {
  expect(manifest.window).toEqual({
    defaultSize: { width: 1480, height: 920 },
    minSize: { width: 640, height: 480 },
    defaultPosition: "center",
    restoreBounds: true,
  });
});

test("fitWindowBounds clamps only overflowing axes and preserves fitting or multi-monitor bounds", () => {
  const large = box(0, 25, 1920, 1015);
  expect(fitWindowBounds(box(220, 72, 1480, 920), large)).toBeNull();
  expect(fitWindowBounds(box(1600, 60, 1320, 800), large)).toBeNull();
  expect(fitWindowBounds(box(0, 0, 0, 0), large)).toBeNull();
  expect(fitWindowBounds(box(0, 0, 1480, 920), box(0, 0, 0, 0))).toBeNull();

  // 13" laptop: both axes overflow -> clamp to visibleBounds.
  expect(
    fitWindowBounds(box(-20, -10, 1480, 920), box(0, 25, 1440, 815)),
  ).toEqual(box(0, 25, 1440, 815));
  // 14" laptop: only height overflows -> keep x and width untouched.
  expect(
    fitWindowBounds(box(16, 15, 1480, 920), box(0, 38, 1512, 874)),
  ).toEqual(box(16, 38, 1480, 874));
});

test("useStartupWindowBoundsGuard clamps once after visible layout and skips non-normal or fitting windows", () => {
  const small = box(0, 25, 1440, 815);
  const state = signal<WindowState | null>(null);
  const calls: unknown[] = [];
  useStartupWindowBoundsGuard({
    state,
    setBounds: (b) => {
      calls.push(b);
    },
  });

  // Pre-layout 0x0 and hidden states do not consume the one-shot guard.
  state.set(winState(box(0, 0, 0, 0), small));
  state.set(winState(box(0, 0, 1480, 920), small, { visible: false }));
  expect(calls).toHaveLength(0);

  // First visible oversized state clamps once; later drags are untouched.
  state.set(winState(box(-20, 0, 1480, 920), small));
  state.set(winState(box(100, 100, 1500, 900), small));
  expect(calls).toEqual([box(0, 25, 1440, 815)]);

  // Maximized, fullScreen, and fitting restored windows never call setBounds.
  for (const s of [
    winState(box(0, 0, 1480, 920), small, { mode: "maximized" }),
    winState(box(0, 0, 1480, 920), small, { mode: "fullScreen" }),
    winState(box(80, 60, 1280, 740), small),
  ]) {
    const skipped: unknown[] = [];
    useStartupWindowBoundsGuard({
      state: signal<WindowState | null>(s),
      setBounds: (b) => {
        skipped.push(b);
      },
    });
    expect(skipped).toHaveLength(0);
  }
});
