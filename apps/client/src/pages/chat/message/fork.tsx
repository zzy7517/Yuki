import type { MessagePart } from "./model";
import type { JSX } from "nsh";
import type {
  ConversationInfo,
  GlobalLeaderView,
} from "@yuki/client-contracts";
import { uiText } from "../../../i18n";
import { ForkReply } from "../native-actions";
import { activeReply } from "../member-status";

export function MessageFork(input: MessagePart): JSX.Element {
  const model = input.model;
  const { props, memberSession, item, host } = model;

  return (
    <If
      when={(() => {
        if (
          props.readOnly === true ||
          props.captain === true ||
          props.taskContext?.isTask === true
        ) {
          return null;
        }
        const hasAnchor = Boolean(item().data.forkAnchor);
        if (
          item().author !== "agent" ||
          item().status !== "done" ||
          !hasAnchor ||
          !host.can("sessions.fork")
        ) {
          return null;
        }
        const activeSession = memberSession();
        if (
          activeSession === undefined ||
          activeSession === null ||
          activeSession === "" ||
          item().data.forkSession !== activeSession
        ) {
          return null;
        }
        const chat = host.conversation(item().conversationId);
        const info = host.section<ConversationInfo>(
          `conversations.${item().conversationId}`,
          "info",
        );
        if ((info?.archived ?? chat?.archived) === true) {
          return null;
        }
        const leaderId = host.section<GlobalLeaderView | null>(
          "conversations",
          "globalLeader",
        )?.conversationId;
        if (
          leaderId !== undefined &&
          leaderId !== "" &&
          leaderId === item().conversationId
        ) {
          return null;
        }
        return {
          session: activeSession,
          workspaceTask: info?.workspaceTask ?? chat?.workspaceTask,
          title:
            info?.name ??
            chat?.name ??
            host.agentDisplay(item().agentId)?.name ??
            uiText("agent"),
        };
      })()}
    >
      {(forkInfo) => (
        <ForkReply
          session={forkInfo().session}
          messageId={item().id}
          title={forkInfo().title}
          workspaceTask={forkInfo().workspaceTask}
          agentId={item().agentId}
          phone={props.phone}
          busy={props.members.some(
            (m) => m.sessionId === forkInfo().session && activeReply(m.status),
          )}
        />
      )}
    </If>
  );
}
