import type { JSX } from "nsh";
import { uiText } from "../../i18n";
import { InviteAgents } from "./members";
import { ResetProjectDialog } from "../../components/reset-project-dialog";
import { RemoveMember } from "./remove-member";
import { MemberInspect } from "./run/member-inspect";
import { RunPanel } from "./run/run-panel";
import type { ConversationViewProps } from "./conversation-controller";
import { QuestionResponse } from "./conversation-question-views";
import { SwarmPanel } from "./swarm/swarm-panel";

export function ConversationDialogs(view: ConversationViewProps): JSX.Element {
  const {
    session: {
      props,
      phone,
      directAgent,
      state: { info, members, messages },
    },
    participants: { invite, member, removing },
    actions: {
      resetAgents,
      resetAsk,
      resetFailure,
      clearingContext,
      resetContextNow,
    },
  } = view.chat;
  return (
    <>
      <SwarmPanel
        swarm={view.chat.swarm}
        phone={phone()}
        onOpenConversation={(id) => {
          props.onNeedConversation?.(id);
        }}
      />
      <QuestionResponse chat={view.chat} />
      <If when={resetAsk()}>
        {(ask) => (
          <ResetProjectDialog
            direct={(directAgent() ?? "") !== ""}
            agents={resetAgents()}
            topics={ask()}
            phone={phone()}
            busy={clearingContext()}
            error={resetFailure()}
            onConfirm={() => void resetContextNow("project")}
            onClose={() => {
              resetAsk.set(undefined);
              resetFailure.set("");
            }}
          />
        )}
      </If>
      <If when={info()}>
        {(current) => (
          <If when={removing()}>
            {(agentId) => (
              <RemoveMember
                info={current()}
                members={members()}
                agentId={agentId()}
                phone={phone()}
                onClose={() => {
                  removing.set(undefined);
                }}
              />
            )}
          </If>
        )}
      </If>
      <If when={invite()}>
        <InviteAgents
          conversationId={props.id}
          members={members()}
          layout={props.layout}
          onClose={() => {
            invite.set(false);
          }}
        />
      </If>
      <If when={member()}>
        {(selected) => (
          <RunPanel
            title={uiText("inspectRun")}
            phone={phone()}
            onClose={() => {
              member.set(undefined);
            }}
          >
            <MemberInspect
              session={selected().session}
              agentId={selected().id}
              phone={phone()}
              hideContext={props.access?.kind === "temp"}
              reply={messages().findLast(
                (message) =>
                  message.author === "agent" &&
                  message.agentId === selected().id,
              )}
              onClose={() => {
                member.set(undefined);
              }}
            />
          </RunPanel>
        )}
      </If>
    </>
  );
}
