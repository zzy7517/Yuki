import type { WorkspaceTarget } from "@yuki/client-contracts";
import {
  cleanup,
  computed,
  effect,
  type JSX,
  Scroll,
  untracked,
  View,
} from "nsh";

import { EmptyState } from "../../components/empty-state";

import { showToast } from "../../components/toast";

import { uiText } from "../../i18n";
import { countScopedArtifacts } from "../../services/artifacts";
import { useHost } from "../../services/host";
import {
  Field,
  StatusDot,
  Button,
  colors,
  focusRing,
  grow,
  Icon,
  Label,
  row,
  chosenFade,
  hoverFade,
  border,
  control,
  icon,
  radius,
  space,
  weight,
  hint,
} from "../../ui";
import { createRovingFocus } from "../../ui/behaviors";

import type { CenterOpenActions } from "./center-tabs-state";
import { ArtifactListPanel } from "../artifacts/artifact-list-panel";
import { ChangesPane } from "./workspace-changes";
import { ChecksPane } from "./workspace-checks";
import { createWorkspaceChecks } from "./workspace-checks-state";
import {
  allChanges,
  isFilteringChanges,
  workspaceTargetKey,
} from "./workspace-tree";
import { FailureLine, failedWords, readingWords } from "./workspace-failure";
import { FilesPane } from "./workspace-files";
import { inWorkspace, type WorkspaceNavigation } from "./workspace-links";
import { OpenedFile } from "./workspace-opened";
import { commitShown, codeOf, workspaceProblem } from "./workspace-policy";
import {
  createWorkspaceState,
  workspaceTabs,
  type WorkspaceRepo,
  type WorkspacePanelTab,
} from "./workspace-state";

const tabIcons = {
  files: "files",
  changes: "gitBranch",
  checks: "tasks",
  artifacts: "artifact",
} as const;

