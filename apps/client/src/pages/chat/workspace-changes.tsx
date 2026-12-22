/*
 * The Changes tab: one flat row per changed file. The file's name leads, then a smaller path,
 * then the lines it gained and lost. A folder is not a row. The files tab keeps its tree.
 */
import type { ListedChange } from "./workspace-state";
import type { WorkspaceComparison } from "@yuki/client-contracts";
import { LayoutSelect } from "../../ui";
import { cleanup, View } from "nsh";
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
import { control, icon, space, weight } from "../../components/tokens";
import { hint } from "../../ui/tooltip";
import { uiText } from "../../i18n";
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
  | "gitless"
  | "many"
  | "openChange"
  | "read"
  | "reading"
  | "sections"
  | "toggle"
> &
  Partial<Pick<WorkspaceState, "prefetchDiff">>;

const PREFETCH_HOVER_MS = 60;

/** One changed file: its name, the path behind it, and the lines it gained and lost. */
function ChangeRow(props: {
  change: ListedChange;
  onOpen: (change: ListedChange) => void;
  onPrefetch?: ((change: ListedChange) => void) | undefined;
}) {
  const c = colors();
  const change = props.change;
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
      props.onPrefetch?.(change);
    }, PREFETCH_HOVER_MS);
  };
  cleanup(cancelPrefetch);
  const counts = countsOf(change);
  const full = changeFullPath(change.path, change.repo);
  const stage = change.committed
    ? uiText("workspaceBranchChanges")
    : uiText(
        change.change === "untracked"
          ? "workspaceNew"
          : change.change === "conflicted"
            ? "workspaceConflict"
            : change.staged
              ? change.unstaged
                ? "workspaceBoth"
                : "workspaceStaged"
              : "workspaceUnstaged",
      );
  const mark = {
    modified: "M",
    added: "A",
    renamed: "R",
    deleted: "D",
    untracked: "?",
    conflicted: "U",
  }[change.change];
  const caption = changeCaption(change.path, change.repo);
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
        accessibilityLabel={change.committed ? stage + " · " + full : full}
        tooltip={hint(
          stage + " · " + (change.from ? change.from + " → " : "") + full,
          c,
        )}
        onPress={() => {
          cancelPrefetch();
          props.onOpen(change);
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
          tone={change.staged ? "green" : "muted"}
          size={icon.md}
        />
        <Label
          variant="small"
          mono
          lines={1}
          style={{ flexShrink: 1, minWidth: 0 }}
        >
          {baseName(change.path)}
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
            {caption}
          </Label>
        </View>
        <If when={change.staged}>
          <Label variant="caption" tone="muted">
            {stage}
          </Label>
        </If>
        <If when={change.plus > 0}>
          <Label variant="caption" mono tone="green" style={{ flexShrink: 0 }}>
            {`+${counts.plus}`}
          </Label>
        </If>
        <If when={change.minus > 0}>
          <Label variant="caption" mono tone="red" style={{ flexShrink: 0 }}>
            {`−${counts.minus}`}
          </Label>
        </If>
        <Label
          mono
          variant="caption"
          tone={mark === "D" ? "red" : mark === "A" ? "green" : "warning"}
        >
          {mark}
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
  const { section, comparison: info, state } = props;
  const target = section.repo.target;
  const failed = info.freshness === "failed";
  const name = info.target ?? uiText("workspaceSelectBranch");
  return (
    <View style={{ paddingHorizontal: space[8], gap: space[4] }}>
      <View style={{ ...row, alignItems: "center", gap: space[8] }}>
        <View style={{ flex: 1, minWidth: 0 }}>
          <LayoutSelect
            accessibilityLabel={uiText("workspaceBaseline")}
            searchable={info.branches.length > 10}
            searchPlaceholder={uiText("search")}
            searchAccessibilityLabel={uiText("search")}
            cover={false}
            disabled={
              state.reading() || (!info.custom && !info.branches.length)
            }
            items={[
              { value: "", title: uiText("workspaceAutomatic") },
              ...info.branches.map((value) => ({ value, title: value })),
            ]}
            value={info.custom ? (info.target ?? "") : ""}
            onChange={({ value }) =>
              void state.read({ target, branch: value ?? "" })
            }
            trigger={
              <View
                style={{
                  ...row,
                  alignItems: "center",
                  gap: space[4],
                  minHeight: control.md,
                }}
              >
                <Label variant="caption" tone="muted">
                  {uiText("workspaceBaseline")}
                </Label>
                <Label variant="small" mono lines={1} style={{ flexShrink: 1 }}>
                  {name}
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
          disabled={state.reading()}
          onPress={() => void state.read({ target, fetch: true })}
        />
      </View>
      <Label variant="caption" tone={failed ? "warning" : "muted"}>
        {(info.targetOid?.slice(0, 8) ?? "") +
          "  " +
          uiText(
            failed
              ? "workspaceFetchFailed"
              : info.freshness === "fetched"
                ? "workspaceFetched"
                : "workspaceCached",
          )}
      </Label>
      <If when={!failed}>
        <Label
          variant="caption"
          tone={
            info.state === "merged"
              ? "green"
              : info.committed
                ? "muted"
                : "warning"
          }
        >
          {uiText(comparisonWord(info))}
        </Label>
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
  const { state, section, committed } = props;
  const items = committed ? section.committed : section.working;
  const truncated = committed
    ? section.answer?.comparison?.committed?.truncated
    : section.answer?.truncated;
  const label =
    uiText(committed ? "workspaceBranchChanges" : "workspaceWorking") +
    " " +
    items.length +
    (truncated ? "+" : "");
  const key = JSON.stringify([section.repo.target, committed]);
  const open = () => state.expanded(key);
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
          accessibilityLabel={label}
          onPress={() => state.toggle(key, !open())}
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
            {label}
          </Label>
        </View>
        <If when={items.length > 0}>
          <Button
            label={uiText("workspaceViewAll")}
            tone="ghost"
            size={control.sm}
            onPress={() =>
              props.onOpenAllCenter
                ? props.onOpenAllCenter({ section, committed, items })
                : void state.openChange(items[0]!, { items, index: 0 })
            }
          />
        </If>
      </View>
      <If when={open()}>
        <Each of={items}>
          {(change) => (
            <ChangeRow
              change={change()}
              onOpen={props.onOpenCenter ?? state.openChange}
              onPrefetch={state.prefetchDiff}
            />
          )}
        </Each>
        <If when={truncated}>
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
  const { section, state } = props;
  const c = colors();
  const info = section.answer?.comparison;
  return (
    <View
      style={{
        paddingVertical: space[8],
        gap: space[4],
        borderBottomWidth: 1,
        borderColor: c().border,
      }}
    >
      <If when={state.many() || !section.answer}>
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
            {section.repo.label}
          </Label>
          <Icon name="gitBranch" size={icon.sm} tone="muted" />
          <Label variant="small" mono lines={1} style={{ flexShrink: 1 }}>
            {section.answer?.branch ??
              (section.answer ? "HEAD" : uiText("workspaceUnavailable"))}
          </Label>
        </View>
      </If>
      <If when={info}>
        <Baseline state={state} section={section} comparison={info!} />
      </If>
      <If when={section.answer}>
        <Group
          state={state}
          section={section}
          committed={false}
          onOpenCenter={props.onOpenCenter}
          onOpenAllCenter={props.onOpenAllCenter}
        />
        <If when={info?.committed}>
          <Group
            state={state}
            section={section}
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
  const state = props.state;
  return (
    <If
      when={!state.gitless()}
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
        when={state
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
          <Each of={state.sections().filter((s) => s.answer?.isGit !== false)}>
            {(section) => (
              <Repository
                state={state}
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
