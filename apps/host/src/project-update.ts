import type { LeaderMemory } from "./memory";
import type { Wire } from "./pipe/wire-service";
import type { Projects } from "./projects";
import type { Settings } from "./settings";
import { op } from "./wire";

/** A project's visibility, pending memory and report cutoff change in one write. */
export function registerProjectUpdate({
  wire,
  projects,
  settings,
  memory,
  projectMoved,
  onArchived,
  now,
}: {
  wire: Wire;
  projects: Pick<Projects, "require" | "update" | "view">;
  settings: Pick<Settings, "set" | "transaction">;
  memory: Pick<LeaderMemory, "discardProject">;
  projectMoved: () => void;
  onArchived?: ((projectId: string) => void) | undefined;
  now: () => number;
}): () => void {
  return op(wire, "projects", "update", (args) => {
    const id = args.string("projectId");

    const name = args.optionalString("name");
    const description = args.optionalString("description");
    const archived = args.optionalBoolean("archived");
    const shareReports = args.optionalBoolean("shareReports");
    const adhdMode = args.optionalBoolean("adhdMode");
    const rustAcceleration = args.optionalString("rustAcceleration");
    let becameArchived = false;
    const project = settings.transaction(() => {
      const before = projects.require(id);
      const updated = projects.update(id, {
        ...(name !== undefined ? { name } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(archived !== undefined ? { archived } : {}),
        ...(shareReports !== undefined ? { shareReports } : {}),
        ...(adhdMode !== undefined ? { adhdMode } : {}),
        ...(rustAcceleration !== undefined ? { rustAcceleration } : {}),
      });
      // Turned on: what was reported before is not news. Turned off, nothing more is told, and
      // what agents were already told is not taken back (`tasks/shared-reports.ts`).
      if (!before.shareReports && updated.shareReports)
        settings.set(`reports.since.${updated.id}`, now());
      if (!before.archived && updated.archived) {
        memory.discardProject(updated.id);
        becameArchived = true;
      }
      return updated;
    });
    if (becameArchived) onArchived?.(project.id);
    projectMoved();
    return { project: projects.view(project) };
  });
}
