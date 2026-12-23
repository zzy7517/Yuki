/*
 * The Files tab's body: every file of the workspace, by its path from its root, and a
 * collapsible filter toggled from the header. It needs no git: a plain folder's files are
 * listed as a repository's, and each opens on its words (`workspace-state.ts`'s `open`).
 */
import { cleanup, computed, effect, signal, View } from "nsh";
import {
  Button,
  colors,
  focusRing,
  grow,
  Icon,
  Label,
  row,
} from "../../components";
import { EmptyState } from "../../components/empty-state";
import { control, icon, space, weight } from "../../components/tokens";
import { uiText } from "../../i18n";
import { SearchField } from "../../ui";
import { createDismissable } from "../../ui/behaviors";
import { hint } from "../../ui/tooltip";
import { failedWords, readingWords } from "./workspace-failure";
import { type ListState, WorkspaceList } from "./workspace-list";
import type { WorkspaceState } from "./workspace-state";
import { baseName, treeOf } from "./workspace-tree";

export type FilesState = ListState &
  Pick<
    WorkspaceState,
    | "files"
    | "filesFailure"
    | "open"
    | "partial"
    | "query"
    | "readFiles"
    | "reading"
    | "refresh"
    | "shown"
  > &
  Partial<Pick<WorkspaceState, "prefetchFile">>;

const PREFETCH_HOVER_MS = 60;

/** One file of the workspace's tree, by its path from the root. */
function PathRow(props: {
  path: string;
  depth: number;
  onOpen: (path: string) => void;
  onPrefetch?: ((path: string) => void) | undefined;
}) {
  const c = colors();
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
    const targetPath = props.path;
    timer = setTimeout(() => {
      timer = undefined;
      props.onPrefetch?.(targetPath);
    }, PREFETCH_HOVER_MS);
  };
  // Recycled List cells swap `props.path` in place; cancel any hover timer from the prior row.
  effect(() => {
    props.path;
    cancelPrefetch();
  });
  cleanup(cancelPrefetch);
  return (
    <View
      style={{
        ...row,
        alignItems: "center",
        minHeight: control.md,
        paddingLeft: space[8] + Math.min(props.depth, 8) * space[16],
        paddingRight: space[4],
        gap: space[4],
      }}
    >
      <View
        role="button"
        accessibilityLabel={props.path}
        onPress={() => {
          cancelPrefetch();
          props.onOpen(props.path);
        }}
        onMouseEnter={schedulePrefetch}
        onMouseLeave={cancelPrefetch}
        onFocusIn={schedulePrefetch}
        onFocusOut={cancelPrefetch}
        hoverStyle={{ backgroundColor: c().selectedSoft }}
        focusVisibleStyle={focusRing(c(), "inset")}
        style={{
          ...row,
          alignItems: "center",
          flex: 1,
          minWidth: 0,
          minHeight: control.md,
          gap: space[8],
          paddingRight: space[4],
          cursor: "pointer",
        }}
      >
        <Icon name="file" size={icon.md} tone="muted" />
        <Label variant="small" mono lines={1} style={{ flex: 1, minWidth: 0 }}>
          {baseName(props.path)}
        </Label>
      </View>
    </View>
  );
}

