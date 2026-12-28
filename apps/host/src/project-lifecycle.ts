import {
  MAX_PROJECT_DESCRIPTION,
  RUST_ACCELERATION_MODES,
} from "@yuki/client-contracts";
import { type Store, newId } from "@yuki/host-core/store";
import type { ProjectCatalog } from "./project-catalog";
import type { ProjectRecord } from "./project-records";
import { requireEditable, isRustAccelerationMode } from "./project-rules";
import { Refusal } from "@yuki/host-core/wire";
import { requireScheduleGuard, projectHasWork } from "./work-in-flight";

/** The most a description may hold: it is told to an agent with every task of the project. */
const MAX_DESCRIPTION = MAX_PROJECT_DESCRIPTION;
export class ProjectLifecycle {
  constructor(
    private readonly store: Store,
    private readonly catalog: ProjectCatalog,
    private readonly now: () => number,
  ) {}

  /** Clear dangling per-machine default agent pointers when an agent is soft-deleted. */
  clearDeletedAgent(agentId: string): void {
    this.store.run(
      "UPDATE project_machine_config SET default_agent_id = NULL, updated_at = ? WHERE default_agent_id = ?",
      this.now(),
      agentId,
    );
  }

  /**
   * Give a project a name or a description, or put it away (bring it back). Putting one away
   * takes it out of the list and nothing else: its files, tasks and conversations stay. Only a
   * change writes: a field sent as it already was moves nothing, not the time it last changed.
   */
  update(
    id: string,
    change: {
      name?: string;
      description?: string;
      archived?: boolean;
      shareReports?: boolean;
      rustAcceleration?: string;
    },
  ): ProjectRecord {
    const current = this.catalog.require(id);
    if (
      change.shareReports !== undefined ||
      change.rustAcceleration !== undefined
    ) {
      requireEditable(current);
    }
    const requested = change.rustAcceleration;
    if (requested !== undefined && !isRustAccelerationMode(requested)) {
      throw new Refusal(
        "invalid_rust_acceleration",
        `rustAcceleration must be one of ${RUST_ACCELERATION_MODES.join(", ")}`,
      );
    }
    const name = change.name?.trim();
    if (change.name !== undefined && name === "") {
      throw new Refusal("name_required", "a project needs a name");
    }
    if (
      change.description !== undefined &&
      change.description.length > MAX_DESCRIPTION
    ) {
      throw new Refusal(
        "description_too_long",
        `a project's description is at most ${MAX_DESCRIPTION} characters`,
        { max: MAX_DESCRIPTION },
      );
    }
    const next = {
      name: name ?? current.name,
      description: change.description ?? current.description,
      archived: change.archived ?? current.archived,
    };
    const shareReports = change.shareReports ?? current.shareReports;
    const rustAcceleration = requested ?? current.rustAcceleration;
    if (
      next.name === current.name &&
      next.description === current.description &&
      next.archived === current.archived &&
      shareReports === current.shareReports &&
      rustAcceleration === current.rustAcceleration
    ) {
      return current;
    }
    if (!current.archived && next.archived) {
      requireScheduleGuard(this.store, "project", id, "archive");
    }
    this.store.run(
      "UPDATE project SET name = ?, description = ?, archived = ?, share_reports = ?, rust_acceleration = ?, updated_at = ? WHERE id = ?",
      next.name,
      next.description,
      next.archived ? 1 : 0,
      shareReports ? 1 : 0,
      rustAcceleration,
      this.now(),
      id,
    );
    return this.catalog.require(id);
  }

  /**
   * Soft-delete one or more archived projects. Refuses active projects, agent home directories,
   * and projects with work in flight; keeps all historical tasks, conversations, sessions,
   * directories, and disk files intact.
   */
  delete(projectIds: readonly string[]): string[] {
    const ids = [
      ...new Set(projectIds.map((id) => id.trim()).filter((id) => id !== "")),
    ];
    if (ids.length === 0) {
      throw new Refusal(
        "bad_args",
        "Choose at least one archived project to delete.",
      );
    }
    return this.store.transaction(() => {
      const targets: ProjectRecord[] = [];
      for (const id of ids) {
        const project = this.catalog.require(id);
        if (project.kind === "agent_home") {
          throw new Refusal(
            "not_your_home",
            "An agent's home directory cannot be deleted.",
            { projectId: project.id },
          );
        }
        if (!project.archived) {
          throw new Refusal(
            "project_not_archived",
            `${project.name} is not archived. Archive it before deleting.`,
            { projectId: project.id, name: project.name },
          );
        }
        if (projectHasWork(this.store, project.id)) {
          throw new Refusal(
            "project_in_use",
            `${project.name} still has active work in flight. Wait for it to finish or stop it before deleting.`,
            { projectId: project.id, name: project.name },
          );
        }
        requireScheduleGuard(this.store, "project", id, "delete");
        targets.push(project);
      }
      const now = this.now();
      for (const project of targets) {
        this.store.run(
          "UPDATE project SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL",
          now,
          now,
          project.id,
        );
      }
      return targets.map((one) => one.id);
    });
  }

  /* ---------------------------------------------------------------- reading */

  createEmpty(machineId: string, name: string): ProjectRecord {
    if (!name.trim()) {
      throw new Refusal("name_required", "A project needs a name");
    }
    return this.insertProject({
      machineId,
      name: name.trim(),
      kind: "project",
      ownerAgentId: null,
      description: "",
    });
  }

  insertProject(input: {
    machineId: string;
    name: string;
    kind: ProjectRecord["kind"];
    ownerAgentId: string | null;
    description: string;
  }): ProjectRecord {
    const now = this.now();
    const record: ProjectRecord = {
      id: newId(),
      mode: "local",
      machineId: input.machineId,
      name: input.name,
      kind: input.kind,
      ownerAgentId: input.ownerAgentId,
      shareReports: false,
      rustAcceleration: "inherit",
      archived: false,
      description: input.description,
      directories: [],
      primary: null,
      repos: [],
      checkouts: [],
      machineConfigs: [],
      createdAt: now,
      updatedAt: now,
    };
    // The historical follows_home column defaults to 1. Keep it off for new projects.
    this.store.run(
      "INSERT INTO project (id, machine_id, name, kind, owner_agent_id, archived, description, created_at, updated_at, share_reports, follows_home) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, 0, 0)",
      record.id,
      record.machineId,
      record.name,
      record.kind,
      record.ownerAgentId,
      record.description,
      record.createdAt,
      record.updatedAt,
    );
    return record;
  }
}
