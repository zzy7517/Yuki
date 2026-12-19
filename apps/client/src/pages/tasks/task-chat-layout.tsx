import type { JSX } from "nsh";
import type { TaskDetailState } from "./task-detail-state";
import type { Layout } from "../../components";
import { computed, signal, View } from "nsh";
import { workspacesOf } from "../../services/bindings";
import { Button, colors, grow, Label, row } from "../../components";
import { AgentFace } from "../../components/agent-face";
import { control, icon, space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { StewardMenu } from "../chat/members";
import { WorkspaceDock } from "../chat/workspace-dock";
import { workspaceOf } from "../chat/workspace-policy";
import { StatusSelect } from "./status-select";
import { TaskVerificationBar } from "./verification-view";

/** Keyed by conversation so a different task starts with its own workspace and panel state. */
export function TaskChatLayout(props: {
  id: string;
  state: TaskDetailState;
  layout: Layout;
  docked?: boolean;
  children: (header: () => JSX.Element) => JSX.Element;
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
  const workspaceShown = () =>
    workspaceOpen() && !props.docked && workspaceToRead() !== undefined;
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
  const showVerificationBar = () => {
    if (!host.can("tasks.verify")) return undefined;
    const item = state.task();
    const sec = state.verification();
    if (!item || !sec) return undefined;
    if (
      item.status === "in_review" ||
      sec.configuredChecks.length > 0 ||
      sec.history.length > 0
    ) {
      return sec;
    }
    return undefined;
  };
  const header = () => (
    <>
      <View
        testID="task-chat-context"
        style={{
          ...row,
          gap: props.layout === "phone" ? space[4] : space[8],
          paddingHorizontal: space[16],
          paddingVertical: space[8],
          borderBottomWidth: 1,
          borderColor: c().border,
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
            />
          )}
        </If>
        <Label
          variant="caption"
          mono={workspace().mono}
          tone="muted"
          lines={1}
          style={{ flex: 1, minWidth: 0 }}
        >
          {workspace().label}
        </Label>
        <If when={!workspaceToRead()}>
          <Label variant="caption" tone="muted" style={{ flexShrink: 1 }}>
            {uiText("workspaceUnmade")}
          </Label>
        </If>
        <If when={state.task()}>
          {(item) => (
            <If
              when={item().archivedAt}
              else={
                <>
                  <If when={!props.docked && workspaceToRead() !== undefined}>
                    <Button
                      label={uiText("workspacePanel")}
                      icon="sidebar"
                      iconOnly
                      tone="ghost"
                      size={control.md}
                      iconSize={icon.md}
                      iconTestID="task-workspace-toggle"
                      expanded={workspaceOpen()}
                      onPress={() => workspaceChosen.set(!workspaceOpen())}
                    />
                  </If>
                  <StatusSelect
                    item={item()}
                    state={state}
                    compact
                    align="end"
                  />
                  <Button
                    label={uiText("archive")}
                    icon="archive"
                    iconOnly
                    tone="ghost"
                    size={control.md}
                    onPress={() => state.archive.set(true)}
                  />
                </>
              }
            >
              <Button
                label={uiText("unarchive")}
                size={control.md}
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
      <If when={showVerificationBar()}>
        {(sec) => (
          <TaskVerificationBar
            section={sec()}
            phone={state.phone()}
            archived={Boolean(state.task()?.archivedAt)}
            runningAction={state.verifyingChecks()}
            onRunChecks={(ids) => void state.runVerification(ids)}
            onRefresh={() => state.refreshVerification()}
          />
        )}
      </If>
    </>
  );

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
      <View style={grow}>{props.children(header)}</View>
      <If when={workspaceShown()}>
        <WorkspaceDock
          layout={props.layout}
          owner={{ taskId: props.id }}
          byDirectory={!!state.task()?.directoryIds}
          ids={ids()}
          close={() => workspaceChosen.set(false)}
        />
      </If>
    </View>
  );
}
