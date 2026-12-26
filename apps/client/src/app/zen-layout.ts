import { cleanup, signal } from "nsh";
import { useDesktopSidebarCollapsed } from "./desktop-panel";

/**
 * Right-panel registration published by the active desktop surface (Conversation or TaskChatLayout).
 * Null on pages without a right panel so Zen mode only considers sidebars that exist on screen.
 */
export interface ZenRightPanel {
  /** Whether the surface currently offers a right panel on desktop. */
  available: () => boolean;
  /** The surface's normal open preference (before Zen suppression). */
  open: () => boolean;
  /** Explicitly reveal the right panel and update its normal open preference. */
  reveal: () => void;
}

export interface ZenAwarePanelState {
  zenMode: boolean;
  panelOpen: boolean;
}

/** A panel toggle made during Zen means "leave Zen and reveal this panel". */
export function getZenAwarePanelToggleState({
  zenMode,
  panelOpen,
}: ZenAwarePanelState): ZenAwarePanelState {
  return {
    zenMode: false,
    panelOpen: zenMode ? true : !panelOpen,
  };
}

export interface SidebarPreference {
  open: () => boolean;
  set: (value: boolean) => void;
}

/**
 * Window-scoped transient Zen layout state machine.
 *
 * Persisted left/right sidebar preferences are never overwritten when entering or leaving Zen:
 * - If any sidebar (left navigation or active right panel) is visible, toggle enters Zen and hides
 *   visible sidebars without mutating saved preferences.
 * - Toggling again leaves Zen and restores whatever was expanded before (including one-sided
 *   layouts).
 * - If both sidebars are already closed (or Zen is active on a surface with no expanded sidebar to
 *   restore), toggle exits Zen and explicitly expands all available sidebars, updating their normal
 *   preferences.
 * - Manually opening either sidebar exits Zen and reveals that sidebar.
 */
export function createZenLayoutState(sidebarCollapsedPref: SidebarPreference) {
  const zenMode = signal(false);
  const rightPanel = signal<ZenRightPanel | null>(null);

  const hasAvailableRightPanel = (): boolean =>
    Boolean(rightPanel()?.available());

  const rightPanelPreferredOpen = (): boolean => {
    const panel = rightPanel();
    return Boolean(panel && panel.available() && panel.open());
  };

  /** True when the left sidebar is hidden by Zen mode. */
  const sidebarHidden = (): boolean => zenMode();

  /** Effective collapsed state for the desktop navigation sidebar (normal preference). */
  const sidebarCollapsed = (): boolean => sidebarCollapsedPref.open();

  /** True when the desktop navigation sidebar is currently shown in its expanded state. */
  const sidebarExpandedVisible = (): boolean =>
    !zenMode() && !sidebarCollapsedPref.open();

  function registerRightPanel(panel: ZenRightPanel): () => void {
    rightPanel.set(panel);
    return () => {
      if (rightPanel() === panel) rightPanel.set(null);
    };
  }

  function toggle(): void {
    const leftCollapsed = sidebarCollapsedPref.open();
    const rightOpen = rightPanelPreferredOpen();

    // Fully collapsed layout already looks like Zen (including after navigating
    // in Zen to a page whose panel was closed): reveal available sidebars instead.
    if (leftCollapsed && !rightOpen) {
      zenMode.set(false);
      sidebarCollapsedPref.set(false);
      if (hasAvailableRightPanel()) rightPanel()?.reveal();
      return;
    }
    zenMode.set(!zenMode());
  }

  function showSidebar(): void {
    zenMode.set(false);
    sidebarCollapsedPref.set(false);
  }

  function toggleSidebar(): void {
    const next = getZenAwarePanelToggleState({
      zenMode: zenMode(),
      panelOpen: !sidebarCollapsedPref.open(),
    });
    zenMode.set(next.zenMode);
    sidebarCollapsedPref.set(!next.panelOpen);
  }

  function toggleRightPanel(
    currentPreferredOpen: boolean,
    setPreferredOpen: (open: boolean) => void,
  ): void {
    const next = getZenAwarePanelToggleState({
      zenMode: zenMode(),
      panelOpen: currentPreferredOpen,
    });
    zenMode.set(next.zenMode);
    setPreferredOpen(next.panelOpen);
  }

  function revealRightPanel(setPreferredOpen: (open: boolean) => void): void {
    zenMode.set(false);
    setPreferredOpen(true);
  }

  function exitZen(): void {
    zenMode.set(false);
  }

  return {
    zenMode,
    rightPanel,
    sidebarHidden,
    sidebarCollapsed,
    sidebarExpandedVisible,
    registerRightPanel,
    toggle,
    showSidebar,
    toggleSidebar,
    toggleRightPanel,
    revealRightPanel,
    exitZen,
  };
}

export type ZenLayoutState = ReturnType<typeof createZenLayoutState>;

const zenLayout = createZenLayoutState(useDesktopSidebarCollapsed());

/** Shared window-scoped Zen layout controller. */
export function useZenLayout(): ZenLayoutState {
  return zenLayout;
}

/** Register a desktop surface's right panel with the window Zen controller for its lifetime. */
export function bindZenRightPanel(panel: ZenRightPanel): void {
  const unregister = zenLayout.registerRightPanel(panel);
  cleanup(unregister);
}
