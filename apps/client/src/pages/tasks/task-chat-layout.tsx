import {
  isTaskPinnable,
  type NativeChildView,
  type WorkspaceTarget,
  type ProjectView,
  type CodeReviewReport,
} from "@yuki/client-contracts";
import { type JSX, cleanup, computed, effect, signal, View } from "nsh";
import type { TaskDetailState } from "./task-detail-state";

import {
  countScopedArtifacts,
  type OpenArtifactInput,
} from "../../services/artifacts";

import { paneLimits } from "../../app/pane-width";
import { bindZenRightPanel, useZenLayout } from "../../app/zen-layout";
import { workspacesOf } from "../../services/bindings";

import {
  hint,
  Popover,
  Selectable,
  type Layout,
  Button,
  colors,
  focusRing,
  grow,
  Header,
  Label,
  row,
  control,
  icon,
  space,
  weight,
  border,
  StatusDot,
} from "../../ui";
import { CenterAddMenu } from "../chat/center-add-menu";
import { showToast } from "../../components/toast";

import {
  PluginActionSlot,
  cachedReviewReport,
  isCodeReviewEnabled,
  loadTaskReviewReport,
  pluginActionsOf,
} from "../../plugins";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { CenterTabBar } from "../chat/center-tab-bar";
import { CenterTabBody } from "../chat/center-tab-body";
import {
  MAIN_TAB_ID,
  taskTabs,
  type CenterSessionTab,
  type CenterSwarmWorkerTab,
} from "../chat/center-tabs-state";
import { TaskSwarmMark } from "../../components/task-marks";
import { findSwarmForTask } from "../../services/swarms";
import { StewardMenu } from "../chat/members";
import { WorkspaceDock } from "../chat/workspace-dock";
import {
  createWorkspaceLinks,
  inWorkspace,
  type OpenReference,
} from "../chat/workspace-links";
import {
  createReviewDraft,
  type WorkspaceReviewDraft,
} from "../chat/workspace-review-draft";
import { dispatchLabel } from "./dispatch";
import { workspaceOf } from "../chat/workspace-policy";
import { useWorkspacePullRequest } from "../chat/workspace-state";
import { BugReviewSubtaskBar } from "./bug-review";
import { TaskComposerToolbar } from "./task-composer-toolbar";
import { StatusSelect } from "./status-select";

export interface TaskCenterSlot {
  reviewDraft: WorkspaceReviewDraft;
  tabBar: () => JSX.Element;
  tabBody: (
    renderSession: (
      tab: CenterSessionTab,
      active: () => boolean,
    ) => JSX.Element,
    renderSwarmWorker: (
      tab: CenterSwarmWorkerTab,
      active: () => boolean,
    ) => JSX.Element,
    onArtifactDraftPrompt?: (text: string) => void,
  ) => JSX.Element;
  active: () => boolean;
  hasTabs: () => boolean;
  openFileInCenter: () => OpenReference | undefined;
  openSubagent: (child: NativeChildView, sessionId: string) => void;
  openSwarmMember: (conversationId: string, memberName?: string) => void;
  selectMain: () => void;
  closeTab: (tabId: string) => void;
  openArtifact: ((input: OpenArtifactInput) => void) | undefined;
}

export interface TaskComposerSlots {
  composerStatusStrip: (narrow?: () => boolean) => JSX.Element;
  readOnlyFooter: () => JSX.Element;
}

