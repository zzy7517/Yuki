import type {
  BoardTaskView,
  ConversationSummary,
  ProjectView,
} from "@yuki/client-contracts";
import { projectsOf } from "../services/bindings";
import { compareGroupNames, type GroupSortMode } from "./group-sort";

export interface ChatFolder {
  id: string;
  name: string;
  project?: ProjectView;
  chats: ConversationSummary[];
}

// All the agents' private home directories share one folder outside the project order.
export const freeChats = "";

export function chatFolderId(
  chat: ConversationSummary,
  projects: ReadonlyMap<string, ProjectView>,
): string {
  if (chat.type === "free") {
    return freeChats;
  }
  const id = projectsOf(chat)[0] ?? freeChats;
  return projects.get(id)?.kind === "agent_home" ? freeChats : id;
}

const touched = (folder: ChatFolder): number =>
  folder.project?.lastActivityAt ?? folder.project?.updatedAt ?? 0;

/**
 * Chats arrive in their own order. The desktop project tree also receives the board:
 * a project in `quiet` can have active tasks before it has its first chat.
 */
export function chatFolders(
  chats: readonly ConversationSummary[],
  projects: ReadonlyMap<string, ProjectView>,
  mode: GroupSortMode,
  order: readonly string[],
  freeLabel: string,
  unknownLabel: string,
  quiet: readonly ProjectView[] = [],
  tasks?: readonly BoardTaskView[],
): { free: ChatFolder; projects: ChatFolder[] } {
  const free: ChatFolder = { id: freeChats, name: freeLabel, chats: [] };
  const folders = new Map<string, ChatFolder>();
  for (const chat of chats) {
    const id = chatFolderId(chat, projects);
    if (id === freeChats) {
      free.chats.push(chat);
      continue;
    }
    let folder = folders.get(id);
    if (!folder) {
      const project = projects.get(id);
      folder = {
        id,
        project,
        name: project?.name ?? unknownLabel,
        chats: [],
      };
      folders.set(id, folder);
    }
    folder.chats.push(chat);
  }
  for (const project of quiet) {
    if (!project.archived && !folders.has(project.id))
      folders.set(project.id, {
        id: project.id,
        project,
        name: project.name,
        chats: [],
      });
  }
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
  } else if (tasks) {
    // A task started by the global Leader belongs to its project, regardless of
    // which conversation it came from. Metadata changes don't count as messages.
    const latest = new Map<string, number>();
    for (const { id, chats } of result) {
      for (const chat of chats) {
        if (chat.lastMessageAt != null)
          latest.set(id, Math.max(latest.get(id) ?? 0, chat.lastMessageAt));
      }
    }
    for (const task of tasks) {
      const id = task.projectId;
      if (
        id === undefined ||
        id === null ||
        id === "" ||
        typeof task.archivedAt === "number"
      ) {
        continue;
      }
      latest.set(
        id,
        Math.max(
          latest.get(id) ?? 0,
          task.createdAt,
          task.runStartedAt ?? 0,
          task.lastActivityAt ?? task.updatedAt,
        ),
      );
    }
    result.sort(
      (a, b) =>
        (latest.get(b.id) ?? 0) - (latest.get(a.id) ?? 0) ||
        compareGroupNames(a.name, b.name) ||
        a.id.localeCompare(b.id),
    );
  } else {
    // Stable for the folders with chats: they keep the order of their newest chat.
    result.sort((a, b) => {
      const aQuiet = a.chats.length === 0;
      const bQuiet = b.chats.length === 0;
      if (aQuiet === bQuiet) {
        return aQuiet ? touched(b) - touched(a) : 0;
      }
      return aQuiet ? 1 : -1;
    });
  }
  return { free, projects: result };
}
