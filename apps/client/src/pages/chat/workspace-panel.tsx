import type { WorkspaceTarget } from "@yuki/client-contracts";
import { effect, Scroll, type Signal, untracked, View } from "nsh";
import { Button, colors, grow, Icon, Label, row } from "../../components";
import { EmptyState } from "../../components/empty-state";
import { showToast } from "../../components/toast";
import { control, icon, space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { Field, Segmented } from "../../ui";
import type { CenterOpenActions } from "./center-tabs-state";
import { ChangesPane } from "./workspace-changes";
import { FailureLine, failedWords, readingWords } from "./workspace-failure";
import { FilesPane } from "./workspace-files";
import { inWorkspace, type FileReference } from "./workspace-links";
import { OpenedFile } from "./workspace-opened";
import {
  branchWords,
  commitShown,
  codeOf,
  workspaceProblem,
} from "./workspace-policy";
import {
  createWorkspaceState,
  workspaceTabs,
  type WorkspaceRepo,
} from "./workspace-state";

/** One panel per bound project. Only task targets offer commit-all. */
export function WorkspacePanel(props: {
  target: WorkspaceTarget;
  pending: Signal<FileReference | undefined>;
  select: (id: string) => void;
  transparent?: boolean;
  repos?: readonly WorkspaceRepo[];
  center?: CenterOpenActions | undefined;
}) {
  const host = useHost();
  const c = colors();
  const state = createWorkspaceState(props.target, props.repos ?? [], {
    onRemoteRefreshed: (target) =>
      props.center?.refreshTarget
        ? props.center.refreshTarget(target)
        : props.center?.refreshActive(target),
  });
  effect(() => {
    const resolved = state.status()?.path;
    if (resolved) props.center?.onRootPath?.(props.target, resolved);
  });
  effect(() => {
    const file = props.pending();
    if (!file || !state.status()) return;
    const sections = state.sections();
    const match = inWorkspace(
      file,
      sections.map((one) => one.answer?.path),
    );
    const repo = match && sections[match.index];
    const id = repo?.repo.target.directoryId ?? repo?.repo.target.projectId;
    if (id && id !== (props.target.directoryId ?? props.target.projectId)) {
      // The panel for that checkout will take the request once it has read its own status.
      props.select(id);
      return;
    }
    props.pending.set(undefined);
    if (!match || !repo?.answer) {
      showToast({
        title: uiText(match ? "workspaceUnavailable" : "workspaceBadPath"),
        tone: "red",
      });
      return;
    }
    untracked(() => state.openReference(match.path, file.line));
  });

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
          {branchWords(state.activeStatus() ?? state.status())}
        </Label>
        <If when={state.listShown() && (!state.plain() || state.many())}>
          <Label mono variant="caption">
            {String(state.changes().length) +
              (state.sections().some((s) => s.answer?.truncated) ? "+" : "")}
          </Label>
          <Label mono variant="caption" tone="green">{`+${
            state.many()
              ? state
                  .changes()
                  .reduce((sum, one) => sum + (one.plus < 0 ? 0 : one.plus), 0)
              : state.status()?.plus
          }`}</Label>
          <Label mono variant="caption" tone="red">{`−${
            state.many()
              ? state
                  .changes()
                  .reduce(
                    (sum, one) => sum + (one.minus < 0 ? 0 : one.minus),
                    0,
                  )
              : state.status()?.minus
          }`}</Label>
        </If>
        <Button
          label={uiText("workspaceRefresh")}
          icon="refresh"
          iconOnly
          tone="ghost"
          size={control.md}
          iconSize={icon.md}
          iconTestID="workspace-refresh"
          busy={state.reading()}
          onPress={() => {
            void state.refresh();
            props.center?.refreshActive(props.target);
          }}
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

  const canOpenCenter = () => props.center && host.can("taskWorkspace.file");
  const openFile = (path: string) =>
    props.center?.openFile({
      target: props.target,
      path,
      rootPath: state.status()?.path,
      mode: "file",
    });

  /** The two lists with their tabs, and the file opened over them. */
  function Body() {
    const tab = state.tab;
    return (
      <View style={{ ...grow, minHeight: 0 }}>
        <If when={state.listShown()}>
          <View style={{ paddingHorizontal: space[8], flexShrink: 0 }}>
            <If when={state.drafts().length}>
              <Scroll horizontal style={{ height: control.lg, flexShrink: 0 }}>
                <Each of={state.drafts()}>
                  {(path) => (
                    <Button
                      label={uiText("workspaceResume", { path: path() })}
                      tone="plain"
                      size={control.md}
                      onPress={() =>
                        canOpenCenter()
                          ? openFile(path())
                          : void state.edit(path(), 1)
                      }
                    />
                  )}
                </Each>
              </Scroll>
            </If>
            <Segmented
              options={workspaceTabs.map((one) => ({
                value: one.value,
                label: uiText(one.label),
              }))}
              value={tab()}
              onChange={(value) => state.tab.set(value)}
            />
          </View>
        </If>
        <If when={state.listShown() && tab() === "changes"}>
          <ChangesPane
            state={state}
            onOpenCenter={
              canOpenCenter()
                ? (change) =>
                    props.center?.openFile({
                      target: change.target,
                      path: change.path,
                      rootPath:
                        state
                          .sections()
                          .find(
                            (one) =>
                              JSON.stringify(one.repo.target) ===
                              JSON.stringify(change.target),
                          )?.answer?.path ?? state.status()?.path,
                      mode: "diff",
                      from: change.from,
                      committed: change.committed,
                    })
                : undefined
            }
            onOpenAllCenter={
              canOpenCenter()
                ? ({ section, committed }) =>
                    props.center?.openChanges({
                      target: section.repo.target,
                      committed: committed
                        ? section.answer?.comparison?.committed?.snapshot
                        : undefined,
                      baseline: committed
                        ? (section.answer?.comparison?.target ?? undefined)
                        : undefined,
                      rootPath: section.answer?.path ?? state.status()?.path,
                      repoLabel: section.repo.label || undefined,
                    })
                : undefined
            }
          />
        </If>
        <If when={state.listShown() && tab() === "files"}>
          <FilesPane
            state={state}
            onOpenCenter={canOpenCenter() ? openFile : undefined}
          />
        </If>
        <If when={!state.listShown()}>
          <OpenedFile
            state={state}
            onOpenCenter={
              canOpenCenter()
                ? () => {
                    const at = state.opened();
                    if (!at) return;
                    props.center?.openFile({
                      target: state.openedTarget(),
                      path: at.path,
                      rootPath:
                        state.activeStatus()?.path ?? state.status()?.path,
                      mode: at.mode === "diff" ? "diff" : "file",
                      from: at.from,
                      ...(at.mode === "diff"
                        ? { committed: at.committed }
                        : { line: at.line }),
                    });
                  }
                : undefined
            }
          />
        </If>
      </View>
    );
  }

  return (
    // On the `surface`, as a side panel is (DESIGN §3): under every theme and skin it is what
    // tells the panel from the page beside it.
    <View
      testID="workspace-panel"
      style={{
        ...grow,
        minWidth: 0,
        backgroundColor: props.transparent ? "transparent" : c().surface,
      }}
    >
      <View style={{ paddingHorizontal: space[8], flexShrink: 0 }}>
        <If when={state.status() !== undefined}>
          <Label mono variant="caption" tone="muted" lines={1}>
            {state.activeStatus()?.path}
          </Label>
          <Head />
          <If when={!state.plain() && state.listShown()}>
            <Label
              variant="caption"
              tone="muted"
              style={{ paddingBottom: space[4] }}
            >
              {uiText("workspaceScope")}
            </Label>
          </If>
        </If>
        <If
          when={state.status() !== undefined && state.failure() !== undefined}
        >
          <FailureLine
            text={workspaceProblem(state.failure())}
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
            title:
              codeOf(state.failure()) === "no_workspace"
                ? uiText(
                    props.target.taskId
                      ? "workspaceUnavailable"
                      : "workspaceBind",
                  )
                : failedWords(),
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
      <If
        when={
          state.listShown() &&
          props.target.taskId &&
          commitShown(state.status())
        }
      >
        <CommitLine />
      </If>
    </View>
  );
}
