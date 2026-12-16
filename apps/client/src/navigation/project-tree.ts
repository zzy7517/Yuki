import type { ConversationSummary, ProjectView } from "@eta/client-contracts";
import { projectsOf } from "../services/bindings";
import { compareGroupNames, type GroupSortMode } from "./group-sort";

export interface ChatFolder {
  id: string;
  name: string;
  project?: ProjectView;
  chats: ConversationSummary[];
}

// All the agents' private home directories share one folder, pinned last.
export const freeChats = "";

export function chatFolderId(
  chat: ConversationSummary,
  projects: ReadonlyMap<string, ProjectView>,
): string {
  const id = projectsOf(chat)[0] ?? freeChats;
  return projects.get(id)?.kind === "agent_home" ? freeChats : id;
}

/**
 * Chats arrive sorted, so in recent mode each project first appears at its latest chat.
 *
 * `quiet` names projects that have no chat yet: on a host whose project row is the project's
 * main chat, such a project keeps its row (it opens the chat page before there is a chat). Each
 * stands as a folder of its own; in recent order they follow the folders with chats, the one
 * touched last first, and in the other orders they sort by their name like any.
 */
export function chatFolders(
  chats: readonly ConversationSummary[],
  projects: ReadonlyMap<string, ProjectView>,
  mode: GroupSortMode,
  order: readonly string[],
  freeLabel: string,
  unknownLabel: string,
  quiet: readonly ProjectView[] = [],
): ChatFolder[] {
  const folders = new Map<string, ChatFolder>();
  for (const chat of chats) {
    const id = chatFolderId(chat, projects);
    let folder = folders.get(id);
    if (!folder) {
      const project = projects.get(id);
      folder = {
        id,
        project,
        name: id === freeChats ? freeLabel : (project?.name ?? unknownLabel),
        chats: [],
      };
      folders.set(id, folder);
    }
    folder.chats.push(chat);
  }
  for (const project of quiet)
    if (!project.archived && !folders.has(project.id))
      folders.set(project.id, {
        id: project.id,
        project,
        name: project.name,
        chats: [],
      });
  const free = folders.get(freeChats);
  folders.delete(freeChats);
  const result = [...folders.values()];
  if (mode !== "recent") {
    const rank = new Map(
      mode === "manual" ? order.map((id, index) => [id, index] as const) : [],
    );
    result.sort((a, b) => {
      return (
        (rank.get(a.id) ?? order.length) - (rank.get(b.id) ?? order.length) ||
        compareGroupNames(a.name, b.name) ||
        a.id.localeCompare(b.id)
      );
    });
  } else {
    const touched = (folder: ChatFolder) =>
      folder.project?.lastActivityAt ?? folder.project?.updatedAt ?? 0;
    // Stable for the folders with chats: they keep the order of their newest chat.
    result.sort((a, b) => {
      const aQuiet = a.chats.length === 0;
      const bQuiet = b.chats.length === 0;
      if (aQuiet === bQuiet) return aQuiet ? touched(b) - touched(a) : 0;
      return aQuiet ? 1 : -1;
    });
  }
  if (free) result.push(free);
  return result;
}
