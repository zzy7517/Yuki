import type { MessagePart } from "./model";
import type { JSX } from "nsh";
import {
  type ChatAsk,
  askOf,
  type InteractionView,
} from "@yuki/client-contracts";
import { AskCard } from "../ask";
import { Question } from "../approvals";

export function MessageQuestions(input: MessagePart): JSX.Element {
  const model = input.model;
  const { item, host } = model;
  const asked = (): ChatAsk | undefined =>
    item().status === "waiting_for_input" ? askOf(item().data) : undefined;
  const question = (): InteractionView | undefined =>
    asked()
      ? undefined
      : host.pending().find((entry) => entry.replyId === item().id);

  return (
    <>
      <If when={asked()}>
        {(ask) => (
          <Each of={[ask()]} key={(request) => request.requestId}>
            {(request) => (
              <AskCard
                ask={request()}
                conversationId={item().conversationId}
                messageId={item().id}
                agentId={item().agentId}
              />
            )}
          </Each>
        )}
      </If>
      <If when={question()}>{(entry) => <Question item={entry()} />}</If>
    </>
  );
}
