import { colors, grow, row } from "../../ui";
import { type JSX, View } from "nsh";
import { CardKeys } from "./card-keys";
import type { ConversationProps } from "./conversation-props";
import { createConversationController } from "./conversation-controller";
import { ConversationHeader, ConversationTabs } from "./conversation-header";
import { ConversationThread } from "./conversation-thread";
import { ConversationSidePanel } from "./conversation-side-panel";
import { ConversationDialogs } from "./conversation-dialogs";

export type { ConversationCenter } from "./conversation-props";

export function Conversation(props: ConversationProps): JSX.Element {
  const chat = createConversationController(props);
  const c = colors();
  return (
    <CardKeys.Provider value={chat.questions.keysTaker}>
      <View style={{ ...row, ...grow, alignItems: "stretch" }}>
        <View style={{ ...grow, backgroundColor: c().canvas }}>
          {/* Keep the task slots mounted directly. Moving tabBody into a reactive header
              fragment remounts open tabs on host updates and releases unsent drafts. */}
          {props.taskSession?.header()}
          <ConversationHeader chat={chat} />
          {props.phoneStatus?.()}
          {props.contextHeader?.()}
          {props.center?.tabBar()}
          <ConversationTabs chat={chat} />
          {props.center?.tabBody((draftText) => {
            chat.actions.widgetDraft.set({
              conversationId: props.id,
              text: draftText,
            });
          })}
          <ConversationThread chat={chat} />
        </View>
        <ConversationSidePanel chat={chat} />
        <ConversationDialogs chat={chat} />
      </View>
    </CardKeys.Provider>
  );
}
