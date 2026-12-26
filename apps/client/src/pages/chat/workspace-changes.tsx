/*
 * The Changes tab: restrained branch header with optional PR status badge and on-demand search,
 * compact comparison and sync controls, and flat changed-file rows with right-aligned diff stats.
 */
import type {
  WorkspaceComparison,
  WorkspacePullRequestView,
} from "@yuki/client-contracts";
import { cleanup, computed, openUrl, signal, View, windowSize } from "nsh";
import {
  Button,
  colors,
  focusRing,
  grow,
  Icon,
  Label,
  row,
  SmoothScroll,
} from "../../components";
import { EmptyState } from "../../components/empty-state";
import { canHover } from "../../components/menu";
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
import { LayoutSelect, SearchField } from "../../ui";
import { createDismissable } from "../../ui/behaviors";
import { hint } from "../../ui/tooltip";
import {
  categoryIcons,
  categoryLabel,
  categoryOptions,
  ChangeCategories,
  NoMatchingChanges,
} from "./workspace-change-categories";
import { branchWords, pullRequestState } from "./workspace-policy";
import type { ListedChange, WorkspaceState } from "./workspace-state";
import {
  allChanges,
  baseName,
  changeCaption,
  changeCategory,
  type ChangeFilter,
  changeFullPath,
  type ChangeGroups,
  countsOf,
  groupChanges,
  isFilteringChanges,
} from "./workspace-tree";

export type ChangesState = Pick<
  WorkspaceState,
  | "activeStatus"
  | "changesFilter"
  | "expanded"
  | "fetchRemote"
  | "fetching"
  | "gitless"
  | "many"
  | "openChange"
  | "plain"
  | "pullRequest"
  | "read"
  | "reading"
  | "sections"
  | "status"
  | "toggle"
> &
  Partial<
    Pick<
      WorkspaceState,
      "prefetchDiff" | "syncBranch" | "syncNotice" | "syncing"
    >
  >;

const PREFETCH_HOVER_MS = 60;
/** Comparison branch menu width: fits typical remote branch names without crowding. */
const branchMenuWidth = 288;

/**
 * Restrained PR/MR status link shown on the right of the branch row.
 * Clearly distinguishes Open (green gitPullRequest), Draft (muted gitPullRequest),
 * and Merged (purple gitMerge) without pastel box clutter; omitted when no PR exists.
 */
function PullRequestBadge(props: { pr: WorkspacePullRequestView | null }) {
  const presentation = () => {
    const pr = props.pr;
    if (!pr) return null;
    const meta = pullRequestState(pr.state);
    return {
      ...meta,
      label:
        pr.state === "open"
          ? uiText("workspacePrNumber", { number: pr.number })
          : uiText("workspacePrBadgeLabel", {
              number: pr.number,
              state: meta.stateText,
            }),
      iconTestID: `workspace-pr-${pr.state}`,
    };
  };
  return (
    <If when={presentation()}>
      {(meta) => {
        const pr = () => props.pr!;
        const fullLabel = () =>
          pr().title
            ? uiText("workspacePrBadgeTitle", {
                number: pr().number,
                state: meta().stateText,
                title: pr().title!,
              })
            : uiText("workspacePrBadgeLabel", {
                number: pr().number,
                state: meta().stateText,
              });
        return (
          <View testID="workspace-pr-link" style={{ flexShrink: 0 }}>
            <Button
              label={meta().label}
              accessibilityLabel={fullLabel()}
              tooltip={fullLabel()}
              icon={meta().icon}
              iconTestID={meta().iconTestID}
              tone="ghost"
              size={control.sm}
              iconSize={icon.sm}
              labelVariant="caption"
              labelWeight={weight.medium}
              labelTone={meta().tone}
              onPress={() => {
                const url = pr().url;
                if (url.startsWith("https://") || url.startsWith("http://")) {
                  void openUrl(url);
                }
              }}
            />
          </View>
        );
      }}
    </If>
  );
}

