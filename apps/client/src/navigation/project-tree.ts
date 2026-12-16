import type { ConversationSummary, ProjectView } from "@eta/client-contracts";
import { projectsOf } from "../services/bindings";
import { compareGroupNames } from "./group-sort";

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

/** The caller supplies chats in the chosen order. Activity never moves a project. */
export function chatFolders(
  chats: readonly ConversationSummary[],
  projects: ReadonlyMap<string, ProjectView>,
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
  const rank = new Map(order.map((id, index) => [id, index]));
  return [...folders.values()].sort((a, b) => {
    if (a.id === freeChats || b.id === freeChats)
      return Number(a.id === freeChats) - Number(b.id === freeChats);
    return (
      (rank.get(a.id) ?? order.length) - (rank.get(b.id) ?? order.length) ||
      compareGroupNames(a.name, b.name) ||
      a.id.localeCompare(b.id)
    );
  });
}
