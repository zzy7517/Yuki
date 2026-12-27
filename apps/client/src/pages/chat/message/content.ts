import {
  type MessageView,
  type AttachmentView,
  isAttachmentView,
} from "@yuki/client-contracts";
import { isList } from "@yuki/json";
import {
  type TextPlugin,
  shownMentions,
  shownFiles,
  type chatText,
} from "../../../components/editor";
import { type OpenReference, replyFiles } from "../workspace-links";
import { context } from "nsh";
import { searchHighlightPlugin } from "../timeline-search";
import type { MessageState } from "./state";
import { mentionLabel } from "@yuki/client-contracts/composer-target";
import { pasteBlocksOf } from "@yuki/client-contracts/composer-draft";

export function attachmentsOf(message: MessageView): AttachmentView[] {
  const { attachments } = message.data;
  return isList(attachments)
    ? attachments.filter((file) => isAttachmentView(file))
    : [];
}
export type MessagePlugins = (message: MessageView) => TextPlugin[];

interface MessageTextActionsValue {
  onMember: () => ((agentId: string) => void) | undefined;
  onOpenFile: () => OpenReference | undefined;
}

export const useMessageTextActions = context<MessageTextActionsValue>({
  onMember: (): undefined => {},
  onOpenFile: (): undefined => {},
});

// Shared stable plugin instances across all <Message> rows so text-system's `looks` cache hits
// across mounts and scrolls while callbacks dispatch to each row's own handlers via context.
const messageShownPlugins: TextPlugin[] = [
  shownMentions({ read: () => useMessageTextActions().onMember }),
  shownFiles(),
  searchHighlightPlugin(),
];
const messageAgentPlugins: TextPlugin[] = [
  ...messageShownPlugins,
  replyFiles({ read: () => useMessageTextActions().onOpenFile }),
];
const pluginsForMessage: MessagePlugins = (message) =>
  message.author === "agent" ? messageAgentPlugins : messageShownPlugins;
type MessageBody = Parameters<typeof chatText.View>[0]["text"];
export interface MessageText {
  mentionRefs: () => { id: string; label: string }[];
  stored: (message: MessageView) => MessageBody;
  pluginsFor: MessagePlugins;
  shown: TextPlugin[];
}

export function createMessageText(state: MessageState): MessageText {
  const { props, host } = state;

  /** The members as a message's text names them (`@label`), for its mentions. */
  const mentionRefs = (): { id: string; label: string }[] => {
    const named = props.members.map((member) => ({
      id: member.agentId,
      name: host.agentDisplay(member.agentId)?.name ?? member.agentId,
    }));
    return named.map((member) => ({
      id: member.id,
      label: mentionLabel(member, named),
    }));
  };
  /** A sent message's text as kept: its folded pastes, mentions, and attachments with it. */
  const stored = (message: MessageView): MessageBody => {
    const files = attachmentsOf(message);
    return {
      text: message.text,
      blocks: pasteBlocksOf(message.data, message.text),
      mentions: mentionRefs(),
      ...(files.length > 0 ? { files } : {}),
    };
  };
  const pluginsFor = pluginsForMessage;
  const shown = messageShownPlugins;
  return { mentionRefs, stored, pluginsFor, shown };
}
