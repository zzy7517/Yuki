/**
 * Multi-file waterfall Git diff review opened in a central tab when clicking "View all" on an
 * Uncommitted or Committed changes group, or reviewing pull requests linked to a task.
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
  type FinishingTouchKind,
  taskIdOfTarget,
} from "../../plugins";
import {
  computed,
  List,
  type ListRef,
  Scroll,
  signal,
  View,
  type JSX,
} from "nsh";

import { EmptyState } from "../../components/empty-state";
import { onWindows, wheelScroll } from "../../ui/scroll-follow";

import { uiText } from "../../i18n";
import { useHost } from "../../services/host";

import { changesTabLabel, type WorkspaceChangesTab } from "./center-tabs-state";
import {
  watchWorkspaceChanges,
  type ChangeList,
  type ChangeTabProps,
} from "./workspace-change-loader";
import {
  categoryOptions,
  ChangeCategories,
  NoMatchingChanges,
} from "./workspace-change-categories";
import { DiffLine } from "./workspace-diff";
import { reviewContext } from "./workspace-review-context";
import { canReviewPullRequests, watchPullReview } from "./workspace-pr-review";
import { PullReviewSources } from "./workspace-pr-sources";
import {
  orderedReviewChanges,
  ReviewGuide,
  ReviewGuideRow,
} from "./workspace-review-guide";
import {
  changeRows,
  fileKeyOf,
  reviewRow,
  type WaterfallRow,
} from "./workspace-change-rows";
import { diffDrawingOf, splitAt, type DiffPair } from "./workspace-diff-model";
import { FailureLine, failedWords, readingWords } from "./workspace-failure";
import { openedFailure } from "./workspace-policy";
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

const estimated = space[20];

function isWorkspace(
  props: ChangeTabProps,
): props is ChangeTabProps<WorkspaceChangesTab> {
  return !props.tab.pullRequests;
}

export function CenterChangesTabView(props: ChangeTabProps): JSX.Element {
  const host = useHost();
  const linked = props.tab.pullRequests;
  const local = isWorkspace(props) ? props : undefined;
  const c = colors();
  const listing = signal<ChangeList | undefined>();
  const allItems = (): WorkspaceChangeView[] => listing()?.items ?? [];
  const filter = signal(allChanges);
  const query = computed(() => filter().query);
  const groups = computed(() =>
    groupChanges(allItems(), query(), local?.tab.repoLabel),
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
  const truncated = (): boolean => Boolean(listing()?.truncated);
  const options = computed(() =>
    categoryOptions([groups()], filter().category, truncated()),
  );
  const baseline = (): string | undefined =>
    listing()?.baseline ?? local?.tab.baseline;
  const diffs = signal<Map<string, WorkspaceDiffView>>(new Map());
  const collapsed = signal<Set<string>>(new Set());
  const folded = signal(false);
  const expandedFolds = signal<Set<string>>(new Set());
  const width = signal(0);
  const preferSplit = signal(true);
  const activeFileKey = signal<string | undefined>();

  let listNode: ListRef | undefined;
  const glide = wheelScroll((offset, animated) =>
    listNode?.scrollToOffset({ offset, animated }),
  );

  const isCommitted = (): boolean => Boolean(local?.tab.committed);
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
          repoLabel: local?.tab.repoLabel,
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

  function selectFilter(next: ChangeFilter, reloading = false): void {
    if (next.category === filter().category && next.query === filter().query) {
      return;
    }
    filter.set(next);
    activeFileKey.set(undefined);
    listNode?.scrollToOffset({ offset: 0, animated: false });
    if (!reloading && workspace && !workspace.readingStatus()) {
      workspace.loadVisibleDiffs();
    }
  }

  const workspace = local
    ? watchWorkspaceChanges(local, {
        listing,
        diffs,
        items,
        collapsed,
        expandedFolds,
        review,
        resetFilter: () => {
          selectFilter(local.tab.filter ?? allChanges, true);
        },
      })
    : undefined;
  const retryReview = props.tab.pullRequests
    ? watchPullReview(host, props.tab, props.controller, (files) => {
        activeFileKey.set(undefined);
        expandedFolds.set(new Set());
        collapsed.set(new Set());
        listing.set(files);
        diffs.set(files?.diffs ?? new Map<string, WorkspaceDiffView>());
      })
    : (): void => {
        review()?.set({ phase: "pending" });
        void workspace?.loadAll(true);
      };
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
            workspace?.snapshot() ?? null,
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
      workspace !== undefined &&
      id !== undefined &&
      host.can("conversations.send") &&
      resolveReviewTaskAccess(host, id).writable
    );
  };
  const canSendReview = (): boolean =>
    canFinish() &&
    host.can("taskWorkspace.diff") &&
    host.can("codeReview.setFindingStatus");

  function finish(kind: FinishingTouchKind): void {
    const id = taskId();
    if (id === undefined || id === "" || !canFinish()) {
      return;
    }
    void sendFinishingTouch(host, {
      taskId: id,
      target: props.tab.target,
      kind,
      report: kind === "fix_selected" ? currentReport() : undefined,
    });
  }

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
      workspace?.loadFile(item);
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
      workspace?.loadVisibleDiffs();
    }
  }

  function retryFile(item: WorkspaceChangeView): void {
    workspace?.loadFile(item);
  }

  function openInFileTab(item: WorkspaceChangeView, line?: number): void {
    props.controller.openFile({
      target: props.tab.target,
      path: item.path,
      rootPath: workspace?.resolvedRoot(),
      mode: "file",
      ...(line !== undefined ? { line } : {}),
    });
  }

  function openInDiffTab(item: WorkspaceChangeView): void {
    props.controller.openFile({
      target: props.tab.target,
      path: item.path,
      rootPath: workspace?.resolvedRoot(),
      mode: "diff",
      from: item.from,
      committed: workspace?.snapshot(),
    });
  }

  const rows = computed(() =>
    changeRows({
      items: items(),
      guide: guide(),
      findings: ready() ? currentReport()?.findings : undefined,
      collapsed: collapsed(),
      diffs: diffs(),
      errors: workspace?.diffErrors(),
      stopped: workspace?.stopped() ?? false,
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
      workspace?.loadFile(item);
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
    return [local?.tab.repoLabel, base, comparison].filter(Boolean).join(" · ");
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
            onPress={retryReview}
          />
        </If>
        <If when={workspace && taskId() !== undefined}>
          <PluginActionSlot
            slot="changes.toolbar"
            excludeActionId={review() ? CODE_REVIEW_ACTION_ID : undefined}
            compact
            tone="plain"
            context={() =>
              reviewContext(taskId(), directoryId(), workspace?.snapshot())
            }
            handleAction={(action) => {
              if (action.id !== CODE_REVIEW_ACTION_ID) {
                return false;
              }
              props.controller.openChanges({
                target: props.tab.target,
                rootPath: workspace?.resolvedRoot(),
                repoLabel: local?.tab.repoLabel,
                committed: workspace?.snapshot(),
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
                  finish("fix_selected");
                }}
              />
            </If>
            <ActionItem
              label={uiText("finishingAddTests")}
              onSelect={() => {
                finish("add_tests");
              }}
            />
            <ActionItem
              label={uiText("finishingSyncConflicts")}
              onSelect={() => {
                finish("sync_conflicts");
              }}
            />
            <ActionItem
              label={uiText("finishingSimplify")}
              onSelect={() => {
                finish("simplify");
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
            retry={retryReview}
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

      <If
        when={
          listing() !== undefined && workspace?.statusFailure() !== undefined
        }
      >
        <FailureLine
          text={openedFailure(workspace?.statusFailure())}
          retry={() => void workspace?.loadAll(true)}
        />
      </If>

      <If when={listing() === undefined}>
        <EmptyState
          size="page"
          status={
            (linked?.failure() ?? workspace?.statusFailure()) === undefined
              ? "loading"
              : "error"
          }
          loading={linked ? uiText("reviewPrLoading") : readingWords()}
          error={
            linked
              ? {
                  title: linked.failure() ?? uiText("reviewPrFailed"),
                  ...(review() && host.status() === "open"
                    ? { retry: retryReview }
                    : {}),
                }
              : {
                  title: failedWords(),
                  retry: () => void workspace?.loadAll(),
                  retrying: workspace?.readingStatus() ?? false,
                  problem: workspace?.statusFailure(),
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
                          <If when={workspace}>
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
                        workspace !== undefined &&
                        !current().deleted &&
                        !current().binary;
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
