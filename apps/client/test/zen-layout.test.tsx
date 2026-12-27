import { expect, test } from "nsh/test";
import { signal } from "nsh";
import {
  createZenLayoutState,
  getZenAwarePanelToggleState,
  type SidebarPreference,
} from "../src/app/zen-layout";

function memoryPref(initial: boolean): SidebarPreference & { writes: number } {
  const value = signal(initial);
  const pref = {
    writes: 0,
    open: () => value(),
    set(next: boolean) {
      pref.writes += 1;
      value.set(next);
    },
  };
  return pref;
}

test("Zen toggle hides visible sidebars and restores persisted state without overwriting preferences", () => {
  const sidebarCollapsed = memoryPref(false);
  const rightOpen = memoryPref(true);
  const zen = createZenLayoutState(sidebarCollapsed);
  zen.registerRightPanel({
    available: () => true,
    open: () => rightOpen.open(),
    reveal: () => {
      rightOpen.set(true);
    },
  });

  // Both sidebars open -> enter Zen without writing either preference.
  zen.toggle();
  expect(zen.zenMode()).toBe(true);
  expect(sidebarCollapsed.open()).toBe(false);
  expect(rightOpen.open()).toBe(true);
  expect(sidebarCollapsed.writes).toBe(0);
  expect(rightOpen.writes).toBe(0);

  // Second press leaves Zen and restores both sidebars intact.
  zen.toggle();
  expect(zen.zenMode()).toBe(false);
  expect(sidebarCollapsed.open()).toBe(false);
  expect(rightOpen.open()).toBe(true);
  expect(sidebarCollapsed.writes).toBe(0);
  expect(rightOpen.writes).toBe(0);
});

test("Zen toggle preserves one-sided layouts across hide/restore cycles", () => {
  // Only right panel open (left sidebar already collapsed).
  const sidebarCollapsed = memoryPref(true);
  const rightOpen = memoryPref(true);
  const zen = createZenLayoutState(sidebarCollapsed);
  zen.registerRightPanel({
    available: () => true,
    open: () => rightOpen.open(),
    reveal: () => {
      rightOpen.set(true);
    },
  });

  zen.toggle();
  expect(zen.zenMode()).toBe(true);
  expect(sidebarCollapsed.writes).toBe(0);
  expect(rightOpen.writes).toBe(0);

  zen.toggle();
  expect(zen.zenMode()).toBe(false);
  expect(sidebarCollapsed.open()).toBe(true);
  expect(rightOpen.open()).toBe(true);
  expect(sidebarCollapsed.writes).toBe(0);
  expect(rightOpen.writes).toBe(0);

  // Only left sidebar open (right panel closed).
  sidebarCollapsed.set(false);
  rightOpen.set(false);
  sidebarCollapsed.writes = 0;
  rightOpen.writes = 0;

  zen.toggle();
  expect(zen.zenMode()).toBe(true);
  zen.toggle();
  expect(zen.zenMode()).toBe(false);
  expect(sidebarCollapsed.open()).toBe(false);
  expect(rightOpen.open()).toBe(false);
  expect(sidebarCollapsed.writes).toBe(0);
  expect(rightOpen.writes).toBe(0);
});

test("Zen toggle reveals available sidebars and updates preferences when both are closed", () => {
  const sidebarCollapsed = memoryPref(true);
  const rightOpen = memoryPref(false);
  const zen = createZenLayoutState(sidebarCollapsed);
  zen.registerRightPanel({
    available: () => true,
    open: () => rightOpen.open(),
    reveal: () => {
      rightOpen.set(true);
    },
  });

  zen.toggle();
  expect(zen.zenMode()).toBe(false);
  expect(sidebarCollapsed.open()).toBe(false);
  expect(rightOpen.open()).toBe(true);
  expect(sidebarCollapsed.writes).toBe(1);
  expect(rightOpen.writes).toBe(1);
});

test("Zen toggle on a page without a right panel only expands the navigation sidebar when collapsed", () => {
  const sidebarCollapsed = memoryPref(true);
  const zen = createZenLayoutState(sidebarCollapsed);

  zen.toggle();
  expect(zen.zenMode()).toBe(false);
  expect(sidebarCollapsed.open()).toBe(false);
  expect(sidebarCollapsed.writes).toBe(1);
});

test("Manually opening either sidebar exits Zen and reveals that sidebar", () => {
  const sidebarCollapsed = memoryPref(false);
  const rightOpen = memoryPref(false);
  const zen = createZenLayoutState(sidebarCollapsed);
  zen.registerRightPanel({
    available: () => true,
    open: () => rightOpen.open(),
    reveal: () => {
      rightOpen.set(true);
    },
  });

  // Enter Zen while left is open and right is closed.
  zen.toggle();
  expect(zen.zenMode()).toBe(true);

  // Manually toggling right panel exits Zen and opens right panel.
  zen.toggleRightPanel(rightOpen.open(), (open) => {
    rightOpen.set(open);
  });
  expect(zen.zenMode()).toBe(false);
  expect(rightOpen.open()).toBe(true);

  // Enter Zen again, then explicitly click left sidebar restore.
  zen.toggle();
  expect(zen.zenMode()).toBe(true);
  zen.showSidebar();
  expect(zen.zenMode()).toBe(false);
  expect(sidebarCollapsed.open()).toBe(false);
});

test("getZenAwarePanelToggleState reveals panel on toggle during Zen and toggles normally outside Zen", () => {
  expect(
    getZenAwarePanelToggleState({ zenMode: true, panelOpen: true }),
  ).toEqual({ zenMode: false, panelOpen: true });
  expect(
    getZenAwarePanelToggleState({ zenMode: true, panelOpen: false }),
  ).toEqual({ zenMode: false, panelOpen: true });
  expect(
    getZenAwarePanelToggleState({ zenMode: false, panelOpen: true }),
  ).toEqual({ zenMode: false, panelOpen: false });
  expect(
    getZenAwarePanelToggleState({ zenMode: false, panelOpen: false }),
  ).toEqual({ zenMode: false, panelOpen: true });
});

test("Unregistering a superseded right panel does not clear the newer surface's registration", () => {
  const sidebarCollapsed = memoryPref(true);
  const zen = createZenLayoutState(sidebarCollapsed);
  const firstReveals: boolean[] = [];
  const secondReveals: boolean[] = [];

  const unregisterFirst = zen.registerRightPanel({
    available: () => true,
    open: () => false,
    reveal: () => {
      firstReveals.push(true);
    },
  });
  const unregisterSecond = zen.registerRightPanel({
    available: () => true,
    open: () => false,
    reveal: () => {
      secondReveals.push(true);
    },
  });

  unregisterFirst();
  zen.toggle();
  expect(firstReveals).toEqual([]);
  expect(secondReveals).toEqual([true]);

  unregisterSecond();
  expect(zen.rightPanel()).toBeNull();
});
