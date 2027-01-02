import type {
  WorkspaceChangeView,
  WorkspaceDiffView,
  WorkspaceStatusView,
} from "@yuki/client-contracts";
import {
  cleanup,
  computed,
  effect,
  lifecycle,
  signal,
  untracked,
  type Signal,
} from "nsh";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { hostIdentity } from "../../services/host-storage-key";
import type {
  CenterChangesTab,
  CenterTabsController,
  WorkspaceChangesTab,
} from "./center-tabs-state";
import { fileKeyOf } from "./workspace-change-rows";
import { codeOf } from "./workspace-policy";
import {
  startChangesReview,
  type ChangesReview,
} from "./workspace-review-guide";
import {
  getCachedWorkspaceDiff,
  getWorkspaceStatusSnapshot,
  rememberWorkspaceDiff,
  sameDiff,
  setWorkspaceStatusSnapshot,
  workspaceActivitySignature,
  workspaceMutationSignal,
  workspaceTargetKey,
} from "./workspace-state";

const MAX_CONCURRENT_DIFFS = 4;
const DIFF_BATCH_SIZE = 16;

function sameChangeItem(
  a: WorkspaceChangeView,
  b: WorkspaceChangeView,
): boolean {
  return (
    a.path === b.path &&
    a.from === b.from &&
    a.change === b.change &&
    a.staged === b.staged &&
    a.unstaged === b.unstaged &&
    a.plus === b.plus &&
    a.minus === b.minus
  );
}

function sameChangeList(
  a: readonly WorkspaceChangeView[],
  b: readonly WorkspaceChangeView[],
): boolean {
  return (
    a.length === b.length &&
    a.every((item, index) => {
      const other = b.at(index);
      return other !== undefined && sameChangeItem(item, other);
    })
  );
}

function isBatchTerminalWorkspaceError(error: unknown): boolean {
  const code = codeOf(error);
  return (
    code === "stale_comparison" ||
    code === "no_workspace" ||
    code === "not_a_repository"
  );
}

/** The complete comparison, before the local category and path filters. */
export interface ChangeList {
  status?: WorkspaceStatusView;
  items: WorkspaceChangeView[];
  truncated: boolean;
  snapshot?: string;
  baseline?: string | undefined;
}

function changeList(
  status: WorkspaceStatusView,
  tab: WorkspaceChangesTab,
): ChangeList {
  if (tab.committed === undefined || tab.committed === "") {
    return { status, items: status.changes, truncated: status.truncated };
  }
  const { comparison } = status;
  const committed = comparison?.committed;
  return {
    status,
    items: committed?.changes ?? [],
    truncated: Boolean(committed?.truncated),
    snapshot: committed?.snapshot ?? tab.committed,
    baseline: comparison?.target ?? tab.baseline,
  };
}

export interface ChangeTabProps<T extends CenterChangesTab = CenterChangesTab> {
  tab: T;
  controller: CenterTabsController;
  active: () => boolean;
}

interface WorkspaceChangeLoader {
  snapshot(): string | undefined;
  resolvedRoot(): string | undefined;
  statusFailure(): unknown;
  readingStatus(): boolean;
  diffErrors(): ReadonlyMap<string, unknown>;
  stopped(): boolean;
  loadAll(refresh?: boolean): Promise<void>;
  loadVisibleDiffs(): void;
  loadFile(item: WorkspaceChangeView): void;
}

