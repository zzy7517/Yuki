import type { LeaderMemory } from "./memory";
import type { Wire } from "@yuki/host-core/pipe/wire-service";
import type { HostSchedules } from "./schedules";
import type { Projects, ProjectRecord } from "./projects";
import type { Settings } from "./settings";
import { op } from "@yuki/host-core/wire";

/** A project's visibility, pending memory and report cutoff change in one write. */
export function registerProjectUpdate({
  wire,
  projects,
  settings,
  memory,
  projectMoved,
  schedules,
  now,
}: {
  wire: Wire;
  projects: Pick<Projects, "require" | "update" | "view">;
  settings: Pick<Settings, "set" | "transaction">;
  memory: Pick<LeaderMemory, "discardProject">;
  projectMoved: () => void;
  schedules: Pick<HostSchedules, "changeProjects">;
  now: () => number;
}): () => void {
  return op(wire, "projects", "update", async (args) => {
    const id = args.string("projectId");

    const name = args.optionalString("name");
    const description = args.optionalString("description");
    const archived = args.optionalBoolean("archived");
    const shareReports = args.optionalBoolean("shareReports");
    const rustAcceleration = args.optionalString("rustAcceleration");
    const commit = (): ProjectRecord =>
      settings.transaction(() => {
        const before = projects.require(id);
        const updated = projects.update(id, {
          ...(name !== undefined ? { name } : {}),
          ...(description !== undefined ? { description } : {}),
          ...(archived !== undefined ? { archived } : {}),
          ...(shareReports !== undefined ? { shareReports } : {}),
          ...(rustAcceleration !== undefined ? { rustAcceleration } : {}),
        });
        // Turned on: what was reported before is not news. Turned off, nothing more is told, and
        // what agents were already told is not taken back (`tasks/shared-reports.ts`).
        if (!before.shareReports && updated.shareReports) {
          settings.set(`reports.since.${updated.id}`, now());
        }
        if (!before.archived && updated.archived) {
          memory.discardProject(updated.id);
        }
        return updated;
      });
    const project =
      archived === true && !projects.require(id).archived
        ? await schedules.changeProjects([id], "archive", commit)
        : commit();
    projectMoved();
    return { project: projects.view(project) };
  });
}
