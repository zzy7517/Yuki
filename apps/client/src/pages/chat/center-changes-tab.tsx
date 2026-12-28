/**
 * Multi-file waterfall Git diff review opened in a central tab when clicking "View all" on an
 * Uncommitted or Committed changes group. Loads file diffs with bounded concurrency and flattens
 * all file cards and diff lines into one virtualized list so large change sets stay responsive.
 */
import {
  ActionItem,
  ActionMenu,
  Button,
  colors,
  focusRing,
  grow,
  Icon,
  Label,
  row,
  Selectable,
  border,
  control,
  icon,
  radius,
  space,
  weight,
  Chip,
  Segmented,
  hint,
} from "../../ui";
import type {
  WorkspaceChangeView,
  WorkspaceDiffView,
  WorkspaceStatusView,
} from "@yuki/client-contracts";

import {
  CODE_REVIEW_ACTION_ID,
  PluginActionSlot,
  cachedReviewReport,
  directoryIdOfTarget,
  isCodeReviewEnabled,
  isReviewFindingSelected,
  resolveReviewTaskAccess,
  sendFinishingTouch,
  taskIdOfTarget,
} from "../../plugins";
import {
  cleanup,
  computed,
  effect,
  lifecycle,
  List,
  type ListRef,
  Scroll,
  signal,
  untracked,
  View,
  type JSX,
} from "nsh";

import { EmptyState } from "../../components/empty-state";
import { hostIdentity } from "../../services/host-storage-key";
import { onWindows, wheelScroll } from "../../ui/scroll-follow";

import { uiText } from "../../i18n";
import { useHost } from "../../services/host";

import {
  changesTabLabel,
  type CenterChangesTab,
  type CenterTabsController,
} from "./center-tabs-state";
import {
  categoryOptions,
  ChangeCategories,
  NoMatchingChanges,
} from "./workspace-change-categories";
import { DiffLine } from "./workspace-diff";
import { reviewContext } from "./workspace-review-context";
import {
  canReviewPullRequests,
  pullReviewFiles,
  startPullReview,
} from "./workspace-pr-review";
import { PullReviewSources } from "./workspace-pr-sources";
import {
  orderedReviewChanges,
  ReviewGuide,
  ReviewGuideRow,
  startChangesReview,
} from "./workspace-review-guide";
import {
  changeRows,
  fileKeyOf,
  reviewRow,
  type WaterfallRow,
} from "./workspace-change-rows";
import { diffDrawingOf, splitAt, type DiffPair } from "./workspace-diff-model";
import { FailureLine, failedWords, readingWords } from "./workspace-failure";
import { codeOf, openedFailure } from "./workspace-policy";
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
import {
  allChanges,
  baseName,
  type ChangeFilter,
  changeLetter,
  changeTone,
  changeStageKey,
  countsOf,
  groupChanges,
  isFilteringChanges,
} from "./workspace-tree";

const MAX_CONCURRENT_DIFFS = 4;
const DIFF_BATCH_SIZE = 16;
const estimated = space[20];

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
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    const left = a.at(i);
    const right = b.at(i);
    if (!left || !right || !sameChangeItem(left, right)) {
      return false;
    }
  }
  return true;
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
type ChangeList = {
  status?: WorkspaceStatusView;
  path: WorkspaceStatusView["path"];
  items: WorkspaceChangeView[];
  truncated: boolean;
  snapshot?: string;
  baseline?: string | undefined;
};

function changeList(
  status: WorkspaceStatusView,
  tab: CenterChangesTab,
): ChangeList {
  const { path, comparison } = status;
  if (tab.committed === undefined || tab.committed === "") {
    return { status, path, items: status.changes, truncated: status.truncated };
  }
  const committed = comparison?.committed;
  return {
    status,
    path,
    items: committed?.changes ?? [],
    truncated: Boolean(committed?.truncated),
    snapshot: committed?.snapshot ?? tab.committed,
    baseline: comparison?.target ?? tab.baseline,
  };
}

