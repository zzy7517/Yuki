import { type ConversationSummary } from "@yuki/client-contracts";
import { computed, signal, type Signal } from "nsh";
import { arrangeGroups } from "./group-sort";
import { uiText, useText } from "../i18n";
import { projectsOf } from "../services/bindings";
import { chatUnreadTotal, formatUnread } from "../services/unread";
import { chatFolderId, freeChats } from "./project-tree";
import { groupsOrder, groupsSortMode } from "./group-sort-preference";
import { canDragChats, chatDrag } from "./chat-drag";
import {
  useChatCatalog,
  type ChatCatalog,
  type ChatSelection,
} from "./chat-catalog";

export interface FreeChatList {
  catalog: ChatCatalog;
  chats: () => ConversationSummary[];
  filtered: () => ConversationSummary[];
  query: Signal<string>;
  subtitleOf: (
    chat: ConversationSummary,
  ) => { text: string; badge?: string | undefined } | undefined;
  unread: () => number;
  runningCount: () => number;
  active: () => boolean;
  statusNote: () => string | undefined;
  drag: ReturnType<typeof chatDrag>;
  draggable: () => boolean;
  swarmChildren: ChatCatalog["swarmChildren"];
}

export function useFreeChatList(props: ChatSelection): FreeChatList {
  const text = useText();
  const catalog = useChatCatalog(props);
  const {
    freeChatChoices,
    projects,
    running,
    recentAt,
    swarmNestingFor,
    swarmOf,
    matchesSwarm,
  } = catalog;
  const query = signal("");
  const chats = computed(() =>
    arrangeGroups(freeChatChoices(), groupsSortMode(), groupsOrder(), recentAt),
  );
  const freeNesting = computed(() => swarmNestingFor(chats()));
  const swarmChildren: ChatCatalog["swarmChildren"] = (conversationId) =>
    freeNesting().childrenOf.get(conversationId) ?? [];
  const subtitleOf = (
    chat: ConversationSummary,
  ): { text: string; badge?: string | undefined } | undefined => {
    if (chat.workspaceTask) {
      const wt = chat.workspaceTask;
      const taskLabel = `#${wt.number} ${wt.title}`.trim();
      return {
        text: taskLabel,
        badge: wt.archived ? text("archived") : undefined,
      };
    }
    const folderId = chatFolderId(chat, projects());
    if (folderId !== freeChats) {
      const name = projects().get(folderId)?.name;
      if (name !== undefined && name !== "") {
        return { text: name };
      }
    }
    const swarm = swarmOf(chat.id);
    if (swarm !== undefined && swarm.coordinatorConversationId !== chat.id) {
      const title =
        swarm.title.trim() !== "" ? swarm.title : uiText("swarmUntitled");
      return { text: uiText("swarmMemberSubtitle", { title }) };
    }
    return undefined;
  };

  const searchMatches = (chat: ConversationSummary, key: string): boolean => {
    if (chat.name.toLowerCase().includes(key)) {
      return true;
    }
    const wt = chat.workspaceTask;
    if (
      wt &&
      (`#${wt.number}`.toLowerCase().includes(key) ||
        String(wt.number).includes(key) ||
        wt.title.toLowerCase().includes(key))
    ) {
      return true;
    }
    const folderId = chatFolderId(chat, projects());
    if (folderId !== freeChats) {
      const folderName = projects().get(folderId)?.name;
      if (folderName?.toLowerCase().includes(key) === true) {
        return true;
      }
    }
    for (const id of projectsOf(chat)) {
      const project = projects().get(id);
      if (
        project &&
        project.kind !== "agent_home" &&
        project.name.toLowerCase().includes(key)
      ) {
        return true;
      }
    }
    return matchesSwarm(chat.id, key);
  };

  const filtered = computed(() => {
    const key = query().trim().toLowerCase();
    if (key !== "") {
      return chats().filter((chat) => searchMatches(chat, key));
    }
    const nested = freeNesting().nestedIds;
    return nested.size === 0
      ? chats()
      : chats().filter((chat) => !nested.has(chat.id));
  });
  const unread = (): number => chatUnreadTotal(chats());
  const runningCount = (): number =>
    chats().filter((chat) => running(chat)).length;
  const active = (): boolean =>
    chats().some((chat) => chat.id === props.selected);
  const statusNote = (): string | undefined => {
    if (unread() > 0) {
      return formatUnread(unread());
    }
    if (runningCount() > 0) {
      return uiText("chatRunningCount", { count: runningCount() });
    }
    return undefined;
  };
  const draggable = (): boolean => canDragChats(query().trim() !== "");
  const drag = chatDrag(filtered);
  return {
    catalog,
    chats,
    filtered,
    query,
    subtitleOf,
    unread,
    runningCount,
    active,
    statusNote,
    drag,
    draggable,
    swarmChildren,
  };
}
