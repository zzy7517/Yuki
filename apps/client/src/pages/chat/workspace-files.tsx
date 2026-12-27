/*
 * The Files tab's body: every file of the workspace, by its path from its root, and a
 * collapsible filter toggled from the header. It needs no git: a plain folder's files are
 * listed as a repository's, and each opens on its words (`workspace-state.ts`'s `open`).
 */
import { cleanup, computed, effect, signal, View, type JSX } from "nsh";

import { EmptyState } from "../../components/empty-state";

import { uiText } from "../../i18n";
import {
  SearchField,
  Button,
  colors,
  focusRing,
  grow,
  Label,
  row,
  Screen,
  control,
  icon,
  space,
  weight,
  Segmented,
  hint,
} from "../../ui";
import { createDismissable } from "../../ui/behaviors";
import {
  bindWorkspaceShortcut,
  shortcutHint,
} from "../../ui/behaviors/workspace-shortcuts";

import { createCodeSearch, SearchResults } from "./workspace-search";

import { failedWords, readingWords } from "./workspace-failure";
import {
  type ListState,
  TreeEntryName,
  treeRowStyle,
  WorkspaceList,
} from "./workspace-list";
import type { WorkspaceState } from "./workspace-state";
import { baseName, treeOf } from "./workspace-tree";

export type FilesState = ListState &
  Pick<
    WorkspaceState,
    | "files"
    | "canSearch"
    | "search"
    | "searchScope"
    | "goTo"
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
}): JSX.Element {
  const c = colors();
  const layout = Screen();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancelPrefetch = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  const schedulePrefetch = (): void => {
    if (!props.onPrefetch) {
      return;
    }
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
      style={treeRowStyle(layout(), props.depth, "file")}
    >
      <TreeEntryName kind="file" name={baseName(props.path)} />
    </View>
  );
}

/** The Files tab: concise repo header with on-demand search and refresh, over the file tree. */
export function FilesPane(props: {
  state: FilesState;
  repoTitle?: string | undefined;
  repoPath?: string | undefined;
  onOpenCenter?:
    | ((path: string, line?: number, column?: number) => void)
    | undefined;
}): JSX.Element {
  const state = props.state;
  const c = colors();
  const tree = computed(() => treeOf(state.shown().map((path) => ({ path }))));
  const searchOpen = signal(false);
  const contents = signal(false);
  const focusRequest = signal(0);
  const inContents = (): boolean => state.canSearch() && contents();
  const search = createCodeSearch(state);
  const submit = (): void => {
    if (inContents() && !search.busy()) {
      void search.run({ query: state.query(), mode: "text" });
    }
  };
  function showSearch(full: boolean): void {
    search.clear();
    contents.set(full);
    searchOpen.set(true);
    focusRequest.update((value) => value + 1);
  }
  effect(() => {
    bindWorkspaceShortcut("files", () => {
      showSearch(false);
    });
    if (state.canSearch()) {
      bindWorkspaceShortcut("workspaceSearch", () => {
        showSearch(true);
      });
    }
  });
  const searchVisible = (): boolean => searchOpen() || state.query().length > 0;
  const heading = (): string => {
    if (props.repoTitle !== undefined && props.repoTitle !== "") {
      return props.repoTitle;
    }
    const raw = (props.repoPath ?? "")
      .replaceAll("\\", "/")
      .replace(/\/+$/u, "");
    return raw ? baseName(raw) || raw : uiText("workspaceFilesTab");
  };
  const closeSearch = (): void => {
    search.clear();
    contents.set(false);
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
          tooltip={
            props.repoPath !== undefined && props.repoPath !== ""
              ? hint(props.repoPath, c)
              : undefined
          }
          style={{ flex: 1, minWidth: 0 }}
        >
          <Label variant="small" weight={weight.strong} lines={1}>
            {heading()}
          </Label>
        </View>
        <Button
          label={uiText("workspaceSearchFiles")}
          tooltip={
            state.canSearch()
              ? `${shortcutHint("files")} / ${shortcutHint("workspaceSearch")}`
              : shortcutHint("files")
          }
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
            if (searchVisible()) {
              closeSearch();
            } else {
              searchOpen.set(true);
            }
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
        <If when={state.canSearch()}>
          <View
            style={{ paddingHorizontal: space[8], paddingBottom: space[4] }}
          >
            <Segmented
              options={[
                { value: "files", label: uiText("workspaceFileNames") },
                { value: "contents", label: uiText("workspaceSearchContents") },
              ]}
              value={inContents() ? "contents" : "files"}
              onChange={(mode) => {
                showSearch(mode === "contents");
              }}
            />
          </View>
        </If>
        <Each of={[focusRequest()]}>
          {() => (
            <FilesSearchBar
              contents={inContents()}
              busy={search.busy()}
              value={state.query()}
              onChange={(value) => {
                search.clear();
                state.query.set(value);
              }}
              onSubmit={submit}
              onClose={closeSearch}
            />
          )}
        </Each>
      </If>
      <If when={inContents()}>
        <SearchResults
          search={search}
          onOpen={(hit) => {
            if (props.onOpenCenter) {
              props.onOpenCenter(hit.path, hit.line, hit.column);
            } else {
              state.goTo(hit);
            }
          }}
        />
      </If>
      <If when={!inContents()}>
        <If
          when={
            state.files() === undefined && state.filesFailure() === undefined
          }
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
          when={
            state.files() === undefined && state.filesFailure() !== undefined
          }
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
                  props.onOpenCenter ??
                  ((path): void => {
                    void state.open(path, null);
                  })
                }
                onPrefetch={state.prefetchFile}
              />
            )}
          />
        </If>
      </If>
    </View>
  );
}

/** Mounted only while open so Escape closes the search bar without blocking outer overlays. */
function FilesSearchBar(props: {
  contents: boolean;
  busy: boolean;
  onSubmit: () => void;
  value: string;
  onChange: (value: string) => void;
  onClose: () => void;
}): JSX.Element {
  createDismissable({ onDismiss: props.onClose });
  return (
    <View
      style={{
        ...row,
        alignItems: "center",
        gap: space[4],
        paddingHorizontal: space[8],
        paddingBottom: space[8],
        flexShrink: 0,
      }}
    >
      <SearchField
        style={{ flex: 1 }}
        label={uiText(
          props.contents ? "workspaceSearchQuery" : "workspaceFilterFiles",
        )}
        onSubmit={props.contents ? props.onSubmit : undefined}
        compact
        autoFocus
        value={props.value}
        onChange={props.onChange}
      />
      <If when={props.contents}>
        <Button
          label={uiText("search")}
          icon="arrowRight"
          iconOnly
          tone="plain"
          size={control.md}
          disabled={!props.value.trim()}
          busy={props.busy}
          onPress={props.onSubmit}
        />
      </If>
    </View>
  );
}