/** One changed file: its name, the muted directory path behind it, and right-aligned diff stats. */
function ChangeRow(props: {
  change: ListedChange;
  onOpen: ((change: ListedChange) => void) | undefined;
  onPrefetch?: ((change: ListedChange) => void) | undefined;
}) {
  const c = colors();
  const change = () => props.change;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancelPrefetch = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  const schedulePrefetch = () => {
    if (!props.onOpen || !props.onPrefetch) return;
    cancelPrefetch();
    timer = setTimeout(() => {
      timer = undefined;
      if (props.onOpen) props.onPrefetch?.(change());
    }, PREFETCH_HOVER_MS);
  };
  cleanup(cancelPrefetch);
  const category = computed(() => changeCategory(change().path));
  const counts = () => countsOf(change());
  const full = () => changeFullPath(change().path, change().repo);
  const stage = () =>
    change().committed
      ? uiText("workspaceBranchChanges")
      : uiText(
          change().change === "untracked"
            ? "workspaceNew"
            : change().change === "conflicted"
              ? "workspaceConflict"
              : change().staged
                ? change().unstaged
                  ? "workspaceBoth"
                  : "workspaceStaged"
                : "workspaceUnstaged",
        );
  const mark = () =>
    ({
      modified: "M",
      added: "A",
      renamed: "R",
      deleted: "D",
      untracked: "?",
      conflicted: "U",
    })[change().change];
  const caption = () => changeCaption(change().path, change().repo);
  return (
    <View
      style={{
        ...row,
        alignItems: "center",
        minHeight: control.md,
        paddingRight: space[4],
        gap: space[4],
      }}
    >
      <View
        role={props.onOpen ? "button" : undefined}
        accessibilityLabel={
          change().committed ? stage() + " · " + full() : full()
        }
        tooltip={hint(
          categoryLabel(category()) +
            " · " +
            stage() +
            " · " +
            (change().from ? change().from + " → " : "") +
            full(),
          c,
        )}
        onPress={
          props.onOpen
            ? () => {
                cancelPrefetch();
                props.onOpen?.(change());
              }
            : undefined
        }
        onMouseEnter={schedulePrefetch}
        onMouseLeave={cancelPrefetch}
        onFocusIn={schedulePrefetch}
        onFocusOut={cancelPrefetch}
        hoverStyle={
          props.onOpen ? { backgroundColor: c().selectedSoft } : undefined
        }
        focusVisibleStyle={focusRing(c(), "inset")}
        style={{
          ...row,
          alignItems: "center",
          flex: 1,
          minWidth: 0,
          minHeight: control.md,
          gap: space[8],
          paddingLeft: space[12],
          paddingRight: space[4],
          cursor: props.onOpen ? "pointer" : "default",
        }}
      >
        <Icon
          name={categoryIcons[category()]}
          tone={change().staged ? "green" : "muted"}
          size={icon.md}
        />
        <Label
          variant="small"
          mono
          lines={1}
          style={{ flexShrink: 1, minWidth: 0 }}
        >
          {baseName(change().path)}
        </Label>
        <View
          style={{
            flex: 1,
            minWidth: 0,
            overflow: "hidden",
            flexDirection: "row",
            justifyContent: "flex-start",
          }}
        >
          <Label
            variant="caption"
            mono
            tone="muted"
            lines={1}
            style={{ flexShrink: 1 }}
          >
            {caption()}
          </Label>
        </View>
        <If when={change().staged}>
          <Label variant="caption" tone="muted" style={{ flexShrink: 0 }}>
            {stage()}
          </Label>
        </If>
        <View
          style={{
            ...row,
            alignItems: "center",
            gap: space[4],
            flexShrink: 0,
          }}
        >
          <If when={change().plus > 0}>
            <Label
              variant="caption"
              mono
              tone="green"
              style={{ flexShrink: 0 }}
            >
              {`+${counts().plus}`}
            </Label>
          </If>
          <If when={change().minus > 0}>
            <Label variant="caption" mono tone="red" style={{ flexShrink: 0 }}>
              {`−${counts().minus}`}
            </Label>
          </If>
          <View
            style={{
              width: space[16],
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
            }}
          >
            <Label
              mono
              variant="caption"
              weight={weight.medium}
              tone={
                mark() === "D" ? "red" : mark() === "A" ? "green" : "warning"
              }
            >
              {mark()}
            </Label>
          </View>
        </View>
      </View>
    </View>
  );
}

const normalComparisonStates = new Set<string>([
  "merged",
  "ahead",
  "same",
  "diverged",
  "equivalent",
  "detached",
]);

