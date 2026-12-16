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

/** Chats arrive sorted, so in recent mode each project first appears at its latest chat. */
export function chatFolders(
  chats: readonly ConversationSummary[],
  projects: ReadonlyMap<string, ProjectView>,
  mode: GroupSortMode,
  order: readonly string[],
  freeLabel: string,
  unknownLabel: string,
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
  }
  if (free) result.push(free);
  return result;
}