/** One panel per bound project. Only task targets offer commit-all. */
export function WorkspacePanel(props: {
  target: WorkspaceTarget;
  navigation: WorkspaceNavigation;
  select: (id: string) => void;
  transparent?: boolean;
  repos?: readonly WorkspaceRepo[];
  repoTitle?: string | undefined;
  repoPicker?: JSX.Element | undefined;
  center?: CenterOpenActions | undefined;
  /** Suppresses the inner Artifacts tab when an outer panel (e.g. ConversationPanel) already hosts one. */
  hideArtifacts?: boolean | undefined;
  onDraft?: (() => void) | undefined;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const state = createWorkspaceState(props.target, props.repos ?? []);
  const { pending, panel } = props.navigation;
  panel.set(state);
  cleanup(() => {
    panel.update((current) => (current === state ? undefined : current));
  });
  const canArtifacts = (): boolean =>
    props.hideArtifacts !== true && host.can("artifacts.list");
  const canCheck = (): boolean =>
    host.can("taskWorkspace.pullRequestDetails") &&
    state.status()?.isGit !== false &&
    (state.status()?.branch ?? "") !== "";
  const artifactCount = computed(() =>
    countScopedArtifacts(host, {
      taskId: props.target.taskId,
      conversationId: props.target.conversationId,
    }),
  );
  const activeTab = state.tab;
  effect(() => {
    if (
      (activeTab() === "artifacts" && !canArtifacts()) ||
      (activeTab() === "checks" && !canCheck())
    ) {
      activeTab.set("files");
    }
  });
  const checks = createWorkspaceChecks(
    props.target,
    state,
    () => state.listShown() && activeTab() === "checks" && canCheck(),
  );
  const allTabs = () => [
    ...workspaceTabs,
    ...(canCheck()
      ? [{ value: "checks" as const, label: "workspaceChecksTab" as const }]
      : []),
    ...(canArtifacts()
      ? [{ value: "artifacts" as const, label: "artifactTabLabel" as const }]
      : []),
  ];
  effect(() => {
    const resolved = state.status()?.path;
    if (resolved !== undefined && resolved !== "") {
      props.center?.onRootPath?.(props.target, resolved);
    }
  });
  effect(() => {
    const file = pending();
    if (!file || !state.status()) {
      return;
    }
    if ("tab" in file) {
      pending.set(undefined);
      if (file.key !== state.key) {
        return;
      }
      if (file.tab === "checks" && !canCheck()) {
        return;
      }
      state.back();
      if (file.tab === "changes") {
        state.changesFilter.set(allChanges);
      }
      activeTab.set(file.tab);
      return;
    }
    const sections = state.sections();
    const match = inWorkspace(
      file,
      sections.map((one) => one.answer?.path),
    );
    const repo = match && sections[match.index];
    const id = repo?.repo.target.directoryId ?? repo?.repo.target.projectId;
    if (
      id !== undefined &&
      id !== "" &&
      id !== (props.target.directoryId ?? props.target.projectId)
    ) {
      // The panel for that checkout will take the request once it has read its own status.
      props.select(id);
      return;
    }
    pending.set(undefined);
    if (!match || !repo?.answer) {
      showToast({
        title: uiText(match ? "workspaceUnavailable" : "workspaceBadPath"),
        tone: "red",
      });
      return;
    }
    untracked(() => {
      state.openReference(match.path, file.line);
    });
  });

  /** Compact icon tab switcher at the top of the panel. */
  function TabBar(): JSX.Element {
    const roving = createRovingFocus<WorkspacePanelTab>({
      orientation: "horizontal",
      activeId: () => activeTab(),
      items: () => allTabs().map((one) => ({ id: one.value })),
      onFocusChange: activeTab.set,
    });
    return (
      <View
        style={{
          ...row,
          alignItems: "center",
          justifyContent: "space-between",
          gap: space[8],
          height: space[40],
          paddingHorizontal: space[8],
          borderBottomWidth: border.hair,
          borderColor: c().border,
          flexShrink: 0,
        }}
      >
        <View
          role="tablist"
          captureKeys={roving.captureKeys}
          onKeyDown={roving.onKeyDown}
          style={{ ...row, alignItems: "center", gap: space[4], flexShrink: 0 }}
        >
          <Each of={allTabs()} key={(one) => one.value}>
            {(one) => {
              const active = (): boolean => activeTab() === one().value;
              const label = (): string => uiText(one().label);
              const count = (): number =>
                one().value === "artifacts" ? artifactCount() : 0;
              const blocked = (): boolean =>
                one().value === "checks" && checks.blocked();
              const tip = (): string =>
                blocked()
                  ? uiText("workspaceChecksAttention")
                  : count() > 0
                    ? uiText("artifactTabCountHint", { count: count() })
                    : label();
              return (
                <View
                  ref={(node) => {
                    roving.register(one().value, node);
                  }}
                  testID={`workspace-tab-${one().value}`}
                  role="tab"
                  focusable={roving.isTabStop(one().value)}
                  accessibilityLabel={blocked() ? tip() : label()}
                  accessibilityState={{ selected: active() }}
                  tooltip={hint(tip(), c)}
                  onPress={() => {
                    activeTab.set(one().value);
                  }}
                  hoverStyle={
                    active() ? undefined : { backgroundColor: c().selectedSoft }
                  }
                  focusVisibleStyle={focusRing(c(), "inset")}
                  style={{
                    ...row,
                    justifyContent: "center",
                    gap: count() > 0 ? space[4] : 0,
                    minWidth: control.md,
                    height: control.md,
                    paddingHorizontal: count() > 0 ? space[8] : 0,
                    borderRadius: radius.md,
                    backgroundColor: active() ? c().selected : "transparent",
                    cursor: "pointer",
                    ...hoverFade(),
                    ...chosenFade(active()),
                  }}
                >
                  <Icon
                    name={tabIcons[one().value]}
                    size={icon.md}
                    tone={active() ? "ink" : "muted"}
                  />
                  <If when={blocked()}>
                    <View
                      style={{
                        position: "absolute",
                        top: space[2],
                        right: space[2],
                      }}
                    >
                      <StatusDot
                        color={c().red}
                        failed
                        testID="workspace-checks-alert"
                      />
                    </View>
                  </If>
                  <If when={count() > 0}>
                    <View testID="workspace-tab-artifacts-count">
                      <Label
                        variant="caption"
                        weight={active() ? weight.medium : weight.regular}
                        tone={active() ? "ink" : "muted"}
                        style={{ fontVariant: ["tabular-nums"] }}
                      >
                        {count()}
                      </Label>
                    </View>
                  </If>
                </View>
              );
            }}
          </Each>
        </View>
        <If when={props.repoPicker !== undefined}>
          <View style={{ minWidth: 0, flexShrink: 1 }}>{props.repoPicker}</View>
        </If>
      </View>
    );
  }

  /**
   * The commit, at the panel's bottom: a line for its message, and the button once there is one.
   * Offered where the workspace is a repository with something in it to commit.
   */
  function CommitLine(): JSX.Element {
    const offline = (): boolean => host.state().status !== "open";
    const commitRepo = (): string | undefined => {
      if (!state.many()) {
        return undefined;
      }
      const title = props.repoTitle;
      return title !== undefined &&
        title !== "" &&
        props.repos?.filter((repo) => repo.label === title).length === 1
        ? title
        : state.status()?.path;
    };
    const filtered = (): boolean =>
      !state.many() &&
      activeTab() === "changes" &&
      isFilteringChanges(state.changesFilter());
    return (
      <View
        style={{
          borderTopWidth: border.hair,
          borderColor: c().border,
          padding: space[8],
          gap: space[4],
          flexShrink: 0,
        }}
      >
        <If when={commitRepo()}>
          {(repo) => (
            <Label variant="caption" tone="muted">
              {uiText("workspaceCommitRepo", { repo: repo() })}
            </Label>
          )}
        </If>
        <View style={{ ...row, alignItems: "center", gap: space[8] }}>
          <View style={{ flex: 1 }}>
            <Field
              label={uiText("workspaceCommitMessage")}
              placeholder={uiText(
                filtered() ? "workspaceCommitAll" : "workspaceCommitPrompt",
              )}
              compact
              value={state.words()}
              onChange={state.words.set}
              onSubmit={() => void state.commit()}
            />
          </View>
          <If when={state.words().trim() !== "" && !offline()}>
            <Button
              label={uiText(
                filtered() ? "workspaceCommitAll" : "workspaceCommitAction",
              )}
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

  const canOpenCenter = (): boolean | undefined =>
    props.center && host.can("taskWorkspace.file");
  const openFile = (path: string, line?: number, column?: number): void =>
    props.center?.openFile({
      target: props.target,
      path,
      line,
      column,
      rootPath: state.status()?.path,
      mode: "file",
    });

  /** The workspace tabs and the file opened over them. */
  function Body(): JSX.Element {
    return (
      <View style={{ ...grow, minHeight: 0 }}>
        <If when={state.listShown()}>
          <TabBar />
          <If when={state.failure() !== undefined}>
            <View style={{ paddingHorizontal: space[8], flexShrink: 0 }}>
              <FailureLine
                text={workspaceProblem(state.failure())}
                retry={() => {
                  void state.refresh();
                }}
              />
            </View>
          </If>
          <If when={state.drafts().length}>
            <View
              style={{
                paddingHorizontal: space[8],
                paddingTop: space[4],
                flexShrink: 0,
              }}
            >
              <Scroll horizontal style={{ height: control.lg, flexShrink: 0 }}>
                <Each of={state.drafts()}>
                  {(path) => (
                    <Button
                      label={uiText("workspaceResume", { path: path() })}
                      tone="plain"
                      size={control.md}
                      onPress={() => {
                        if (canOpenCenter() === true) {
                          openFile(path());
                        } else {
                          void state.edit(path(), 1);
                        }
                      }}
                    />
                  )}
                </Each>
              </Scroll>
            </View>
          </If>
        </If>
        <If when={state.listShown() && activeTab() === "changes"}>
          <ChangesPane
            state={state}
            onOpenCenter={
              canOpenCenter() === true
                ? (change): void =>
                    props.center?.openFile({
                      target: change.target,
                      path: change.path,
                      rootPath:
                        state
                          .sections()
                          .find(
                            (one) =>
                              workspaceTargetKey(one.repo.target) ===
                              workspaceTargetKey(change.target),
                          )?.answer?.path ?? state.status()?.path,
                      mode: "diff",
                      from: change.from,
                      committed: change.committed,
                    })
                : undefined
            }
            onOpenAllCenter={
              canOpenCenter() === true
                ? ({ section, committed, filter }): void =>
                    props.center?.openChanges({
                      target: section.repo.target,
                      filter,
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
        <If when={state.listShown() && activeTab() === "checks"}>
          <ChecksPane
            checks={checks}
            draft={props.center?.reviewDraft?.(props.target)}
            onDraft={props.onDraft}
          />
        </If>
        <If when={state.listShown() && activeTab() === "files"}>
          <FilesPane
            state={state}
            repoTitle={props.repoPicker ? undefined : props.repoTitle}
            repoPath={state.activeStatus()?.path ?? state.status()?.path}
            onOpenCenter={canOpenCenter() === true ? openFile : undefined}
          />
        </If>
        <If when={state.listShown() && activeTab() === "artifacts"}>
          <ArtifactListPanel
            taskId={props.target.taskId}
            conversationId={props.target.conversationId}
            onOpen={props.center?.openArtifact}
          />
        </If>
        <If when={!state.listShown()}>
          <If when={props.repoPicker !== undefined}>
            <View
              style={{
                ...row,
                alignItems: "center",
                justifyContent: "flex-end",
                height: space[40],
                paddingHorizontal: space[8],
                borderBottomWidth: border.hair,
                borderColor: c().border,
                flexShrink: 0,
              }}
            >
              {props.repoPicker}
            </View>
          </If>
          <OpenedFile
            state={state}
            onOpenCenter={
              canOpenCenter() === true
                ? (): void => {
                    const at = state.opened();
                    if (!at) {
                      return;
                    }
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
        backgroundColor:
          props.transparent === true ? "transparent" : c().surface,
      }}
    >
      <If when={state.status() === undefined}>
        <EmptyState
          size="page"
          status={state.failure() === undefined ? "loading" : "error"}
          loading={readingWords()}
          error={{
            title:
              codeOf(state.failure()) === "no_workspace"
                ? uiText(
                    props.target.taskId !== undefined &&
                      props.target.taskId !== ""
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
          activeTab() !== "checks" &&
          props.target.taskId &&
          host.can("taskWorkspace.commit") &&
          commitShown(state.status())
        }
      >
        <CommitLine />
      </If>
    </View>
  );
}
