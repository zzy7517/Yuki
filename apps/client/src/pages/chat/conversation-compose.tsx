import { colors, Label, space } from "../../ui";
import { hasProjectChats } from "../../services/project-chats";
import { hasActiveSwarmWork } from "../../services/swarms";
import { type JSX, View } from "nsh";
import { uiText } from "../../i18n";
import { Composer } from "./composer";
import { ComposerGitBar } from "./composer-git-bar";
import { ReadOnlySubagentsBar } from "./composer-session-details";
import { SwarmStrip } from "./swarm/swarm-strip";
import type { SubtaskTarget } from "./quick-subtask";
import type { ConversationViewProps } from "./conversation-controller";

export function ConversationComposer(view: ConversationViewProps): JSX.Element {
  const {
    session: {
      props,
      host,
      phone,
      project,
      title,
      group,
      projectChat,
      state: {
        capabilities,
        target,
        outbox,
        summary,
        members,
        leaderId,
        info,
        busy,
        runningReplies,
        timeline,
        historical,
      },
    },
    participants: { agentPicker, addressable, composerBlock, taskContext },
    navigation: { openTask },
    tabs: {
      openSubagent,
      reviewDraft,
      ownCenterEnabled,
      ownCenter,
      chatActive,
    },
    actions: {
      widgetDraft,
      quote,
      canResetContext,
      resetContextNow,
      rewindFrom,
    },
    questions: { firstAsk, firstProposal },
  } = view.chat;
  const c = colors();
  const { links, ownCenterTarget } = view.chat.tabs;
  const workspace = links.composer(ownCenterTarget);
  const isSwarmCoordinator = (): boolean =>
    props.access?.kind === "task" &&
    props.taskSession?.executionMode?.() === "swarm";
  const swarmRunning = (): boolean =>
    isSwarmCoordinator() &&
    hasActiveSwarmWork(
      view.chat.swarm.snapshot()?.swarm ?? view.chat.swarm.summary(),
    );
  const canStop = (): boolean =>
    (runningReplies() || swarmRunning()) &&
    (host.can("conversations.stop") ||
      (isSwarmCoordinator() &&
        Boolean(props.taskSession?.taskId()) &&
        host.can("tasks.stop")));
  const stopTaskSwarm = (): void => {
    const taskId = props.taskSession?.taskId();
    void host.action(async () => {
      if (taskId !== undefined && taskId !== "" && host.can("tasks.stop")) {
        await host.call("tasks", "stop", { taskId });
      } else if (host.can("conversations.stop")) {
        await host.call("conversations", "stop", { conversationId: props.id });
      }
    });
  };
  const subtask = (): SubtaskTarget | undefined => {
    if (
      props.access?.kind !== "task" ||
      props.taskSession?.executionMode?.() === "swarm" ||
      !host.can("tasks.createSubtask")
    ) {
      return undefined;
    }
    const agentId = taskContext()?.executorId;
    if (agentId === undefined || agentId === null) {
      return undefined;
    }
    return {
      conversationId: props.id,
      agentId,
      phone: phone(),
      // A new user message would count as an answer to a pending task question.
      canAsk: host.can("conversations.send") && !firstAsk(),
      onOpen: openTask,
    };
  };
  function sessionId(): string | undefined {
    const member = members().find((one) => Boolean(one.sessionId));
    return (
      member?.sessionId ??
      props.taskSession
        ?.questionRuns()
        .findLast((run) => Boolean(run.sessionId))?.sessionId ??
      undefined
    );
  }
  return (
    <>
      <If when={historical()}>
        <View
          style={{
            paddingVertical: space[12],
            paddingHorizontal: space[16],
            borderTopWidth: 1,
            borderColor: c().border,
          }}
        >
          <Label variant="small" tone="muted">
            {uiText("projectHistoryHint")}
          </Label>
        </View>
      </If>
      <SwarmStrip swarm={view.chat.swarm} phone={phone()} />
      <If when={capabilities().compose && !host.missing(target())}>
        <Composer
          topRightSlot={
            props.taskSession?.composerStatusStrip ??
            ((narrow): JSX.Element => (
              <ComposerGitBar
                workspace={workspace}
                phone={phone()}
                narrow={narrow()}
              />
            ))
          }
          onOpenSubagent={openSubagent()}
          draft={outbox}
          reviewDraft={reviewDraft}
          focus={{
            hasTaskTabs:
              props.center?.hasTabs ??
              ((): boolean =>
                ownCenterEnabled() && ownCenter.tabs().length > 0),
            active: chatActive(),
            autoFocus: props.focusComposer,
            deferFocus: Boolean(firstAsk()) || Boolean(firstProposal()),
          }}
          agentPicker={agentPicker()}
          subtask={subtask()}
          modelOverride={
            props.taskSession?.modelOverride() ?? summary()?.modelOverride
          }
          id={props.id}
          name={title()}
          members={members()}
          leader={leaderId()}
          group={group()}
          type={info()?.type ?? summary()?.type}
          addressable={addressable()}
          missingDirectory={
            hasProjectChats(host) &&
            projectChat() &&
            project()?.directories?.length === 0
          }
          busy={busy()}
          commandsEnabled={capabilities().commands}
          directoryId={(info() ?? summary())?.directoryIds?.[0]}
          projectId={
            project()?.kind === "agent_home" ? undefined : project()?.id
          }
          blocked={composerBlock()}
          writing={runningReplies()}
          stoppable={canStop()}
          onStop={isSwarmCoordinator() ? stopTaskSwarm : undefined}
          stopLabel={swarmRunning() ? uiText("swarmStopAll") : undefined}
          stopTooltip={
            swarmRunning() ? uiText("swarmStopAllShortcut") : undefined
          }
          latest={timeline()?.messages.at(-1)}
          layout={props.layout}
          held={timeline()?.held ?? []}
          kind={
            info()?.kind ??
            summary()?.kind ??
            (props.captain === true ? "captain" : "group")
          }
          widgetDraft={widgetDraft()}
          quote={quote()}
          onResetContext={canResetContext() ? resetContextNow : undefined}
          onRewind={capabilities().edit ? rewindFrom : undefined}
        />
      </If>
      <If when={!capabilities().compose}>
        <If when={!host.missing(target())}>
          {props.taskSession?.composerStatusStrip?.()}
          {props.taskSession?.readOnlyFooter?.()}
        </If>
        <ReadOnlySubagentsBar
          sessionId={sessionId}
          phone={phone()}
          onOpenSubagent={openSubagent()}
        />
      </If>
    </>
  );
}
