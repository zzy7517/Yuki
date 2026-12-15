/*
 * The Changes tab's body: the files that changed, as a tree of the folders they are in, each
 * with git's letter for what happened to it and the lines it gained and lost. Where nothing
 * changed, it says what will come here; where the workspace is a plain folder it says that, and
 * the tab is there all the same — the panel keeps to its files then (`workspace-files.tsx`).
 */
import type { WorkspaceChangeView } from "@eta/client-contracts";
import { View } from "nsh";
import { colors, focusRing, grow, Label, row } from "../../components";
import { EmptyState } from "../../components/empty-state";
import { WorkspaceList } from "./workspace-list";
import { space, weight } from "../../components/tokens";
import { uiText } from "../../i18n";
import type { WorkspaceState } from "./workspace-state";
import { baseName, changeLetter, changeTone, countsOf } from "./workspace-tree";

/** What opens a file: its path, and where a rename moved it from. */
type Open = (path: string, from: string | null) => void;

/** One changed file: git's letter for what happened to it, its name, and its lines. */
function ChangeRow(props: {
  change: WorkspaceChangeView;
  depth: number;
  onOpen: Open;
}) {
  const c = colors();
  const change = props.change;
  const counts = countsOf(change);
  return (
    <View
      role="button"
      accessibilityLabel={change.path}
      onPress={() => props.onOpen(change.path, change.from)}
      hoverStyle={{ backgroundColor: c().selected }}
      focusVisibleStyle={focusRing(c())}
      style={{
        ...row,
        alignItems: "center",
        minHeight: space[32],
        gap: space[8],
        paddingLeft: space[8] + Math.min(props.depth, 8) * space[16],
        paddingRight: space[12],
        cursor: "pointer",
      }}
    >
      <Label
        variant="small"
        mono
        weight={weight.strong}
        tone={changeTone(change.change)}
        style={{ width: space[12] }}
      >
        {changeLetter(change.change)}
      </Label>
      {/* A file's name, and where a move brought it from, are machine text: the mono face. */}
      <Label
        variant="small"
        mono
        lines={1}
        style={{ flexShrink: 1, minWidth: 0 }}
      >
        {baseName(change.path)}
      </Label>
      <Label variant="caption" mono tone="muted" lines={1} style={{ flex: 1 }}>
        {change.from === null ? "" : `← ${change.from}`}
      </Label>
      <Label variant="caption" tone="muted">
        {uiText(
          change.change === "conflicted"
            ? "workspaceConflict"
            : change.change === "untracked"
              ? "workspaceNew"
              : change.staged
                ? change.unstaged
                  ? "workspaceBoth"
                  : "workspaceStaged"
                : "workspaceUnstaged",
        )}
      </Label>
      <Label variant="caption" mono tone="green" style={{ width: space[32] }}>
        {`+${counts.plus}`}
      </Label>
      <Label variant="caption" mono tone="red" style={{ width: space[32] }}>
        {`−${counts.minus}`}
      </Label>
    </View>
  );
}

/** The list of changed files, as a tree of their folders. */
function ChangedFiles(props: { state: WorkspaceState }) {
  const state = props.state;
  return (
    <WorkspaceList
      state={state}
      tab="changes"
      items={state.changes()}
      render={(change, depth) => (
        <ChangeRow change={change} depth={depth} onOpen={state.open} />
      )}
    >
      <If when={state.status()?.truncated}>
        <Label variant="caption" tone="muted" style={{ padding: space[8] }}>
          {uiText("workspaceMoreChanges")}
        </Label>
      </If>
    </WorkspaceList>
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
          when={state.plain()}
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