/** Only a checkout needs a diff queue, status cache and workspace subscriptions. */
export function watchWorkspaceChanges(
  props: ChangeTabProps<WorkspaceChangesTab>,
  view: {
    listing: Signal<ChangeList | undefined>;
    diffs: Signal<Map<string, WorkspaceDiffView>>;
    items: () => WorkspaceChangeView[];
    collapsed: () => ReadonlySet<string>;
    expandedFolds: Signal<Set<string>>;
    review: () => Signal<ChangesReview> | undefined;
    resetFilter: () => void;
  },
): WorkspaceChangeLoader {
  const { listing, diffs, items, collapsed, expandedFolds, review } = view;
  const host = useHost();
  const address = hostIdentity(host.address());
  const visible = computed(() => new Set(items()));
  const statusFailure = signal<unknown>();
  const readingStatus = signal(false);
  const diffErrors = signal<Map<string, unknown>>(new Map());
  const snapshot = (): string | undefined =>
    listing()?.snapshot ?? props.tab.committed;
  const resolvedRoot = (): string | undefined =>
    listing()?.status?.path ?? props.tab.rootPath;
  let alive = true;
  let generation = 0;
  const current = (gen: number): boolean => alive && gen === generation;
  let activeWorkers = 0;
  const inFlight = new Set<string>();
  const pendingQueue: WorkspaceChangeView[] = [];

  cleanup(() => {
    alive = false;
    ++generation;
    inFlight.clear();
    pendingQueue.length = 0;
  });

  const isCommitted = (): boolean => Boolean(props.tab.committed);

  // A running request can fill the cache. Check the next file again before sending it.
  function wantsDiff(item: WorkspaceChangeView): boolean {
    return (
      visible().has(item) &&
      !collapsed().has(fileKeyOf(item)) &&
      !isBatchTerminalWorkspaceError(statusFailure())
    );
  }

  function needsDiff(item: WorkspaceChangeView): boolean {
    const key = fileKeyOf(item);
    return (
      wantsDiff(item) &&
      !inFlight.has(key) &&
      !diffs().has(key) &&
      !diffErrors().has(key)
    );
  }

  /** Changing category reuses this snapshot and loads only newly visible files. */
  function loadVisibleDiffs(): void {
    const missing = items().filter((item) => needsDiff(item));
    if (
      host.can("taskWorkspace.diffBatch") &&
      (missing.length > 1 || !host.can("taskWorkspace.diff"))
    ) {
      void loadItemsBatch(missing, generation, snapshot());
    } else {
      for (const item of missing) {
        enqueueDiff(item);
      }
    }
  }

  function rememberDiff(
    item: WorkspaceChangeView,
    diff: WorkspaceDiffView,
    committed: string | undefined,
  ): void {
    rememberWorkspaceDiff(
      host,
      address,
      props.tab.target,
      resolvedRoot(),
      item.path,
      committed ?? null,
      item.from,
      diff,
    );
    // The same line counts can describe a completely different edit.
    const state = review()?.();
    if (!state || !("source" in state) || !state.source) {
      return;
    }
    const { diffs: previous } = state.source;
    const key = fileKeyOf(item);
    const known = previous.get(key);
    if (known && !sameDiff(known, diff)) {
      review()?.set({ phase: "stale" });
    } else {
      previous.set(key, diff);
    }
  }

  async function drain(
    gen: number,
    committedSnapshot: string | undefined,
  ): Promise<void> {
    activeWorkers++;
    try {
      while (current(gen)) {
        const item = pendingQueue.shift();
        if (!item) {
          break;
        }
        const key = fileKeyOf(item);
        if (!wantsDiff(item)) {
          inFlight.delete(key);
          continue;
        }
        try {
          const diff = await host.call("taskWorkspace", "diff", {
            ...props.tab.target,
            path: item.path,
            ...(committedSnapshot !== undefined && committedSnapshot !== ""
              ? { committed: committedSnapshot }
              : {}),
            ...(item.from !== null && item.from !== ""
              ? { from: item.from }
              : {}),
          });
          if (!current(gen)) {
            return;
          }
          rememberDiff(item, diff, committedSnapshot);
          diffs.update((map) => new Map(map).set(key, diff));
        } catch (error) {
          if (!current(gen)) {
            return;
          }
          diffErrors.update((map) => new Map(map).set(key, error));
        }
        inFlight.delete(key);
      }
    } finally {
      if (current(gen)) {
        activeWorkers--;
      }
    }
  }

  function enqueueDiff(item: WorkspaceChangeView): void {
    if (!alive || !wantsDiff(item) || !host.can("taskWorkspace.diff")) {
      return;
    }
    const key = fileKeyOf(item);
    if (diffs().has(key) || inFlight.has(key)) {
      return;
    }
    inFlight.add(key);
    diffErrors.update((map) => {
      if (!map.has(key)) {
        return map;
      }
      const next = new Map(map);
      next.delete(key);
      return next;
    });
    pendingQueue.push(item);
    if (activeWorkers < MAX_CONCURRENT_DIFFS) {
      void drain(generation, snapshot());
    }
  }

  async function loadItemsBatch(
    list: readonly WorkspaceChangeView[],
    gen: number,
    committedSnapshot: string | undefined,
  ): Promise<void> {
    for (let at = 0; at < list.length; at += DIFF_BATCH_SIZE) {
      if (!current(gen)) {
        return;
      }
      // Another filter may already have requested a later chunk while this batch waited.
      const chunk = list
        .slice(at, at + DIFF_BATCH_SIZE)
        .filter((item) => needsDiff(item));
      if (chunk.length === 0) {
        continue;
      }
      const keys = chunk.map((item) => fileKeyOf(item));
      for (const key of keys) {
        inFlight.add(key);
      }
      try {
        const reply = await host.call("taskWorkspace", "diffBatch", {
          ...props.tab.target,
          items: chunk.map((item) => ({
            path: item.path,
            ...(item.from !== null && item.from !== ""
              ? { from: item.from }
              : {}),
          })),
          ...(committedSnapshot !== undefined && committedSnapshot !== ""
            ? { committed: committedSnapshot }
            : {}),
        });
        if (!current(gen)) {
          return;
        }
        const returned: Partial<typeof reply.results> = reply.results;
        const nextDiffs = new Map(diffs());
        const nextErrors = new Map(diffErrors());
        const omitted: WorkspaceChangeView[] = [];
        for (const item of chunk) {
          const key = fileKeyOf(item);
          const entry = returned[key];
          if (!entry) {
            omitted.push(item);
            continue;
          }
          if (entry.ok) {
            rememberDiff(item, entry.diff, committedSnapshot);
            nextDiffs.set(key, entry.diff);
            nextErrors.delete(key);
          } else {
            nextErrors.set(
              key,
              Object.assign(new Error(entry.message), {
                problem: { code: entry.code },
              }),
            );
          }
        }
        diffs.set(nextDiffs);
        diffErrors.set(nextErrors);
        for (const key of keys) {
          inFlight.delete(key);
        }
        for (const item of omitted) {
          enqueueDiff(item);
        }
      } catch (error) {
        if (!current(gen)) {
          return;
        }
        for (const key of keys) {
          inFlight.delete(key);
        }
        if (isBatchTerminalWorkspaceError(error)) {
          statusFailure.set(error);
          return;
        }
        for (const item of chunk) {
          enqueueDiff(item);
        }
      }
    }
  }

  function resetRequests(): number {
    inFlight.clear();
    pendingQueue.length = 0;
    activeWorkers = 0;
    statusFailure.set(undefined);
    return ++generation;
  }

  function cachedDiff(
    list: ChangeList,
    item: WorkspaceChangeView,
  ): WorkspaceDiffView | undefined {
    return getCachedWorkspaceDiff(
      host,
      address,
      props.tab.target,
      list.status?.path,
      item.path,
      list.snapshot ?? null,
      item.from,
    );
  }

  function markReviewStaleIfChanged(
    answer: WorkspaceStatusView,
    next: ChangeList,
  ): void {
    const session = review();
    if (session === undefined) {
      return;
    }
    const state = session();
    if (state.phase === "pending" && next.items.length === 0) {
      // Do not carry this command over to a future, unrelated change.
      session.set({ phase: "stale" });
    } else if ("source" in state && state.source !== undefined) {
      const prior = changeList(state.source.status, props.tab);
      if (
        state.source.status.path !== answer.path ||
        prior.snapshot !== next.snapshot ||
        state.source.status.headSha !== answer.headSha ||
        state.source.status.branch !== answer.branch ||
        prior.truncated !== next.truncated ||
        !sameChangeList(prior.items, next.items)
      ) {
        session.set({ phase: "stale" });
      }
    }
  }

  async function revalidateStatus(
    gen: number,
    previous: ChangeList,
  ): Promise<void> {
    try {
      const fresh = await host.call(
        "taskWorkspace",
        "status",
        props.tab.target,
      );
      if (!current(gen) || !Array.isArray(fresh.changes)) {
        return;
      }
      setWorkspaceStatusSnapshot(host, address, props.tab.target, fresh);
      if (fresh.path) {
        props.controller.rememberRootPath(props.tab.target, fresh.path);
      }
      const next = changeList(fresh, props.tab);
      markReviewStaleIfChanged(fresh, next);
      const prevStatus = previous.status;
      const sameContext =
        prevStatus !== undefined &&
        fresh.path === prevStatus.path &&
        next.snapshot === previous.snapshot &&
        fresh.headSha === prevStatus.headSha &&
        fresh.branch === prevStatus.branch;
      if (
        sameContext &&
        next.truncated === previous.truncated &&
        next.baseline === previous.baseline &&
        sameChangeList(previous.items, next.items)
      ) {
        return;
      }

      resetRequests();
      const retained = new Map<string, WorkspaceDiffView>();
      if (sameContext) {
        const oldItems = new Map(
          previous.items.map((item) => [fileKeyOf(item), item]),
        );
        for (const item of next.items) {
          const key = fileKeyOf(item);
          const old = oldItems.get(key);
          if (!old || collapsed().has(key) || !sameChangeItem(old, item)) {
            continue;
          }
          const known = diffs().get(key) ?? cachedDiff(next, item);
          if (known) {
            retained.set(key, known);
          }
        }
      } else {
        expandedFolds.set(new Set());
      }
      listing.set(next);
      diffs.set(retained);
      diffErrors.set(new Map());
      loadVisibleDiffs();
    } catch {
      // Silent background revalidation: keep cached view intact on transient failure.
    }
  }

  async function loadAll(forceRefresh = false): Promise<void> {
    const gen = resetRequests();
    const cached = forceRefresh
      ? undefined
      : getWorkspaceStatusSnapshot(host, address, props.tab.target);
    const canUseCached =
      cached !== undefined &&
      (!isCommitted() ||
        cached.comparison?.committed?.snapshot === props.tab.committed);
    if (!canUseCached) {
      readingStatus.set(true);
    }
    try {
      const answer = canUseCached
        ? cached
        : await host.call("taskWorkspace", "status", props.tab.target);
      if (!current(gen)) {
        return;
      }
      if (!Array.isArray(answer.changes)) {
        throw new TypeError(uiText("workspaceFailed"));
      }
      if (!canUseCached) {
        setWorkspaceStatusSnapshot(host, address, props.tab.target, answer);
      }
      if (answer.path) {
        props.controller.rememberRootPath(props.tab.target, answer.path);
      }
      const next = changeList(answer, props.tab);
      const session = review();
      markReviewStaleIfChanged(answer, next);
      const seededDiffs = new Map<string, WorkspaceDiffView>();
      if (!forceRefresh) {
        for (const item of next.items) {
          const key = fileKeyOf(item);
          if (collapsed().has(key)) {
            continue;
          }
          const known = cachedDiff(next, item);
          if (known) {
            seededDiffs.set(key, known);
          }
        }
      }
      listing.set(next);
      diffs.set(seededDiffs);
      diffErrors.set(new Map());
      expandedFolds.set(new Set());
      loadVisibleDiffs();
      if (session && next.items.length > 0) {
        void startChangesReview(
          host,
          session,
          props.tab.target,
          answer,
          next.snapshot,
          () =>
            props.controller
              .tabs()
              .some((tab) => tab.kind === "changes" && tab.review === session),
        );
      }
      if (canUseCached) {
        void revalidateStatus(gen, next);
      }
    } catch (error) {
      if (!current(gen)) {
        return;
      }
      statusFailure.set(error);
      // A failed refresh leaves the previous snapshot on screen, possibly with a new filter.
      if (listing()) {
        loadVisibleDiffs();
      }
    } finally {
      if (current(gen)) {
        readingStatus.set(false);
      }
    }
  }

  let lastRefreshSeq = 0;
  effect(() => {
    const seq = props.tab.refreshSeq;
    if (seq === lastRefreshSeq) {
      return;
    }
    const isInitial = lastRefreshSeq === 0;
    lastRefreshSeq = seq;
    untracked(() => {
      view.resetFilter();
      void loadAll(!isInitial || Boolean(review()));
    });
  });

  props.controller.hooks.refreshFile.set(props.tab.id, () => {
    void loadAll(true);
  });
  cleanup(() => {
    props.controller.hooks.refreshFile.delete(props.tab.id);
  });

  // Auto-refresh on foreground return, reconnect, workspace mutation, or agent run/tool completion.
  // When an update happens while this tab is in the background, mark it stale and reload on focus.
  let autoTimer: ReturnType<typeof setTimeout> | undefined = undefined;
  let staleWhileInactive = false;
  const cancelAuto = (): void => {
    if (autoTimer !== undefined) {
      clearTimeout(autoTimer);
      autoTimer = undefined;
    }
  };
  cleanup(cancelAuto);
  const scheduleReload = (immediate = false): void => {
    if (!alive || host.status() !== "open") {
      return;
    }
    staleWhileInactive = false;
    cancelAuto();
    const run = (): void => {
      autoTimer = undefined;
      if (!alive || host.status() !== "open") {
        return;
      }
      void loadAll(true);
    };
    if (immediate) {
      run();
    } else {
      autoTimer = setTimeout(run, 200);
    }
  };
  const markOrReload = (immediate = false): void => {
    if (props.active()) {
      scheduleReload(immediate);
    } else {
      staleWhileInactive = true;
    }
  };

  effect(() => {
    if (props.active() && staleWhileInactive) {
      untracked(() => {
        scheduleReload(true);
      });
    }
  });

  let wasActive = untracked(lifecycle) === "active";
  effect(() => {
    const now = lifecycle() === "active";
    if (now && !wasActive) {
      untracked(() => {
        markOrReload();
      });
    }
    wasActive = now;
  });

  let wasOpen = untracked(() => host.status() === "open");
  effect(() => {
    const nowOpen = host.status() === "open";
    if (nowOpen && !wasOpen) {
      untracked(() => {
        markOrReload();
      });
    }
    wasOpen = nowOpen;
  });

  const targetKey = workspaceTargetKey(props.tab.target);
  const mutationSig = workspaceMutationSignal(host);
  let lastMutationSeq = untracked(mutationSig).seq;
  effect(() => {
    const event = mutationSig();
    if (event.seq === lastMutationSeq) {
      return;
    }
    lastMutationSeq = event.seq;
    if (event.targetKey !== targetKey) {
      return;
    }
    untracked(() => {
      scheduleReload(true);
    });
  });

  let lastActivity: string | undefined = undefined;
  effect(() => {
    const sig = workspaceActivitySignature(host, props.tab.target);
    if (lastActivity === undefined) {
      lastActivity = sig;
      return;
    }
    if (sig === lastActivity) {
      return;
    }
    lastActivity = sig;
    untracked(() => {
      markOrReload();
    });
  });

  return {
    snapshot,
    resolvedRoot,
    statusFailure,
    readingStatus,
    diffErrors,
    stopped: () => isBatchTerminalWorkspaceError(statusFailure()),
    loadAll,
    loadVisibleDiffs,
    loadFile: enqueueDiff,
  };
}
