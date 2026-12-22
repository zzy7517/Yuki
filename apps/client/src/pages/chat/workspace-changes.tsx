/*
 * The Changes tab: one flat row per changed file. The file's name leads, then a smaller path,
 * then the lines it gained and lost. A folder is not a row. The files tab keeps its tree.
 */
import type { ListedChange } from "./workspace-state";
import type { WorkspaceComparison } from "@yuki/client-contracts";
import { LayoutSelect } from "../../ui";
import { cleanup, View, windowSize } from "nsh";
import {
  Button,
  Icon,
  colors,
  focusRing,
  grow,
  Label,
  row,
  SmoothScroll,
} from "../../components";
import { EmptyState } from "../../components/empty-state";
import { canHover } from "../../components/menu";
import { control, icon, radius, space, weight } from "../../components/tokens";
import { hint } from "../../ui/tooltip";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import type { WorkspaceState } from "./workspace-state";
import {
  baseName,
  changeCaption,
  changeFullPath,
  countsOf,
} from "./workspace-tree";

export type ChangesState = Pick<
  WorkspaceState,
  | "expanded"
  | "fetchRemote"
  | "fetching"
  | "gitless"
  | "many"
  | "openChange"
  | "read"
  | "reading"
  | "sections"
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

/** One changed file: its name, the path behind it, and the lines it gained and lost. */
function ChangeRow(props: {
  change: ListedChange;
  onOpen: (change: ListedChange) => void;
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
    if (!props.onPrefetch) return;
    cancelPrefetch();
    timer = setTimeout(() => {
      timer = undefined;
      props.onPrefetch?.(change());
    }, PREFETCH_HOVER_MS);
  };
  cleanup(cancelPrefetch);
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
        minHeight: space[32],
        paddingRight: space[4],
        gap: space[4],
      }}
    >
      <View
        role="button"
        accessibilityLabel={
          change().committed ? stage() + " · " + full() : full()
        }
        tooltip={hint(
          stage() +
            " · " +
            (change().from ? change().from + " → " : "") +
            full(),
          c,
        )}
        onPress={() => {
          cancelPrefetch();
          props.onOpen(change());
        }}
        onMouseEnter={schedulePrefetch}
        onMouseLeave={cancelPrefetch}
        onFocusIn={schedulePrefetch}
        onFocusOut={cancelPrefetch}
        hoverStyle={{ backgroundColor: c().selected }}
        focusVisibleStyle={focusRing(c())}
        style={{
          ...row,
          alignItems: "center",
          flex: 1,
          minWidth: 0,
          minHeight: space[32],
          gap: space[8],
          paddingLeft: space[8],
          paddingRight: space[4],
          cursor: "pointer",
        }}
      >
        <Icon
          name="file"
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
          <Label variant="caption" tone="muted">
            {stage()}
          </Label>
        </If>
        <If when={change().plus > 0}>
          <Label variant="caption" mono tone="green" style={{ flexShrink: 0 }}>
            {`+${counts().plus}`}
          </Label>
        </If>
        <If when={change().minus > 0}>
          <Label variant="caption" mono tone="red" style={{ flexShrink: 0 }}>
            {`−${counts().minus}`}
          </Label>
        </If>
        <Label
          mono
          variant="caption"
          tone={mark() === "D" ? "red" : mark() === "A" ? "green" : "warning"}
        >
          {mark()}
        </Label>
      </View>
    </View>
  );
}

const states = {
  merged: "workspaceMerged",
  ahead: "workspaceAhead",
  same: "workspaceSame",
  diverged: "workspaceDiverged",
  equivalent: "workspaceEquivalent",
  missing: "workspaceMissing",
  detached: "workspaceDetached",
  unborn: "workspaceUnborn",
  unrelated: "workspaceUnrelated",
  error: "workspaceCompareError",
} as const;

/** What the comparison says of itself, in the page's words. */
function comparisonWord(
  info: WorkspaceComparison,
): Parameters<typeof uiText>[0] {
  // Nothing failed: the branches merged each other's older tips, so there is no one base.
  if (info.state === "error" && info.cause === "crossed")
    return "workspaceCrossed";
  // A state a newer host knows and this one does not is said as unavailable: a word that is
  // not there would take the whole panel with it.
  return (
    (
      states as Partial<
        Record<WorkspaceComparison["state"], Parameters<typeof uiText>[0]>
      >
    )[info.state] ?? "workspaceCompareError"
  );
}

type Section = ReturnType<WorkspaceState["sections"]>[number];