/** Short warning caption shown only when fetching failed or the comparison cannot be computed. */
function comparisonAlert(
  info: WorkspaceComparison,
): Parameters<typeof uiText>[0] | null {
  if (info.freshness === "failed") return "workspaceFetchFailed";
  if (normalComparisonStates.has(info.state)) return null;
  // Nothing failed: the branches merged each other's older tips, so there is no one base.
  if (info.state === "error" && info.cause === "crossed") {
    return "workspaceCrossed";
  }
  if (info.state === "missing") return "workspaceMissing";
  if (info.state === "unborn") return "workspaceUnborn";
  if (info.state === "unrelated") return "workspaceUnrelated";
  // A state a newer host knows and this one does not is said as unavailable: a word that is
  // not there would take the whole panel with it.
  return "workspaceCompareError";
}

type Section = ReturnType<WorkspaceState["sections"]>[number];

type SectionMatches = {
  section: Section;
  working: ChangeGroups<ListedChange>;
  committed: ChangeGroups<ListedChange>;
};

export type ChangesGroupOpen = {
  section: Section;
  committed: boolean;
  filter: ChangeFilter;
};

function Baseline(props: {
  section: Section;
  comparison: WorkspaceComparison;
  state: ChangesState;
}) {
  const host = useHost();
  const c = colors();
  const target = () => props.section.repo.target;
  const info = () => props.comparison;
  const failed = () => info().freshness === "failed";
  const name = () => info().target ?? uiText("workspaceSelectBranch");
  const busy = () => props.state.fetching(target());
  const syncingAny = () => Boolean(props.state.syncing?.(target()));
  const syncingRebase = () =>
    Boolean(props.state.syncing?.(target(), "rebase"));
  const syncingMerge = () => Boolean(props.state.syncing?.(target(), "merge"));
  const dirty = () => props.section.working.length > 0;
  const offline = () => host.state().status !== "open";
  const behind = () => info().behind ?? 0;
  const ahead = () => info().ahead ?? 0;
  const canSyncState = () => {
    const st = info().state;
    if (
      failed() ||
      !info().target ||
      st === "detached" ||
      st === "unborn" ||
      st === "unrelated" ||
      st === "missing" ||
      st === "error"
    )
      return false;
    return behind() > 0 || st === "diverged" || st === "equivalent";
  };
  const showSync = () =>
    host.can("taskWorkspace.syncBranch") &&
    Boolean(props.state.syncBranch) &&
    canSyncState();
  const isFastForwardOnly = () =>
    behind() > 0 &&
    ahead() === 0 &&
    info().state !== "diverged" &&
    info().state !== "equivalent";
  const comparisonNotice = () => comparisonAlert(info());
  const syncAlert = () => props.state.syncNotice?.(target());
  const selectedValue = () => (info().custom ? (info().target ?? "") : "");
  return (
    <View style={{ paddingHorizontal: space[8], gap: space[4] }}>
      <View style={{ ...row, alignItems: "center", gap: space[4] }}>
        <View style={{ flex: 1, minWidth: 0 }}>
          <LayoutSelect
            accessibilityLabel={uiText("workspaceBaseline")}
            searchable
            searchPlaceholder={uiText("workspaceSearchBranches")}
            searchAccessibilityLabel={uiText("workspaceSearchBranches")}
            emptyText={uiText("gitRemoteBranchesNoMatchTitle")}
            menuWidth={Math.min(
              branchMenuWidth,
              windowSize().width - space[16],
            )}
            offset={space[4]}
            cover={false}
            disabled={
              props.state.reading() ||
              syncingAny() ||
              (!info().custom && !info().branches.length)
            }
            items={[
              { value: "", title: uiText("workspaceAutomatic") },
              ...info().branches.map((value) => ({ value, title: value })),
            ]}
            value={selectedValue()}
            onChange={({ value }) =>
              void props.state.read({ target: target(), branch: value ?? "" })
            }
            renderItem={(item) => {
              const chosen = item.value === selectedValue();
              const isAutomatic = item.value === "";
              return (
                <>
                  <Label
                    variant="small"
                    mono={!isAutomatic}
                    weight={chosen ? weight.medium : undefined}
                    tone={isAutomatic && !chosen ? "muted" : undefined}
                    lines={1}
                    style={{ flex: 1, minWidth: 0 }}
                  >
                    {item.title}
                  </Label>
                  <View
                    style={{
                      width: icon.sm,
                      height: icon.sm,
                      alignItems: "center",
                      justifyContent: "center",
                      flexShrink: 0,
                    }}
                  >
                    <If when={chosen}>
                      <Icon name="check" size={icon.sm} />
                    </If>
                  </View>
                </>
              );
            }}
            trigger={
              <View
                hoverStyle={
                  canHover ? { backgroundColor: c().selectedSoft } : undefined
                }
                style={{
                  ...row,
                  alignItems: "center",
                  gap: space[4],
                  minHeight: control.sm,
                  minWidth: 0,
                  paddingHorizontal: space[4],
                  borderRadius: radius.md,
                  cursor: "pointer",
                }}
              >
                <Label variant="caption" tone="muted" style={{ flexShrink: 0 }}>
                  {uiText("workspaceBaseline")}
                </Label>
                <Label
                  variant="caption"
                  mono
                  lines={1}
                  style={{ flexShrink: 1, minWidth: 0 }}
                >
                  {name()}
                </Label>
                <Icon name="down" size={icon.sm} tone="muted" />
              </View>
            }
          />
        </View>
        <If when={!failed() && (ahead() > 0 || behind() > 0)}>
          <View
            style={{
              ...row,
              alignItems: "center",
              gap: space[4],
              flexShrink: 0,
            }}
          >
            <If when={ahead() > 0}>
              <Label variant="caption" mono tone="muted">
                {`↑${ahead()}`}
              </Label>
            </If>
            <If when={behind() > 0}>
              <Label variant="caption" mono tone="muted">
                {`↓${behind()}`}
              </Label>
            </If>
          </View>
        </If>
        <Button
          label={uiText("workspaceFetch")}
          tone="ghost"
          size={control.sm}
          labelVariant="caption"
          labelTone="muted"
          hoverTone="ink"
          busy={busy()}
          disabled={(props.state.reading() && !busy()) || syncingAny()}
          onPress={() => void props.state.fetchRemote(target())}
        />
      </View>
      <If when={comparisonNotice()}>
        {(key) => (
          <View style={{ paddingHorizontal: space[4] }}>
            <Label variant="caption" tone="warning">
              {uiText(key())}
            </Label>
          </View>
        )}
      </If>
      <If when={showSync()}>
        <View
          style={{
            ...row,
            alignItems: "center",
            flexWrap: "wrap",
            gap: space[4],
            paddingHorizontal: space[4],
            paddingTop: space[2],
          }}
        >
          <If
            when={isFastForwardOnly()}
            else={
              <>
                <Button
                  label={uiText("workspaceSyncRebase")}
                  tone="plain"
                  size={control.sm}
                  busy={syncingRebase()}
                  disabled={
                    offline() ||
                    dirty() ||
                    props.state.reading() ||
                    busy() ||
                    (syncingAny() && !syncingRebase())
                  }
                  tooltip={
                    dirty() ? uiText("workspaceSyncDirtyHint") : undefined
                  }
                  onPress={() =>
                    void props.state.syncBranch?.(
                      target(),
                      "rebase",
                      info().target ?? undefined,
                    )
                  }
                />
                <Button
                  label={uiText("workspaceSyncMerge")}
                  tone="ghost"
                  size={control.sm}
                  busy={syncingMerge()}
                  disabled={
                    offline() ||
                    dirty() ||
                    props.state.reading() ||
                    busy() ||
                    (syncingAny() && !syncingMerge())
                  }
                  tooltip={
                    dirty() ? uiText("workspaceSyncDirtyHint") : undefined
                  }
                  onPress={() =>
                    void props.state.syncBranch?.(
                      target(),
                      "merge",
                      info().target ?? undefined,
                    )
                  }
                />
              </>
            }
          >
            <Button
              label={uiText("workspaceSyncFastForward")}
              tone="plain"
              size={control.sm}
              busy={syncingRebase()}
              disabled={offline() || dirty() || props.state.reading() || busy()}
              tooltip={dirty() ? uiText("workspaceSyncDirtyHint") : undefined}
              onPress={() =>
                void props.state.syncBranch?.(
                  target(),
                  "rebase",
                  info().target ?? undefined,
                )
              }
            />
          </If>
          <If when={dirty()}>
            <Label variant="caption" tone="muted" style={{ flexShrink: 1 }}>
              {uiText("workspaceSyncDirtyHint")}
            </Label>
          </If>
        </View>
      </If>
      <If when={syncAlert()}>
        {(alert) => (
          <View role="alert" style={{ paddingHorizontal: space[4] }}>
            <Label variant="caption" tone={alert().tone}>
              {alert().text}
            </Label>
          </View>
        )}
      </If>
    </View>
  );
}

