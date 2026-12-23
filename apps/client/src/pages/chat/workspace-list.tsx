import {
  cleanup,
  computed,
  effect,
  type JSX,
  List,
  type ListRef,
  untracked,
  View,
} from "nsh";
import { onWindows } from "../../app/platform";
import { grow, Icon, Label, row } from "../../components";
import { wheelScroll } from "../../components/scroll-follow";
import { icon, space } from "../../components/tokens";
import { DisclosureMark } from "../../ui";
import { createPressable } from "../../ui/behaviors";
import {
  flattenVisibleTree,
  type TreeNode,
  type VisibleTreeRow,
} from "./workspace-tree";
import type { WorkspaceState, WorkspaceTab } from "./workspace-state";

export type ListState = Pick<
  WorkspaceState,
  "expanded" | "offset" | "setOffset" | "toggle"
>;

type FolderRowData<T extends { path: string }> = Extract<
  VisibleTreeRow<T>,
  { kind: "folder" }
>;
type FileRowData<T extends { path: string }> = Extract<
  VisibleTreeRow<T>,
  { kind: "file" }
>;

function folderOf<T extends { path: string }>(
  entry: VisibleTreeRow<T>,
): FolderRowData<T> | undefined {
  return entry.kind === "folder" ? entry : undefined;
}

function fileOf<T extends { path: string }>(
  entry: VisibleTreeRow<T>,
): FileRowData<T> | undefined {
  return entry.kind === "file" ? entry : undefined;
}

function FolderRow<T extends { path: string }>(props: {
  row: FolderRowData<T>;
  onToggle: (path: string, open: boolean) => void;
}) {
  const press = createPressable({
    label: () => props.row.path + "/",
    expanded: () => props.row.open,
    focusRingKind: "inset",
    onPress: () => props.onToggle(props.row.path, !props.row.open),
  });
  return (
    <View
      role="button"
      accessibilityLabel={props.row.path + "/"}
      accessibilityState={press.accessibilityState()}
      onMouseEnter={press.onMouseEnter}
      onMouseLeave={press.onMouseLeave}
      onPress={press.press}
      hoverStyle={press.hoverStyle()}
      focusVisibleStyle={press.focusVisibleStyle()}
      style={{
        ...row,
        alignItems: "center",
        gap: space[4],
        cursor: "pointer",
        paddingLeft: space[8] + Math.min(props.row.depth, 8) * space[16],
        paddingRight: space[12],
        minHeight: space[32],
        ...press.fade(),
      }}
    >
      <DisclosureMark open={props.row.open} />
      <Icon name="folder" size={icon.md} tone="muted" />
      <Label variant="small" mono lines={1} style={{ flex: 1, minWidth: 0 }}>
        {props.row.name}
      </Label>
      <Label variant="caption" tone="muted">
        {props.row.count}
      </Label>
    </View>
  );
}

/** Virtualized tree list: only visible rows of expanded folders are mounted in the viewport. */
export function WorkspaceList<T extends { path: string }>(props: {
  state: ListState;
  tab: WorkspaceTab;
  nodes: readonly TreeNode<T>[];
  query?: () => string;
  render: (node: () => T, depth: () => number) => JSX.Element;
}) {
  const { state, tab } = props;
  const rows = computed(() =>
    flattenVisibleTree(props.nodes, (path) => state.expanded(path)),
  );
  const startIndex = Math.min(
    Math.max(0, state.offset(tab)),
    Math.max(0, untracked(rows).length - 1),
  );
  let listNode: ListRef | undefined;
  let alive = true;
  let scrollGen = 0;
  let seenQuery = props.query ? untracked(props.query) : "";
  effect(() => {
    if (!props.query) return;
    const next = props.query();
    if (next === seenQuery) return;
    seenQuery = next;
    ++scrollGen;
    listNode?.scrollToOffset({ offset: 0, animated: false });
  });
  cleanup(() => {
    alive = false;
    ++scrollGen;
  });
  const glide = wheelScroll((offset, animated) =>
    listNode?.scrollToOffset({ offset, animated }),
  );
  return (
    <List
      each={rows()}
      keyExtractor={(entry) => entry.key}
      initialScrollIndex={startIndex}
      estimatedItemSize={space[32]}
      scrollbar={false}
      testID="workspace-files-list"
      ref={(node) => {
        listNode = node;
      }}
      scrollEventThrottle={onWindows ? 16 : undefined}
      onScroll={onWindows ? glide.onScroll : undefined}
      onScrollEnd={() => {
        const gen = scrollGen;
        const filtering = props.query
          ? untracked(props.query).trim() !== ""
          : false;
        void listNode?.measureScrollPosition().then((at) => {
          if (!alive || gen !== scrollGen || filtering || !at) return;
          state.setOffset(tab, at.index);
        });
      }}
      style={{ ...grow, minHeight: 0 }}
    >
      {(entry) => {
        const rowView = (
          <>
            <If when={folderOf(entry())}>
              {(folder) => <FolderRow row={folder()} onToggle={state.toggle} />}
            </If>
            <If when={fileOf(entry())}>
              {(file) =>
                props.render(
                  () => file().node,
                  () => file().depth,
                )
              }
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
  );
}
