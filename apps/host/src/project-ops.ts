import { op } from "@yuki/host-core/wire";
import type { ProjectOpsDeps } from "./project-operations";
import { rowOf, sqlText } from "@yuki/host-core/store";
import { registerProjectCreation } from "./project-creation-ops";
import { registerProjectUpdate } from "./project-update";

import type { ProjectRecord } from "./projects";
import { registerDirectoryOps } from "./project-directory-ops";
import { registerProjectGitOps } from "./project-git-ops";

export function registerProjectOps(context: ProjectOpsDeps): void {
  const {
    wire,
    projects,
    listsMoved,
    store,
    offs,
    settings,
    memory,
    schedules,
    deps,
    sessions,
    agents,
    places,
    ssh,
    primary,
    machineOf,
  } = context;
  /** A project that moved the lists: the recent places show it, and so does the page. */
  const projectMoved = (directoryChange?: string): void => {
    listsMoved();
    if (directoryChange !== undefined && directoryChange !== "") {
      for (const row of store.readAll(
        rowOf({ id: sqlText }),
        "SELECT id FROM conversation WHERE project_id = ? AND direct_agent_id IS NOT NULL",
        directoryChange,
      )) {
        wire.pushNow(`conversations.${row.id}`);
      }
    }
    wire.pushNow("places");
  };
  registerProjectCreation(context, projectMoved);
  offs.push(
    registerProjectUpdate({
      wire,
      projects,
      settings,
      memory,
      projectMoved,
      schedules,
      now: deps.now ?? Date.now,
    }),
  );
  const offDelete = op(wire, "projects", "delete", async (args) => {
    const one = args.optionalString("projectId");
    const list = args.strings("projectIds");
    const ids = [...new Set([...(one === undefined ? [] : [one]), ...list])];
    const beforeById = new Map<string, ProjectRecord>();
    for (const id of ids) {
      const record = projects.get(id);
      if (record !== undefined) {
        beforeById.set(id, record);
      }
    }
    const deleted = await schedules.changeProjects(ids, "delete", () => {
      const removed = projects.delete(ids);
      for (const id of removed) {
        memory.discardProject(id);
      }
      return removed;
    });
    await Promise.all(
      deleted.flatMap((id) => {
        const record = beforeById.get(id);
        return [
          sessions.releaseProject(id),
          ...(record === undefined
            ? []
            : [Promise.resolve(deps.placements.projectDeleted?.(record))]),
        ];
      }),
    );
    projectMoved();
    return { deleted };
  });
  offs.push(offDelete);
  registerDirectoryOps(context, projectMoved);
  offs.push(
    registerProjectGitOps({
      wire,
      projects,
      agents,
      places,
      ssh,
      primary,
      machineOf,
      projectMoved,
    }),
  );
}