function Group(props: {
  state: ChangesState;
  section: Section;
  committed: boolean;
  items: ListedChange[];
  filter: ChangeFilter;
  onOpenCenter?: ((change: ListedChange) => void) | undefined;
  onOpenAllCenter?: ((group: ChangesGroupOpen) => void) | undefined;
}) {
  const host = useHost();
  const canDiff = () => host.can("taskWorkspace.diff");
  const filtering = () => isFilteringChanges(props.filter);
  const truncated = () =>
    props.committed
      ? props.section.answer?.comparison?.committed?.truncated
      : props.section.answer?.truncated;
  const label = () =>
    uiText(props.committed ? "workspaceBranchChanges" : "workspaceWorking") +
    " " +
    props.items.length +
    (!filtering() && truncated() ? "+" : "");
  const key = () =>
    JSON.stringify([props.section.repo.target, props.committed, filtering()]);
  const open = () => props.state.expanded(key());
  return (
    <If when={!filtering() || props.items.length > 0}>
      <View>
        <View
          style={{
            ...row,
            alignItems: "center",
            paddingLeft: space[12],
            paddingRight: space[8],
            minHeight: control.md,
          }}
        >
          <View
            role="button"
            accessibilityLabel={label()}
            onPress={() => props.state.toggle(key(), !open())}
            style={{
              ...row,
              flex: 1,
              alignItems: "center",
              gap: space[4],
              minHeight: control.md,
              cursor: "pointer",
            }}
          >
            <Icon
              name={open() ? "down" : "right"}
              size={icon.sm}
              tone="muted"
            />
            <Label variant="caption" weight={weight.medium} tone="muted">
              {label()}
            </Label>
          </View>
          <If when={props.items.length > 0 && canDiff()}>
            <Button
              label={uiText(
                filtering() ? "workspaceViewDiffs" : "workspaceViewAll",
              )}
              tone="ghost"
              size={control.sm}
              labelVariant="caption"
              labelTone="muted"
              hoverTone="ink"
              onPress={() => {
                const list = props.items;
                if (props.onOpenAllCenter) {
                  props.onOpenAllCenter({
                    section: props.section,
                    committed: props.committed,
                    filter: props.filter,
                  });
                } else if (list[0]) {
                  void props.state.openChange(list[0], {
                    items: list,
                    index: 0,
                  });
                }
              }}
            />
          </If>
        </View>
        <If when={open()}>
          <Each
            of={props.items}
            key={(change) =>
              change.path +
              "\0" +
              (change.committed ?? "") +
              "\0" +
              (change.from ?? "")
            }
          >
            {(change) => (
              <ChangeRow
                change={change()}
                onOpen={
                  canDiff()
                    ? (props.onOpenCenter ?? props.state.openChange)
                    : undefined
                }
                onPrefetch={props.state.prefetchDiff}
              />
            )}
          </Each>
          <If when={!filtering() && truncated()}>
            <Label
              variant="caption"
              tone="muted"
              style={{
                paddingHorizontal: space[12],
                paddingVertical: space[4],
              }}
            >
              {uiText("workspaceMoreChanges")}
            </Label>
          </If>
        </If>
      </View>
    </If>
  );
}

