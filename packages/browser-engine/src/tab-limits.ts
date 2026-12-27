/** Admission and idle sweeping use the same definition of a safely evictable tab. */
import type { BrowserTab } from "./tab";
import type { BrowserEngineOptions } from "./types";
import { BrowserEngineError } from "./errors";

const DEFAULT_MAX_TABS_PER_SCOPE = 5;
const DEFAULT_MAX_TOTAL_TABS = 16;
const DEFAULT_TAB_IDLE_TIMEOUT_MS = 45 * 60_000;
const DEFAULT_TAB_SWEEP_INTERVAL_MS = 60_000;

type Evict = (
  tabId: string,
  reason: "idle_reaped" | "lru_evicted",
) => Promise<void>;

export class TabLimits {
  readonly #tabs: ReadonlyMap<string, BrowserTab>;
  readonly #initializingTabIds = new Set<string>();
  readonly #maxPerScope: number;
  readonly #maxTotal: number;
  readonly #tabIdleTimeoutMs: number;
  readonly #tabSweepIntervalMs: number;
  readonly #now: () => number;
  readonly #evict: Evict;
  #tabSweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    tabs: ReadonlyMap<string, BrowserTab>,
    options: BrowserEngineOptions,
    evict: Evict,
  ) {
    this.#tabs = tabs;
    this.#evict = evict;
    this.#now = options.now ?? Date.now;
    this.#maxPerScope = Math.max(
      1,
      options.limits?.maxPerScope ?? DEFAULT_MAX_TABS_PER_SCOPE,
    );
    this.#maxTotal = Math.max(
      1,
      options.limits?.maxTotal ?? DEFAULT_MAX_TOTAL_TABS,
    );
    this.#tabIdleTimeoutMs =
      options.idle?.tabIdleTimeoutMs ?? DEFAULT_TAB_IDLE_TIMEOUT_MS;
    this.#tabSweepIntervalMs =
      options.idle?.tabSweepIntervalMs ?? DEFAULT_TAB_SWEEP_INTERVAL_MS;
  }

  beginOpening(tabId: string): void {
    this.#initializingTabIds.add(tabId);
  }
  finishOpening(tabId: string): void {
    this.#initializingTabIds.delete(tabId);
  }

  #evictable(tab: BrowserTab): boolean {
    return (
      this.#tabs.get(tab.tabId) === tab &&
      !this.#initializingTabIds.has(tab.tabId) &&
      tab.viewerCount() === 0 &&
      tab.controller() === "idle"
    );
  }

  public async sweepIdleTabs(): Promise<readonly string[]> {
    if (this.#tabIdleTimeoutMs <= 0) {
      return [];
    }
    const nowMs = this.#now();
    const reaped: string[] = [];
    // Closing a target yields to viewer, controller and activity updates.
    const candidates = [...this.#tabs.values()];
    for (const tab of candidates) {
      if (
        this.#evictable(tab) &&
        nowMs - tab.lastActivityAt() >= this.#tabIdleTimeoutMs
      ) {
        reaped.push(tab.tabId);
        await this.#evict(tab.tabId, "idle_reaped");
      }
    }
    return reaped;
  }

  async makeRoom(scope: string): Promise<void> {
    const scopeTabs = [...this.#tabs.values()].filter(
      (tab) => tab.scope === scope,
    );
    if (scopeTabs.length >= this.#maxPerScope) {
      const victim = this.#pickEvictionCandidate(scopeTabs);
      if (victim === null) {
        throw new BrowserEngineError(
          "TAB_LIMIT_EXCEEDED",
          `Scope "${scope}" reached max live tab limit (${String(this.#maxPerScope)}) with no idle tab available to evict.`,
          { details: { scope, maxPerScope: this.#maxPerScope } },
        );
      }
      await this.#evict(victim.tabId, "lru_evicted");
    }

    if (this.#tabs.size >= this.#maxTotal) {
      const victim = this.#pickEvictionCandidate([...this.#tabs.values()]);
      if (victim === null) {
        throw new BrowserEngineError(
          "TAB_LIMIT_EXCEEDED",
          `Engine reached max total tab limit (${String(this.#maxTotal)}) with no idle tab available to evict.`,
          { details: { maxTotal: this.#maxTotal } },
        );
      }
      await this.#evict(victim.tabId, "lru_evicted");
    }
  }

  #pickEvictionCandidate(candidates: readonly BrowserTab[]): BrowserTab | null {
    let oldest: BrowserTab | null = null;
    for (const tab of candidates) {
      if (!this.#evictable(tab)) {
        continue;
      }
      if (oldest === null || tab.lastActivityAt() < oldest.lastActivityAt()) {
        oldest = tab;
      }
    }
    return oldest;
  }

  start(): void {
    if (this.#tabSweepTimer !== null || this.#tabIdleTimeoutMs <= 0) {
      return;
    }
    const intervalMs = Math.max(50, this.#tabSweepIntervalMs);
    this.#tabSweepTimer = setInterval(() => {
      void this.sweepIdleTabs();
    }, intervalMs);
    this.#tabSweepTimer.unref();
  }

  stop(): void {
    if (this.#tabSweepTimer !== null) {
      clearInterval(this.#tabSweepTimer);
      this.#tabSweepTimer = null;
    }
  }
}
