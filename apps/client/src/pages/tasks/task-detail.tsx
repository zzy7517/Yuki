import type { Layout } from "../../ui";
import type { JSX } from "nsh";

import type { OpenArtifactInput } from "../../services/artifacts";
import { uiText } from "../../i18n";
import { Conversation, type ConversationCenter } from "../chat/conversation";
import type { OpenReference } from "../chat/workspace-links";
import { TaskChatLayout, type TaskCenterSlot } from "./task-chat-layout";
import { TaskDetailSkeleton } from "./skeleton";
import { TaskDetailDialogs } from "./task-detail-dialogs";
import { TaskDetailMissing } from "./task-detail-missing";
import { createTaskDetailState } from "./task-detail-state";

interface TaskDetailProps {
  id: string;
  covered?: boolean;
  unread?: (() => JSX.Element) | undefined;
  layout: Layout;
  onClose: () => void;
  /** Opens a task related to this one: over it, with a way back to it. */
  onTask: (id: string) => void;
  /** In the chat's side panel: under its tabs, its own top bar, a way back to the tabs. */
  docked?: boolean;
  /** Optional parent opener used when docked inside another view without its own center strip. */
  onOpenArtifact?: ((input: OpenArtifactInput) => void) | undefined;
  /** Optional conversation opener used when docked inside another view without center tabs. */
  onNeedConversation?: ((id: string) => void) | undefined;
}

/** Use the same page from the board, a notification or a docked task.
 * The conversation owns a draft and a history cursor, both keyed to its id. */
export function TaskDetail(props: TaskDetailProps): JSX.Element {
  const state = createTaskDetailState(props);
  const chat = (): string | undefined =>
    !state.gone()
      ? (state.task()?.executionConversationId ?? state.task()?.id)
      : undefined;
  function conversationCenter(
    center: TaskCenterSlot | undefined,
    open: () => OpenReference | undefined,
  ): ConversationCenter | undefined {
    if (!center) {
      return undefined;
    }
    return {
      tabBar: center.tabBar,
      active: center.active,
      hasTabs: center.hasTabs,
      reviewDraft: center.reviewDraft,
      openSubagent: center.openSubagent,
      tabBody: (onArtifactDraftPrompt) =>
        center.tabBody(
          (tab, active) => (
            <Conversation
              id={tab.conversationId}
              layout={props.layout}
              embedded={{
                directory: state.task()?.workspace?.path ?? undefined,
              }}
              access={{
                kind: "temp",
                draft: tab.draft,
                machineId: tab.machineId,
              }}
              focusComposer={props.layout === "desktop" && active()}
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
          (tab, active) => {
            const workerWritable = (): boolean => {
              const item = state.task();
              if (
                !item ||
                (item.archivedAt !== undefined &&
                  item.archivedAt !== null &&
                  item.archivedAt !== 0) ||
                item.status === "done" ||
                item.status === "cancelled"
              ) {
                return false;
              }
              const swarm = state.taskSwarm();
              if (!swarm) {
                return false;
              }
              const live = swarm.members.find(
                (m) => m.conversationId === tab.conversationId,
              );
              return (
                live !== undefined && !live.killed && live.state !== "killed"
              );
            };
            return (
              <Conversation
                id={tab.conversationId}
                covered={props.covered === true || !active()}
                layout={props.layout}
                embedded={{
                  directory: state.task()?.workspace.path ?? undefined,
                  swarmWorker: {
                    memberName: tab.memberName,
                    onBackToCoordinator: center.selectMain,
                  },
                }}
                access={{
                  kind: "swarmWorker",
                  taskId: props.id,
                  memberName: tab.memberName,
                  writable: workerWritable(),
                }}
                focusComposer={props.layout === "desktop" && active()}
                fileOpener={open}
                fileOpenerInCenter={center.openFileInCenter}
                onOpenArtifact={center.openArtifact}
                onNeedConversation={(cid) => {
                  center.openSwarmMember(cid);
                }}
                onTask={props.onTask}
                onTaskPage={props.onTask}
                onRelatedTask={props.onTask}
                onAccessLost={() => {
                  center.closeTab(tab.id);
                }}
                onCloseTask={props.onClose}
              />
            );
          },
          onArtifactDraftPrompt,
        ),
    };
  }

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
              onTask={props.onTask}
              onBack={props.onClose}
              unread={props.unread}
              docked={props.docked}
              onOpenArtifact={props.onOpenArtifact}
            >
              {(header, open, center, slots) => (
                <>
                  <Conversation
                    id={id().chatId}
                    covered={
                      props.covered === true || center?.active() === true
                    }
                    layout={props.layout}
                    onBack={props.onClose}
                    onTask={props.onTask}
                    onTaskPage={props.onTask}
                    onRelatedTask={props.onTask}
                    onNeedConversation={(cid) => {
                      if (center) {
                        center.openSwarmMember(cid);
                      } else {
                        props.onNeedConversation?.(cid);
                      }
                    }}
                    onAccessLost={props.onClose}
                    onCloseTask={props.onClose}
                    taskSession={{
                      taskId: () => id().taskId,
                      executionMode: () => state.task()?.executionMode,
                      header,
                      title: () => `#${state.task()?.number}`,
                      runStarts: state.runStarts,
                      pendingRun: state.pendingRun,
                      questionRuns: () => state.task()?.runs ?? [],
                      modelOverride: () => state.task()?.modelOverride,
                      composerStatusStrip: slots.composerStatusStrip,
                      readOnlyFooter: slots.readOnlyFooter,
                    }}
                    center={conversationCenter(center, open)}
                    fileOpener={open}
                    fileOpenerInCenter={center?.openFileInCenter}
                    onOpenArtifact={
                      center?.openArtifact ?? props.onOpenArtifact
                    }
                    access={state.access()}
                    focusComposer={
                      props.layout === "desktop" && props.docked !== true
                    }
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
