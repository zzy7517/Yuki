import { isRecord } from "@yuki/json";
import type {
  SwarmGetResult,
  SwarmResults,
  SwarmSnapshotView,
  SwarmSummaryView,
} from "@yuki/client-contracts";
import { cleanup, computed, effect, lifecycle, signal, untracked } from "nsh";
import { uiText } from "../i18n";
import { follow, type useHost } from "./host";
import { logProblem } from "./problem-text";
import { findSwarmForConversation } from "./swarm-selectors";

export type {
  OrderedSwarmWorker,
  SwarmMemberTreeRow,
  SwarmOverviewSection,
  SwarmPostSpan,
} from "./swarm-selectors";

export {
  activeSwarmTaskIds,
  buildMemberTree,
  buildOverviewSections,
  compareSwarmsNewest,
  findSwarmForConversation,
  findSwarmForTask,
  findTaskSwarmMemberByConversation,
  formatRuntimeModel,
  hasActiveSwarmWork,
  isGroupedSwarmPost,
  orderedSwarmWorkers,
  swarmAlertCopy,
  swarmDisplayTitle,
  swarmLiveWorkers,
  swarmNeedsYouCounts,
  swarmWorkerConversationIds,
  tokenizePostText,
} from "./swarm-selectors";

export const SWARM_POLL_MS = 2000;
export const SWARM_DONE_POLL_MS = 6000;
export const SWARM_ARRIVAL_TTL_MS = 3000;

export type SwarmPanelTab = "overview" | "board" | "members" | "graph";

/**
 * One-shot Swarm panel jump request: set before navigating to a Swarm task (e.g. from a NeedsYou
 * Swarm alert or OS notification), consumed automatically once `createConversationSwarm` loads the
 * matching swarm snapshot, opening the panel directly on the requested tab.
 */
export const swarmPanelFocus = signal<{
  swarmId?: string | undefined;
  taskId?: string | undefined;
  tab: SwarmPanelTab;
} | null>(null);

export interface ConversationSwarmOptions {
  host: ReturnType<typeof useHost>;
  conversationId: () => string;
  /** Gates all subscriptions, wire listeners, and RPCs (false on ordinary chats). */
  allow?: () => boolean;
  active?: () => boolean;
  pollMs?: number;
  donePollMs?: number;
}

export interface ConversationSwarmController {
  enabled: () => boolean;
  summary: () => SwarmSummaryView | undefined;
  snapshot: () => SwarmSnapshotView | null;
  arrivedSeqs: () => ReadonlyMap<number, number>;
  panelOpen: () => boolean;
  tab: () => SwarmPanelTab;
  setTab: (next: SwarmPanelTab) => void;
  openPanel: (initialTab?: SwarmPanelTab) => void;
  closePanel: () => void;
  refreshNow: (force?: boolean) => void;
  canPost: () => boolean;
  canKill: () => boolean;
  canEnd: () => boolean;
  post: (text: string, channel?: string) => Promise<SwarmResults["post"]>;
  kill: (name: string) => Promise<SwarmResults["kill"]>;
  end: (summary?: string) => Promise<SwarmResults["end"]>;
}

function parseSwarmChangedEvent(
  data: unknown,
): { swarmId: string; conversationIds: string[] } | undefined {
  if (!isRecord(data) || typeof data.swarmId !== "string") {
    return undefined;
  }
  const ids: string[] = [];
  if (Array.isArray(data.conversationIds)) {
    for (const item of data.conversationIds) {
      if (typeof item === "string" && item !== "") {
        ids.push(item);
      }
    }
  }
  return { swarmId: data.swarmId, conversationIds: ids };
}

function isUnchangedResult(
  result: SwarmGetResult,
): result is { unchanged: true; etag: string; swarm?: never } {
  return "unchanged" in result && result.unchanged === true;
}

function isEmptySwarmResult(
  result: SwarmGetResult,
): result is { swarm: null; unchanged?: never } {
  return "swarm" in result && result.swarm === null;
}

