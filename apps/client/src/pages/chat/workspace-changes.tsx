/*
 * The Changes tab: one flat row per changed file. The file's name leads, then a smaller path,
 * then the lines it gained and lost. A folder is not a row. The files tab keeps its tree.
 */
import type { ListedChange } from "./workspace-state";
import { View } from "nsh";
import {
  colors,
  focusRing,
  grow,
  Label,
  row,
  SmoothScroll,
} from "../../components";
import { EmptyState } from "../../components/empty-state";
import { space } from "../../components/tokens";
import { hint } from "../../ui/tooltip";
import { uiText } from "../../i18n";
import type { WorkspaceState } from "./workspace-state";
import {
  baseName,
  changeCaption,
  changeFullPath,
  countsOf,
} from "./workspace-tree";

/** One changed file: its name, the path behind it, and the lines it gained and lost. */
function ChangeRow(props: {
  change: ListedChange;
  onOpen: (change: ListedChange) => void;
}) {
  const c = colors();
  const change = props.change;
  const counts = countsOf(change);
  const full = changeFullPath(change.path, change.repo);
  const caption = changeCaption(change.path, change.repo);
  return (
    <View
      role="button"
      accessibilityLabel={full}
      tooltip={hint(full, c)}
      onPress={() => props.onOpen(change)}
      hoverStyle={{ backgroundColor: c().selected }}
      focusVisibleStyle={focusRing(c())}
      style={{
        ...row,
        alignItems: "center",
        minHeight: space[32],
        gap: space[8],
        paddingLeft: space[8],
        paddingRight: space[8],
        cursor: "pointer",
      }}
    >
      <Label variant="small" lines={1} style={{ flexShrink: 1, minWidth: 0 }}>
        {baseName(change.path)}
      </Label>
      <View
        style={{
          flex: 1,
          minWidth: 0,
          overflow: "hidden",
          flexDirection: "row",
          justifyContent: "flex-end",
        }}
      >
        <Label
          variant="caption"
          tone="muted"
          lines={1}
          style={{ flexShrink: 0 }}
        >
          {caption}
        </Label>
      </View>
      <Label variant="caption" mono tone="green" style={{ flexShrink: 0 }}>
        {`+${counts.plus}`}
      </Label>
      <Label variant="caption" mono tone="red" style={{ flexShrink: 0 }}>
        {`−${counts.minus}`}
      </Label>
    </View>
  );
}

/** The list of changed files, one row each, across every checkout in scope. */
function ChangedFiles(props: { state: WorkspaceState }) {
  const state = props.state;
  return (
    <SmoothScroll style={{ ...grow, minHeight: 0 }} scrollbar={false}>
      <Each of={state.changes()}>
        {(change) => <ChangeRow change={change()} onOpen={state.openChange} />}
      </Each>
      <If when={state.status()?.truncated}>
        <Label variant="caption" tone="muted" style={{ padding: space[8] }}>
          {uiText("workspaceMoreChanges")}
        </Label>
      </If>
    </SmoothScroll>
  );
}

/** The Changes tab: the files that changed, or that there are none to show. */
export function ChangesPane(props: { state: WorkspaceState }) {
  const state = props.state;
  return (
    <If
      when={state.changes().length > 0}
      else={
        <If
          when={state.gitless()}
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
        </If>
      }
    >
      <ChangedFiles state={state} />
    </If>
  );
}