export function CenterChangesTabView(props: {
  tab: CenterChangesTab;
  controller: CenterTabsController;
  active: () => boolean;
}): JSX.Element {
  const host = useHost();
  const address = hostIdentity(host.address());
  const linked = props.tab.pullRequests;
  const c = colors();
  const listing = signal<ChangeList | undefined>();
  const statusFailure = signal<unknown>();
  const readingStatus = signal(false);
  const allItems = (): WorkspaceChangeView[] => listing()?.items ?? [];
  const filter = signal(allChanges);
  const query = computed(() => filter().query);
  const groups = computed(() =>
    groupChanges(allItems(), query(), props.tab.repoLabel),
  );
  const review = computed(() =>
    (linked ? canReviewPullRequests(host) : isCodeReviewEnabled(host))
      ? props.tab.review
      : undefined,
  );
  const ready = computed(() => {
    const state = review()?.();
    return state?.phase === "ready" ? state : undefined;
  });
  const guide = computed(() => {
    const state = ready();
    return state?.guided === true
      ? new Map(state.report.guide?.map((step) => [step.filePath, step.note]))
      : undefined;
  });
  const items = computed(() => {
    const files = groups()[filter().category];
    const order = guide();
    return order ? orderedReviewChanges(files, order) : files;
  });
  const visible = computed(() => new Set(items()));
  const truncated = (): boolean => Boolean(listing()?.truncated);
  const options = computed(() =>
    categoryOptions([groups()], filter().category, truncated()),
  );
  const snapshot = (): string | undefined =>
    listing()?.snapshot ?? props.tab.committed;
  const baseline = (): string | undefined =>
    listing()?.baseline ?? props.tab.baseline;
  const diffs = signal<Map<string, WorkspaceDiffView>>(new Map());
  const diffErrors = signal<Map<string, unknown>>(new Map());
  const collapsed = signal<Set<string>>(new Set());
  const folded = signal(false);
  const expandedFolds = signal<Set<string>>(new Set());
  const width = signal(0);
  const preferSplit = signal(true);
  const activeFileKey = signal<string | undefined>();

  const taskId = (): string | undefined => taskIdOfTarget(props.tab.target);
  const directoryId = (): string | undefined =>
    directoryIdOfTarget(props.tab.target);
  const currentReport = computed(() => {
    const id = taskId();
    const initial = ready()?.report;
    if (linked) {
      return initial;
    }
    const cached =
      id !== undefined && id !== "" && isCodeReviewEnabled(host)
        ? cachedReviewReport(
            host,
            id,
            initial?.directoryId ?? directoryId(),
            snapshot() ?? null,
          )
        : undefined;
    return review() && cached?.id !== initial?.id ? initial : cached;
  });
  const selectedReviewCount = computed(() => {
    const report = currentReport();
    if (!report) {
      return 0;
    }
    return report.findings.filter(
      (f) => f.status === "open" && isReviewFindingSelected(host, f.id),
    ).length;
  });
  const canFinish = (): boolean => {
    const id = taskId();
    return (
      !linked &&
      id !== undefined &&
      host.can("conversations.send") &&
      resolveReviewTaskAccess(host, id).writable
    );
  };
  const canSendReview = (): boolean =>
    canFinish() &&
    host.can("taskWorkspace.diff") &&
    host.can("codeReview.setFindingStatus");

  let listNode: ListRef | undefined;
  const glide = wheelScroll((offset, animated) =>
    listNode?.scrollToOffset({ offset, animated }),
  );

  let alive = true;
  const isAlive = (): boolean => alive;
  let generation = 0;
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
  const otherScope = computed(() => {
    const status = listing()?.status;
    if (!status) {
      return null;
    }
    const committed = isCommitted() ? undefined : status.comparison?.committed;
    const count = isCommitted()
      ? status.changes.length
      : committed?.changes.length;
    if (count === undefined || count === 0) {
      return null;
    }
    return {
      label: uiText(
        committed ? "workspaceReviewCommitted" : "workspaceReviewWorking",
        { count },
      ),
      open: (): void => {
        props.controller.openChanges({
          target: props.tab.target,
          rootPath: status.path,
          repoLabel: props.tab.repoLabel,
          guided: true,
          committed: committed?.snapshot,
          baseline: committed
            ? (status.comparison?.target ?? undefined)
            : undefined,
        });
      },
    };
  });
  const wide = (): boolean => width() >= splitAt;
  const split = (): boolean => wide() && preferSplit();
  const resolvedRoot = (): string | undefined =>
    listing()?.path ?? props.tab.rootPath;

  function selectFilter(next: ChangeFilter, reloading = false): void {
    if (next.category === filter().category && next.query === filter().query) {
      return;
    }
    filter.set(next);
    activeFileKey.set(undefined);
    listNode?.scrollToOffset({ offset: 0, animated: false });
    if (!reloading && !readingStatus()) {
      loadVisibleDiffs();
    }
  }

  // A running request can fill the cache. Check the next file again before sending it.
  function wantsDiff(item: WorkspaceChangeView): boolean {
    return (
      !linked &&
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
    const missing = items().filter(needsDiff);
    if (
      host.can("taskWorkspace.diffBatch") &&
      (missing.length > 1 || !host.can("taskWorkspace.diff"))
    ) {
      void loadItemsBatch(missing, generation, snapshot(), resolvedRoot());
    } else {
      for (const item of missing) {
        enqueueDiff(item, generation, snapshot());
      }
    }
  }

  // The same line counts can describe a completely different edit.
  function checkReviewDiff(key: string, diff: WorkspaceDiffView): void {
    const state = review()?.();
    if (!state || !("source" in state) || !state.source) {
      return;
    }
    const { diffs: previous } = state.source;
    const known = previous.get(key);
    if (known && !sameDiff(known, diff)) {
      review()?.set({ phase: "stale" });
    } else {
      previous.set(key, diff);
    }
  }

  function pump(gen: number, committedSnapshot: string | undefined): void {
    while (
      activeWorkers < MAX_CONCURRENT_DIFFS &&
      pendingQueue.length > 0 &&
      gen === generation &&
      alive
    ) {
      const item = pendingQueue.shift()!;
      const key = fileKeyOf(item);
      if (!wantsDiff(item)) {
        inFlight.delete(key);
        continue;
      }
      activeWorkers++;
      void host
        .call("taskWorkspace", "diff", {
          ...props.tab.target,
          path: item.path,
          ...(committedSnapshot !== undefined && committedSnapshot !== ""
            ? { committed: committedSnapshot }
            : {}),
          ...(item.from !== null && item.from !== ""
            ? { from: item.from }
            : {}),
        })
        .then((view) => {
          if (gen !== generation || !alive) {
            return;
          }
          rememberWorkspaceDiff(
            host,
            address,
            props.tab.target,
            resolvedRoot(),
            item.path,
            committedSnapshot ?? null,
            item.from,
            view,
          );
          checkReviewDiff(key, view);
          diffs.update((map) => new Map(map).set(key, view));
          diffErrors.update((map) => {
            if (!map.has(key)) {
              return map;
            }
            const next = new Map(map);
            next.delete(key);
            return next;
          });
        })
        .catch((error) => {
          if (gen !== generation || !alive) {
            return;
          }
          diffErrors.update((map) => new Map(map).set(key, error));
        })
        .finally(() => {
          if (gen !== generation) {
            return;
          }
          inFlight.delete(key);
          activeWorkers--;
          pump(gen, committedSnapshot);
        });
    }
  }

  function enqueueDiff(
    item: WorkspaceChangeView,
    gen: number,
    committedSnapshot: string | undefined,
  ): void {
    if (
      gen !== generation ||
      !alive ||
      !wantsDiff(item) ||
      !host.can("taskWorkspace.diff")
    ) {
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
    pump(gen, committedSnapshot);
  }

  async function loadItemsBatch(
    list: readonly WorkspaceChangeView[],
    gen: number,
    committedSnapshot: string | undefined,
    rootDir: string | undefined,
  ): Promise<void> {
    if (list.length === 0 || gen !== generation || !alive) {
      return;
    }
    for (let at = 0; at < list.length; at += DIFF_BATCH_SIZE) {
      if (gen !== generation || !isAlive()) {
        return;
      }
      // Another filter may already have requested a later chunk while this batch waited.
      const chunk = list.slice(at, at + DIFF_BATCH_SIZE).filter(needsDiff);
      if (chunk.length === 0) {
        continue;
      }
      const keys = chunk.map(fileKeyOf);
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
        if (gen !== generation || !isAlive()) {
          return;
        }
        const returned = reply.results ?? {};
        const nextDiffs = new Map(diffs());
        const nextErrors = new Map(diffErrors());
        const omitted: WorkspaceChangeView[] = [];
        for (let i = 0; i < chunk.length; i++) {
          const item = chunk[i]!;
          const key = keys[i]!;
          const entry = returned[key];
          if (!entry) {
            omitted.push(item);
            continue;
          }
          if (entry.ok) {
            checkReviewDiff(key, entry.diff);
            nextDiffs.set(key, entry.diff);
            nextErrors.delete(key);
            rememberWorkspaceDiff(
              host,
              address,
              props.tab.target,
              rootDir,
              item.path,
              committedSnapshot ?? null,
              item.from,
              entry.diff,
            );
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
          enqueueDiff(item, gen, committedSnapshot);
        }
      } catch (error) {
        if (gen !== generation || !isAlive()) {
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
          enqueueDiff(item, gen, committedSnapshot);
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
      list.path,
      item.path,
      list.snapshot ?? null,
      item.from,
    );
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
      if (gen !== generation || !alive || !Array.isArray(fresh.changes)) {
        return;
      }
      setWorkspaceStatusSnapshot(host, address, props.tab.target, fresh);
      if (fresh.path) {
        props.controller.rememberRootPath(props.tab.target, fresh.path);
      }
      const next = changeList(fresh, props.tab);
      const sameContext =
        next.path === previous.path && next.snapshot === previous.snapshot;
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
    if (linked) {
      return;
    }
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
      if (gen !== generation || !alive) {
        return;
      }
      if (!Array.isArray(answer.changes)) {
        throw new Error(uiText("workspaceFailed"));
      }
      if (!canUseCached) {
        setWorkspaceStatusSnapshot(host, address, props.tab.target, answer);
      }
      if (answer.path) {
        props.controller.rememberRootPath(props.tab.target, answer.path);
      }
      const next = changeList(answer, props.tab);
      const session = review();
      const state = session?.();
      if (state?.phase === "pending" && next.items.length === 0) {
        // Do not carry this command over to a future, unrelated change.
        session?.set({ phase: "stale" });
      } else if (state && "source" in state && state.source) {
        const prior = changeList(state.source.status, props.tab);
        if (
          prior.path !== next.path ||
          prior.snapshot !== next.snapshot ||
          prior.status?.headSha !== answer.headSha ||
          prior.status?.branch !== answer.branch ||
          prior.truncated !== next.truncated ||
          !sameChangeList(prior.items, next.items)
        ) {
          session?.set({ phase: "stale" });
        }
      }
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
      if (gen !== generation || !alive) {
        return;
      }
      statusFailure.set(error);
      // A failed refresh leaves the previous snapshot on screen, possibly with a new filter.
      if (listing()) {
        loadVisibleDiffs();
      }
    } finally {
      if (gen === generation && alive) {
        readingStatus.set(false);
      }
    }
  }

  function refreshPullRequests(): void {
    const session = review();
    if (linked && session) {
      void startPullReview(host, props.tab.target, linked, session, () =>
        props.controller
          .tabs()
          .some((tab) => tab.kind === "changes" && tab.review === session),
      );
    }
  }

  if (linked) {
    // Workspace refreshes are unrelated to a provider snapshot. Only explicit actions renew it.
    let version = untracked(linked.snapshot)?.id;
    effect(() => {
      const source = linked.snapshot();
      if (source?.id !== version) {
        activeFileKey.set(undefined);
        expandedFolds.set(new Set());
        collapsed.set(new Set());
        version = source?.id;
      }
      if (source) {
        const {
          items: files,
          diffs: patches,
          truncated: partial,
        } = pullReviewFiles(source);
        diffs.set(patches);
        listing.set({ path: "", items: files, truncated: partial });
      } else {
        listing.set(undefined);
        diffs.set(new Map());
      }
    });
    untracked(() => {
      if (review()?.().phase === "pending") {
        refreshPullRequests();
      }
    });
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
      selectFilter(props.tab.filter ?? allChanges, true);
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
  let autoTimer: ReturnType<typeof setTimeout> | undefined;
  let staleWhileInactive = false;
  const cancelAuto = (): void => {
    if (autoTimer !== undefined) {
      clearTimeout(autoTimer);
      autoTimer = undefined;
    }
  };
  cleanup(cancelAuto);
  const scheduleReload = (immediate = false): void => {
    if (linked || !alive || host.state().status !== "open") {
      return;
    }
    staleWhileInactive = false;
    cancelAuto();
    const run = (): void => {
      autoTimer = undefined;
      if (!alive || host.state().status !== "open") {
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

  let wasOpen = untracked(() => host.state().status === "open");
  effect(() => {
    const nowOpen = host.state().status === "open";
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

  let lastActivity: string | undefined;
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

  const totals = computed(() => {
    let plus = 0;
    let minus = 0;
    for (const item of items()) {
      if (item.plus > 0) {
        plus += item.plus;
      }
      if (item.minus > 0) {
        minus += item.minus;
      }
    }
    return { plus, minus };
  });

  const allCollapsed = computed(
    () =>
      items().length > 0 &&
      items().every((item) => collapsed().has(fileKeyOf(item))),
  );

  const hasAnyFolds = computed(() => {
    const isSplit = split();
    for (const item of items()) {
      const view = diffs().get(fileKeyOf(item));
      if (view && diffDrawingOf(view, isSplit).folds.size > 0) {
        return true;
      }
    }
    return false;
  });

  function toggleFile(item: WorkspaceChangeView): void {
    const key = fileKeyOf(item);
    const wasCollapsed = collapsed().has(key);
    collapsed.update((set) => {
      const next = new Set(set);
      if (wasCollapsed) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
    if (wasCollapsed) {
      enqueueDiff(item, generation, snapshot());
    }
  }

  function toggleAllFiles(): void {
    const expand = allCollapsed();
    const next = new Set(collapsed());
    for (const item of items()) {
      if (expand) {
        next.delete(fileKeyOf(item));
      } else {
        next.add(fileKeyOf(item));
      }
    }
    collapsed.set(next);
    if (expand) {
      for (const item of items()) {
        enqueueDiff(item, generation, snapshot());
      }
    }
  }

  function retryFile(item: WorkspaceChangeView): void {
    enqueueDiff(item, generation, snapshot());
  }

  function openInFileTab(item: WorkspaceChangeView, line?: number): void {
    props.controller.openFile({
      target: props.tab.target,
      path: item.path,
      rootPath: resolvedRoot(),
      mode: "file",
      ...(line !== undefined ? { line } : {}),
    });
  }

  function openInDiffTab(item: WorkspaceChangeView): void {
    props.controller.openFile({
      target: props.tab.target,
      path: item.path,
      rootPath: resolvedRoot(),
      mode: "diff",
      from: item.from,
      committed: snapshot(),
    });
  }

  const rows = computed(() =>
    changeRows({
      items: items(),
      guide: guide(),
      findings: ready() ? currentReport()?.findings : undefined,
      collapsed: collapsed(),
      diffs: diffs(),
      errors: diffErrors(),
      stopped: isBatchTerminalWorkspaceError(statusFailure()),
      folded: folded(),
      expandedFolds: expandedFolds(),
      split: split(),
      committed: isCommitted(),
      truncated: truncated(),
    }),
  );

  function jumpToFile(item: WorkspaceChangeView): void {
    const key = fileKeyOf(item);
    activeFileKey.set(key);
    if (collapsed().has(key)) {
      collapsed.update((set) => {
        const next = new Set(set);
        next.delete(key);
        return next;
      });
      enqueueDiff(item, generation, snapshot());
    }
    const index = rows().findIndex(
      (entry) => entry.kind === "file-header" && entry.fileKey === key,
    );
    if (index >= 0) {
      const step = rows().at(index - 1)?.kind === "review-step";
      listNode?.scrollToIndex({
        index: step ? index - 1 : index,
        viewPosition: 0,
        animated: false,
      });
    }
  }

  const headerTitle = (): string => {
    if (linked) {
      return `${changesTabLabel(props.tab, [])} · ${uiText("reviewPrReadOnly")}`;
    }
    const base = uiText(
      isCommitted() ? "workspaceBranchChanges" : "workspaceWorking",
    );
    const comparison = isCommitted() ? baseline() : undefined;
    const parts = [
      ...(props.tab.repoLabel !== undefined && props.tab.repoLabel !== ""
        ? [props.tab.repoLabel]
        : []),
      base,
      ...(comparison !== undefined && comparison !== "" ? [comparison] : []),
    ];
    return parts.join(" · ");
  };

  const navLabel = (item: WorkspaceChangeView): string => {
    const short = baseName(item.path);
    const dup = items().some(
      (other) => other !== item && baseName(other.path) === short,
    );
    return dup ? item.path : short;
  };

  return (
    <View
      testID="center-changes-view"
      onLayout={(event) => {
        width.set(event.bounds.size.width);
      }}
      style={{ ...grow, minHeight: 0, backgroundColor: c().canvas }}
    >
      <View
        testID="center-changes-header"
        style={{
          ...row,
          alignItems: "center",
          flexWrap: "wrap",
          gap: space[8],
          paddingHorizontal: space[12],
          paddingVertical: space[8],
          borderBottomWidth: border.hair,
          borderColor: c().border,
          flexShrink: 0,
        }}
      >
        <Icon name="gitDiff" size={icon.md} tone="muted" />
        <Label
          variant="small"
          weight={weight.strong}
          lines={1}
          style={{ flexShrink: 1, minWidth: 0 }}
        >
          {headerTitle()}
        </Label>
        <If when={listing() !== undefined}>
          <Label variant="caption" mono tone="muted" style={{ flexShrink: 0 }}>
            {String(items().length) +
              (truncated() && !isFilteringChanges(filter()) ? "+" : "")}
          </Label>
          <If when={totals().plus > 0}>
            <Label
              variant="caption"
              mono
              weight={weight.strong}
              tone="green"
              style={{ flexShrink: 0 }}
            >
              {`+${totals().plus}`}
            </Label>
          </If>
          <If when={totals().minus > 0}>
            <Label
              variant="caption"
              mono
              weight={weight.strong}
              tone="red"
              style={{ flexShrink: 0 }}
            >
              {`−${totals().minus}`}
            </Label>
          </If>
        </If>
        <View style={{ flex: 1 }} />
        <If when={linked && review()}>
          <Button
            testID="review-pr-refresh"
            icon="refresh"
            iconOnly
            label={uiText("workspacePrRefresh")}
            tooltip={uiText("workspacePrRefresh")}
            size={control.md}
            tone="ghost"
            disabled={
              review()?.().phase === "running" || host.status() !== "open"
            }
            onPress={refreshPullRequests}
          />
        </If>
        <If when={!linked && taskId() !== undefined}>
          <PluginActionSlot
            slot="changes.toolbar"
            excludeActionId={review() ? CODE_REVIEW_ACTION_ID : undefined}
            compact
            tone="plain"
            context={() => reviewContext(taskId(), directoryId(), snapshot())}
            handleAction={(action) => {
              if (action.id !== CODE_REVIEW_ACTION_ID) {
                return false;
              }
              props.controller.openChanges({
                target: props.tab.target,
                rootPath: resolvedRoot(),
                repoLabel: props.tab.repoLabel,
                committed: snapshot(),
                baseline: baseline(),
                guided: true,
              });
              return true;
            }}
          />
        </If>
        <If when={canFinish()}>
          <ActionMenu
            label={uiText("finishingTouchesMenu")}
            value={uiText("finishingTouchesMenu")}
          >
            <If when={canSendReview() && selectedReviewCount() > 0}>
              <ActionItem
                label={uiText("finishingFixSelected", {
                  count: selectedReviewCount(),
                })}
                onSelect={() => {
                  const id = taskId();
                  if (id !== undefined && id !== "") {
                    void sendFinishingTouch(host, {
                      taskId: id,
                      target: props.tab.target,
                      kind: "fix_selected",
                      report: currentReport(),
                    });
                  }
                }}
              />
            </If>
            <ActionItem
              label={uiText("finishingAddTests")}
              onSelect={() => {
                const id = taskId();
                if (id !== undefined && id !== "") {
                  void sendFinishingTouch(host, {
                    taskId: id,
                    target: props.tab.target,
                    kind: "add_tests",
                  });
                }
              }}
            />
            <ActionItem
              label={uiText("finishingSyncConflicts")}
              onSelect={() => {
                const id = taskId();
                if (id !== undefined && id !== "") {
                  void sendFinishingTouch(host, {
                    taskId: id,
                    target: props.tab.target,
                    kind: "sync_conflicts",
                  });
                }
              }}
            />
            <ActionItem
              label={uiText("finishingSimplify")}
              onSelect={() => {
                const id = taskId();
                if (id !== undefined && id !== "") {
                  void sendFinishingTouch(host, {
                    taskId: id,
                    target: props.tab.target,
                    kind: "simplify",
                  });
                }
              }}
            />
          </ActionMenu>
        </If>
        <If when={items().length > 1}>
          <Button
            label={uiText(
              allCollapsed()
                ? "workspaceExpandAllFiles"
                : "workspaceCollapseAllFiles",
            )}
            tooltip={uiText(
              allCollapsed()
                ? "workspaceExpandAllFiles"
                : "workspaceCollapseAllFiles",
            )}
            icon={allCollapsed() ? "expandAll" : "collapseAll"}
            iconOnly
            tone="ghost"
            size={control.md}
            iconTestID="center-changes-toggle-all"
            onPress={toggleAllFiles}
          />
        </If>
        <If when={hasAnyFolds()}>
          <Button
            label={uiText(
              folded() ? "workspaceShowContext" : "workspaceFoldContext",
            )}
            tooltip={uiText(
              folded() ? "workspaceShowContext" : "workspaceFoldContext",
            )}
            icon={folded() ? "expandAll" : "collapseAll"}
            tone="ghost"
            size={control.sm}
            onPress={() => {
              folded.set(!folded());
            }}
          />
        </If>
        <If when={wide() && items().length > 0}>
          <Segmented
            options={[
              { value: "unified", label: uiText("workspaceUnified") },
              { value: "split", label: uiText("workspaceSplit") },
            ]}
            value={split() ? "split" : "unified"}
            onChange={(value) => {
              preferSplit.set(value === "split");
            }}
            height={control.md}
            labelVariant="caption"
            subtle
            boldActive
          />
        </If>
      </View>

      <If when={linked?.snapshot()}>
        {(source) => <PullReviewSources snapshot={source()} />}
      </If>
      <If when={ready() && linked?.failure()}>
        {(failure) => (
          <FailureLine text={uiText("reviewPrStale", { reason: failure() })} />
        )}
      </If>
      <If when={allItems().length > 0 ? review() : undefined}>
        {(state) => (
          <ReviewGuide
            total={allItems().length}
            review={state()}
            otherScope={otherScope()}
            retry={() => {
              if (linked) {
                refreshPullRequests();
                return;
              }
              review()?.set({ phase: "pending" });
              void loadAll(true);
            }}
          />
        )}
      </If>

      <If
        when={
          allItems().length > 0 &&
          (!guide() || isFilteringChanges(filter())) &&
          (options().length > 0 || query() !== "")
        }
      >
        <View
          style={{
            ...row,
            alignItems: "center",
            flexWrap: "wrap",
            gap: space[4],
            paddingHorizontal: space[8],
            paddingVertical: space[4],
            flexShrink: 0,
          }}
        >
          <If when={options().length > 0}>
            <ChangeCategories
              options={options()}
              value={filter().category}
              onChange={(category) => {
                selectFilter({ ...filter(), category });
              }}
            />
          </If>
          <If when={query()}>
            <Chip
              label={query()}
              icon="search"
              style={{ maxWidth: "100%" }}
              onRemove={() => {
                selectFilter({ ...filter(), query: "" });
              }}
            />
          </If>
        </View>
      </If>

      <If when={items().length > 1}>
        <View
          testID="center-changes-nav"
          style={{
            borderBottomWidth: border.hair,
            borderColor: c().border,
            paddingHorizontal: space[8],
            paddingVertical: space[4],
            flexShrink: 0,
            backgroundColor: c().surface,
          }}
        >
          <Scroll
            horizontal
            scrollbar={false}
            contentStyle={{
              ...row,
              alignItems: "center",
              gap: space[4],
            }}
          >
            <Each of={items()} key={(item) => fileKeyOf(item)}>
              {(item, index) => {
                const key = (): string => fileKeyOf(item());
                const selected = (): boolean =>
                  activeFileKey() === key() ||
                  (guide() !== undefined &&
                    activeFileKey() === undefined &&
                    index() === 0);
                const counts = (): { plus: string; minus: string } =>
                  countsOf(item());
                const mark = (): string => changeLetter(item().change);
                return (
                  <View
                    role="button"
                    testID={`center-changes-jump-${item().path}`}
                    accessibilityLabel={item().path}
                    tooltip={hint(
                      ((item().from ?? "") !== "" ? `${item().from} → ` : "") +
                        item().path,
                      c,
                    )}
                    onPress={() => {
                      jumpToFile(item());
                    }}
                    hoverStyle={{ backgroundColor: c().selectedSoft }}
                    focusVisibleStyle={focusRing(c(), "inset")}
                    style={{
                      ...row,
                      alignItems: "center",
                      gap: space[4],
                      height: control.sm,
                      paddingHorizontal: space[8],
                      borderRadius: radius.sm,
                      backgroundColor: selected()
                        ? c().selected
                        : "transparent",
                      cursor: "pointer",
                      flexShrink: 0,
                    }}
                  >
                    <If
                      when={guide()}
                      else={
                        <Label
                          variant="caption"
                          mono
                          tone={changeTone(item().change)}
                        >
                          {mark()}
                        </Label>
                      }
                    >
                      <If
                        when={ready()?.read.has(item().path)}
                        else={
                          <Label variant="caption" mono tone="muted">
                            {String(index() + 1)}
                          </Label>
                        }
                      >
                        <Icon name="check" size={icon.sm} tone="green" />
                      </If>
                    </If>
                    <Label
                      variant="caption"
                      mono
                      weight={selected() ? weight.strong : weight.regular}
                      lines={1}
                    >
                      {navLabel(item())}
                    </Label>
                    <If when={!guide() && item().plus > 0}>
                      <Label variant="caption" mono tone="green">
                        {`+${counts().plus}`}
                      </Label>
                    </If>
                    <If when={!guide() && item().minus > 0}>
                      <Label variant="caption" mono tone="red">
                        {`−${counts().minus}`}
                      </Label>
                    </If>
                  </View>
                );
              }}
            </Each>
          </Scroll>
        </View>
      </If>

      <If when={listing() !== undefined && statusFailure() !== undefined}>
        <FailureLine
          text={openedFailure(statusFailure())}
          retry={() => void loadAll(true)}
        />
      </If>

      <If when={listing() === undefined}>
        <EmptyState
          size="page"
          status={
            (linked?.failure() ?? statusFailure()) === undefined
              ? "loading"
              : "error"
          }
          loading={linked ? uiText("reviewPrLoading") : readingWords()}
          error={
            linked
              ? {
                  title: linked.failure() ?? uiText("reviewPrFailed"),
                  ...(review() && host.status() === "open"
                    ? { retry: refreshPullRequests }
                    : {}),
                }
              : {
                  title: failedWords(),
                  retry: () => void loadAll(),
                  retrying: readingStatus(),
                  problem: statusFailure(),
                }
          }
          empty={{ title: failedWords() }}
        />
      </If>

      <If when={listing() !== undefined && items().length === 0}>
        <If
          when={allItems().length > 0}
          else={
            <EmptyState
              size="page"
              status="empty"
              loading={null}
              error={null}
              empty={{
                title: uiText(linked ? "reviewPrEmpty" : "workspaceNoChanges"),
                description: uiText(
                  linked ? "reviewPrEmptyHint" : "workspaceNoChangesHint",
                ),
              }}
            />
          }
        >
          <NoMatchingChanges
            size="page"
            truncated={truncated()}
            clear={() => {
              selectFilter(allChanges);
            }}
          />
        </If>
      </If>

      <If when={listing() !== undefined && items().length > 0}>
        <Selectable style={{ ...grow, minHeight: 0 }}>
          <List
            each={rows()}
            keyExtractor={(entry) => entry.key}
            estimatedItemSize={estimated}
            testID="center-changes-list"
            ref={(node) => {
              listNode = node;
            }}
            scrollEventThrottle={onWindows ? 16 : undefined}
            onScroll={onWindows ? glide.onScroll : undefined}
            style={{ ...grow, minHeight: 0 }}
            contentStyle={{ paddingVertical: space[4] }}
          >
            {(entry) => {
              const rowView = (
                <>
                  <If when={reviewRow(entry())}>
                    {(line) => (
                      <ReviewGuideRow
                        line={line()}
                        session={review()}
                        report={currentReport()}
                        canSend={canSendReview()}
                        readOnly={Boolean(linked)}
                        items={items()}
                        jump={jumpToFile}
                      />
                    )}
                  </If>
                  <If when={entry().kind === "file-header"}>
                    {() => {
                      const header = () =>
                        entry() as Extract<
                          WaterfallRow,
                          { kind: "file-header" }
                        >;
                      const item = (): WorkspaceChangeView => header().item;
                      const isClosed = (): boolean =>
                        collapsed().has(header().fileKey);
                      const counts = (): { plus: string; minus: string } =>
                        countsOf(item());
                      const mark = (): string => changeLetter(item().change);
                      const isDeleted = (): boolean =>
                        item().change === "deleted";
                      const stage = (): string =>
                        uiText(changeStageKey(item(), isCommitted()));
                      return (
                        <View
                          testID={`center-changes-file-${item().path}`}
                          style={{
                            ...row,
                            alignItems: "center",
                            gap: space[8],
                            minHeight: space[32],
                            paddingHorizontal: space[12],
                            paddingVertical: space[4],
                            backgroundColor: c().surface,
                            borderTopWidth: border.hair,
                            borderBottomWidth: border.hair,
                            borderColor: c().border,
                            userSelect: "none",
                          }}
                        >
                          <View
                            role="button"
                            testID={`center-changes-toggle-${item().path}`}
                            accessibilityLabel={item().path}
                            accessibilityState={{ expanded: !isClosed() }}
                            onPress={() => {
                              toggleFile(item());
                            }}
                            hoverStyle={{ backgroundColor: c().selectedSoft }}
                            focusVisibleStyle={focusRing(c(), "inset")}
                            style={{
                              ...row,
                              alignItems: "center",
                              flex: 1,
                              minWidth: 0,
                              gap: space[8],
                              paddingVertical: space[2],
                              borderRadius: radius.sm,
                              cursor: "pointer",
                            }}
                          >
                            <Icon
                              name={isClosed() ? "right" : "down"}
                              size={icon.sm}
                              tone="muted"
                            />
                            <Label
                              mono
                              variant="caption"
                              weight={weight.strong}
                              tone={
                                mark() === "D"
                                  ? "red"
                                  : mark() === "A"
                                    ? "green"
                                    : "warning"
                              }
                            >
                              {mark()}
                            </Label>
                            <Label
                              variant="small"
                              mono
                              weight={weight.strong}
                              lines={1}
                              style={{ flex: 1, minWidth: 0 }}
                            >
                              {((item().from ?? "") !== ""
                                ? `${item().from} → `
                                : "") + item().path}
                            </Label>
                            <If when={item().staged}>
                              <Label variant="caption" tone="muted">
                                {stage()}
                              </Label>
                            </If>
                          </View>
                          <If when={item().plus > 0}>
                            <Label
                              variant="caption"
                              mono
                              weight={weight.strong}
                              tone="green"
                              style={{ flexShrink: 0 }}
                            >
                              {`+${counts().plus}`}
                            </Label>
                          </If>
                          <If when={item().minus > 0}>
                            <Label
                              variant="caption"
                              mono
                              weight={weight.strong}
                              tone="red"
                              style={{ flexShrink: 0 }}
                            >
                              {`−${counts().minus}`}
                            </Label>
                          </If>
                          <If when={!linked}>
                            <Button
                              label={uiText("workspaceReview")}
                              tone="ghost"
                              size={control.sm}
                              onPress={() => {
                                openInDiffTab(item());
                              }}
                            />
                            <If when={!isDeleted()}>
                              <Button
                                label={uiText("workspaceFilesTab")}
                                icon="file"
                                tone="ghost"
                                size={control.sm}
                                onPress={() => {
                                  openInFileTab(item());
                                }}
                              />
                            </If>
                          </If>
                        </View>
                      );
                    }}
                  </If>
                  <If when={entry().kind === "file-loading"}>
                    <Label
                      variant="caption"
                      tone="muted"
                      style={{
                        paddingHorizontal: space[12],
                        paddingVertical: space[8],
                      }}
                    >
                      {uiText("workspaceLoading")}
                    </Label>
                  </If>
                  <If when={entry().kind === "file-error"}>
                    {() => {
                      const failed = () =>
                        entry() as Extract<
                          WaterfallRow,
                          { kind: "file-error" }
                        >;
                      return (
                        <FailureLine
                          text={openedFailure(failed().error)}
                          retry={() => {
                            retryFile(failed().item);
                          }}
                        />
                      );
                    }}
                  </If>
                  <If when={entry().kind === "file-notice"}>
                    {() => {
                      const notice = (): {
                        key: string;
                        kind: "file-notice";
                        fileKey: string;
                        text: string;
                      } =>
                        entry() as Extract<
                          WaterfallRow,
                          { kind: "file-notice" }
                        >;
                      return (
                        <Label
                          variant="caption"
                          tone="muted"
                          style={{
                            paddingHorizontal: space[12],
                            paddingVertical: space[8],
                          }}
                        >
                          {notice().text}
                        </Label>
                      );
                    }}
                  </If>
                  <If when={entry().kind === "diff-heading"}>
                    {() => {
                      const heading = (): {
                        key: string;
                        kind: "diff-heading";
                        fileKey: string;
                        heading: string;
                      } =>
                        entry() as Extract<
                          WaterfallRow,
                          { kind: "diff-heading" }
                        >;
                      return (
                        <View
                          style={{
                            flexDirection: "row",
                            backgroundColor: c().surface,
                            width: "100%",
                          }}
                        >
                          <Label
                            variant="caption"
                            mono
                            tone="muted"
                            style={{
                              flex: 1,
                              minWidth: 0,
                              paddingHorizontal: space[8],
                              paddingVertical: space[2],
                            }}
                          >
                            {heading().heading}
                          </Label>
                        </View>
                      );
                    }}
                  </If>
                  <If when={entry().kind === "diff-fold"}>
                    {() => {
                      const fold = () =>
                        entry() as Extract<WaterfallRow, { kind: "diff-fold" }>;
                      return (
                        <Button
                          label={uiText("workspaceExpandLines", {
                            count: fold().hidden,
                          })}
                          icon="expandAll"
                          size={control.md}
                          tone="ghost"
                          labelVariant="caption"
                          onPress={() => {
                            expandedFolds.update((set) =>
                              new Set(set).add(fold().foldKey),
                            );
                          }}
                        />
                      );
                    }}
                  </If>
                  <If when={entry().kind === "diff-pair"}>
                    {() => {
                      const current = () =>
                        entry() as Extract<WaterfallRow, { kind: "diff-pair" }>;
                      const canEdit = (): boolean =>
                        !linked && !current().deleted && !current().binary;
                      const pair = (): DiffPair => current().pair;
                      const openAt = (lineNumber: number): void => {
                        if (!canEdit()) {
                          return;
                        }
                        openInFileTab(current().item, lineNumber);
                      };
                      return (
                        <View
                          style={{
                            ...row,
                            alignItems: "stretch",
                            width: "100%",
                          }}
                        >
                          <If
                            when={current().split}
                            else={
                              <If when={pair().left}>
                                {(left) => (
                                  <DiffLine
                                    line={left()}
                                    wrap
                                    testID={`center-changes-line-${current().item.path}-${pair().index}`}
                                    onEdit={
                                      canEdit()
                                        ? (): void => {
                                            openAt(pair().target);
                                          }
                                        : undefined
                                    }
                                  />
                                )}
                              </If>
                            }
                          >
                            <View
                              style={{
                                flex: 1,
                                minWidth: 0,
                                borderRightWidth: border.hair,
                                borderColor: c().border,
                              }}
                            >
                              <If when={pair().left}>
                                {(left) => (
                                  <DiffLine
                                    line={left()}
                                    side="old"
                                    wrap
                                    testID={`center-changes-left-${current().item.path}-${pair().index}`}
                                    onEdit={
                                      canEdit()
                                        ? (): void => {
                                            openAt(pair().target);
                                          }
                                        : undefined
                                    }
                                  />
                                )}
                              </If>
                            </View>
                            <View style={{ flex: 1, minWidth: 0 }}>
                              <If when={pair().right}>
                                {(right) => (
                                  <DiffLine
                                    line={right()}
                                    side="new"
                                    wrap
                                    testID={`center-changes-right-${current().item.path}-${pair().index}`}
                                    onEdit={
                                      canEdit()
                                        ? (): void => {
                                            openAt(
                                              right().new ?? pair().target,
                                            );
                                          }
                                        : undefined
                                    }
                                  />
                                )}
                              </If>
                            </View>
                          </If>
                        </View>
                      );
                    }}
                  </If>
                  <If when={entry().kind === "file-spacer"}>
                    <View style={{ height: space[12] }} />
                  </If>
                  <If when={entry().kind === "truncated"}>
                    <Label
                      variant="caption"
                      tone="muted"
                      style={{ padding: space[12] }}
                    >
                      {uiText("workspaceMoreChanges")}
                    </Label>
                  </If>
                </>
              );
              return onWindows ? (
                <View onWheel={glide.onWheel}>{rowView}</View>
              ) : (
                rowView
              );
            }}
          </List>
        </Selectable>
      </If>
    </View>
  );
}