function Repository(props: {
  state: ChangesState;
  matches: SectionMatches;
  filter: ChangeFilter;
  onOpenCenter?: ((change: ListedChange) => void) | undefined;
  onOpenAllCenter?: ((group: ChangesGroupOpen) => void) | undefined;
}) {
  const c = colors();
  const section = () => props.matches.section;
  const info = () => section().answer?.comparison;
  return (
    <View
      style={{
        paddingVertical: space[4],
        gap: space[4],
        borderBottomWidth: props.state.many() ? border.hair : 0,
        borderColor: c().border,
      }}
    >
      <If when={props.state.many() || !section().answer}>
        <View
          style={{
            ...row,
            paddingHorizontal: space[12],
            gap: space[8],
            alignItems: "center",
            minHeight: control.md,
          }}
        >
          <Label
            variant="small"
            weight={weight.strong}
            lines={1}
            style={{ flexShrink: 1 }}
          >
            {section().repo.label}
          </Label>
          <Icon name="gitBranch" size={icon.sm} tone="muted" />
          <View
            tooltip={
              section().answer?.path
                ? hint(section().answer!.path, c)
                : undefined
            }
            style={{ flex: 1, minWidth: 0 }}
          >
            <Label variant="small" mono lines={1}>
              {section().answer?.branch ??
                (section().answer ? "HEAD" : uiText("workspaceUnavailable"))}
            </Label>
          </View>
          <PullRequestBadge
            pr={props.state.pullRequest(section().repo.target)}
          />
        </View>
      </If>
      <If when={info()}>
        {(comparison) => (
          <Baseline
            state={props.state}
            section={section()}
            comparison={comparison()}
          />
        )}
      </If>
      <If when={section().answer}>
        <Group
          state={props.state}
          section={section()}
          committed={false}
          items={props.matches.working[props.filter.category]}
          filter={props.filter}
          onOpenCenter={props.onOpenCenter}
          onOpenAllCenter={props.onOpenAllCenter}
        />
        <If when={info()?.committed}>
          <Group
            state={props.state}
            section={section()}
            committed
            items={props.matches.committed[props.filter.category]}
            filter={props.filter}
            onOpenCenter={props.onOpenCenter}
            onOpenAllCenter={props.onOpenAllCenter}
          />
        </If>
      </If>
    </View>
  );
}

