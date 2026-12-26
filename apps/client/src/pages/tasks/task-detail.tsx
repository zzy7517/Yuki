import type { JSX } from "nsh";
import type { Layout } from "../../components";
import type { OpenArtifactInput } from "../../services/artifacts";
import { uiText } from "../../i18n";
import { Conversation } from "../chat/conversation";
import { TaskChatLayout } from "./task-chat-layout";
import { TaskDetailSkeleton } from "./skeleton";
import { TaskDetailDialogs } from "./task-detail-dialogs";
import { TaskDetailMissing } from "./task-detail-missing";
import { createTaskDetailState } from "./task-detail-state";

interface TaskDetailProps {
  id: string;
  unread?: (() => JSX.Element) | undefined;
  layout: Layout;
  onClose: () => void;
  /** Opens a task related to this one: over it, with a way back to it. */
  onTask: (id: string) => void;
  /** In the chat's side panel: under its tabs, its own top bar, a way back to the tabs. */
  docked?: boolean;
  /** Optional parent opener used when docked inside another view without its own center strip. */
  onOpenArtifact?: ((input: OpenArtifactInput) => void) | undefined;
}

/** Use the same page from the board, a report, the inbox or a docked task.
 * The conversation owns a draft and a history cursor, both keyed to its id. */
export function TaskDetail(props: TaskDetailProps) {
  const state = createTaskDetailState(props);
  const chat = () =>
    !state.gone()
      ? (state.task()?.executionConversationId ?? state.task()?.id)
      : undefined;
  return (
    <If
      when={chat()}
      else={
        <>
          {props.unread?.()}
          <TaskDetailMissing
            state={state}
            skeleton={<TaskDetailSkeleton label={uiText("loadingTask")} />}
            onBack={props.onClose}
          />
        </>
      }
    >
      {(chatId) => (
        <Each
          of={[{ taskId: props.id, chatId: chatId() }]}
          key={(entry) => JSON.stringify(entry)}
        >
          {(id) => (
            <TaskChatLayout
              id={props.id}
              layout={props.layout}
              state={state}
              onBack={props.onClose}
              unread={props.unread}
              docked={props.docked}
              onOpenArtifact={props.onOpenArtifact}
            >
              {(header, open, center) => (
                <>
                  <Conversation
                    id={id().chatId}
                    layout={props.layout}
                    onBack={props.onClose}
                    onTask={props.onTask}
                    onTaskPage={props.onTask}
                    onRelatedTask={props.onTask}
                    onAccessLost={props.onClose}
                    onCloseTask={props.onClose}
                    contextTitle={`#${state.task()?.number}`}
                    taskHeader={header}
                    centerTabBar={center?.tabBar}
                    centerTabBody={
                      center
                        ? (onArtifactDraftPrompt) =>
                            center.tabBody(
                              (tab, active) => (
                                <Conversation
                                  id={tab.conversationId}
                                  layout={props.layout}
                                  embedded
                                  embeddedDirectory={
                                    state.task()?.workspace?.path ?? undefined
                                  }
                                  access={{
                                    kind: "temp",
                                    draft: tab.draft,
                                    machineId: tab.machineId,
                                  }}
                                  focusComposer={
                                    props.layout === "desktop" && active()
                                  }
                                  fileOpener={open}
                                  fileOpenerInCenter={center.openFileInCenter}
                                  onOpenArtifact={center.openArtifact}
                                  onTask={props.onTask}
                                  onTaskPage={props.onTask}
                                  onRelatedTask={props.onTask}
                                  onAccessLost={() => undefined}
                                  onCloseTask={props.onClose}
                                />
                              ),
                              onArtifactDraftPrompt,
                            )
                        : undefined
                    }
                    hasTaskTabs={center?.hasTabs}
                    centerActive={center?.active}
                    reviewDraft={center?.reviewDraft}
                    fileOpener={open}
                    fileOpenerInCenter={center?.openFileInCenter}
                    onOpenSubagent={center?.openSubagent}
                    onOpenArtifact={
                      center?.openArtifact ?? props.onOpenArtifact
                    }
                    access={state.access()}
                    taskModel={state.task()?.modelOverride}
                    focusComposer={props.layout === "desktop" && !props.docked}
                    taskRunStarts={state.runStarts()}
                    pendingTaskRun={state.pendingRun()}
                    questionRuns={state.task()?.runs ?? []}
                  />
                  <TaskDetailDialogs
                    id={props.id}
                    layout={props.layout}
                    onClose={props.onClose}
                    state={state}
                  />
                </>
              )}
            </TaskChatLayout>
          )}
        </Each>
      )}
    </If>
  );
}
