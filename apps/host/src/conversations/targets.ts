import { type MemberView } from "@yuki/client-contracts";
import { registerChatArchive } from "../conversations/archive";
import type { Conversations, ConversationRecord } from "./store";
import { type Views } from "../conversations/views";
import { type Sessions } from "../sessions";
import { type ConversationDrafts } from "../conversations/drafts";
import { type Settings } from "../settings";
import { type UsageLedger } from "../usage";
import { publish } from "@yuki/host-core/wire";
import { type Wire } from "@yuki/host-core/pipe/wire-service";

interface ConversationTargetsDeps {
  views: Views;
  wire: Wire;
  drafts: ConversationDrafts;
  conversations: Conversations;
  usage: UsageLedger;
  offs: (() => void)[];
  settings: Settings;
  deps: {
    timer?: boolean | undefined;
    now?: (() => number) | undefined;
    warn: (message: string) => void;
  };
  pushChats: () => void;
  sessions: Sessions;
  onRemovedConversations?: (ids: readonly string[]) => void;
}

export function registerConversationTargets({
  views,
  wire,
  drafts,
  conversations,
  usage,
  offs,
  settings,
  deps,
  pushChats,
  sessions,
  onRemovedConversations,
}: ConversationTargetsDeps) {
  /** A conversation is a target of its own, from startup or from its creation. */
  const shown = new Map<string, () => void>();
  const draftMember = (agentId: string): MemberView => ({
    agentId,
    sessionId: null,
    lastSeq: 0,
    status: "idle",
  });
  const draftSummary = (chat: ConversationRecord) => {
    const agentId = chat.stewardId ?? chat.directAgentId ?? null;
    return {
      ...views.summary(chat),
      participants:
        agentId !== null && agentId !== "" ? [draftMember(agentId)] : [],
    };
  };
  const hideConversation = (id: string): void => {
    shown.get(id)?.();
    shown.delete(id);
  };
  const showConversation = (id: string): void => {
    if (shown.has(id)) {
      return;
    }
    shown.set(
      id,
      publish(wire, `conversations.${id}`, {
        info: () => {
          const draft = drafts.get(id);
          if (draft) {
            return views.info(draft.chat);
          }
          const conversation = conversations.get(id);
          return conversation === undefined ? null : views.info(conversation);
        },
        members: () => {
          const draft = drafts.get(id);
          if (draft) {
            const agentId =
              draft.chat.stewardId ?? draft.chat.directAgentId ?? null;
            return agentId !== null && agentId !== ""
              ? [draftMember(agentId)]
              : [];
          }
          return views.membersOf(id);
        },
        timeline: () => views.timeline(id),
        usage: () => usage.conversation(id),
      }),
    );
  };
  offs.push(() => {
    for (const id of shown.keys()) {
      hideConversation(id);
    }
  });
  for (const conversation of conversations.list()) {
    showConversation(conversation.id);
  }
  for (const id of conversations.listSwarmWorkerIds()) {
    showConversation(id);
  }
  offs.push(
    registerChatArchive({
      wire,
      settings,
      conversations,
      timer: deps.timer,
      now: deps.now ?? Date.now,
      warn: deps.warn,
      removed: (ids) => {
        for (const id of ids) {
          hideConversation(id);
        }
        onRemovedConversations?.(ids);
        pushChats();
        wire.pushNow("projects");
        wire.pushNow("channels");
      },
    }),
  );
  sessions.showAll();
  return { showConversation, hideConversation, shown, draftSummary };
}