/**
 * Shared reactive Swarm snapshot controller for one open conversation.
 *
 * - Strictly gated on `host.can("swarms.get")` (zero subscriptions/RPCs on legacy hosts).
 * - Subscribes to `"swarms"` eager state target & `swarm_changed` wire events.
 * - Zero idle polling on non-swarm conversations; runs 2s etag polling only while the open
 *   conversation participates in a swarm and the view is active/foregrounded.
 * - Coalesces concurrent fetches, discards stale responses via a monotonic generation counter,
 *   retains the last valid snapshot on read error, and disposes all timers/listeners on cleanup.
 */
export function createConversationSwarm(
  options: ConversationSwarmOptions,
): ConversationSwarmController {
  const { host, conversationId } = options;
  const allow = options.allow ?? ((): boolean => true);
  const active = options.active ?? ((): boolean => true);
  const pollMs = options.pollMs ?? SWARM_POLL_MS;
  const donePollMs = options.donePollMs ?? Math.max(SWARM_DONE_POLL_MS, pollMs);

  const enabled = (): boolean => allow() && host.can("swarms.get");
  follow(() => (enabled() ? "swarms" : undefined));

  const summary = computed((): SwarmSummaryView | undefined => {
    if (!enabled()) {
      return undefined;
    }
    return findSwarmForConversation(host.list("swarms"), conversationId());
  });

  const snapshot = signal<SwarmSnapshotView | null>(null);
  const arrivedSeqs = signal<ReadonlyMap<number, number>>(new Map());
  const panelOpen = signal(false);
  const tab = signal<SwarmPanelTab>("overview");
  let tabChosen = false;

  let generation = 0;
  let etag = "";
  let lastSwarmId = "";
  let lastSeenSeq = 0;
  let lastSummaryMark = "";
  let empty = false;
  let pendingRefresh = false;
  let inFlight = false;
  let queued = false;
  let queuedForce = false;
  let pollTimer: ReturnType<typeof setTimeout> | undefined = undefined;

  function isForegroundNow(): boolean {
    return untracked(lifecycle) === "active" && untracked(active);
  }

  function stopPoll(): void {
    if (pollTimer !== undefined) {
      clearTimeout(pollTimer);
      pollTimer = undefined;
    }
  }

  function resetState(): void {
    generation += 1;
    stopPoll();
    etag = "";
    lastSwarmId = "";
    lastSeenSeq = 0;
    lastSummaryMark = "";
    empty = false;
    pendingRefresh = false;
    inFlight = false;
    queued = false;
    queuedForce = false;
    snapshot.set(null);
    arrivedSeqs.set(new Map());
    panelOpen.set(false);
    tabChosen = false;
  }

  function applySnapshot(next: SwarmSnapshotView): void {
    const now = Date.now();
    const isFirst = lastSwarmId !== next.swarm.id;
    const arrivals = new Map<number, number>();
    if (!isFirst) {
      for (const [seq, at] of untracked(arrivedSeqs)) {
        if (now - at <= SWARM_ARRIVAL_TTL_MS) {
          arrivals.set(seq, at);
        }
      }
    }
    let topSeq = 0;
    for (const entry of next.posts) {
      if (entry.seq > topSeq) {
        topSeq = entry.seq;
      }
      if (!isFirst && entry.seq > lastSeenSeq) {
        arrivals.set(entry.seq, now);
      }
    }
    lastSwarmId = next.swarm.id;
    lastSeenSeq = isFirst ? topSeq : Math.max(lastSeenSeq, topSeq);
    etag = next.etag;
    arrivedSeqs.set(arrivals);
    snapshot.set(next);
  }

  async function runFetch(force: boolean): Promise<void> {
    if (!untracked(enabled) || untracked(host.status) !== "open") {
      return;
    }
    const cid = untracked(conversationId);
    if (cid === "") {
      return;
    }
    if (inFlight) {
      queued = true;
      queuedForce ||= force;
      return;
    }
    inFlight = true;
    const token = generation;
    const requestEtag = force ? "" : etag;
    let receivedEmpty = false;
    try {
      const result = await host.call("swarms", "get", {
        conversationId: cid,
        ...(requestEtag !== "" ? { etag: requestEtag } : {}),
      });
      if (token !== generation || !untracked(enabled)) {
        return;
      }
      if (isUnchangedResult(result)) {
        empty = false;
        etag = result.etag;
      } else if (isEmptySwarmResult(result)) {
        receivedEmpty = true;
        empty = true;
        etag = "";
        lastSwarmId = "";
        lastSeenSeq = 0;
        snapshot.set(null);
        arrivedSeqs.set(new Map());
        panelOpen.set(false);
        stopPoll();
      } else {
        empty = false;
        applySnapshot(result);
      }
    } catch (error) {
      // Read failure represents unknown state: retain last good snapshot and recover on next tick.
      logProblem(error);
    } finally {
      if (token === generation) {
        inFlight = false;
        if (queued) {
          const nextForce = queuedForce;
          queued = false;
          queuedForce = false;
          empty = false;
          void runFetch(nextForce);
        } else if (!receivedEmpty && !empty) {
          armPollIfNeeded();
        }
      }
    }
  }

  function shouldPoll(): boolean {
    if (empty) {
      return false;
    }
    if (!untracked(enabled) || untracked(host.status) !== "open") {
      return false;
    }
    if (untracked(conversationId) === "") {
      return false;
    }
    if (!isForegroundNow()) {
      return false;
    }
    return untracked(summary) !== undefined || untracked(snapshot) !== null;
  }

  function armPollIfNeeded(): void {
    stopPoll();
    if (!shouldPoll()) {
      return;
    }
    const token = generation;
    const isDone =
      (untracked(snapshot)?.swarm.done ?? untracked(summary)?.done ?? null) !==
      null;
    const delay = isDone ? donePollMs : pollMs;
    pollTimer = setTimeout(() => {
      pollTimer = undefined;
      if (token !== generation || !shouldPoll()) {
        return;
      }
      void runFetch(false);
    }, delay);
  }

  function refreshNow(force = false): void {
    empty = false;
    pendingRefresh = false;
    void runFetch(force);
  }

  // Unified reactive sync: reset on conversation/wire change before fetching, and poll only while active.
  let boundKey = "";
  let previousWire = untracked(host.subscriptionWire);
  effect(() => {
    const isEnabled = enabled();
    const isOpen = host.status() === "open";
    const cid = conversationId();
    const wire = host.subscriptionWire();
    const currentSummary = summary();
    const isForeground = lifecycle() === "active" && active();

    if (!isEnabled || cid === "") {
      previousWire = wire;
      if (boundKey !== "" || untracked(snapshot) !== null) {
        boundKey = "";
        resetState();
      } else {
        stopPoll();
      }
      return;
    }

    if (cid !== boundKey) {
      boundKey = cid;
      previousWire = wire;
      resetState();
    } else if (wire !== previousWire) {
      previousWire = wire;
      generation += 1;
      stopPoll();
      etag = "";
      lastSummaryMark = "";
      empty = false;
      pendingRefresh = false;
      inFlight = false;
      queued = false;
      queuedForce = false;
    }

    if (!isOpen || wire === undefined || !isForeground) {
      stopPoll();
      return;
    }

    const mark = currentSummary
      ? `${currentSummary.id}:${String(currentSummary.updatedAt)}:${String(currentSummary.asks.length)}:${String(currentSummary.stalls)}:${String(currentSummary.done?.seq ?? 0)}:${String(currentSummary.counts.working)}:${String(currentSummary.counts.done)}`
      : "";
    if (pendingRefresh) {
      pendingRefresh = false;
      empty = false;
      lastSummaryMark = mark;
      void runFetch(false);
      return;
    }
    if (currentSummary !== undefined) {
      if (mark !== lastSummaryMark) {
        empty = false;
        lastSummaryMark = mark;
        void runFetch(false);
      } else if (!empty && pollTimer === undefined && !inFlight) {
        armPollIfNeeded();
      }
      return;
    }
    lastSummaryMark = "";
    empty = false;
    if (untracked(snapshot) !== null) {
      void runFetch(false);
      return;
    }
    stopPoll();
  });

  // Subscribe to ephemeral `swarm_changed` wire events when capability is present.
  effect(() => {
    if (!enabled()) {
      return;
    }
    const off = host.onEvent("swarms", (event) => {
      if (event.name !== "swarm_changed") {
        return;
      }
      const parsed = parseSwarmChangedEvent(event.data);
      if (parsed === undefined) {
        return;
      }
      const cid = untracked(conversationId);
      const currentSwarmId = untracked(snapshot)?.swarm.id;
      if (
        (currentSwarmId !== undefined && parsed.swarmId === currentSwarmId) ||
        (cid !== "" && parsed.conversationIds.includes(cid))
      ) {
        empty = false;
        if (!isForegroundNow()) {
          pendingRefresh = true;
          return;
        }
        refreshNow(false);
      }
    });
    cleanup(off);
  });

  // Consume one-shot panel jump requests (e.g. NeedsYou Swarm card or OS alert -> Board tab).
  effect(() => {
    const req = swarmPanelFocus();
    const current = snapshot();
    if (req === null || current === null || !enabled() || !active()) {
      return;
    }
    const matchesSwarm =
      req.swarmId !== undefined &&
      req.swarmId !== "" &&
      current.swarm.id === req.swarmId;
    const matchesTask =
      req.taskId !== undefined &&
      req.taskId !== "" &&
      current.swarm.taskId === req.taskId;
    if (!matchesSwarm && !matchesTask) {
      return;
    }
    untracked(() => {
      swarmPanelFocus.set(null);
      openPanel(req.tab);
    });
  });

  cleanup(() => {
    generation += 1;
    stopPoll();
  });

  const canPost = (): boolean => host.can("swarms.post");
  const canKill = (): boolean => host.can("swarms.kill");
  const canEnd = (): boolean => host.can("swarms.end");

  function openPanel(initialTab?: SwarmPanelTab): void {
    const current = untracked(snapshot);
    if (!untracked(enabled) || current === null) {
      return;
    }
    if (initialTab !== undefined) {
      tab.set(initialTab);
      tabChosen = true;
    } else if (!tabChosen) {
      tab.set(current.swarm.asks.length > 0 ? "board" : "overview");
      tabChosen = true;
    }
    panelOpen.set(true);
    refreshNow(false);
  }

  function closePanel(): void {
    panelOpen.set(false);
  }

  function setTab(next: SwarmPanelTab): void {
    tab.set(next);
    tabChosen = true;
  }

  function requireSwarmId(
    allowed: () => boolean,
    errorMessage: string,
  ): string {
    const current = untracked(snapshot);
    if (!untracked(allowed) || current === null) {
      throw new Error(errorMessage);
    }
    return current.swarm.id;
  }

  async function post(
    text: string,
    channel?: string,
  ): Promise<SwarmResults["post"]> {
    const swarmId = requireSwarmId(canPost, uiText("swarmPostFailed"));
    const result = await host.call("swarms", "post", {
      swarmId,
      text,
      ...(channel !== undefined && channel !== "" && channel !== "main"
        ? { channel }
        : {}),
    });
    refreshNow(true);
    return result;
  }

  async function kill(name: string): Promise<SwarmResults["kill"]> {
    const swarmId = requireSwarmId(
      canKill,
      uiText("swarmKillMember", { name }),
    );
    const result = await host.call("swarms", "kill", {
      swarmId,
      name,
    });
    refreshNow(true);
    return result;
  }

  async function end(summaryText?: string): Promise<SwarmResults["end"]> {
    const swarmId = requireSwarmId(canEnd, uiText("swarmEnd"));
    const result = await host.call("swarms", "end", {
      swarmId,
      ...(summaryText !== undefined && summaryText !== ""
        ? { summary: summaryText }
        : {}),
    });
    refreshNow(true);
    return result;
  }

  return {
    enabled,
    summary,
    snapshot,
    arrivedSeqs,
    panelOpen,
    tab,
    setTab,
    openPanel,
    closePanel,
    refreshNow,
    canPost,
    canKill,
    canEnd,
    post,
    kill,
    end,
  };
}
