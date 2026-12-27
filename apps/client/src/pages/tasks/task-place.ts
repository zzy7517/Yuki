/** A conversation as the new-task form decides whether it can hold a task. */
interface TaskPlace {
  kind: string;
  archived: boolean;
  projectId: string;
  participants: readonly unknown[];
  /** How the host says the chat is placed (this version's host); an older one leaves it out. */
  type?: "project" | "free";
}

/**
 * Where a new task can be filed among a project's chats. On this host's version every chat of
 * the project (its main chat or a topic), whoever took part in it: a project is the scope of
 * the work, and its Leader sees all of its tasks. An older host had no such thing, and there a
 * chat with two or more members is what a task hangs on (a chat of one is a person talking to
 * an agent). When a project is already chosen, only that project's chats are offered.
 */
export function taskGroups<T extends TaskPlace>(
  conversations: readonly T[],
  projectId?: string,
): T[] {
  return conversations.filter((item) => {
    if (item.kind !== "group" || item.archived) {
      return false;
    }
    if (item.type !== "project" && item.participants.length < 2) {
      return false;
    }
    if (
      projectId !== undefined &&
      projectId !== "" &&
      item.projectId !== projectId
    ) {
      return false;
    }
    return true;
  });
}

/** A free chat (this host's version says so; an older one has it by its single member). */
export function taskFreeChats<T extends TaskPlace>(
  conversations: readonly T[],
  isFree: (id: string) => boolean,
): T[] {
  return conversations.filter(
    (item) =>
      !item.archived &&
      item.kind === "group" &&
      isFree(item.projectId) &&
      (item.type === "free" || item.participants.length === 1),
  );
}
