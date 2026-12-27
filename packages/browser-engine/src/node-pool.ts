/** The engines and tabs owned by one browser node, across persistent profiles and attach targets. */
import process from "node:process";
import {
  BROWSER_DEFAULT_PROFILE,
  type BrowserBackendMode,
} from "@yuki/client-contracts/browser";
import { BrowserEngine } from "./engine";
import type { BrowserEngineOptions, EngineEvent, TabInfo } from "./types";

import {
  BrowserNodeRunnerError,
  viewportOf,
  shouldRunHeadless,
  toBrowserTabState,
  mapEngineCloseReason,
  derivePopupProfile,
  type EngineEntry,
  type TrackedTab,
  type BrowserNodeRunnerOptions,
} from "./node-contract";

const DEFAULT_MAX_TABS_PER_SCOPE = 5;
const DEFAULT_MAX_TOTAL_TABS = 16;
const DEFAULT_BROWSER_IDLE_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_TAB_IDLE_TIMEOUT_MS = 45 * 60_000;
const DEFAULT_TAB_SWEEP_INTERVAL_MS = 60_000;

export interface NodePool {
  readonly options: BrowserNodeRunnerOptions;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly now: () => number;
  readonly pooling: NonNullable<
    BrowserNodeRunnerOptions["managedProfilePooling"]
  >;
  readonly maxTotalTabs: number;
  readonly browserIdleTimeoutMs: number;
  readonly engines: Map<string, EngineEntry>;
  readonly tabs: Map<string, TrackedTab>;
  hasTabsForEngine(this: void, entry: EngineEntry): boolean;
  getOrCreateEngine(
    this: void,
    mode: BrowserBackendMode,
    profileName: string,
    attachPort: number | undefined,
  ): EngineEntry;
  enforceGlobalLimits(this: void, scope: string): Promise<void>;
  requireTab(this: void, browserId: string): TrackedTab;
}

export class NodeActivity {
  inFlightCommands = 0;
  unattendedSince: number | null = null;
  disposed = false;
}

export async function closeTabQuietly(
  engine: BrowserEngine,
  tabId: string,
): Promise<void> {
  try {
    await engine.closeTab(tabId);
  } catch {
    // Ignore concurrent close error
  }
}

const pickEvictionVictim = (
  candidates: readonly TrackedTab[],
): TrackedTab | null => {
  let oldest: TrackedTab | null = null;
  let oldestActivity = Number.POSITIVE_INFINITY;
  for (const candidate of candidates) {
    if (candidate.viewers.size > 0) {
      continue;
    }
    let info: TabInfo | null = null;
    try {
      info = candidate.engineEntry.engine.getTab(candidate.browserId).info();
    } catch {
      continue;
    }
    if (info.controller !== "idle") {
      continue;
    }
    if (info.lastActivityAt < oldestActivity) {
      oldestActivity = info.lastActivityAt;
      oldest = candidate;
    }
  }
  return oldest;
};

