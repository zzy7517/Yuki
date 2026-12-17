import type { BoardTaskView } from "@eta/client-contracts";

/** How many tasks the desktop sidebar lists under Tasks. */
export const sidebarTaskPreview = 2;

/**
 * The desktop sidebar's task rows: the global board's visible, unarchived
 * tasks, the one touched last first. The host lists the board that way
 * (`updated_at DESC, number DESC` in `tasks/store.ts`). Sorting again keeps a
 * row that moved in place, ahead of the next snapshot, from sticking in the
 * old pair. Done, cancelled and backlog stay: the board shows them until they
 * are archived.
 */
export function recentSidebarTasks(
  tasks: readonly BoardTaskView[],
): BoardTaskView[] {
  return tasks
    .filter((task) => !task.archivedAt)
    .sort((a, b) => b.updatedAt - a.updatedAt || b.number - a.number)
    .slice(0, sidebarTaskPreview);
}