/** The Files tab: concise repo header with on-demand search and refresh, over the file tree. */
export function FilesPane(props: {
  state: FilesState;
  repoTitle?: string | undefined;
  repoPath?: string | undefined;
  onOpenCenter?: ((path: string) => void) | undefined;
}) {
  const state = props.state;
  const c = colors();
  const tree = computed(() => treeOf(state.shown().map((path) => ({ path }))));
  const searchOpen = signal(false);
  const searchVisible = () => searchOpen() || state.query().length > 0;
  const heading = () => {
    if (props.repoTitle) return props.repoTitle;
    const raw = (props.repoPath ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
    return raw ? baseName(raw) || raw : uiText("workspaceFilesTab");
  };
  const closeSearch = () => {
    state.query.set("");
    searchOpen.set(false);
  };
  return (
    <View style={{ ...grow, minHeight: 0 }}>
      <View
        style={{
          ...row,
          alignItems: "center",
          gap: space[4],
          minHeight: space[32],
          paddingLeft: space[12],
          paddingRight: space[4],
          paddingVertical: space[4],
          flexShrink: 0,
        }}
      >
        <View
          tooltip={props.repoPath ? hint(props.repoPath, c) : undefined}
          style={{ flex: 1, minWidth: 0 }}
        >
          <Label variant="small" weight={weight.strong} lines={1}>
            {heading()}
          </Label>
        </View>
        <Button
          label={uiText("workspaceSearchFiles")}
          tooltip={uiText("workspaceSearchFiles")}
          icon="search"
          iconOnly
          tone="ghost"
          size={control.sm}
          iconSize={icon.sm}
          labelTone={searchVisible() ? "ink" : "muted"}
          hoverTone="ink"
          selected={searchVisible()}
          expanded={searchVisible()}
          iconTestID="workspace-files-search"
          onPress={() => {
            if (searchVisible()) closeSearch();
            else searchOpen.set(true);
          }}
        />
        <Button
          label={uiText("workspaceRefresh")}
          tooltip={uiText("workspaceRefresh")}
          icon="refresh"
          iconOnly
          spinIcon
          busy={state.reading()}
          tone="ghost"
          size={control.sm}
          iconSize={icon.sm}
          labelTone="muted"
          hoverTone="ink"
          iconTestID="workspace-refresh"
          onPress={() =>
            void state.refresh({ includeFiles: true, refreshPr: true })
          }
        />
      </View>
      <If when={searchVisible()}>
        <FilesSearchBar
          value={state.query()}
          onChange={state.query.set}
          onClose={closeSearch}
        />
      </If>
      <If
        when={state.files() === undefined && state.filesFailure() === undefined}
      >
        <EmptyState
          size="page"
          status="loading"
          loading={readingWords()}
          error={null}
          empty={{ title: failedWords() }}
        />
      </If>
      <If
        when={state.files() === undefined && state.filesFailure() !== undefined}
      >
        <EmptyState
          size="page"
          status="error"
          loading={null}
          error={{
            title: failedWords(),
            retry: () => void state.readFiles(),
            problem: state.filesFailure(),
          }}
          empty={{ title: failedWords() }}
        />
      </If>
      <If when={state.files() !== undefined && state.shown().length === 0}>
        <EmptyState
          size="page"
          status="empty"
          loading={null}
          error={null}
          announce
          empty={{
            title: uiText(
              state.query().trim() === ""
                ? "workspaceNoFiles"
                : "workspaceNoFilesMatch",
            ),
          }}
        />
      </If>
      <If when={state.partial()}>
        <Label
          variant="caption"
          tone="muted"
          style={{ paddingHorizontal: space[12], paddingBottom: space[4] }}
        >
          {uiText("workspacePartial")}
        </Label>
      </If>
      <If when={state.shown().length > 0}>
        <WorkspaceList
          state={state}
          tab="files"
          nodes={tree()}
          query={state.query}
          render={(node, depth) => (
            <PathRow
              path={node().path}
              depth={depth()}
              onOpen={
                props.onOpenCenter ?? ((path) => void state.open(path, null))
              }
              onPrefetch={state.prefetchFile}
            />
          )}
        />
      </If>
    </View>
  );
}

/** Mounted only while open so Escape closes the search bar without blocking outer overlays. */
function FilesSearchBar(props: {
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
        label={uiText("workspaceFilterFiles")}
        placeholder={uiText("workspaceFilterFiles")}
        compact
        autoFocus
        value={props.value}
        onChange={props.onChange}
        onKeyDown={(event) => {
          if (event.key === "Escape") props.onClose();
        }}
      />
    </View>
  );
}
