/**
 * Multi-file waterfall Git diff review opened in a central tab when clicking "View all" on an
 * Uncommitted or Committed changes group. Loads file diffs with bounded concurrency and flattens
 * all file cards and diff lines into one virtualized list so large change sets stay responsive.
 */
import type {
  DiffExplainLayer,
  DiffExplainReport,
  WorkspaceChangeView,
  WorkspaceDiffView,
  WorkspaceStatusView,
} from "@yuki/client-contracts";
import { ActionItem, ActionMenu } from "../../components";
import {
  PluginActionSlot,
  cachedExplainReport,
  cachedReviewReport,
  directoryIdOfTarget,
  ensureTaskDiffExplain,
  isCodeReviewReport,
  isDiffExplainEnabled,
  isDiffExplainReport,
  isReviewFindingSelected,
  rememberExplainReport,
  rememberReviewReport,
  resolveReviewTaskAccess,
  sendFinishingTouch,
  setDiffExplainFileViewed,
  taskIdOfTarget,
} from "../../plugins";
import { CheckControl } from "../../ui/selection-controls";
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
} from "nsh";
import { onWindows } from "../../app/platform";
import {
  Button,
  colors,
  focusRing,
  grow,
  Icon,
  Label,
  row,
  Selectable,
} from "../../components";
import { EmptyState } from "../../components/empty-state";
import { hostIdentity } from "../../services/host-storage-key";
import { wheelScroll } from "../../components/scroll-follow";
import {
  border,
  control,
  icon,
  radius,
  space,
  weight,
} from "../../components/tokens";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { Chip } from "../../ui/chip";
import { Segmented } from "../../ui/tabs";
import { hint } from "../../ui/tooltip";
import type {
  CenterChangesTab,
  CenterTabsController,
} from "./center-tabs-state";
import {
  categoryOptions,
  ChangeCategories,
  NoMatchingChanges,
} from "./workspace-change-categories";
import { DiffLine } from "./workspace-diff";
import { diffDrawingOf, type DiffPair, splitAt } from "./workspace-diff-model";
import { FailureLine, failedWords, readingWords } from "./workspace-failure";
import { codeOf, openedFailure } from "./workspace-policy";
import {
  getCachedWorkspaceDiff,
  getWorkspaceStatusSnapshot,
  rememberWorkspaceDiff,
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
  countsOf,
  groupChanges,
  isFilteringChanges,
} from "./workspace-tree";

const MAX_CONCURRENT_DIFFS = 4;
const DIFF_BATCH_SIZE = 16;
const estimated = space[20];

function fileKeyOf(item: Pick<WorkspaceChangeView, "path" | "from">): string {
  return JSON.stringify([item.path, item.from]);
}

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
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const left = a[i];
    const right = b[i];
    if (!left || !right || !sameChangeItem(left, right)) return false;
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
  if (!tab.committed)
    return { path, items: status.changes, truncated: status.truncated };
  const committed = comparison?.committed;
  return {
    path,
    items: committed?.changes ?? [],
    truncated: Boolean(committed?.truncated),
    snapshot: committed?.snapshot ?? tab.committed,
    baseline: comparison?.target ?? tab.baseline,
  };
}

type WaterfallRow =
  | {
      key: string;
      kind: "layer-header";
      layer: DiffExplainLayer;
      fileCount: number;
      viewedCount: number;
    }
  | {
      key: string;
      kind: "file-header";
      fileKey: string;
      item: WorkspaceChangeView;
      collapsed: boolean;
      role?: string;
    }
  | {
      key: string;
      kind: "file-loading";
      fileKey: string;
    }
  | {
      key: string;
      kind: "file-error";
      fileKey: string;
      item: WorkspaceChangeView;
      error: unknown;
    }
  | {
      key: string;
      kind: "file-notice";
      fileKey: string;
      text: string;
    }
  | {
      key: string;
      kind: "diff-heading";
      fileKey: string;
      heading: string;
    }
  | {
      key: string;
      kind: "diff-fold";
      fileKey: string;
      foldKey: string;
      hidden: number;
    }
  | {
      key: string;
      kind: "diff-pair";
      fileKey: string;
      item: WorkspaceChangeView;
      pair: DiffPair;
      deleted: boolean;
      binary: boolean;
      split: boolean;
    }
  | {
      key: string;
      kind: "file-spacer";
      fileKey: string;
    }
  | {
      key: string;
      kind: "truncated";
    };

