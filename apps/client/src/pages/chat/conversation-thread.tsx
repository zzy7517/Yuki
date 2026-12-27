import { grow } from "../../ui";
import { type JSX, View } from "nsh";
import {
  ConversationOutline,
  createConversationOutline,
} from "./conversation-outline";
import { useChatColumn } from "../tasks/reading-column";
import type { ConversationViewProps } from "./conversation-controller";
import { ConversationNotices } from "./conversation-notices";
import {
  PendingQuestions,
  StandaloneQuestions,
} from "./conversation-question-views";
import { ConversationTranscript } from "./conversation-transcript";
import { ConversationComposer } from "./conversation-compose";

export function ConversationThread(view: ConversationViewProps): JSX.Element {
  const {
    session: { props },
    tabs: { centerShowingOther },
  } = view.chat;
  const outline = createConversationOutline();
  const column = useChatColumn(() => props.layout, outline.visible);
  return (
    <View
      style={{
        ...grow,
        minHeight: 0,
        display: centerShowingOther() ? "none" : undefined,
      }}
    >
      <ConversationNotices chat={view.chat} />
      <View
        style={{
          ...grow,
          ...column().style,
        }}
      >
        <PendingQuestions chat={view.chat} />
        <ConversationTranscript chat={view.chat} outline={outline} />
        <StandaloneQuestions chat={view.chat} />
        <ConversationComposer chat={view.chat} />
      </View>
      <If when={column().rail}>
        <ConversationOutline outline={outline} />
      </If>
    </View>
  );
}
