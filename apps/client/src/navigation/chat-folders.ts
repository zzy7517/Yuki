import { type ProjectView } from "@yuki/client-contracts";
import { computed, effect, untracked } from "nsh";
import { arrangeGroups } from "./group-sort";
import { uiText } from "../i18n";
import {
  projectContacts,
  type ProjectContact,
} from "../services/project-chats";
import {
  chatFolderId,
  chatFolders,
  freeChats,
  type ChatFolder,
} from "./project-tree";
import {
  expandedContacts,
  foldedProjects,
  foldProjects,
  projectOrder,
  groupsOrder,
  groupsSortMode,
} from "./group-sort-preference";
import type { ChatCatalog } from "./chat-catalog";
import type { ChatPanelProps } from "./chat-list-props";
import { folderDrag } from "./chat-drag";

export interface ChatFolders {
  folders: () => ChatFolder[];
  projectDrag: ReturnType<typeof folderDrag>;
  contacts: (folder: ChatFolder) => ProjectContact[];
  folderOpen: (id: string) => boolean;
}

export function useChatFolders(
  props: ChatPanelProps,
  catalog: ChatCatalog,
): ChatFolders {
  const {
    phone,
    pinned,
    named,
    projects,
    direct,
    host,
    topLevelLive,
    recentAt,
    single,
    swarmNesting,
  } = catalog;
  let followed = "";
  effect(() => {
    const id = props.selected;
    if (!id || pinned(id)) {
      followed = "";
      return;
    }
    const item = named(id);
    if (item && (item.kind !== "group" || item.archived)) {
      return;
    }
    if (!item) {
      return;
    }
    if (direct() && !expandedContacts.loaded()) {
      return;
    }
    if ((!phone() || direct()) && !foldedProjects.loaded()) {
      return;
    }
    const swarm = swarmNesting().swarmOfConversation.get(id);
    const coordinator =
      swarm && swarm.coordinatorConversationId !== id
        ? named(swarm.coordinatorConversationId)
        : undefined;
    const folder = chatFolderId(coordinator ?? item, projects());
    if (folder === freeChats) {
      return;
    }
    const mark = JSON.stringify([id, folder]);
    if (mark === followed) {
      return;
    }
    followed = mark;
    untracked(() => {
      if (!phone() || direct()) {
        foldProjects([folder], false, direct());
      }
    });
  });
  /** The projects with no chat yet: their row is a title with a “+”, which starts one. */
  const quiet = (): ProjectView[] =>
    direct()
      ? host
          .projects()
          .filter(
            (project) => !project.archived && project.kind !== "agent_home",
          )
      : [];
  const tree = computed(() => {
    const mode = groupsSortMode();
    return chatFolders(
      arrangeGroups(topLevelLive(), mode, groupsOrder(), recentAt),
      projects(),
      mode,
      projectOrder.get(),
      uiText("chatFreeFolder"),
      uiText("chatUnknownFolder"),
      quiet(),
      mode === "recent" && props.layout === "desktop" && single()
        ? host.tasks()
        : undefined,
    );
  });
  const folders = (): ChatFolder[] => tree().projects;
  const folded = computed(() => new Set(foldedProjects.get()));
  const expanded = computed(() => new Set(expandedContacts.get()));
  const folderOpen = (id: string): boolean =>
    direct() && id ? expanded().has(id) : !folded().has(id);
  const contacts = (folder: ChatFolder): ProjectContact[] =>
    folder.project ? projectContacts(host, folder.project, folder.chats) : [];
  const projectDrag = folderDrag(folders);
  return { folders, projectDrag, contacts, folderOpen };
}
