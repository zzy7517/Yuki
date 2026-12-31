import {
  cleanup,
  computed,
  effect,
  Image,
  type JSX,
  List,
  type ListRef,
  untracked,
  View,
  type TextStyle,
  type ViewStyle,
} from "nsh";

import { onWindows, wheelScroll } from "../../ui/scroll-follow";

import {
  TreeRow,
  Fonts as useFonts,
  fontFamily,
  DisclosureMark,
  grow,
  Icon,
  Label,
  type Layout,
  row,
  Screen,
  control,
  icon,
  space,
} from "../../ui";
import { createPressable } from "../../ui/behaviors";
import { workspaceIconSource } from "./workspace-icons";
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

function treeRowHeight(layout: Layout): number {
  return layout === "desktop" ? control.sm : control.md;
}

type EntryKind = "file" | "folder";

export function treeRowStyle(
  layout: Layout,
  depth: number,
  kind: EntryKind,
): ViewStyle {
  const desktop = layout === "desktop";
  const indent = Math.min(depth, 8) * (desktop ? space[8] : space[16]);
  // Reserve the disclosure mark and its gap so sibling icons share one column.
  const inset = desktop && kind === "file" ? icon.sm + space[4] : 0;
  return {
    ...row,
    cursor: "pointer",
    gap: desktop || kind === "folder" ? space[4] : space[8],
    paddingLeft: space[8] + indent + inset,
    paddingRight: kind === "folder" ? space[12] : space[8],
    minHeight: treeRowHeight(layout),
  };
}

export function TreeEntryName(props: {
  kind: EntryKind;
  name: string;
}): JSX.Element {
  const layout = Screen();
  return (
    <>
      <If
        when={layout() === "desktop"}
        else={<Icon name={props.kind} size={icon.md} tone="muted" />}
      >
        <Image
          src={workspaceIconSource(props.kind, props.name)}
          fadeDuration={0}
          accessibilityElementsHidden
          style={{ width: icon.md, height: icon.md, flexShrink: 0 }}
        />
      </If>
      <Label
        variant="small"
        mono={layout() !== "desktop"}
        lines={1}
        style={{ flex: 1, minWidth: 0 }}
      >
        {props.name}
      </Label>
    </>
  );
}

function FolderRow<T extends { path: string }>(props: {
  row: FolderRowData<T>;
  onToggle: (path: string, open: boolean) => void;
}): JSX.Element {
  const layout = Screen();
  const fonts = useFonts();
  // TreeRow uses a 14pt chevron instead of the 12pt mark reserved by file rows.
  // Keep indentation on the virtual row and inherit the same font as the file labels.
  const folderStyle = (): TextStyle => ({
    fontFamily: fontFamily(fonts().interface),
    marginStart: -space[2],
    paddingStart: 0,
    paddingEnd: 0,
    gap: space[4],
    flex: 1,
    minWidth: 0,
    height: treeRowHeight(layout()),
  });
  const press = createPressable({
    label: () => `${props.row.path}/`,
    expanded: () => props.row.open,
    focusRingKind: "inset",
    onPress: () => {
      props.onToggle(props.row.path, !props.row.open);
    },
  });
  return (
    <View
      class="group"
      role="button"
      accessibilityLabel={`${props.row.path}/`}
      accessibilityState={press.accessibilityState()}
      onMouseEnter={press.onMouseEnter}
      onMouseLeave={press.onMouseLeave}
      onPress={press.press}
      hoverStyle={press.hoverStyle()}
      focusVisibleStyle={press.focusVisibleStyle()}
      style={{
        ...treeRowStyle(layout(), props.row.depth, "folder"),
        ...press.fade(),
      }}
    >
      <If
        when={layout() === "desktop"}
        else={
          <>
            <DisclosureMark open={props.row.open} />
            <TreeEntryName kind="folder" name={props.row.name} />
          </>
        }
      >
        <TreeRow
          entry={{
            id: props.row.path,
            label: props.row.name,
            folder: true,
            depth: props.row.depth,
            disabled: false,
          }}
          icon={workspaceIconSource("folder", props.row.name)}
          style={folderStyle()}
        />
      </If>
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
}): JSX.Element {
  const { state, tab } = props;
  const layout = Screen();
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
    if (!props.query) {
      return;
    }
    const next = props.query();
    if (next === seenQuery) {
      return;
    }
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
      estimatedItemSize={treeRowHeight(layout())}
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
          if (!alive || gen !== scrollGen || filtering || !at) {
            return;
          }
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
