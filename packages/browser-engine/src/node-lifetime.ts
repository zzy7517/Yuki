/** Browser-node idle policy and shutdown; profile instances may be replaced during close. */
import { type BrowserCloseReason } from "@yuki/client-contracts/browser";

import {
  type BrowserNodeRunner,
  type BrowserNodeRunnerStatus,
} from "./node-contract";
import type { NodeActivity, NodePool } from "./node-pool";

const DEFAULT_UNATTENDED_MS = 10 * 60_000;

type Lifecycle = Pick<
  BrowserNodeRunner,
  | "tick"
  | "sweepIdleTabs"
  | "hasTab"
  | "hasLiveTabs"
  | "hasInFlightCommands"
  | "status"
  | "closeAll"
  | "dispose"
>;
export function bindLifecycle(
  pool: NodePool,
  activity: NodeActivity,
): Lifecycle {
  const { options, engines, tabs, browserIdleTimeoutMs, hasTabsForEngine } =
    pool;
  const unattendedMs = options.unattendedMs ?? DEFAULT_UNATTENDED_MS;
  let closingAll: Promise<void> | null = null;
  const closeAllInternal = async (
    reason?: BrowserCloseReason,
  ): Promise<void> => {
    const entries = [...engines.values()];
    engines.clear();
    if (reason !== undefined) {
      for (const tab of tabs.values()) {
        tab.pendingCloseReason = reason;
      }
    }
    await Promise.allSettled(
      entries.map(async (entry) => {
        await entry.engine.close();
      }),
    );
    // A concurrent open can already own a replacement engine under the same key.
    for (const [id, tab] of tabs) {
      if (entries.includes(tab.engineEntry)) {
        tabs.delete(id);
      }
    }
    activity.unattendedSince = null;
  };

  const closeAll = async (reason?: BrowserCloseReason): Promise<void> => {
    if (closingAll !== null) {
      await closingAll;
      if (engines.size > 0) {
        await closeAll(reason);
      }
      return;
    }
    const task = (async (): Promise<void> => {
      try {
        await closeAllInternal(reason);
      } finally {
        closingAll = null;
      }
    })();
    closingAll = task;
    await task;
  };

  return {
    async tick(nowMs: number, attended: boolean): Promise<void> {
      const engineEntries = [...engines.entries()];
      for (const [key, entry] of engineEntries) {
        if (entry.launchingCount > 0 || hasTabsForEngine(entry)) {
          continue;
        }
        if (!entry.engine.isRunning()) {
          engines.delete(key);
          continue;
        }
        // Close idle attach CDP connections once idle timeout elapses (never kills external Chrome).
        if (
          entry.mode === "attach" &&
          browserIdleTimeoutMs > 0 &&
          nowMs - entry.lastActiveAt >= browserIdleTimeoutMs
        ) {
          engines.delete(key);
          try {
            await entry.engine.close();
          } catch {
            // Ignore shutdown races
          }
        }
      }

      const anyRunning = [...engines.values()].some(
        (entry) => entry.launchingCount > 0 || entry.engine.isRunning(),
      );
      if (attended || (tabs.size === 0 && !anyRunning)) {
        activity.unattendedSince = null;
        return;
      }
      activity.unattendedSince ??= nowMs;
      if (
        unattendedMs > 0 &&
        nowMs - activity.unattendedSince >= unattendedMs
      ) {
        await closeAll("idle_timeout");
      }
    },

    async sweepIdleTabs(): Promise<readonly string[]> {
      const reaped: string[] = [];
      const engineSnapshot = [...engines.values()];
      for (const entry of engineSnapshot) {
        if (entry.engine.isClosed()) {
          continue;
        }
        try {
          const ids = await entry.engine.sweepIdleTabs();
          reaped.push(...ids);
        } catch {
          // Ignore individual engine sweep failure
        }
      }
      return reaped;
    },

    hasTab(browserId: string): boolean {
      return tabs.has(browserId);
    },

    hasLiveTabs(): boolean {
      return tabs.size > 0;
    },

    hasInFlightCommands(): boolean {
      return activity.inFlightCommands > 0;
    },

    status(): BrowserNodeRunnerStatus {
      let viewers = 0;
      for (const tab of tabs.values()) {
        viewers += tab.viewers.size;
      }
      return {
        activeTabs: tabs.size,
        engines: engines.size,
        viewers,
        inFlightCommands: activity.inFlightCommands,
      };
    },

    closeAll,

    async dispose(): Promise<void> {
      activity.disposed = true;
      await closeAll("workspace_closed");
    },
  };
}
