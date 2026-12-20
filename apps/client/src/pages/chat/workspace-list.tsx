import { cleanup, type JSX } from "nsh";
import { grow, Icon, Label, SmoothScroll } from "../../components";
import { icon, space } from "../../components/tokens";
import { Disclosure } from "../../ui";
import { isFolder, treeOf, type TreeNode } from "./workspace-tree";
import type { WorkspaceState, WorkspaceTab } from "./workspace-state";

export type ListState = Pick<WorkspaceState, "expanded" | "offsets" | "toggle">;

export function WorkspaceList<T extends { path: string }>(props: {
  state: ListState;
  /** The list tabs only: the terminal tab draws no scrollable list. */
  tab: Exclude<WorkspaceTab, "terminal">;
  items: T[];
  render: (node: T, depth: number) => JSX.Element;
  children?: JSX.Element;
}) {
  const { state, tab } = props;
  const y = state.offsets[tab];
  let timer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => clearTimeout(timer));
  return (
    <SmoothScroll
      style={{ ...grow, minHeight: 0 }}
      scrollbar={false}
      ref={(node) => {
        if (y > 0)
          timer = setTimeout(() => node.scrollTo({ y, animated: false }), 0);
      }}
      onScroll={({ offset }) => {
        state.offsets[tab] = offset.y;
      }}
    >
      <Branch
        state={state}
        nodes={treeOf(props.items)}
        depth={0}
        render={props.render}
      />
      {props.children}
    </SmoothScroll>
  );
}

function Branch<T extends { path: string }>(props: {
  state: ListState;
  nodes: TreeNode<T>[];
  render: (node: T, depth: number) => JSX.Element;
  depth: number;
}) {
  const { state } = props;
  return (
    <Each of={props.nodes}>
      {(entry) => {
        const node = entry();
        if (!isFolder(node)) return props.render(node, props.depth);
        return (
          <Disclosure.Root
            open={() => state.expanded(node.path)}
            onOpenChange={(open) => state.toggle(node.path, open)}
          >
            <Disclosure.Trigger
              label={node.name}
              accessibilityLabel={node.path + "/"}
              style={{
                paddingLeft: space[8] + Math.min(props.depth, 8) * space[16],
                paddingRight: space[12],
                minHeight: space[32],
              }}
            >
              <Icon name="folder" size={icon.md} tone="muted" />
              <Label
                variant="small"
                mono
                lines={1}
                style={{ flex: 1, minWidth: 0 }}
              >
                {node.name}
              </Label>
              <Label variant="caption" tone="muted">
                {node.count}
              </Label>
            </Disclosure.Trigger>
            <Disclosure.Content>
              <Branch
                state={state}
                nodes={node.children}
                render={props.render}
                depth={props.depth + 1}
              />
            </Disclosure.Content>
          </Disclosure.Root>
        );
      }}
    </Each>
  );
}
