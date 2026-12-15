/*
 * The Files tab's body: every file of the workspace, by its path from its root, and what was
 * typed to narrow them. It needs no git: a plain folder's files are listed as a repository's,
 * and each opens on its words (`workspace-state.ts`'s `open`).
 */
import { View } from "nsh";
import {
  colors,
  focusRing,
  grow,
  Icon,
  Label,
  row,
  SmoothScroll,
} from "../../components";
import { EmptyState } from "../../components/empty-state";
import { icon, space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { Field } from "../../ui";
import { failedWords, readingWords } from "./workspace-failure";
import type { WorkspaceState } from "./workspace-state";

/** One file of the workspace's tree, by its path from the root. */
function PathRow(props: { path: string; onOpen: (path: string) => void }) {
  const c = colors();
  return (
    <View
      role="button"
      accessibilityLabel={props.path}
      onPress={() => props.onOpen(props.path)}
      hoverStyle={{ backgroundColor: c().selected }}
      focusVisibleStyle={focusRing(c())}
      style={{
        ...row,
        alignItems: "center",
        minHeight: space[32],
        gap: space[8],
        paddingHorizontal: space[8],
        cursor: "pointer",
      }}
    >
      <Icon name="file" size={icon.md} tone="muted" />
      <Label variant="small" mono lines={1} style={{ flex: 1, minWidth: 0 }}>
        {props.path}
      </Label>
    </View>
  );
}

/** The Files tab: the workspace's files, narrowed by what was typed. */
export function FilesPane(props: { state: WorkspaceState }) {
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
      <If when={state.shown().length > 0}>
        <SmoothScroll style={{ ...grow, minHeight: 0 }} scrollbar={false}>
          <Each of={state.shown()}>
            {(path) => (
              <PathRow
                path={path()}
                onOpen={(opened) => void state.open(opened, null)}
              />
            )}
          </Each>
        </SmoothScroll>
      </If>
    </View>
  );
}
