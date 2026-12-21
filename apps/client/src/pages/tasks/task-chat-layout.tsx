import type { WorkspaceTarget } from "@eta/client-contracts";
import type { JSX } from "nsh";
import type { TaskDetailState } from "./task-detail-state";
import type { Layout } from "../../components";
import { computed, signal, View } from "nsh";
import { workspacesOf } from "../../services/bindings";
import { Button, colors, grow, Label, row } from "../../components";
import { AgentFace } from "../../components/agent-face";
import { showToast } from "../../components/toast";
import { control, icon, space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { CenterTabBar } from "../chat/center-tab-bar";
import { CenterTabBody } from "../chat/center-tab-body";
import {
  createCenterTabsController,
  MAIN_TAB_ID,
  type CenterSessionTab,
} from "../chat/center-tabs-state";
import { StewardMenu } from "../chat/members";
import { WorkspaceDock } from "../chat/workspace-dock";
import {
  createWorkspaceLinks,
  inWorkspace,
  type OpenReference,
} from "../chat/workspace-links";
import { workspaceOf } from "../chat/workspace-policy";
import { StatusSelect } from "./status-select";

export interface TaskCenterSlot {
  tabBar: () => JSX.Element;
  tabBody: (
    renderSession: (
      tab: CenterSessionTab,
      active: () => boolean,
    ) => JSX.Element,
  ) => JSX.Element;
  active: () => boolean;
  openFileInCenter: () => OpenReference | undefined;
}

/** Keyed by conversation so a different task starts with its own workspace and panel state. */
export function TaskChatLayout(props: {
  id: string;
  state: TaskDetailState;
  layout: Layout;
  docked?: boolean;
  children: (
    header: () => JSX.Element,
    open: () => OpenReference | undefined,
    center: TaskCenterSlot | undefined,
  ) => JSX.Element;
}) {
  const state = props.state;
  const host = useHost();
  const c = colors();
  /** Whether the workspace is shown, once the reader has said so with the button in the chat's bar. */
  const workspaceChosen = signal<boolean | undefined>(undefined);
  const workspaceOpen = () => workspaceChosen() ?? props.layout === "desktop";
  /** The task's workspace there is to read, as its page says of it; undefined while there is none. */
  const workspaceToRead = () => {
    const item = state.task();
    return item?.workspace ? workspaceOf(item) : undefined;
  };
  const ids = () => {
    const item = state.task();
    if (!item?.workspace) return [];
    return workspacesOf(item)
      .filter((one) => one.mode === "local" || one.path !== null)
      .map((one) => one.directoryId ?? one.projectId);
  };
  const canBrowse = () => !props.docked && workspaceToRead() !== undefined;
  const workspaceShown = () => workspaceOpen() && canBrowse();
  const links = createWorkspaceLinks(canBrowse, () =>
    workspaceChosen.set(true),
  );
  const centerController = createCenterTabsController(
    host,
    JSON.stringify([host.address()?.origin, "task", props.id]),
  );
  const primaryTarget = (): WorkspaceTarget | undefined => {
    const firstId = ids()[0];
    if (!firstId) return undefined;
    return state.task()?.directoryIds
      ? { taskId: props.id, directoryId: firstId }
      : { taskId: props.id, projectId: firstId };
  };
  const primaryRootPath = (): string | undefined => {
    const target = primaryTarget();
    const remembered = target
      ? centerController.knownRootPath(target)
      : undefined;
    if (remembered) return remembered;
    const item = state.task();
    if (!item?.workspace) return undefined;
    const first = workspacesOf(item).find(
      (one) => one.mode === "local" || one.path !== null,
    );
    if (first?.path) return first.path;
    if (first?.mode === "local") {
      const project = host.projects().find((p) => p.id === item.projectId);
      const dir = first.directoryId
        ? project?.directories?.find((d) => d.id === first.directoryId)
        : project?.directories?.[0];
      return dir?.path ?? project?.path;
    }
    return undefined;
  };
  const openFileInCenter = (): OpenReference | undefined => {
    if (!canBrowse() || !host.can("taskWorkspace.file")) return undefined;
    const target = primaryTarget();
    if (!target) return undefined;
    return (file) => {
      const item = state.task();
      const entries = item ? workspacesOf(item) : [];
      const roots = entries.map((one) => {
        const entryTarget: WorkspaceTarget = item?.directoryIds
          ? { taskId: props.id, directoryId: one.directoryId ?? one.projectId }
          : { taskId: props.id, projectId: one.projectId };
        return (
          centerController.knownRootPath(entryTarget) ??
          one.path ??
          (one.mode === "local"
            ? host.projects().find((p) => p.id === one.projectId)?.path
            : undefined)
        );
      });
      const match = inWorkspace(
        file,
        roots.length ? roots : [primaryRootPath()],
      );
      if (!match) {
        showToast({ title: uiText("workspaceBadPath"), tone: "red" });
        return;
      }
      const matchedEntry = entries[match.index];
      const matchedTarget: WorkspaceTarget = matchedEntry
        ? item?.directoryIds
          ? {
              taskId: props.id,
              directoryId: matchedEntry.directoryId ?? matchedEntry.projectId,
            }
          : { taskId: props.id, projectId: matchedEntry.projectId }
        : target;
      centerController.openFile({
        target: matchedTarget,
        path: match.path,
        rootPath: roots[match.index] ?? primaryRootPath(),
        line: file.line,
        mode: "file",
      });
    };
  };
  const showCenterBar = () =>
    !props.docked &&
    (canBrowse() || centerController.tabs().length > 0) &&
    (centerController.tabs().length > 0 ||
      host.can("taskWorkspace.terminalOpen") ||
      host.can("taskWorkspace.sessionCreate"));
  const workspace = computed(() => {
    const item = state.task();
    if (!item?.workspace) return { label: "", mono: false };
    if (item.workspace.branch != null)
      return { label: item.workspace.branch, mono: true };
    if (item.workspace.mode === "worktree")
      return { label: uiText("draftWorktree"), mono: false };
    const project = host.projects().find((p) => p.id === item.projectId);
    return {
      label: project?.name || project?.path || "",
      mono: !project?.name,
    };
  });
  // A cancelled task has no composer. Let the user pick who will run it before reopening.
  const cancelledProject = () => {
    const task = state.task();
    if (
      task?.status !== "cancelled" ||
      task.archivedAt ||
      !task.executionConversationId ||
      !state.executor() ||
      (task.children?.length && !task.runsWithChildren) ||
      !host.can("conversations.switchTaskAgent")
    )
      return;
    return host
      .projects()
      .find((p) => p.id === task.projectId && p.kind === "project");
  };
  // A rerun starts unnamed. Never borrow a previous run's or a reviewer's title.
  const sessionTitle = () =>
    state.task()?.runs.findLast((run) => run.agentId === null)?.sessionTitle;
  const actionSize = () => (state.phone() ? control.touch : control.md);
  const header = () => (
    <View
      testID="task-chat-context"
      style={{
        ...row,
        gap: state.phone() ? space[4] : space[8],
        paddingHorizontal: space[16],
        paddingVertical: state.phone() ? space[4] : space[8],
        borderBottomWidth: 1,
        borderColor: c().border,
      }}
    >
      <View
        style={{
          flex: 1,
          minWidth: 0,
          ...(state.phone() ? {} : { ...row, gap: space[8] }),
        }}
      >
        <View
          style={{
            ...row,
            gap: state.phone() ? space[4] : space[8],
            flexShrink: 1,
            minWidth: 0,
          }}
        >
          <If
            when={cancelledProject()}
            else={
              <>
                <If when={state.executor()}>
                  {(agent) => <AgentFace id={agent().id} size={icon.md} />}
                </If>
                <Label variant="small" lines={1} style={{ flexShrink: 1 }}>
                  {state.executor()?.name}
                  <If when={sessionTitle()}>{(title) => ` · ${title()}`}</If>
                </Label>
              </>
            }
          >
            {(project) => (
              <StewardMenu
                appearance="composer"
                phone={state.phone()}
                conversationId={state.task()?.executionConversationId ?? ""}
                current={state.executor()?.id}
                members={[]}
                taskProject={project()}
                modelOverride={state.task()?.modelOverride}
              />
            )}
          </If>
        </View>
        <Label
          variant="caption"
          mono={workspace().mono}
          tone="muted"
          lines={1}
          style={state.phone() ? undefined : { flex: 1, minWidth: 0 }}
        >
          {workspace().label}
        </Label>
        <If when={!workspaceToRead()}>
          <Label
            variant="caption"
            tone="muted"
            lines={1}
            style={{ flexShrink: 1 }}
          >
            {uiText("workspaceUnmade")}
          </Label>
        </If>
      </View>
      <If when={state.task()}>
        {(item) => (
          <If
            when={item().archivedAt}
            else={
              <>
                <If when={canBrowse()}>
                  <Button
                    label={uiText("workspacePanel")}
                    icon="sidebar"
                    iconOnly
                    tone="ghost"
                    size={actionSize()}
                    iconSize={icon.md}
                    iconTestID="task-workspace-toggle"
                    expanded={workspaceOpen()}
                    onPress={() => workspaceChosen.set(!workspaceOpen())}
                  />
                </If>
                <StatusSelect item={item()} state={state} compact align="end" />
                <Button
                  label={uiText("archive")}
                  icon="archive"
                  iconOnly
                  tone="ghost"
                  size={actionSize()}
                  onPress={() => state.archive.set(true)}
                />
              </>
            }
          >
            <Button
              label={uiText("unarchive")}
              size={actionSize()}
              onPress={() =>
                void host.action(() =>
                  host.call("tasks", "unarchive", { taskId: props.id }),
                )
              }
            />
          </If>
        )}
      </If>
    </View>
  );

  const mainTabLabel = () => {
    const title = sessionTitle();
    if (title) return title;
    const item = state.task();
    return item ? `#${item.number} ${item.title}` : uiText("centerMainSession");
  };
  const centerSlot: TaskCenterSlot | undefined = props.docked
    ? undefined
    : {
        tabBar: () => (
          <If when={showCenterBar()}>
            <CenterTabBar
              controller={centerController}
              mainLabel={mainTabLabel()}
              mainAgentId={state.executor()?.id}
              target={primaryTarget}
              rootPath={primaryRootPath}
              taskId={props.id}
              phone={state.phone()}
            />
          </If>
        ),
        tabBody: (renderSession) => (
          <CenterTabBody
            controller={centerController}
            renderSession={renderSession}
          />
        ),
        active: () => centerController.activeId() !== MAIN_TAB_ID,
        openFileInCenter,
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
      <View style={grow}>{props.children(header, links.open, centerSlot)}</View>
      <If when={workspaceShown()}>
        <WorkspaceDock
          layout={props.layout}
          pending={links.pending}
          owner={{ taskId: props.id }}
          byDirectory={!!state.task()?.directoryIds}
          ids={ids()}
          center={centerController.actions}
          close={() => workspaceChosen.set(false)}
        />
      </If>
    </View>
  );
}