/** Keyed by conversation so a different task starts with its own workspace and panel state. */
export function TaskChatLayout(props: {
  id: string;
  state: TaskDetailState;
  layout: Layout;
  docked?: boolean;
  onOpenArtifact?: ((input: OpenArtifactInput) => void) | undefined;
  onTask?: ((id: string) => void) | undefined;
  onBack: () => void;
  unread?: (() => JSX.Element) | undefined;
  children: (
    header: () => JSX.Element,
    open: () => OpenReference | undefined,
    center: TaskCenterSlot | undefined,
    slots: TaskComposerSlots,
  ) => JSX.Element;
}): JSX.Element {
  const state = props.state;
  const host = useHost();
  const c = colors();
  const zen = useZenLayout();
  /** Whether the workspace is shown, once the reader has said so with the button in the chat's bar. */
  const workspaceChosen = signal<boolean | undefined>();
  const workspaceOpen = (): boolean =>
    workspaceChosen() ?? props.layout === "desktop";
  /** The task's workspace there is to read, as its page says of it; undefined while there is none. */
  const workspaceToRead = (): { projectId: string } | undefined => {
    const item = state.task();
    return item?.workspace ? workspaceOf(item) : undefined;
  };
  const bindings = computed(() => {
    const item = state.task();
    if (!item?.workspace) {
      return [];
    }
    return workspacesOf(item)
      .filter((one) => one.mode === "local" || one.path !== null)
      .map((one) => {
        const id = one.directoryId ?? one.projectId;
        const target: WorkspaceTarget = item.directoryIds
          ? { taskId: props.id, directoryId: id }
          : { taskId: props.id, projectId: id };
        const project = host.projects().find((p) => p.id === one.projectId);
        const directory =
          one.directoryId !== undefined && one.directoryId !== ""
            ? project?.directories?.find((d) => d.id === one.directoryId)
            : project?.directories?.[0];
        const path =
          one.path ??
          (one.mode === "local"
            ? (directory?.path ?? project?.path)
            : undefined);
        return {
          id,
          target,
          path,
          branch: one.branch ?? item.workspace.branch,
        };
      });
  });
  const canBrowse = (): boolean =>
    props.docked !== true && workspaceToRead() !== undefined;
  const hasArtifacts = (): boolean =>
    props.docked !== true && host.can("artifacts.list");
  const canDock = (): boolean => canBrowse() || hasArtifacts();
  const workspaceShown = (): boolean =>
    workspaceOpen() &&
    canDock() &&
    !(props.layout === "desktop" && zen.zenMode());
  const collapsedArtifactCount = computed(() =>
    hasArtifacts() && !workspaceShown()
      ? countScopedArtifacts(host, { taskId: props.id })
      : 0,
  );
  const workspaceToggleLabel = (): string => {
    const count = collapsedArtifactCount();
    if (count <= 0) {
      return uiText("workspacePanel");
    }
    return uiText(
      count === 1
        ? "workspacePanelWithArtifact"
        : "workspacePanelWithArtifacts",
      { count },
    );
  };
  if (props.docked !== true) {
    bindZenRightPanel({
      available: () => props.layout === "desktop" && canDock(),
      open: () => workspaceOpen(),
      reveal: () => {
        workspaceChosen.set(true);
      },
    });
  }
  const links = createWorkspaceLinks(canBrowse, () => {
    props.layout === "desktop"
      ? zen.revealRightPanel((open) => workspaceChosen.set(open))
      : workspaceChosen.set(true);
  });
  const centerController = taskTabs(host, props.id);
  effect(() => {
    const task = state.task();
    if (!task || task.id !== props.id) {
      return;
    }
    for (const tab of centerController.tabs()) {
      if (
        tab.kind === "changes" &&
        tab.pullRequests &&
        tab.pullRequests.urls.some(
          (url) => task.pullRequestLinks?.includes(url) !== true,
        )
      ) {
        centerController.remove(tab.id);
      }
    }
  });
  const reviewDraft = createReviewDraft(
    host,
    () => {
      centerController.select(MAIN_TAB_ID);
    },
    (target) =>
      target.taskId === props.id
        ? state.task()?.executionConversationId
        : undefined,
  );
  // Leaving the task ends unsent tabs. Tab selection only changes visibility.
  cleanup(() => {
    for (const tab of centerController.tabs()) {
      if (tab.kind === "session" && tab.draft && !tab.draft.accepted)
        centerController.remove(tab.id);
    }
  });
  const chosen = signal("");
  const selected = (): ReturnType<typeof bindings>[number] | undefined =>
    bindings().find((one) => one.id === chosen()) ?? bindings().at(0);
  const isBugReviewSubtask = (): boolean =>
    state.task()?.bugReviewTarget !== undefined;
  const composerWorkspace = {
    ...links.composer(() => selected()?.target),
    center: centerController,
  };
  const isReadOnlyAccess = (): boolean => {
    const access = state.access();
    return access.kind !== "task" || !access.writable;
  };
  const sharedPullRequest = useWorkspacePullRequest(
    host,
    (): WorkspaceTarget | undefined =>
      !isBugReviewSubtask() &&
      workspaceToRead() !== undefined &&
      (isReadOnlyAccess() || !composerWorkspace.target())
        ? selected()?.target
        : undefined,
    () => selected()?.branch,
    () => state.task()?.runFinishedAt ?? state.task()?.status,
  );
  const openTask = (taskId: string): void => {
    props.onTask?.(taskId);
  };
  const composerSlots: TaskComposerSlots = {
    composerStatusStrip: (narrow): JSX.Element => (
      <If when={!isBugReviewSubtask()}>
        <TaskComposerToolbar
          taskId={props.id}
          state={state}
          center={centerController}
          target={selected()?.target}
          pr={sharedPullRequest()}
          workspace={
            narrow === undefined || isReadOnlyAccess()
              ? undefined
              : composerWorkspace
          }
          narrow={narrow?.() ?? true}
          readOnly={isReadOnlyAccess()}
          onOpenTask={openTask}
        />
      </If>
    ),
    readOnlyFooter: (): JSX.Element => (
      <If when={state.task()?.bugReviewTarget}>
        {(target) => (
          <BugReviewSubtaskBar
            target={target()}
            phone={state.phone()}
            onOpenTask={openTask}
          />
        )}
      </If>
    ),
  };
  const rootPath = (entry: {
    target: WorkspaceTarget;
    path: string | undefined;
  }): string | undefined =>
    centerController.knownRootPath(entry.target) ?? entry.path;
  const openFileInCenter = (): OpenReference | undefined => {
    if (!links.open() || bindings().length === 0) {
      return undefined;
    }
    return (file) => {
      // Relative references in the task transcript belong to the first checkout.
      const entries = bindings();
      const match = inWorkspace(file, entries.map(rootPath));
      const entry = match && entries[match.index];
      if (!match || !entry) {
        showToast({ title: uiText("workspaceBadPath"), tone: "red" });
        return;
      }
      centerController.openFile({
        target: entry.target,
        path: match.path,
        rootPath: rootPath(entry),
        line: file.line,
        mode: "file",
      });
    };
  };
  const workspace = (): string => {
    const item = state.task();
    if (!item?.workspace) {
      return "";
    }
    if (typeof item.workspace.branch === "string") {
      return item.workspace.branch;
    }
    if (item.workspace.mode === "worktree") {
      return uiText("draftWorktree");
    }
    const project = host.projects().find((p) => p.id === item.projectId);
    return (
      (project?.name ?? "") ||
      (project?.path ?? "") ||
      (host.deletedProject(item.projectId)?.name ?? "") ||
      ""
    );
  };
  // A cancelled task has no composer. Let the user pick who will run it before reopening.
  const cancelledProject = (): ProjectView | undefined => {
    const task = state.task();
    if (
      task?.status !== "cancelled" ||
      (task.archivedAt !== undefined &&
        task.archivedAt !== null &&
        Boolean(task.archivedAt)) ||
      task.executionConversationId === undefined ||
      task.executionConversationId === "" ||
      !state.executor() ||
      ((task.children?.length ?? 0) > 0 && task.runsWithChildren !== true) ||
      !host.can("conversations.switchTaskAgent")
    ) {
      return;
    }
    return host
      .projects()
      .find((p) => p.id === task.projectId && p.kind === "project");
  };
  // A rerun starts unnamed. Never borrow a previous run's or a reviewer's title.
  const sessionTitle = (): string | undefined =>
    state.task()?.runs.findLast((run) => run.agentId === null)?.sessionTitle;
  const actionSize = (): 28 | 44 =>
    state.phone() ? control.touch : control.md;
  const details = signal(false);
  const pinning = signal(false);
  const canPinTask = (): boolean => {
    const item = state.task();
    return (
      item !== undefined && isTaskPinnable(item) && host.can("tasks.update")
    );
  };
  const pinLabel = (): string =>
    uiText(
      state.task()?.pinned === true ? "taskPriorityUnpin" : "taskPriorityPin",
    );
  const togglePin = async (): Promise<void> => {
    const item = state.task();
    if (!item || !isTaskPinnable(item) || pinning()) {
      return;
    }
    pinning.set(true);
    try {
      await host.action(async () => {
        await host.call("tasks", "update", {
          taskId: props.id,
          pinned: item.pinned !== true,
        });
      });
    } finally {
      pinning.set(false);
    }
  };
  const title = (): string => `#${state.task()?.number} ${state.task()?.title}`;
  const context = (): string => {
    const dispatch = state.task()?.dispatch;
    return [
      state.executor()?.name,
      state.task()?.executionMode === "swarm"
        ? uiText("swarmModeBadge")
        : undefined,
      dispatch && dispatchLabel(dispatch),
      sessionTitle() !== state.task()?.title ? sessionTitle() : "",
      workspace(),
      !workspaceToRead() ? uiText("workspaceUnmade") : "",
    ]
      .filter(Boolean)
      .join(" · ");
  };
  const compact = (): boolean => state.phone() || props.docked === true;
  const header = (): JSX.Element => (
    <View testID="task-chat-context" style={{ flexShrink: 0 }}>
      <Header
        title={title()}
        layout={props.layout}
        onBack={props.onBack}
        compact={state.phone()}
        inset={state.phone() ? undefined : space[12]}
        end={space[8]}
        gap={compact() ? 0 : space[8]}
        titleSlot={
          <Popover
            open={details()}
            onOpenChange={details.set}
            trigger={
              <View
                role="button"
                accessibilityLabel={uiText("taskDetails")}
                accessibilityState={{ expanded: details() }}
                desktop={{ windowDrag: false }}
                tooltip={hint(
                  [title(), context()].filter(Boolean).join("\n"),
                  c,
                )}
                focusVisibleStyle={focusRing(c(), "inset")}
                style={{
                  ...row,
                  gap: space[8],
                  minWidth: 0,
                  height: actionSize(),
                  cursor: "pointer",
                }}
              >
                <Label
                  lines={1}
                  weight={weight.strong}
                  style={{ flexShrink: 1, minWidth: 0 }}
                >
                  {title()}
                </Label>
                <TaskSwarmMark
                  executionMode={state.task()?.executionMode}
                  labeled={!compact()}
                  testID="task-header-swarm-badge"
                />
              </View>
            }
          >
            <View style={{ padding: space[12], gap: space[8] }}>
              <Selectable style={{ gap: space[8] }}>
                <Label weight={weight.strong}>{title()}</Label>
                <Label variant="small" tone="muted">
                  {context()}
                </Label>
              </Selectable>
              <If when={cancelledProject()}>
                {(project) => (
                  <StewardMenu
                    appearance="composer"
                    phone={state.phone()}
                    conversationId={state.task()?.executionConversationId ?? ""}
                    current={state.executor()?.id}
                    members={[]}
                    picker={{
                      kind: "task",
                      project: project(),
                      allowSwitch: true,
                    }}
                    modelOverride={state.task()?.modelOverride}
                  />
                )}
              </If>
              <If when={compact() && state.canEnableSwarm()}>
                <Button
                  testID="task-enable-swarm-popover-button"
                  label={uiText("taskEnableSwarm")}
                  icon="swarm"
                  tone="ghost"
                  size={actionSize()}
                  disabled={state.enablingSwarm() || host.status() !== "open"}
                  onPress={() => {
                    details.set(false);
                    state.enableSwarmError.set("");
                    state.enableSwarmConfirm.set(true);
                  }}
                />
              </If>
              <If when={compact() && canPinTask()}>
                <Button
                  testID="task-pin-popover-button"
                  label={pinLabel()}
                  icon="pin"
                  tone="ghost"
                  selected={state.task()?.pinned === true}
                  size={actionSize()}
                  disabled={pinning()}
                  onPress={() => {
                    details.set(false);
                    void togglePin();
                  }}
                />
              </If>
              <If when={compact() && (state.task()?.archivedAt ?? 0) === 0}>
                <Button
                  label={uiText("archive")}
                  icon="archive"
                  tone="ghost"
                  size={actionSize()}
                  onPress={() => {
                    details.set(false);
                    state.archive.set(true);
                  }}
                />
              </If>
            </View>
          </Popover>
        }
      >
        <If when={!state.phone()}>
          <View style={{ flex: 1 }} />
        </If>
        <View
          desktop={{ windowDrag: false }}
          style={{
            ...row,
            gap: compact() ? 0 : space[4],
            flexShrink: 0,
          }}
        >
          {props.unread?.()}
          <If when={state.task()}>
            {(item) => (
              <>
                <If
                  when={(item().archivedAt ?? 0) === 0}
                  else={
                    <Button
                      label={uiText("unarchive")}
                      size={actionSize()}
                      onPress={() =>
                        void host.action(() =>
                          host.call("tasks", "unarchive", { taskId: props.id }),
                        )
                      }
                    />
                  }
                >
                  <StatusSelect
                    item={item()}
                    state={state}
                    compact
                    align="end"
                  />
                  <If when={!compact() && state.canEnableSwarm()}>
                    <Button
                      testID="task-enable-swarm-button"
                      label={uiText("taskEnableSwarm")}
                      tooltip={uiText("taskEnableSwarm")}
                      icon="swarm"
                      iconOnly
                      tone="ghost"
                      labelTone="muted"
                      hoverTone="ink"
                      size={actionSize()}
                      disabled={
                        state.enablingSwarm() || host.status() !== "open"
                      }
                      onPress={() => {
                        state.enableSwarmError.set("");
                        state.enableSwarmConfirm.set(true);
                      }}
                    />
                  </If>
                  <If when={!compact() && canPinTask()}>
                    <Button
                      testID="task-pin-button"
                      label={pinLabel()}
                      tooltip={pinLabel()}
                      icon="pin"
                      iconOnly
                      tone="ghost"
                      selected={item().pinned === true}
                      labelTone={item().pinned === true ? "ink" : "muted"}
                      hoverTone="ink"
                      size={actionSize()}
                      disabled={pinning()}
                      onPress={() => {
                        void togglePin();
                      }}
                    />
                  </If>
                  <If
                    when={
                      !compact() &&
                      item().status !== "later" &&
                      item().status !== "done" &&
                      item().status !== "cancelled" &&
                      ((item().children?.length ?? 0) === 0 ||
                        item().runsWithChildren === true) &&
                      host.can("tasks.update")
                    }
                  >
                    <Button
                      testID="task-later-button"
                      label={uiText("taskLater")}
                      tooltip={uiText("taskLater")}
                      icon="clock"
                      iconOnly
                      tone="ghost"
                      size={actionSize()}
                      disabled={state.changing()}
                      onPress={() => {
                        state.change("later");
                      }}
                    />
                  </If>
                </If>
                <If when={canBrowse()}>
                  <CenterAddMenu
                    controller={centerController}
                    target={() => selected()?.target}
                    rootPath={() => {
                      const entry = selected();
                      return entry && rootPath(entry);
                    }}
                  />
                </If>
                <If when={canDock()}>
                  <Button
                    testID="task-workspace-button"
                    label={
                      collapsedArtifactCount() > 0
                        ? String(collapsedArtifactCount())
                        : uiText("workspacePanel")
                    }
                    accessibilityLabel={workspaceToggleLabel()}
                    tooltip={workspaceToggleLabel()}
                    icon="sidebar"
                    iconOnly={collapsedArtifactCount() === 0}
                    tone="ghost"
                    labelTone={
                      collapsedArtifactCount() > 0 ? "mutedInk" : undefined
                    }
                    hoverTone="ink"
                    labelVariant="caption"
                    size={actionSize()}
                    iconSize={icon.md}
                    iconTestID="task-workspace-toggle"
                    expanded={workspaceShown()}
                    onPress={() => {
                      props.layout === "desktop"
                        ? zen.toggleRightPanel(workspaceOpen(), (open) =>
                            workspaceChosen.set(open),
                          )
                        : workspaceChosen.set(!workspaceOpen());
                    }}
                  />
                </If>
                <If when={!compact() && (item().archivedAt ?? 0) === 0}>
                  <Button
                    label={uiText("archive")}
                    tooltip={uiText("archive")}
                    icon="archive"
                    iconOnly
                    tone="ghost"
                    size={actionSize()}
                    onPress={() => {
                      state.archive.set(true);
                    }}
                  />
                </If>
              </>
            )}
          </If>
        </View>
      </Header>
      <If
        when={
          state.task()?.status === "in_review" &&
          (state.task()?.archivedAt ?? 0) === 0 &&
          pluginActionsOf(host).some((a) =>
            a.slots.includes("task.review_banner"),
          )
        }
      >
        {() => {
          effect(() => {
            const dirId = selected()?.id;
            if (!isCodeReviewEnabled(host)) {
              return;
            }
            if (cachedReviewReport(host, props.id, dirId)) {
              return;
            }
            void loadTaskReviewReport(host, props.id, dirId);
          });
          const report = (): CodeReviewReport | undefined =>
            cachedReviewReport(host, props.id, selected()?.id);
          const openCount = (): number =>
            report()?.findings.filter((f) => f.status === "open").length ?? 0;
          return (
            <View
              testID="task-review-plugin-banner"
              style={{
                ...row,
                alignItems: "center",
                gap: space[8],
                paddingHorizontal: space[12],
                paddingVertical: space[4],
                borderBottomWidth: border.hair,
                borderColor: c().border,
                backgroundColor: c().surface,
                flexWrap: "wrap",
              }}
            >
              <StatusDot color={c().warning} />
              <Label variant="caption" weight={weight.medium} tone="warningInk">
                {uiText("taskInReview")}
              </Label>
              <If when={report() !== undefined}>
                <Label variant="caption" tone="muted">
                  {openCount() > 0
                    ? uiText("reviewBannerFindings", { count: openCount() })
                    : uiText("reviewBannerClean")}
                </Label>
              </If>
              <View style={{ flex: 1 }} />
              <PluginActionSlot
                slot="task.review_banner"
                compact={state.phone()}
                context={() => ({
                  taskId: props.id,
                  ...(selected()?.id ? { directoryId: selected()!.id } : {}),
                })}
              />
            </View>
          );
        }}
      </If>
      <If when={state.statusError()}>
        <View style={{ ...row, gap: space[4], paddingHorizontal: space[12] }}>
          <Selectable style={{ flex: 1, minWidth: 0 }}>
            <Label variant="caption" tone="red">
              {state.statusError()}
            </Label>
          </Selectable>
          <Button
            label={uiText("retry")}
            tone="ghost"
            labelTone="red"
            size={control.sm}
            onPress={state.retryStatus}
          />
        </View>
      </If>
    </View>
  );

  const openArtifactInCenter = (input: OpenArtifactInput): void => {
    if (props.docked === true) {
      props.onOpenArtifact?.(input);
      return;
    }
    centerController.openArtifact(input);
    if (props.layout !== "desktop") {
      workspaceChosen.set(false);
    }
  };

  const centerSlot: TaskCenterSlot | undefined =
    props.docked === true
      ? undefined
      : {
          reviewDraft,
          tabBar: () => (
            <CenterTabBar
              controller={centerController}
              task
              mainLabel={
                state.task()?.executionMode === "swarm"
                  ? uiText("swarmBackToCoordinator")
                  : uiText("centerTaskChat")
              }
              phone={state.phone()}
            />
          ),
          tabBody: (
            renderSession,
            renderSwarmWorker,
            onArtifactDraftPrompt,
          ) => (
            <CenterTabBody
              controller={centerController}
              renderSession={renderSession}
              renderSwarmWorker={renderSwarmWorker}
              onOpenFile={links.open}
              onOpenFileInCenter={openFileInCenter}
              taskId={props.id}
              conversationId={
                state.task()?.executionConversationId ?? undefined
              }
              workspaceTarget={() => selected()?.target}
              onArtifactDraftPrompt={onArtifactDraftPrompt}
            />
          ),
          hasTabs: () => centerController.tabs().length > 0,
          active: () => centerController.activeId() !== MAIN_TAB_ID,
          openFileInCenter,
          openSubagent: (child, sessionId) => {
            centerController.openSubagent({
              sessionId,
              childKey: child.id,
              name: child.name,
              taskId: props.id,
              conversationId:
                state.task()?.executionConversationId ?? undefined,
            });
          },
          openSwarmMember: (conversationId, memberName) => {
            if (conversationId === state.task()?.executionConversationId) {
              centerController.select(MAIN_TAB_ID);
              return;
            }
            const swarm = host.can("swarms.get")
              ? findSwarmForTask(
                  host.list("swarms"),
                  props.id,
                  state.task()?.executionConversationId,
                )
              : undefined;
            let resolvedName = (memberName ?? "").trim();
            if (resolvedName === "") {
              resolvedName =
                swarm?.members.find((m) => m.conversationId === conversationId)
                  ?.name ?? "";
            }
            if (resolvedName === "") {
              resolvedName = uiText("swarmWorkerContext");
            }
            centerController.openSwarmWorker({
              taskId: props.id,
              conversationId,
              memberName: resolvedName,
            });
          },
          selectMain: () => {
            centerController.select(MAIN_TAB_ID);
          },
          closeTab: (tabId) => {
            centerController.remove(tabId);
          },
          openArtifact: host.can("artifacts.list")
            ? openArtifactInCenter
            : undefined,
        };

  return (
    <View
      testID="task-chat"
      style={{
        ...row,
        ...grow,
        alignItems: "stretch",
        backgroundColor: c().canvas,
      }}
    >
      {/* A wide saved dock must leave the title actions (including +) reachable. */}
      <View
        style={{
          ...grow,
          minWidth:
            props.layout === "desktop" && workspaceShown()
              ? paneLimits.panel.min
              : 0,
        }}
      >
        {props.children(header, links.open, centerSlot, composerSlots)}
      </View>
      <If when={workspaceShown()}>
        <WorkspaceDock
          layout={props.layout}
          navigation={links.navigation}
          owner={{ taskId: props.id }}
          byDirectory={!!state.task()?.directoryIds}
          ids={bindings().map((entry) => entry.id)}
          chosen={chosen}
          center={{
            ...centerController.actions,
            reviewDraft: reviewDraft.forTarget,
            openFile: (input) => {
              centerController.openFile(input);
              if (props.layout !== "desktop") {
                workspaceChosen.set(false);
              }
            },
            openChanges: (input) => {
              centerController.openChanges(input);
              if (props.layout !== "desktop") {
                workspaceChosen.set(false);
              }
            },
            openArtifact: openArtifactInCenter,
          }}
          close={() => {
            workspaceChosen.set(false);
          }}
        />
      </If>
    </View>
  );
}