export type ChangesGroupOpen = {
  section: Section;
  committed: boolean;
  items: ListedChange[];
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
  const countsCaption = () => {
    if (failed()) return "";
    if (behind() > 0 && ahead() > 0) {
      return uiText("workspaceSyncCountsDiverged", {
        ahead: ahead(),
        behind: behind(),
      });
    }
    if (behind() > 0) {
      return uiText("workspaceSyncCountsBehind", { behind: behind() });
    }
    return "";
  };
  const syncAlert = () => props.state.syncNotice?.(target());
  const selectedValue = () => (info().custom ? (info().target ?? "") : "");
  return (
    <View style={{ paddingHorizontal: space[8], gap: space[4] }}>
      <View style={{ ...row, alignItems: "center", gap: space[8] }}>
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
                  minHeight: control.md,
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
                  variant="small"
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
        <Button
          label={uiText("workspaceFetch")}
          tone="ghost"
          size={control.sm}
          busy={busy()}
          disabled={(props.state.reading() && !busy()) || syncingAny()}
          onPress={() => void props.state.fetchRemote(target())}
        />
      </View>
      <Label variant="caption" tone={failed() ? "warning" : "muted"}>
        {(info().targetOid?.slice(0, 8) ?? "") +
          "  " +
          uiText(
            failed()
              ? "workspaceFetchFailed"
              : info().freshness === "fetched"
                ? "workspaceFetched"
                : "workspaceCached",
          )}
      </Label>
      <If when={!failed()}>
        <Label
          variant="caption"
          tone={
            info().state === "merged" && behind() === 0
              ? "green"
              : info().committed
                ? "muted"
                : "warning"
          }
        >
          {uiText(comparisonWord(info())) +
            (countsCaption() ? ` · ${countsCaption()}` : "")}
        </Label>
      </If>
      <If when={showSync()}>
        <View
          style={{
            ...row,
            alignItems: "center",
            flexWrap: "wrap",
            gap: space[4],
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
          <View role="alert">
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
  onOpenCenter?: ((change: ListedChange) => void) | undefined;
  onOpenAllCenter?: ((group: ChangesGroupOpen) => void) | undefined;
}) {
  const items = () =>
    props.committed ? props.section.committed : props.section.working;
  const truncated = () =>
    props.committed
      ? props.section.answer?.comparison?.committed?.truncated
      : props.section.answer?.truncated;
  const label = () =>
    uiText(props.committed ? "workspaceBranchChanges" : "workspaceWorking") +
    " " +
    items().length +
    (truncated() ? "+" : "");
  const key = () =>
    JSON.stringify([props.section.repo.target, props.committed]);
  const open = () => props.state.expanded(key());
  return (
    <View>
      <View
        style={{
          ...row,
          alignItems: "center",
          paddingHorizontal: space[8],
          minHeight: space[32],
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
            minHeight: space[32],
            cursor: "pointer",
          }}
        >
          <Icon name={open() ? "down" : "right"} size={icon.sm} tone="muted" />
          <Label variant="small" weight={weight.strong} tone="muted">
            {label()}
          </Label>
        </View>
        <If when={items().length > 0}>
          <Button
            label={uiText("workspaceViewAll")}
            tone="ghost"
            size={control.sm}
            onPress={() => {
              const list = items();
              if (props.onOpenAllCenter) {
                props.onOpenAllCenter({
                  section: props.section,
                  committed: props.committed,
                  items: list,
                });
              } else if (list[0]) {
                void props.state.openChange(list[0], { items: list, index: 0 });
              }
            }}
          />
        </If>
      </View>
      <If when={open()}>
        <Each
          of={items()}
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
              onOpen={props.onOpenCenter ?? props.state.openChange}
              onPrefetch={props.state.prefetchDiff}
            />
          )}
        </Each>
        <If when={truncated()}>
          <Label variant="caption" tone="muted" style={{ padding: space[8] }}>
            {uiText("workspaceMoreChanges")}
          </Label>
        </If>
      </If>
    </View>
  );
}

function Repository(props: {
  state: ChangesState;
  section: Section;
  onOpenCenter?: ((change: ListedChange) => void) | undefined;
  onOpenAllCenter?: ((group: ChangesGroupOpen) => void) | undefined;
}) {
  const c = colors();
  const section = () => props.section;
  const info = () => section().answer?.comparison;
  return (
    <View
      style={{
        paddingVertical: space[8],
        gap: space[4],
        borderBottomWidth: 1,
        borderColor: c().border,
      }}
    >
      <If when={props.state.many() || !section().answer}>
        <View
          style={{
            ...row,
            paddingHorizontal: space[8],
            gap: space[8],
            alignItems: "center",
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
          <Label variant="small" mono lines={1} style={{ flexShrink: 1 }}>
            {section().answer?.branch ??
              (section().answer ? "HEAD" : uiText("workspaceUnavailable"))}
          </Label>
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
          onOpenCenter={props.onOpenCenter}
          onOpenAllCenter={props.onOpenAllCenter}
        />
        <If when={info()?.committed}>
          <Group
            state={props.state}
            section={section()}
            committed
            onOpenCenter={props.onOpenCenter}
            onOpenAllCenter={props.onOpenAllCenter}
          />
        </If>
      </If>
    </View>
  );
}

export function ChangesPane(props: {
  state: ChangesState;
  onOpenCenter?: ((change: ListedChange) => void) | undefined;
  onOpenAllCenter?: ((group: ChangesGroupOpen) => void) | undefined;
}) {
  return (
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
        when={props.state
          .sections()
          .some((s) => s.answer?.comparison || s.working.length || !s.answer)}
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
        <SmoothScroll style={{ ...grow, minHeight: 0 }} scrollbar={false}>
          <Each
            of={props.state.sections().filter((s) => s.answer?.isGit !== false)}
            key={(section) => JSON.stringify(section.repo.target)}
          >
            {(section) => (
              <Repository
                state={props.state}
                section={section()}
                onOpenCenter={props.onOpenCenter}
                onOpenAllCenter={props.onOpenAllCenter}
              />
            )}
          </Each>
        </SmoothScroll>
      </If>
    </If>
  );
}
