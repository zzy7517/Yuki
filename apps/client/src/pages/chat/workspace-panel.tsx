import { View } from "nsh";
import { Button, colors, grow, Icon, Label, row } from "../../components";
import { EmptyState } from "../../components/empty-state";
import { control, icon, space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { problemText } from "../../services/problem-text";
import { Field, Segmented } from "../../ui";
import { ChangesPane } from "./workspace-changes";
import { FailureLine, failedWords, readingWords } from "./workspace-failure";
import { FilesPane } from "./workspace-files";
import { OpenedFile } from "./workspace-opened";
import { branchWords, commitShown } from "./workspace-policy";
import { createWorkspaceState, workspaceTabs } from "./workspace-state";

/*
 * A task's workspace, in its chat's side panel: where it is and whether it is a repository, the
 * files that changed in it and every file it has, one opened over the list, and a commit made of
 * everything there is. What it keeps and asks for is `workspace-state.ts`, what follows from
 * that is `workspace-policy.ts`, and each tab draws itself; this puts them together.
 */

/**
 * The panel, for a task that has a workspace to read (`workspaceOf`): a worktree a run has made,
 * or the project's own directory of a task that works in `local`. `projectId` names the workspace
 * among a task's projects, where the task has more than one.
 */
export function WorkspacePanel(props: {
  taskId: string;
  projectId?: string | undefined;
}) {
  const host = useHost();
  const c = colors();
  const state = createWorkspaceState(props);

  /** Where the workspace is said to be: its branch, and the way to ask again. */
  function Head() {
    return (
      <View
        style={{
          ...row,
          alignItems: "center",
          gap: space[8],
          height: space[40],
          flexShrink: 0,
        }}
      >
        <Icon
          name={state.plain() ? "folder" : "gitBranch"}
          size={icon.md}
          tone="muted"
        />
        <Label variant="small" mono lines={1} style={{ flex: 1, minWidth: 0 }}>
          {branchWords(state.status())}
        </Label>
        <Button
          label={uiText("workspaceRefresh")}
          icon="refresh"
          iconOnly
          tone="ghost"
          size={control.md}
          iconSize={icon.md}
          iconTestID="workspace-refresh"
          busy={state.reading()}
          onPress={() => state.refresh()}
        />
      </View>
    );
  }

  /**
   * The commit, at the panel's bottom: a line for its message, and the button once there is one.
   * Offered where the workspace is a repository with something in it to commit.
   */
  function CommitLine() {
    const offline = () => host.state().status !== "open";
    return (
      <View
        style={{
          borderTopWidth: 1,
          borderColor: c().border,
          padding: space[8],
          gap: space[4],
          flexShrink: 0,
        }}
      >
        <View style={{ ...row, alignItems: "center", gap: space[8] }}>
          <View style={{ flex: 1 }}>
            <Field
              label={uiText("workspaceCommitMessage")}
              placeholder={uiText("workspaceCommitPrompt")}
              compact
              value={state.words()}
              onChange={state.words.set}
              onSubmit={() => void state.commit()}
            />
          </View>
          <If when={state.words().trim() !== "" && !offline()}>
            <Button
              label={uiText("workspaceCommitAction")}
              icon="gitCommit"
              tone="primary"
              size={control.md}
              iconTestID="workspace-commit"
              busy={state.committing()}
              onPress={() => void state.commit()}
            />
          </If>
        </View>
        <If when={state.notice() !== ""}>
          <View role="alert">
            <Label variant="caption" tone="red">
              {state.notice()}
            </Label>
          </View>
        </If>
      </View>
    );
  }

  /** The two lists with their tabs, and the file opened over them. */
  function Body() {
    return (
      <View style={{ ...grow, minHeight: 0 }}>
        <If when={state.listShown()}>
          <View style={{ paddingHorizontal: space[8], flexShrink: 0 }}>
            <Segmented
              options={workspaceTabs.map((one) => ({
                value: one.value,
                label: uiText(one.label),
              }))}
              value={state.tab()}
              onChange={(value) => state.tab.set(value)}
            />
          </View>
        </If>
        <If when={state.listShown() && state.tab() === "changes"}>
          <ChangesPane state={state} />
        </If>
        <If when={state.listShown() && state.tab() === "files"}>
          <FilesPane state={state} />
        </If>
        <If when={!state.listShown()}>
          <OpenedFile state={state} />
        </If>
      </View>
    );
  }

  return (
    // On the `surface`, as a side panel is (DESIGN §3): under every theme and skin it is what
    // tells the panel from the page beside it.
    <View
      testID="workspace-panel"
      style={{ ...grow, minWidth: 0, backgroundColor: c().surface }}
    >
      <View style={{ paddingHorizontal: space[8], flexShrink: 0 }}>
        <If when={state.status() !== undefined}>
          <Head />
        </If>
        <If
          when={state.status() !== undefined && state.failure() !== undefined}
        >
          <FailureLine
            text={problemText(state.failure())}
            retry={() => state.refresh()}
          />
        </If>
      </View>
      <If when={state.status() === undefined}>
        <EmptyState
          size="page"
          status={state.failure() === undefined ? "loading" : "error"}
          loading={readingWords()}
          error={{
            title: failedWords(),
            retry: () => void state.read(),
            retrying: state.reading(),
            problem: state.failure(),
          }}
          empty={{ title: failedWords() }}
        />
      </If>
      <If when={state.status() !== undefined}>
        <Body />
      </If>
      <If when={state.listShown() && commitShown(state.status())}>
        <CommitLine />
      </If>
    </View>
  );
}