function browserEvents(
  options: BrowserNodeRunnerOptions,
  registry: {
    tabs: Map<string, TrackedTab>;
    now: () => number;
    maxTabsPerScope: number;
    maxTotalTabs: number;
  },
): (entry: EngineEntry, event: EngineEvent) => void {
  const { tabs, now, maxTabsPerScope, maxTotalTabs } = registry;
  const emitStateForTracked = (tracked: TrackedTab, info: TabInfo): void => {
    const state = toBrowserTabState(info, viewportOf(tracked), now());
    options.onState({ browserId: tracked.browserId, state });
  };

  const handleEngineEvent = (entry: EngineEntry, event: EngineEvent): void => {
    switch (event.type) {
      case "tabOpened": {
        // Ignore non-popup opens: `open()` registers its own `TrackedTab` with requested
        // viewport/profile/workspaceRoot after `engine.openTab()` returns.
        if (event.isPopup === false || tabs.has(event.tab.tabId)) {
          return;
        }
        const scopeTabs = [...tabs.values()].filter(
          (t) => t.scope === event.tab.scope,
        );
        const evictPopupRoom = (
          candidates: readonly TrackedTab[],
        ): TrackedTab | null => {
          const victim = pickEvictionVictim(candidates);
          if (victim === null) {
            return null;
          }
          victim.pendingCloseReason = "evicted_lru";
          tabs.delete(victim.browserId);
          void closeTabQuietly(victim.engineEntry.engine, victim.browserId);
          return victim;
        };
        if (
          scopeTabs.length >= maxTabsPerScope &&
          evictPopupRoom(scopeTabs) === null
        ) {
          void closeTabQuietly(entry.engine, event.tab.tabId);
          return;
        }
        if (
          tabs.size >= maxTotalTabs &&
          evictPopupRoom([...tabs.values()]) === null
        ) {
          void closeTabQuietly(entry.engine, event.tab.tabId);
          return;
        }
        const profile = derivePopupProfile(event.tab.contextKey, entry);
        const startedAt = now();
        const tracked: TrackedTab = {
          browserId: event.tab.tabId,
          scope: event.tab.scope,
          engineEntry: entry,
          mode: entry.mode,
          profile,
          workspaceRoot: undefined,
          startedAt,
          viewers: new Map(),
          pendingCloseReason: null,
        };
        tabs.set(tracked.browserId, tracked);
        entry.lastActiveAt = startedAt;
        const state = toBrowserTabState(
          event.tab,
          viewportOf(tracked),
          startedAt,
        );
        options.onPopupOpened?.({
          browserId: tracked.browserId,
          scope: tracked.scope,
          mode: tracked.mode,
          profile: tracked.profile,
          state,
          startedAt,
        });
        return;
      }
      case "tabStateChanged": {
        const tracked = tabs.get(event.tab.tabId);
        if (tracked !== undefined) {
          entry.lastActiveAt = now();
          emitStateForTracked(tracked, event.tab);
        }
        return;
      }
      case "selectPopup": {
        if (!tabs.has(event.tabId)) {
          return;
        }
        options.onSelectPopup?.({
          browserId: event.tabId,
          popupId: event.popup.popupId,
          bounds: event.popup.bounds,
          multiple: event.popup.multiple,
          options: event.popup.options,
        });
        return;
      }
      case "download": {
        if (!tabs.has(event.tabId)) {
          return;
        }
        options.onDownload?.({
          browserId: event.tabId,
          downloadId: event.download.downloadId,
          filename: event.download.filename,
          ...(event.download.url.length > 0 ? { url: event.download.url } : {}),
          state: event.download.state,
          receivedBytes: event.download.receivedBytes,
          totalBytes: event.download.totalBytes,
        });
        return;
      }
      case "tabClosed": {
        const tracked = tabs.get(event.tabId);
        if (tracked === undefined) {
          return;
        }
        tabs.delete(event.tabId);
        tracked.viewers.clear();
        entry.lastActiveAt = now();
        const reason = mapEngineCloseReason(
          event.reason,
          tracked.pendingCloseReason,
        );
        options.onClosed({ browserId: event.tabId, reason });
        return;
      }
      case "browserStarted":
      case "browserStopped":
        entry.lastActiveAt = now();
    }
  };

  return handleEngineEvent;
}