export function CenterChangesTabView(props: {
  tab: CenterChangesTab;
  controller: CenterTabsController;
  active: () => boolean;
}) {
  const host = useHost();
  const address = hostIdentity(host.address());
  const c = colors();
  const listing = signal<ChangeList | undefined>(undefined);
  const statusFailure = signal<unknown>(undefined);
  const readingStatus = signal(false);
  const allItems = () => listing()?.items ?? [];
  const filter = signal(allChanges);
  const query = computed(() => filter().query);
  const groups = computed(() =>
    groupChanges(allItems(), query(), props.tab.repoLabel),
  );
  const items = computed(() => groups()[filter().category]);
  const visible = computed(() => new Set(items()));
  const truncated = () => Boolean(listing()?.truncated);
  const options = computed(() =>
    categoryOptions([groups()], filter().category, truncated()),
  );
  const snapshot = () => listing()?.snapshot ?? props.tab.committed;
  const baseline = () => listing()?.baseline ?? props.tab.baseline;
  const diffs = signal<Map<string, WorkspaceDiffView>>(new Map());
  const diffErrors = signal<Map<string, unknown>>(new Map());
  const collapsed = signal<Set<string>>(new Set());
  const folded = signal(false);
  const expandedFolds = signal<Set<string>>(new Set());
  const width = signal(0);
  const preferSplit = signal(true);
  const activeFileKey = signal<string | undefined>(undefined);
  const viewMode = signal<"flat" | "layers">("flat");
  const loadingExplain = signal(false);

  const taskId = () => taskIdOfTarget(props.tab.target);
  const directoryId = () => directoryIdOfTarget(props.tab.target);
  const explainEnabled = () =>
    taskId() !== undefined && isDiffExplainEnabled(host);
  const explainReport = (): DiffExplainReport | undefined => {
    const id = taskId();
    return id && explainEnabled()
      ? cachedExplainReport(host, id, directoryId())
      : undefined;
  };
  const viewedSet = computed(() => new Set(explainReport()?.viewedFiles ?? []));
  const selectedReviewCount = computed(() => {
    const id = taskId();
    const report = id ? cachedReviewReport(host, id, directoryId()) : undefined;
    if (!report) return 0;
    return report.findings.filter(
      (f) => f.status === "open" && isReviewFindingSelected(host, f.id),
    ).length;
  });
  const canFinish = () => {
    const id = taskId();
    return id !== undefined && resolveReviewTaskAccess(host, id).writable;
  };

  async function ensureExplainReport(force = false) {
    const id = taskId();
    if (!id || !explainEnabled() || loadingExplain()) return;
    if (!force && cachedExplainReport(host, id, directoryId())) return;
    loadingExplain.set(true);
    try {
      await ensureTaskDiffExplain(host, {
        taskId: id,
        ...(directoryId() ? { directoryId: directoryId()! } : {}),
        ...(snapshot() ? { committed: snapshot()! } : {}),
        ...(force ? { force: true } : {}),
      });
    } finally {
      loadingExplain.set(false);
    }
  }

  async function toggleFileViewed(path: string, nextViewed: boolean) {
    const report = explainReport();
    if (!report) return;
    await setDiffExplainFileViewed(host, report, path, nextViewed);
  }

  effect(() => {
    if (!explainEnabled() && viewMode() === "layers") {
      viewMode.set("flat");
    }
  });

  let listNode: ListRef | undefined;
  const glide = wheelScroll((offset, animated) =>
    listNode?.scrollToOffset({ offset, animated }),
  );

  let alive = true;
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

  const isCommitted = () => Boolean(props.tab.committed);
  const wide = () => width() >= splitAt;
  const split = () => wide() && preferSplit();
  const resolvedRoot = () => listing()?.path ?? props.tab.rootPath;

  function selectFilter(next: ChangeFilter, reloading = false): void {
    if (next.category === filter().category && next.query === filter().query)
      return;
    filter.set(next);
    activeFileKey.set(undefined);
    listNode?.scrollToOffset({ offset: 0, animated: false });
    if (!reloading && !readingStatus()) loadVisibleDiffs();
  }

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
    const missing = items().filter(needsDiff);
    if (
      host.can("taskWorkspace.diffBatch") &&
      (missing.length > 1 || !host.can("taskWorkspace.diff"))
    ) {
      void loadItemsBatch(missing, generation, snapshot(), resolvedRoot());
    } else {
      for (const item of missing) enqueueDiff(item, generation, snapshot());
    }
  }

  function pump(gen: number, committedSnapshot: string | undefined) {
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
          ...(committedSnapshot ? { committed: committedSnapshot } : {}),
          ...(item.from ? { from: item.from } : {}),
        })
        .then((view) => {
          if (gen !== generation || !alive) return;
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
          diffs.update((map) => new Map(map).set(key, view));
          diffErrors.update((map) => {
            if (!map.has(key)) return map;
            const next = new Map(map);
            next.delete(key);
            return next;
          });
        })
        .catch((error) => {
          if (gen !== generation || !alive) return;
          diffErrors.update((map) => new Map(map).set(key, error));
        })
        .finally(() => {
          if (gen !== generation) return;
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
  ) {
    if (
      gen !== generation ||
      !alive ||
      !wantsDiff(item) ||
      !host.can("taskWorkspace.diff")
    )
      return;
    const key = fileKeyOf(item);
    if (diffs().has(key) || inFlight.has(key)) return;
    inFlight.add(key);
    diffErrors.update((map) => {
      if (!map.has(key)) return map;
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
  ) {
    if (list.length === 0 || gen !== generation || !alive) return;
    for (let at = 0; at < list.length; at += DIFF_BATCH_SIZE) {
      if (gen !== generation || !alive) return;
      // Another filter may already have requested a later chunk while this batch waited.
      const chunk = list.slice(at, at + DIFF_BATCH_SIZE).filter(needsDiff);
      if (!chunk.length) continue;
      const keys = chunk.map(fileKeyOf);
      for (const key of keys) inFlight.add(key);
      try {
        const reply = await host.call("taskWorkspace", "diffBatch", {
          ...props.tab.target,
          items: chunk.map((item) => ({
            path: item.path,
            ...(item.from ? { from: item.from } : {}),
          })),
          ...(committedSnapshot ? { committed: committedSnapshot } : {}),
        });
        if (gen !== generation || !alive) return;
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
        for (const key of keys) inFlight.delete(key);
        for (const item of omitted) enqueueDiff(item, gen, committedSnapshot);
      } catch (error) {
        if (gen !== generation || !alive) return;
        for (const key of keys) inFlight.delete(key);
        if (isBatchTerminalWorkspaceError(error)) {
          statusFailure.set(error);
          return;
        }
        for (const item of chunk) enqueueDiff(item, gen, committedSnapshot);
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
      if (gen !== generation || !alive || !Array.isArray(fresh?.changes))
        return;
      setWorkspaceStatusSnapshot(host, address, props.tab.target, fresh);
      if (fresh.path)
        props.controller.rememberRootPath(props.tab.target, fresh.path);
      const next = changeList(fresh, props.tab);
      const sameContext =
        next.path === previous.path && next.snapshot === previous.snapshot;
      if (
        sameContext &&
        next.truncated === previous.truncated &&
        next.baseline === previous.baseline &&
        sameChangeList(previous.items, next.items)
      )
        return;

      resetRequests();
      const retained = new Map<string, WorkspaceDiffView>();
      if (sameContext) {
        const oldItems = new Map(
          previous.items.map((item) => [fileKeyOf(item), item]),
        );
        for (const item of next.items) {
          const key = fileKeyOf(item);
          const old = oldItems.get(key);
          if (!old || collapsed().has(key) || !sameChangeItem(old, item))
            continue;
          const known = diffs().get(key) ?? cachedDiff(next, item);
          if (known) retained.set(key, known);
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
    if (!canUseCached) readingStatus.set(true);
    try {
      const answer = canUseCached
        ? cached
        : await host.call("taskWorkspace", "status", props.tab.target);
      if (gen !== generation || !alive) return;
      if (!Array.isArray(answer?.changes))
        throw new Error(uiText("workspaceFailed"));
      if (!canUseCached)
        setWorkspaceStatusSnapshot(host, address, props.tab.target, answer);
      if (answer.path)
        props.controller.rememberRootPath(props.tab.target, answer.path);
      const next = changeList(answer, props.tab);
      const seededDiffs = new Map<string, WorkspaceDiffView>();
      if (!forceRefresh) {
        for (const item of next.items) {
          const key = fileKeyOf(item);
          if (collapsed().has(key)) continue;
          const known = cachedDiff(next, item);
          if (known) seededDiffs.set(key, known);
        }
      }
      listing.set(next);
      diffs.set(seededDiffs);
      diffErrors.set(new Map());
      expandedFolds.set(new Set());
      loadVisibleDiffs();
      if (canUseCached) void revalidateStatus(gen, next);
    } catch (error) {
      if (gen !== generation || !alive) return;
      statusFailure.set(error);
      // A failed refresh leaves the previous snapshot on screen, possibly with a new filter.
      if (listing()) loadVisibleDiffs();
    } finally {
      if (gen === generation && alive) readingStatus.set(false);
    }
  }

  let lastRefreshSeq = 0;
  effect(() => {
    const seq = props.tab.refreshSeq;
    if (seq === lastRefreshSeq) return;
    const isInitial = lastRefreshSeq === 0;
    lastRefreshSeq = seq;
    untracked(() => {
      selectFilter(props.tab.filter ?? allChanges, true);
      void loadAll(!isInitial);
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
  const cancelAuto = () => {
    if (autoTimer !== undefined) {
      clearTimeout(autoTimer);
      autoTimer = undefined;
    }
  };
  cleanup(cancelAuto);
  const scheduleReload = (immediate = false) => {
    if (!alive || host.state().status !== "open") return;
    staleWhileInactive = false;
    cancelAuto();
    const run = () => {
      autoTimer = undefined;
      if (!alive || host.state().status !== "open") return;
      void loadAll(true);
    };
    if (immediate) run();
    else autoTimer = setTimeout(run, 200);
  };
  const markOrReload = (immediate = false) => {
    if (props.active()) scheduleReload(immediate);
    else staleWhileInactive = true;
  };

  effect(() => {
    if (props.active() && staleWhileInactive) {
      untracked(() => scheduleReload(true));
    }
  });

  let wasActive = untracked(lifecycle) === "active";
  effect(() => {
    const now = lifecycle() === "active";
    if (now && !wasActive) {
      untracked(() => markOrReload());
    }
    wasActive = now;
  });

  let wasOpen = untracked(() => host.state().status === "open");
  effect(() => {
    const nowOpen = host.state().status === "open";
    if (nowOpen && !wasOpen) {
      untracked(() => markOrReload());
    }
    wasOpen = nowOpen;
  });

  const targetKey = workspaceTargetKey(props.tab.target);
  const mutationSig = workspaceMutationSignal(host);
  let lastMutationSeq = untracked(mutationSig).seq;
  effect(() => {
    const event = mutationSig();
    if (event.seq === lastMutationSeq) return;
    lastMutationSeq = event.seq;
    if (event.targetKey !== targetKey) return;
    untracked(() => scheduleReload(true));
  });

  let lastActivity: string | undefined;
  effect(() => {
    const sig = workspaceActivitySignature(host, props.tab.target);
    if (lastActivity === undefined) {
      lastActivity = sig;
      return;
    }
    if (sig === lastActivity) return;
    lastActivity = sig;
    untracked(() => markOrReload());
  });

  const totals = computed(() => {
    let plus = 0;
    let minus = 0;
    for (const item of items()) {
      if (item.plus > 0) plus += item.plus;
      if (item.minus > 0) minus += item.minus;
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
      if (view && diffDrawingOf(view, isSplit).folds.size > 0) return true;
    }
    return false;
  });

  function toggleFile(item: WorkspaceChangeView) {
    const key = fileKeyOf(item);
    const wasCollapsed = collapsed().has(key);
    collapsed.update((set) => {
      const next = new Set(set);
      if (wasCollapsed) next.delete(key);
      else next.add(key);
      return next;
    });
    if (wasCollapsed) enqueueDiff(item, generation, snapshot());
  }

  function toggleAllFiles() {
    const expand = allCollapsed();
    const next = new Set(collapsed());
    for (const item of items()) {
      if (expand) next.delete(fileKeyOf(item));
      else next.add(fileKeyOf(item));
    }
    collapsed.set(next);
    if (expand) {
      for (const item of items()) enqueueDiff(item, generation, snapshot());
    }
  }

  function retryFile(item: WorkspaceChangeView) {
    enqueueDiff(item, generation, snapshot());
  }

  function openInFileTab(item: WorkspaceChangeView, line?: number) {
    props.controller.openFile({
      target: props.tab.target,
      path: item.path,
      rootPath: resolvedRoot(),
      mode: "file",
      ...(line !== undefined ? { line } : {}),
    });
  }

  function openInDiffTab(item: WorkspaceChangeView) {
    props.controller.openFile({
      target: props.tab.target,
      path: item.path,
      rootPath: resolvedRoot(),
      mode: "diff",
      from: item.from,
      committed: snapshot(),
    });
  }

  const rows = computed((): WaterfallRow[] => {
    const list: WaterfallRow[] = [];
    const currentItems = items();
    const currentDiffs = diffs();
    const currentErrors = diffErrors();
    const currentCollapsed = collapsed();
    const isFolded = folded();
    const currentExpandedFolds = expandedFolds();
    const isSplit = split();
    const committedGroup = isCommitted();
    const useLayers =
      viewMode() === "layers" &&
      explainEnabled() &&
      (explainReport()?.layers.length ?? 0) > 0;

    const orderedBlocks: {
      layer?: DiffExplainLayer;
      entries: { item: WorkspaceChangeView; role?: string }[];
    }[] = [];

    if (useLayers) {
      const report = explainReport()!;
      const byPath = new Map(currentItems.map((item) => [item.path, item]));
      const used = new Set<string>();
      for (const layer of report.layers) {
        const entries: { item: WorkspaceChangeView; role?: string }[] = [];
        for (const f of layer.files) {
          const matched = byPath.get(f.path);
          if (!matched || used.has(matched.path)) continue;
          used.add(matched.path);
          entries.push({ item: matched, role: f.role });
        }
        if (entries.length > 0) orderedBlocks.push({ layer, entries });
      }
      const remaining = currentItems
        .filter((item) => !used.has(item.path))
        .map((item) => ({ item }));
      if (remaining.length > 0) orderedBlocks.push({ entries: remaining });
    } else {
      orderedBlocks.push({
        entries: currentItems.map((item) => ({ item })),
      });
    }

    const viewed = viewedSet();
    let globalIndex = 0;
    for (const block of orderedBlocks) {
      if (block.layer) {
        const viewedCount = block.entries.filter((e) =>
          viewed.has(e.item.path),
        ).length;
        list.push({
          key: `layer:${block.layer.id}`,
          kind: "layer-header",
          layer: block.layer,
          fileCount: block.entries.length,
          viewedCount,
        });
      }
      for (const { item, role } of block.entries) {
        const fileIndex = globalIndex++;
        const fileKey = fileKeyOf(item);
        const isClosed = currentCollapsed.has(fileKey);
        list.push({
          key: `header:${fileKey}`,
          kind: "file-header",
          fileKey,
          item,
          collapsed: isClosed,
          ...(role !== undefined ? { role } : {}),
        });

        if (!isClosed) {
          const view = currentDiffs.get(fileKey);
          const error = currentErrors.get(fileKey);
          if (error !== undefined) {
            list.push({
              key: `error:${fileKey}`,
              kind: "file-error",
              fileKey,
              item,
              error,
            });
          } else if (!view) {
            if (!isBatchTerminalWorkspaceError(statusFailure())) {
              list.push({
                key: `loading:${fileKey}`,
                kind: "file-loading",
                fileKey,
              });
            }
          } else {
            const isDeleted =
              view.change === "deleted" || item.change === "deleted";
            if (view.binary) {
              list.push({
                key: `notice:${fileKey}:binary`,
                kind: "file-notice",
                fileKey,
                text: uiText("workspaceFileBinary"),
              });
            }
            if (isDeleted) {
              list.push({
                key: `notice:${fileKey}:deleted`,
                kind: "file-notice",
                fileKey,
                text: uiText("workspaceDeleted"),
              });
            }
            if (view.truncated) {
              list.push({
                key: `notice:${fileKey}:truncated`,
                kind: "file-notice",
                fileKey,
                text: uiText("workspaceDiffTooBig"),
              });
            }
            if (!view.binary) {
              const drawing = diffDrawingOf(view, isSplit);
              if (
                !drawing.count &&
                !isDeleted &&
                !view.truncated &&
                drawing.rows.length === 0
              ) {
                list.push({
                  key: `notice:${fileKey}:empty`,
                  kind: "file-notice",
                  fileKey,
                  text: uiText(
                    committedGroup ? "workspaceMetadata" : "workspaceNoChange",
                  ),
                });
              }
              for (let i = 0; i < drawing.rows.length; ) {
                const entry = drawing.rows[i]!;
                const hidden = isFolded ? drawing.folds.get(i) : undefined;
                const foldKey = `${fileKey}:fold-${entry.key}`;
                if (hidden && !currentExpandedFolds.has(foldKey)) {
                  list.push({
                    key: `fold:${foldKey}`,
                    kind: "diff-fold",
                    fileKey,
                    foldKey,
                    hidden,
                  });
                  i += hidden;
                  continue;
                }
                if (entry.heading !== undefined) {
                  list.push({
                    key: `heading:${fileKey}:${entry.key}`,
                    kind: "diff-heading",
                    fileKey,
                    heading: entry.heading,
                  });
                } else if (entry.pair) {
                  list.push({
                    key: `pair:${fileKey}:${entry.key}:${isSplit ? "s" : "u"}`,
                    kind: "diff-pair",
                    fileKey,
                    item,
                    pair: entry.pair,
                    deleted: isDeleted,
                    binary: view.binary,
                    split: isSplit,
                  });
                }
                i++;
              }
            }
          }
        }

        if (fileIndex < currentItems.length - 1) {
          list.push({
            key: `spacer:${fileKey}`,
            kind: "file-spacer",
            fileKey,
          });
        }
      }
    }

    if (truncated()) {
      list.push({
        key: "truncated",
        kind: "truncated",
      });
    }

    return list;
  });

  function jumpToFile(item: WorkspaceChangeView) {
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
      listNode?.scrollToIndex({ index, viewPosition: 0, animated: false });
    }
  }

  const headerTitle = () => {
    const base = uiText(
      isCommitted() ? "workspaceBranchChanges" : "workspaceWorking",
    );
    const parts = [
      ...(props.tab.repoLabel ? [props.tab.repoLabel] : []),
      base,
      ...(isCommitted() && baseline() ? [baseline()!] : []),
    ];
    return parts.join(" · ");
  };

  const navLabel = (item: WorkspaceChangeView) => {
    const short = baseName(item.path);
    const dup = items().some(
      (other) => other !== item && baseName(other.path) === short,
    );
    return dup ? item.path : short;
  };

  return (
    <View
      testID="center-changes-view"
      onLayout={(event) => width.set(event.bounds.size.width)}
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
        <If when={explainEnabled() && items().length > 0}>
          <Segmented
            options={[
              { value: "flat", label: uiText("diffViewFlat") },
              { value: "layers", label: uiText("diffViewLayers") },
            ]}
            value={viewMode()}
            onChange={(next) => {
              viewMode.set(next);
              if (next === "layers") void ensureExplainReport(false);
            }}
            height={control.sm}
            labelVariant="caption"
            subtle
            boldActive
          />
          <If when={viewMode() === "layers" && loadingExplain()}>
            <Label variant="caption" tone="muted" style={{ flexShrink: 0 }}>
              {uiText("diffExplainGenerating")}
            </Label>
          </If>
          <If when={viewMode() === "layers" && explainReport() !== undefined}>
            <Label
              variant="caption"
              mono
              tone="muted"
              style={{ flexShrink: 0 }}
            >
              {uiText("diffExplainProgress", {
                viewed: items().filter((item) => viewedSet().has(item.path))
                  .length,
                total: items().length,
              })}
            </Label>
          </If>
        </If>
        <If when={taskId() !== undefined}>
          <PluginActionSlot
            slot="changes.toolbar"
            compact
            tone="plain"
            context={() => ({
              ...(taskId() ? { taskId: taskId()! } : {}),
              ...(directoryId() ? { directoryId: directoryId()! } : {}),
              ...(snapshot() ? { committed: snapshot()! } : {}),
            })}
            onResult={(result) => {
              if (isCodeReviewReport(result.data)) {
                rememberReviewReport(host, result.data);
              } else if (isDiffExplainReport(result.data)) {
                rememberExplainReport(host, result.data);
                viewMode.set("layers");
              }
            }}
          />
        </If>
        <If when={canFinish()}>
          <ActionMenu
            label={uiText("finishingTouchesMenu")}
            value={uiText("finishingTouchesMenu")}
          >
            <If when={selectedReviewCount() > 0}>
              <ActionItem
                label={uiText("finishingFixSelected", {
                  count: selectedReviewCount(),
                })}
                onSelect={() => {
                  const id = taskId();
                  if (id) {
                    void sendFinishingTouch(host, {
                      taskId: id,
                      target: props.tab.target,
                      kind: "fix_selected",
                    });
                  }
                }}
              />
            </If>
            <ActionItem
              label={uiText("finishingAddTests")}
              onSelect={() => {
                const id = taskId();
                if (id) {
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
                if (id) {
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
                if (id) {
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
            onPress={() => folded.set(!folded())}
          />
        </If>
        <If when={wide() && items().length > 0}>
          <Segmented
            options={[
              { value: "unified", label: uiText("workspaceUnified") },
              { value: "split", label: uiText("workspaceSplit") },
            ]}
            value={split() ? "split" : "unified"}
            onChange={(value) => preferSplit.set(value === "split")}
            height={control.md}
            labelVariant="caption"
            subtle
            boldActive
          />
        </If>
      </View>

      <If
        when={allItems().length > 0 && (options().length > 0 || query() !== "")}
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
              onChange={(category) => selectFilter({ ...filter(), category })}
            />
          </If>
          <If when={query()}>
            <Chip
              label={query()}
              icon="search"
              style={{ maxWidth: "100%" }}
              onRemove={() => selectFilter({ ...filter(), query: "" })}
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
              {(item) => {
                const key = () => fileKeyOf(item());
                const selected = () => activeFileKey() === key();
                const counts = () => countsOf(item());
                const mark = () => changeLetter(item().change);
                return (
                  <View
                    role="button"
                    testID={`center-changes-jump-${item().path}`}
                    accessibilityLabel={item().path}
                    tooltip={hint(
                      (item().from ? `${item().from} → ` : "") + item().path,
                      c,
                    )}
                    onPress={() => jumpToFile(item())}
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
                    <Label
                      variant="caption"
                      mono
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
                      variant="caption"
                      mono
                      weight={selected() ? weight.strong : weight.regular}
                      lines={1}
                    >
                      {navLabel(item())}
                    </Label>
                    <If when={item().plus > 0}>
                      <Label variant="caption" mono tone="green">
                        {`+${counts().plus}`}
                      </Label>
                    </If>
                    <If when={item().minus > 0}>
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
          status={statusFailure() === undefined ? "loading" : "error"}
          loading={readingWords()}
          error={{
            title: failedWords(),
            retry: () => void loadAll(),
            retrying: readingStatus(),
            problem: statusFailure(),
          }}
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
                title: uiText("workspaceNoChanges"),
                description: uiText("workspaceNoChangesHint"),
              }}
            />
          }
        >
          <NoMatchingChanges
            size="page"
            truncated={truncated()}
            clear={() => selectFilter(allChanges)}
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
                  <If when={entry().kind === "layer-header"}>
                    {() => {
                      const layerRow = () =>
                        entry() as Extract<
                          WaterfallRow,
                          { kind: "layer-header" }
                        >;
                      return (
                        <View
                          testID={`center-changes-layer-${layerRow().layer.id}`}
                          style={{
                            paddingHorizontal: space[12],
                            paddingVertical: space[8],
                            gap: space[2],
                            backgroundColor: c().surface,
                            borderBottomWidth: border.hair,
                            borderColor: c().border,
                          }}
                        >
                          <View
                            style={{
                              ...row,
                              alignItems: "center",
                              gap: space[8],
                            }}
                          >
                            <Icon name="book" size={icon.sm} tone="muted" />
                            <Label
                              variant="small"
                              weight={weight.strong}
                              style={{ flex: 1, minWidth: 0 }}
                            >
                              {layerRow().layer.title}
                            </Label>
                            <Label variant="caption" mono tone="muted">
                              {`${String(layerRow().viewedCount)}/${String(layerRow().fileCount)}`}
                            </Label>
                          </View>
                          <Label variant="caption" tone="muted">
                            {layerRow().layer.summary}
                          </Label>
                        </View>
                      );
                    }}
                  </If>
                  <If when={entry().kind === "file-header"}>
                    {() => {
                      const header = () =>
                        entry() as Extract<
                          WaterfallRow,
                          { kind: "file-header" }
                        >;
                      const item = () => header().item;
                      const isClosed = () => collapsed().has(header().fileKey);
                      const counts = () => countsOf(item());
                      const mark = () => changeLetter(item().change);
                      const isDeleted = () => item().change === "deleted";
                      const stage = () =>
                        isCommitted()
                          ? uiText("workspaceBranchChanges")
                          : uiText(
                              item().change === "untracked"
                                ? "workspaceNew"
                                : item().change === "conflicted"
                                  ? "workspaceConflict"
                                  : item().staged
                                    ? item().unstaged
                                      ? "workspaceBoth"
                                      : "workspaceStaged"
                                    : "workspaceUnstaged",
                            );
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
                            onPress={() => toggleFile(item())}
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
                              {(item().from ? `${item().from} → ` : "") +
                                item().path}
                            </Label>
                            <If when={header().role}>
                              {(role) => (
                                <Label
                                  variant="caption"
                                  tone="muted"
                                  lines={1}
                                  style={{ flexShrink: 1 }}
                                >
                                  {role()}
                                </Label>
                              )}
                            </If>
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
                          <If
                            when={
                              viewMode() === "layers" &&
                              explainReport() !== undefined
                            }
                          >
                            <CheckControl
                              label={uiText("diffExplainMarkViewed")}
                              checked={viewedSet().has(item().path)}
                              size={icon.md}
                              onChange={(next) =>
                                void toggleFileViewed(item().path, next)
                              }
                            />
                          </If>
                          <Button
                            label={uiText("workspaceReview")}
                            tone="ghost"
                            size={control.sm}
                            onPress={() => openInDiffTab(item())}
                          />
                          <If when={!isDeleted()}>
                            <Button
                              label={uiText("workspaceFilesTab")}
                              icon="file"
                              tone="ghost"
                              size={control.sm}
                              onPress={() => openInFileTab(item())}
                            />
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
                          retry={() => retryFile(failed().item)}
                        />
                      );
                    }}
                  </If>
                  <If when={entry().kind === "file-notice"}>
                    {() => {
                      const notice = () =>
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
                      const heading = () =>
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
                          onPress={() =>
                            expandedFolds.update((set) =>
                              new Set(set).add(fold().foldKey),
                            )
                          }
                        />
                      );
                    }}
                  </If>
                  <If when={entry().kind === "diff-pair"}>
                    {() => {
                      const current = () =>
                        entry() as Extract<WaterfallRow, { kind: "diff-pair" }>;
                      const canEdit = () =>
                        !current().deleted && !current().binary;
                      const pair = () => current().pair;
                      const openAt = (lineNumber: number) => {
                        if (!canEdit()) return;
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
                                        ? () => openAt(pair().target)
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
                                        ? () => openAt(pair().target)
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
                                        ? () =>
                                            openAt(right().new ?? pair().target)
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
