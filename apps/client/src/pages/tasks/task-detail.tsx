import type { Layout } from "../../components";
import { View } from "nsh";
import { Button, colors, grow, Label, row } from "../../components";
import { AgentFace } from "../../components/agent-face";
import { control, icon, space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { Conversation } from "../chat/conversation";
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
              style={{ ...grow, backgroundColor: c().canvas }}
            >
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
              <TaskDetailDialogs
                id={props.id}
                layout={props.layout}
                onClose={props.onClose}
                state={state}
              />
            </View>
          )}
        </Each>
      )}
    </If>
  );
}
