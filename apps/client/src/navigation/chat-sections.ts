import { type ConversationSummary } from "@yuki/client-contracts";
import { computed } from "nsh";
import { arrangeGroups } from "./group-sort";
import { sectionGroups, shownWhenFolded } from "./group-sections";
import { follow } from "../services/host";
import { sectionFolded } from "./group-fold";
import { groupsOrder, groupsSortMode } from "./group-sort-preference";
import type { ChatCatalog } from "./chat-catalog";
import { chatDrag, canDragChats } from "./chat-drag";

export interface ChatSections {
  working: () => ConversationSummary[];
  rest: () => ConversationSummary[];
  matches: () => ConversationSummary[];
  shownWorking: () => ConversationSummary[];
  archived: () => ConversationSummary[];
  archivedCount: () => number;
  flatDrag: ReturnType<typeof chatDrag>;
  draggable: () => boolean;
  searchingNow: () => boolean;
}

export function useChatSections(
  catalog: ChatCatalog,
  props: { selected: string; collapsed?: boolean },
  query: () => string,
  byTask: () => boolean,
): ChatSections {
  const {
    host,
    live,
    topLevelLive,
    attention,
    recentAt,
    swarmChildren,
    matchesSwarm,
  } = catalog;
  /** What the search leaves of them: a few rows by name, not the list's places. */
  const matches = (): ConversationSummary[] => {
    const wanted = query().trim().toLowerCase();
    return arrangeGroups(
      live().filter(
        (group) =>
          group.name.toLowerCase().includes(wanted) ||
          matchesSwarm(group.id, wanted),
      ),
      groupsSortMode(),
      groupsOrder(),
      recentAt,
    );
  };
  /** The phone retains its working section. Nested swarm members stay under their coordinator. */
  const placed = computed(() =>
    sectionGroups(topLevelLive(), groupsSortMode(), groupsOrder(), attention()),
  );
  const working = (): ConversationSummary[] => placed().working;
  const shownWorking = computed(() =>
    sectionFolded("working")
      ? working().filter(
          (group) =>
            shownWhenFolded(group, props.selected) ||
            swarmChildren(group.id).some(
              (child) =>
                child.conversation.id === props.selected ||
                child.conversation.unread > 0,
            ),
        )
      : working(),
  );
  /** The live groups that are not at work, under no heading. */
  const rest = (): ConversationSummary[] => placed().rest;
  /** The archived groups, the foot of the list, in the order the live ones read. */
  const archived = computed(() =>
    arrangeGroups(
      host
        .conversations()
        .filter((group) => group.archived && group.kind === "group"),
      groupsSortMode(),
      groupsOrder(),
    ),
  );
  const archivedCount = (): number => {
    const counts = host.archiveCounts();
    if (!counts) {
      return archived().length;
    }
    return counts.chat + counts.group;
  };
  follow(() =>
    !byTask() &&
    host.archiveCounts() &&
    archivedCount() &&
    !sectionFolded("archived") &&
    props.collapsed !== true
      ? "archivedConversations"
      : undefined,
  );
  const searchingNow = (): boolean => query().trim() !== "";
  const flatDrag = chatDrag(rest);
  const draggable = (): boolean => canDragChats(searchingNow());
  return {
    working,
    rest,
    matches,
    shownWorking,
    archived,
    archivedCount,
    flatDrag,
    draggable,
    searchingNow,
  };
}
