/*
 * The Files tab's body: every file of the workspace, by its path from its root, and what was
 * typed to narrow them. It needs no git: a plain folder's files are listed as a repository's,
 * and each opens on its words (`workspace-state.ts`'s `open`).
 */
import { View } from "nsh";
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
import { control, icon, space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { baseName } from "./workspace-tree";
import { type ListState, WorkspaceList } from "./workspace-list";
import { Field } from "../../ui";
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
  >;

/** One file of the workspace's tree, by its path from the root. */
function PathRow(props: {
  path: string;
  depth: number;
  onOpen: (path: string) => void;
  onOpenCenter?: ((path: string) => void) | undefined;
}) {
  const c = colors();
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
        onPress={() => props.onOpen(props.path)}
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
      <If when={Boolean(props.onOpenCenter)}>
        <Button
          label={uiText("centerOpenFileInTab", { path: props.path })}
          tooltip={uiText("centerOpenInTab")}
          icon="external"
          iconOnly
          tone="ghost"
          size={control.sm}
          iconSize={icon.sm}
          onPress={() => props.onOpenCenter?.(props.path)}
        />
      </If>
    </View>
  );
}

/** The Files tab: the workspace's files, narrowed by what was typed. */
export function FilesPane(props: {
  state: FilesState;
  onOpenCenter?: ((path: string) => void) | undefined;
}) {
  const state = props.state;
  return (
    <View style={{ ...grow, minHeight: 0 }}>
      <View style={{ padding: space[8], flexShrink: 0 }}>
        <Field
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
          items={state.shown().map((path) => ({ path }))}
          render={(node, depth) => (
            <PathRow
              path={node.path}
              depth={depth}
              onOpen={(path) => void state.open(path, null)}
              onOpenCenter={props.onOpenCenter}
            />
          )}
        />
      </If>
    </View>
  );
}
