import { DatabaseSync } from "node:sqlite";
import { MemoryLogStore } from "../src/plugins/memory-log/store";
import { MemoryLogSource } from "../src/memory/log-source";
import { Projects } from "../src/projects";
import { formatProjectsList, resolveCodeProject } from "../src/tasks/discovery";
import { expect } from "vitest";
import { join } from "node:path";
import type { World } from "./world";

/** Run two sync passes against the same memory log and project index across a soft delete. */
export function projectHistory(world: World) {
  const path = join(world.dataDir, "memory-log.db");
  const log = new MemoryLogStore(path);
  const source = new MemoryLogSource(world.host.store.db);
  const projectsModel = new Projects(world.host.store);
  return {
    sync() {
      log.syncFromHost(source, {
        conversationScope: (conversation) =>
          `project:${conversation.projectId}`,
        taskScope: (task) =>
          task.projectId ? `project:${task.projectId}` : undefined,
      });
    },
    sessions(projectId: string) {
      return log.history.listSessions([`project:${projectId}`]);
    },
    expectHidden(projectId: string) {
      expect(projectsModel.get(projectId)).toBeUndefined();
      expect(projectsModel.nameOf(projectId)).toBe("LegacyApp");
      expect(
        formatProjectsList({
          projects: projectsModel,
          machineName: () => "This machine",
          isMachineOnline: () => true,
        }),
      ).not.toContain("LegacyApp");
      expect(() => resolveCodeProject(projectsModel, projectId)).toThrow(
        /no project is/u,
      );
    },
    expectRemoved(chatId: string) {
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        const rows = db
          .prepare(
            "SELECT id, deleted FROM sessions WHERE id IN (?, ?) ORDER BY id",
          )
          .all(`conv:${chatId}`, "task:task-proj-hist");
        expect(rows).toEqual(
          expect.arrayContaining([
            { id: `conv:${chatId}`, deleted: 1 },
            { id: "task:task-proj-hist", deleted: 1 },
          ]),
        );
      } finally {
        db.close();
      }
    },
    close() {
      log.close();
    },
  };
}