export function createNodePool(options: BrowserNodeRunnerOptions): NodePool {
  const env = options.env ?? process.env;
  const now = options.now ?? ((): number => Date.now());
  const maxTabsPerScope = Math.max(
    1,
    options.maxTabsPerScope ?? DEFAULT_MAX_TABS_PER_SCOPE,
  );
  const maxTotalTabs = Math.max(
    1,
    options.maxTotalTabs ?? DEFAULT_MAX_TOTAL_TABS,
  );
  const browserIdleTimeoutMs =
    options.browserIdleTimeoutMs ?? DEFAULT_BROWSER_IDLE_TIMEOUT_MS;
  const tabIdleTimeoutMs =
    options.tabIdleTimeoutMs ?? DEFAULT_TAB_IDLE_TIMEOUT_MS;
  const tabSweepIntervalMs =
    options.tabSweepIntervalMs ?? DEFAULT_TAB_SWEEP_INTERVAL_MS;
  const pooling = options.managedProfilePooling ?? "per-profile";
  const createEngine =
    options.createEngine ??
    ((engineOptions: BrowserEngineOptions): BrowserEngine =>
      new BrowserEngine(engineOptions));
  const engines = new Map<string, EngineEntry>();
  const tabs = new Map<string, TrackedTab>();

  const hasTabsForEngine = (entry: EngineEntry): boolean => {
    for (const tab of tabs.values()) {
      if (tab.engineEntry === entry) {
        return true;
      }
    }
    return false;
  };

  const handleEngineEvent = browserEvents(options, {
    tabs,
    now,
    maxTabsPerScope,
    maxTotalTabs,
  });
  const getOrCreateEngine = (
    mode: BrowserBackendMode,
    profileName: string,
    attachPort: number | undefined,
  ): EngineEntry => {
    const engineProfileName =
      pooling === "per-profile" ? profileName : BROWSER_DEFAULT_PROFILE;
    const key =
      mode === "attach"
        ? `attach:${String(attachPort ?? 0)}`
        : `managed:${engineProfileName}`;
    const existing = engines.get(key);
    if (existing !== undefined && !existing.engine.isClosed()) {
      existing.lastActiveAt = now();
      return existing;
    }

    const entryBox: { current: EngineEntry | null } = { current: null };
    const engineOptions: BrowserEngineOptions = {
      mode,
      ...(mode === "attach" && attachPort !== undefined
        ? { attach: { target: attachPort } }
        : {
            managed: {
              ...options.managedLaunch,
              dataDir: options.dataDir,
              profileName: engineProfileName,
              headless:
                options.managedLaunch?.headless ?? shouldRunHeadless(env),
              env,
            },
          }),
      limits: { maxPerScope: maxTabsPerScope, maxTotal: maxTotalTabs },
      idle: {
        browserIdleTimeoutMs: mode === "managed" ? browserIdleTimeoutMs : 0,
        tabIdleTimeoutMs,
        tabSweepIntervalMs,
      },
      ...(options.platform !== undefined ? { platform: options.platform } : {}),
      now,
      onEvent: (event): void => {
        if (entryBox.current !== null) {
          handleEngineEvent(entryBox.current, event);
        }
      },
    };

    const entry: EngineEntry = {
      key,
      mode,
      profileName: engineProfileName,
      attachPort,
      engine: createEngine(engineOptions),
      launchingCount: 0,
      lastActiveAt: now(),
    };
    entryBox.current = entry;
    engines.set(key, entry);
    return entry;
  };

  const enforceGlobalLimits = async (scope: string): Promise<void> => {
    const scopeTabs = [...tabs.values()].filter((t) => t.scope === scope);
    if (scopeTabs.length >= maxTabsPerScope) {
      const victim = pickEvictionVictim(scopeTabs);
      if (victim === null) {
        throw new BrowserNodeRunnerError(
          "browser_limit_reached",
          `Scope "${scope}" reached max live tab limit (${String(maxTabsPerScope)}) with no idle tab available to evict.`,
        );
      }
      victim.pendingCloseReason = "evicted_lru";
      try {
        await victim.engineEntry.engine.closeTab(victim.browserId);
      } catch {
        tabs.delete(victim.browserId);
      }
    }

    if (tabs.size >= maxTotalTabs) {
      const victim = pickEvictionVictim([...tabs.values()]);
      if (victim === null) {
        throw new BrowserNodeRunnerError(
          "browser_limit_reached",
          `Node reached max total tab limit (${String(maxTotalTabs)}) with no idle tab available to evict.`,
        );
      }
      victim.pendingCloseReason = "evicted_lru";
      try {
        await victim.engineEntry.engine.closeTab(victim.browserId);
      } catch {
        tabs.delete(victim.browserId);
      }
    }
  };

  const requireTab = (browserId: string): TrackedTab => {
    const tracked = tabs.get(browserId);
    if (tracked === undefined) {
      throw new BrowserNodeRunnerError(
        "unknown_browser",
        `Unknown browser tab "${browserId}".`,
      );
    }
    return tracked;
  };

  return {
    options,
    env,
    now,
    pooling,
    maxTotalTabs,
    browserIdleTimeoutMs,
    engines,
    tabs,
    hasTabsForEngine,
    getOrCreateEngine,
    enforceGlobalLimits,
    requireTab,
  };
}
