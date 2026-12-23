/*
 * The Files tab's body: every file of the workspace, by its path from its root, and what was
 * typed to narrow them. It needs no git: a plain folder's files are listed as a repository's,
 * and each opens on its words (`workspace-state.ts`'s `open`).
 */
import { cleanup, computed, effect, View } from "nsh";
import { colors, focusRing, grow, Icon, Label, row } from "../../components";
import { EmptyState } from "../../components/empty-state";
import { icon, space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { baseName, treeOf } from "./workspace-tree";
import { type ListState, WorkspaceList } from "./workspace-list";
import { SearchField } from "../../ui";
import { failedWords, readingWords } from "./workspace-failure";
import type { WorkspaceState } from "./workspace-state";

export type FilesState = ListState &
  Pick<
    WorkspaceState,
    | "files"
    | "filesFailure"
    | "open"
    | "partial"
    | "query"
    | "readFiles"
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
        minHeight: space[32],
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
        hoverStyle={{ backgroundColor: c().selected }}
        focusVisibleStyle={focusRing(c())}
        style={{
          ...row,
          alignItems: "center",
          flex: 1,
          minWidth: 0,
          minHeight: space[32],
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

/** The Files tab: the workspace's files, narrowed by what was typed. */
export function FilesPane(props: {
  state: FilesState;
  onOpenCenter?: ((path: string) => void) | undefined;
}) {
  const state = props.state;
  const tree = computed(() => treeOf(state.shown().map((path) => ({ path }))));
  return (
    <View style={{ ...grow, minHeight: 0 }}>
      <View style={{ padding: space[8], flexShrink: 0 }}>
        <SearchField
          label={uiText("workspaceFilterFiles")}
          placeholder={uiText("workspaceFilterFiles")}
          compact
          value={state.query()}
          onChange={state.query.set}
        />
      </View>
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
        <Label variant="caption" tone="muted">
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
