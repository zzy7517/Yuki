import type { Layout } from "../../components";
import { signal, View, windowSize } from "nsh";
import { paneWidth } from "../../app/pane-width";
import {
  Button,
  colors,
  Compact,
  dialogWidth,
  grow,
  Label,
  Modal,
  PaneHandle,
  row,
} from "../../components";
import { AgentFace } from "../../components/agent-face";
import { control, icon, space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { Conversation } from "../chat/conversation";
import { WorkspacePanel } from "../chat/workspace-panel";
import { workspaceOf } from "../chat/workspace-policy";
import { StatusSelect } from "./status-select";
import { TaskQuestions } from "./task-questions";
import { TaskDetailSkeleton } from "./skeleton";
import { TaskDetailDialogs } from "./task-detail-dialogs";
import { TaskDetailMissing } from "./task-detail-missing";
import { createTaskDetailState } from "./task-detail-state";

interface TaskDetailProps {
  id: string;
  layout: Layout;
  onClose: () => void;
  fromChat?: boolean;
  /** Opens a task related to this one: over it, with a way back to it. */
  onTask: (id: string) => void;
  /** In the chat's side panel: under its tabs, its own top bar, a way back to the tabs. */
  docked?: boolean;
}

/** Use the same page from the board, a report, the inbox or a docked task.
 * The conversation owns a draft and a history cursor, both keyed to its id. */
export function TaskDetail(props: TaskDetailProps) {
  const state = createTaskDetailState(props);
  const host = useHost();
  const c = colors();
  const chat = () =>
    !state.gone()
      ? (state.task()?.executionConversationId ?? state.task()?.id)
      : undefined;
  /** Whether the workspace is shown, once the reader has said so with the button in the chat's bar. */
  const workspaceChosen = signal<boolean | undefined>(undefined);
  /**
   * The task's workspace beside its chat: open from the start on a desktop, where there is room
   * for it on the right; on a phone and a tablet it opens by hand, over the chat, as there is
   * not. Never in the chat's own side panel (`docked`), which is that narrow already. A task
   * with no workspace to read (`workspaceOf`) has neither the panel nor its button, until a
   * run makes one.
   */
  const workspaceOpen = () => workspaceChosen() ?? props.layout === "desktop";
  const phone = () => props.layout === "phone";
  /** The task's workspace there is to read, as its page says of it; undefined while there is none. */
  const workspaceToRead = () => {
    const item = state.task();
    return item === undefined ? undefined : workspaceOf(item);
  };
  const workspaceShown = () =>
    workspaceOpen() && !props.docked && workspaceToRead() !== undefined;
  const workspacePanel = () => (
    <Compact>
      <WorkspacePanel
        taskId={props.id}
        projectId={workspaceToRead()?.projectId}
      />
    </Compact>
  );
  const workspace = () => {
    const item = state.task();
    if (!item) return "";
    const project = host.projects().find((p) => p.id === item.projectId);
    return (
      item.workspace.branch ??
      (item.workspace.mode === "worktree"
        ? uiText("draftWorktree")
        : project?.name || project?.path || "")
    );
  };
  const readOnly = () => {
    const item = state.task();
    return (
      !item ||
      !!item.archivedAt ||
      !!item.children?.length ||
      !state.executor() ||
      item.status === "done" ||
      item.status === "cancelled" ||
      item.status === "backlog"
    );
  };
  const header = () => (
    <View
      testID="task-chat-context"
      style={{
        ...row,
        gap: space[8],
        paddingHorizontal: space[16],
        paddingVertical: space[8],
        borderBottomWidth: 1,
        borderColor: c().border,
      }}
    >
      <If when={state.executor()}>
        {(agent) => <AgentFace id={agent().id} size={icon.md} />}
      </If>
      <Label variant="small" lines={1} style={{ flexShrink: 1 }}>
        {state.executor()?.name}
      </Label>
      <Label
        variant="caption"
        tone="muted"
        lines={1}
        style={{ flex: 1, minWidth: 0 }}
      >
        {workspace()}
      </Label>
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
                <StatusSelect item={item()} state={state} compact align="end" />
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
  );
  return (
    <If
      when={chat()}
      else={
        <TaskDetailMissing
          state={state}
          skeleton={<TaskDetailSkeleton label={uiText("loadingTask")} />}
          onBack={props.onClose}
          fromChat={props.fromChat}
        />
      }
    >
      {(chatId) => (
        <Each of={[chatId()]} key={(id) => id}>
          {(id) => (
            <View
              testID="task-chat"
              style={{
                ...row,
                ...grow,
                // As tall as the row: left to `row`'s own centring, the chat would be only as
                // tall as its content, and the transcript would have no room of its own.
                alignItems: "stretch",
                backgroundColor: c().canvas,
              }}
            >
              {/* The chat takes the room the workspace panel leaves it. */}
              <View style={grow}>
                <Conversation
                  id={id()}
                  layout={props.layout}
                  onBack={props.onClose}
                  onTask={props.onTask}
                  onTaskPage={props.onTask}
                  onRelatedTask={props.onTask}
                  onAccessLost={props.onClose}
                  onCloseTask={props.onClose}
                  execution={{
                    title: `#${state.task()?.number} ${state.task()?.title}`,
                    header,
                    beforeComposer: () => <TaskQuestions state={state} />,
                    readOnly:
                      !state.task()?.executionConversationId || readOnly(),
                    historyTarget: state.task()?.executionConversationId
                      ? undefined
                      : `tasks.${props.id}`,
                  }}
                />
              </View>
              <If when={props.layout === "desktop" && workspaceShown()}>
                <View
                  style={{
                    width: paneWidth("panel"),
                    borderLeftWidth: 1,
                    borderColor: c().border,
                    flexShrink: 0,
                  }}
                >
                  {workspacePanel()}
                  <PaneHandle pane="panel" />
                </View>
              </If>
              <TaskDetailDialogs
                id={props.id}
                layout={props.layout}
                onClose={props.onClose}
                state={state}
              />
              <If when={props.layout !== "desktop" && workspaceShown()}>
                <Modal
                  title={uiText("workspacePanel")}
                  width={dialogWidth.sm}
                  side={!phone()}
                  sheet={phone()}
                  phone={phone()}
                  // A sheet is as tall as what it holds, and the list of changes is only as tall
                  // as the room the panel leaves it: given no height, the sheet leaves it none,
                  // and the list is not drawn. So the sheet is given one, as the chat's drawer is.
                  height={
                    phone() ? Math.max(0, windowSize().height - 104) : "100%"
                  }
                  onClose={() => workspaceChosen.set(false)}
                >
                  {workspacePanel()}
                </Modal>
              </If>
            </View>
          )}
        </Each>
      )}
    </If>
  );
}