function ChangesSearchToggle(props: { open: boolean; onToggle: () => void }) {
  return (
    <Button
      label={uiText("workspaceSearchChanges")}
      tooltip={uiText("workspaceSearchChanges")}
      icon="search"
      iconOnly
      tone="ghost"
      size={control.sm}
      iconSize={icon.sm}
      labelTone={props.open ? "ink" : "muted"}
      hoverTone="ink"
      selected={props.open}
      expanded={props.open}
      iconTestID="workspace-changes-search"
      onPress={props.onToggle}
    />
  );
}

export function ChangesPane(props: {
  state: ChangesState;
  onOpenCenter?: ((change: ListedChange) => void) | undefined;
  onOpenAllCenter?: ((group: ChangesGroupOpen) => void) | undefined;
}) {
  const c = colors();
  const searchOpen = signal(false);
  const selection = props.state.changesFilter;
  const query = computed(() => selection().query);
  const setQuery = (value: string): void =>
    selection.update((prev) => ({ ...prev, query: value }));
  const searchVisible = () => searchOpen() || query().length > 0;
  const closeSearch = () => {
    setQuery("");
    searchOpen.set(false);
  };
  const toggleSearch = () => {
    if (searchVisible()) closeSearch();
    else searchOpen.set(true);
  };
  const currentStatus = () =>
    props.state.activeStatus() ?? props.state.status();
  const hasEntries = () =>
    props.state
      .sections()
      .some((s) => s.answer?.comparison || s.working.length || !s.answer);
  const showSearch = () => !props.state.gitless() && hasEntries();
  const hasBranchActions = () =>
    (!props.state.plain() && props.state.pullRequest() !== null) ||
    showSearch();
  // Keep the full section for branch actions, including the dirty-worktree check.
  const matches = computed(() =>
    props.state
      .sections()
      .filter((s) => s.answer?.isGit !== false)
      .map((section) => ({
        section,
        working: groupChanges(section.working, query(), section.repo.label),
        committed: groupChanges(section.committed, query(), section.repo.label),
      })),
  );
  const groups = computed(() =>
    matches().flatMap((m) => [m.working, m.committed]),
  );
  const truncated = () =>
    matches().some(
      ({ section }) =>
        section.answer?.truncated ||
        section.answer?.comparison?.committed?.truncated,
    );
  const hasChanges = () =>
    matches().some(
      ({ section }) => section.working.length || section.committed.length,
    );
  const filter = computed<ChangeFilter>(() =>
    hasChanges()
      ? { category: selection().category, query: query().trim() }
      : allChanges,
  );
  const options = computed(() =>
    categoryOptions(groups(), filter().category, truncated()),
  );
  const noMatches = () =>
    isFilteringChanges(filter()) &&
    !groups().some((group) => group[filter().category].length > 0);
  return (
    <View style={{ ...grow, minHeight: 0 }}>
      <If when={!props.state.many()}>
        <View
          style={{
            ...row,
            alignItems: "center",
            gap: space[8],
            minHeight: space[32],
            paddingLeft: space[12],
            paddingRight: space[4],
            paddingVertical: space[4],
            flexShrink: 0,
          }}
        >
          <Icon
            name={props.state.plain() ? "folder" : "gitBranch"}
            size={icon.md}
            tone="muted"
          />
          <View
            tooltip={
              currentStatus()?.path ? hint(currentStatus()!.path, c) : undefined
            }
            style={{ flex: 1, minWidth: 0 }}
          >
            <Label variant="small" mono weight={weight.medium} lines={1}>
              {branchWords(currentStatus())}
            </Label>
          </View>
          <If when={hasBranchActions()}>
            <View
              style={{
                ...row,
                alignItems: "center",
                gap: space[4],
                flexShrink: 0,
              }}
            >
              <If when={!props.state.plain()}>
                <PullRequestBadge pr={props.state.pullRequest()} />
              </If>
              <If when={showSearch()}>
                <ChangesSearchToggle
                  open={searchVisible()}
                  onToggle={toggleSearch}
                />
              </If>
            </View>
          </If>
        </View>
      </If>
      <If
        when={!props.state.gitless()}
        else={
          <EmptyState
            testID="workspace-not-git"
            size="page"
            status="empty"
            loading={null}
            error={null}
            announce
            empty={{
              title: uiText("workspaceNotRepository"),
              description: uiText("workspaceNotRepositoryHint"),
            }}
          />
        }
      >
        <If
          when={hasEntries()}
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
          <If when={options().length > 0 || props.state.many()}>
            <View
              style={{
                ...row,
                alignItems: "center",
                gap: space[4],
                minHeight: space[32],
                paddingLeft: space[8],
                paddingRight: space[4],
                paddingVertical: space[2],
                flexShrink: 0,
              }}
            >
              <View style={{ flex: 1, minWidth: 0 }}>
                <If when={options().length > 0}>
                  <ChangeCategories
                    options={options()}
                    value={filter().category}
                    onChange={(category) =>
                      selection.update((prev) => ({ ...prev, category }))
                    }
                  />
                </If>
              </View>
              <If when={props.state.many()}>
                <ChangesSearchToggle
                  open={searchVisible()}
                  onToggle={toggleSearch}
                />
              </If>
            </View>
          </If>
          <If when={searchVisible()}>
            <ChangesSearchBar
              value={query()}
              onChange={setQuery}
              onClose={closeSearch}
            />
          </If>
          <If
            when={truncated() && isFilteringChanges(filter()) && !noMatches()}
          >
            <Label
              variant="caption"
              tone="muted"
              style={{ paddingHorizontal: space[12] }}
            >
              {uiText("workspaceMoreChanges")}
            </Label>
          </If>
          <SmoothScroll style={{ ...grow, minHeight: 0 }} scrollbar={false}>
            <If when={noMatches()}>
              <NoMatchingChanges
                size="row"
                truncated={truncated()}
                clear={() => {
                  selection.set(allChanges);
                  searchOpen.set(false);
                }}
              />
            </If>
            <Each
              of={matches()}
              key={(match) => JSON.stringify(match.section.repo.target)}
            >
              {(match) => (
                <Repository
                  state={props.state}
                  matches={match()}
                  filter={filter()}
                  onOpenCenter={props.onOpenCenter}
                  onOpenAllCenter={props.onOpenAllCenter}
                />
              )}
            </Each>
          </SmoothScroll>
        </If>
      </If>
    </View>
  );
}

/** Mounted only while open so Escape closes the search bar without blocking outer overlays. */
function ChangesSearchBar(props: {
  value: string;
  onChange: (value: string) => void;
  onClose: () => void;
}) {
  createDismissable({ onDismiss: props.onClose });
  return (
    <View
      style={{
        paddingHorizontal: space[8],
        paddingBottom: space[8],
        flexShrink: 0,
      }}
    >
      <SearchField
        label={uiText("workspaceFilterChanges")}
        placeholder={uiText("workspaceFilterChanges")}
        compact
        autoFocus
        value={props.value}
        onChange={props.onChange}
      />
    </View>
  );
}
