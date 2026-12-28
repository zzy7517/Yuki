import { type Store, newId, sqlNumber } from "@yuki/host-core/store";
import type { ProjectCatalog } from "./project-catalog";
import type { ProjectDirectories } from "./project-directories";
import type {
  ProjectRecord,
  ProjectRepoRecord,
  ProjectCheckoutRecord,
} from "./project-records";
import {
  requireEditable,
  validateBranch,
  isRustAccelerationMode,
} from "./project-rules";
import { Refusal } from "@yuki/host-core/wire";
import {
  sanitizeGitRemote,
  RUST_ACCELERATION_MODES,
} from "@yuki/client-contracts";

export class ProjectRepositories {
  constructor(
    private readonly store: Store,
    private readonly catalog: ProjectCatalog,
    private readonly directories: ProjectDirectories,
    private readonly now: () => number,
  ) {}

  /* ---------------------------------------------------------------- git projects */

  #requireGitProject(id: string): ProjectRecord {
    const project = this.catalog.require(id);
    requireEditable(project);
    if (project.mode !== "git") {
      throw new Refusal(
        "not_git_project",
        `${project.name} is a local project, not a Git project.`,
        { projectId: project.id },
      );
    }
    return project;
  }

  createGit(input: {
    name?: string | undefined;
    repos: readonly {
      remoteUrl: string;
      defaultBranch?: string | null | undefined;
      name?: string | undefined;
    }[];
  }): ProjectRecord {
    if (input.repos.length === 0) {
      throw new Refusal(
        "repo_required",
        "A Git project needs at least one repository.",
      );
    }
    const parsed = input.repos.map((one) => {
      const sanitized = sanitizeGitRemote(one.remoteUrl);
      if (!sanitized.ok) {
        throw new Refusal(sanitized.code, sanitized.reason);
      }
      return {
        ...sanitized,
        name: (one.name?.trim() ?? "") || sanitized.repoName,
        defaultBranch: validateBranch(one.defaultBranch),
      };
    });
    const seen = new Set<string>();
    for (const repo of parsed) {
      if (seen.has(repo.canonicalKey)) {
        throw new Refusal(
          "duplicate_repo",
          `Repository ${repo.canonicalKey} is already listed in this project.`,
          { canonicalKey: repo.canonicalKey },
        );
      }
      seen.add(repo.canonicalKey);
    }
    const projectName = (input.name?.trim() ?? "") || (parsed[0]?.name ?? "");
    if (projectName === "") {
      throw new Refusal("name_required", "A project needs a name.");
    }
    const now = this.now();
    const projectId = newId();
    this.store.transaction(() => {
      this.store.run(
        `INSERT INTO project (
           id, project_mode, machine_id, name, kind, owner_agent_id, archived,
           description, created_at, updated_at, share_reports, follows_home
         ) VALUES (?, 'git', NULL, ?, 'project', NULL, 0, '', ?, ?, 0, 0)`,
        projectId,
        projectName,
        now,
        now,
      );
      parsed.forEach((repo, position) => {
        this.store.run(
          `INSERT INTO project_repo (
             id, project_id, position, name, remote_url, canonical_key, default_branch, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          newId(),
          projectId,
          position,
          repo.name,
          repo.remoteUrl,
          repo.canonicalKey,
          repo.defaultBranch,
          now,
          now,
        );
      });
    });
    return this.catalog.require(projectId);
  }

  addRepo(input: {
    projectId: string;
    remoteUrl: string;
    defaultBranch?: string | null | undefined;
    name?: string | undefined;
  }): { record: ProjectRecord; repo: ProjectRepoRecord } {
    const project = this.#requireGitProject(input.projectId);
    const sanitized = sanitizeGitRemote(input.remoteUrl);
    if (!sanitized.ok) {
      throw new Refusal(sanitized.code, sanitized.reason);
    }
    if (
      project.repos.some((one) => one.canonicalKey === sanitized.canonicalKey)
    ) {
      throw new Refusal(
        "duplicate_repo",
        `Repository ${sanitized.canonicalKey} is already in ${project.name}.`,
        { projectId: project.id, canonicalKey: sanitized.canonicalKey },
      );
    }
    const repoId = newId();
    const now = this.now();
    const position = project.repos.length;
    const repoName = (input.name?.trim() ?? "") || sanitized.repoName;
    const defaultBranch = validateBranch(input.defaultBranch);
    this.store.transaction(() => {
      this.store.run(
        `INSERT INTO project_repo (
           id, project_id, position, name, remote_url, canonical_key, default_branch, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        repoId,
        project.id,
        position,
        repoName,
        sanitized.remoteUrl,
        sanitized.canonicalKey,
        defaultBranch,
        now,
        now,
      );
      this.store.run(
        "UPDATE project SET updated_at = ? WHERE id = ?",
        now,
        project.id,
      );
    });
    const updated = this.catalog.require(project.id);
    const repo = updated.repos.find((one) => one.id === repoId);
    if (repo === undefined) {
      throw new Error("Missing Git repository after update");
    }
    return { record: updated, repo };
  }

  updateRepo(input: {
    projectId: string;
    repoId: string;
    name?: string | undefined;
    remoteUrl?: string | undefined;
    defaultBranch?: string | null | undefined;
  }): { record: ProjectRecord; repo: ProjectRepoRecord } {
    const project = this.#requireGitProject(input.projectId);
    const current = project.repos.find((one) => one.id === input.repoId);
    if (current === undefined) {
      throw new Refusal(
        "unknown_repo",
        `Repository ${input.repoId} does not belong to ${project.name}.`,
        { projectId: project.id, repoId: input.repoId },
      );
    }
    let remoteUrl = current.remoteUrl;
    let canonicalKey = current.canonicalKey;
    if (input.remoteUrl !== undefined) {
      const sanitized = sanitizeGitRemote(input.remoteUrl);
      if (!sanitized.ok) {
        throw new Refusal(sanitized.code, sanitized.reason);
      }
      if (
        sanitized.canonicalKey !== current.canonicalKey &&
        project.repos.some(
          (one) =>
            one.id !== current.id &&
            one.canonicalKey === sanitized.canonicalKey,
        )
      ) {
        throw new Refusal(
          "duplicate_repo",
          `Repository ${sanitized.canonicalKey} is already in ${project.name}.`,
          { projectId: project.id, canonicalKey: sanitized.canonicalKey },
        );
      }
      remoteUrl = sanitized.remoteUrl;
      canonicalKey = sanitized.canonicalKey;
    }
    const name =
      input.name !== undefined
        ? input.name.trim() || current.name
        : current.name;
    const defaultBranch =
      input.defaultBranch !== undefined
        ? validateBranch(input.defaultBranch)
        : current.defaultBranch;
    const now = this.now();
    this.store.transaction(() => {
      this.store.run(
        `UPDATE project_repo
            SET name = ?, remote_url = ?, canonical_key = ?, default_branch = ?, updated_at = ?
          WHERE id = ?`,
        name,
        remoteUrl,
        canonicalKey,
        defaultBranch,
        now,
        current.id,
      );
      this.store.run(
        "UPDATE project SET updated_at = ? WHERE id = ?",
        now,
        project.id,
      );
    });
    const updated = this.catalog.require(project.id);
    const repo = updated.repos.find((one) => one.id === current.id);
    if (repo === undefined) {
      throw new Error("Missing Git repository after update");
    }
    return { record: updated, repo };
  }

  removeRepo(input: { projectId: string; repoId: string }): ProjectRecord {
    const project = this.#requireGitProject(input.projectId);
    const current = project.repos.find((one) => one.id === input.repoId);
    if (current === undefined) {
      throw new Refusal(
        "unknown_repo",
        `Repository ${input.repoId} does not belong to ${project.name}.`,
        { projectId: project.id, repoId: input.repoId },
      );
    }
    if (project.repos.length <= 1) {
      throw new Refusal(
        "last_repo_required",
        "A Git project must keep at least one repository.",
        { projectId: project.id, repoId: current.id },
      );
    }
    const bound = project.checkouts.filter((one) => one.repoId === current.id);
    for (const checkout of bound) {
      const activeTasks = this.#activeTasksInDirectory(
        project.id,
        checkout.directoryId,
      );
      if (activeTasks > 0) {
        throw new Refusal(
          "directory_in_use",
          `${current.name} still has ${activeTasks} active task(s) in ${project.name}.`,
          { projectId: project.id, repoId: current.id, tasks: activeTasks },
        );
      }
    }
    const now = this.now();
    this.store.transaction(() => {
      this.store.run("DELETE FROM project_repo WHERE id = ?", current.id);
      const left = this.catalog.reposOf(project.id);
      left.forEach((one, position) => {
        this.store.run(
          "UPDATE project_repo SET position = ? WHERE id = ?",
          position,
          one.id,
        );
      });
      this.store.run(
        "UPDATE project SET updated_at = ? WHERE id = ?",
        now,
        project.id,
      );
    });
    return this.catalog.require(project.id);
  }

  async bindCheckout(input: {
    projectId: string;
    repoId: string;
    machineId: string;
    path: string;
    remoteName: string;
    remoteUrl: string;
    canonicalKey: string;
    defaultBranch: string | null;
    preferredRemoteUrl?: string | null | undefined;
    isRemote: boolean;
  }): Promise<{ record: ProjectRecord; checkout: ProjectCheckoutRecord }> {
    const project = this.#requireGitProject(input.projectId);
    const repo = project.repos.find((one) => one.id === input.repoId);
    if (repo === undefined) {
      throw new Refusal(
        "unknown_repo",
        `Repository ${input.repoId} does not belong to ${project.name}.`,
        { projectId: project.id, repoId: input.repoId },
      );
    }
    if (input.canonicalKey !== repo.canonicalKey) {
      throw new Refusal(
        "remote_mismatch",
        `That directory points to ${input.canonicalKey}, which does not match ${repo.canonicalKey}.`,
        {
          projectId: project.id,
          repoId: repo.id,
          expected: repo.canonicalKey,
          actual: input.canonicalKey,
        },
      );
    }
    let preferredRemoteUrl: string | null = null;
    if (
      input.preferredRemoteUrl !== undefined &&
      input.preferredRemoteUrl !== null &&
      input.preferredRemoteUrl.trim() !== ""
    ) {
      const sanitized = sanitizeGitRemote(input.preferredRemoteUrl);
      if (!sanitized.ok) {
        throw new Refusal(sanitized.code, sanitized.reason);
      }
      preferredRemoteUrl = sanitized.remoteUrl;
    }

    const located = input.isRemote
      ? {
          directory: this.directories.remoteDirectoryAt({
            machineId: input.machineId,
            path: input.path,
            repository: true,
          }),
        }
      : await this.directories.directoryAt({
          machineId: input.machineId,
          path: input.path,
        });
    const { directory } = located;
    for (const owner of this.catalog.projectsOfDirectory(directory.id)) {
      requireEditable(owner);
    }

    const now = this.now();
    this.store.transaction(() => {
      this.directories.updateDirectoryRemote(directory.id, {
        remoteUrl: input.remoteUrl,
        canonicalKey: input.canonicalKey,
        defaultBranch: input.defaultBranch,
      });
      this.store.run(
        `INSERT INTO project_repo_checkout (
           project_id, repo_id, machine_id, directory_id, remote_name, preferred_remote_url, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (project_id, repo_id, machine_id) DO UPDATE SET
           directory_id = excluded.directory_id,
           remote_name = excluded.remote_name,
           preferred_remote_url = excluded.preferred_remote_url,
           updated_at = excluded.updated_at`,
        project.id,
        repo.id,
        input.machineId,
        directory.id,
        input.remoteName,
        preferredRemoteUrl,
        now,
        now,
      );
      this.store.run(
        `INSERT INTO project_machine_config (project_id, machine_id, last_used_at, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (project_id, machine_id) DO UPDATE SET
           last_used_at = excluded.last_used_at,
           updated_at = excluded.updated_at`,
        project.id,
        input.machineId,
        now,
        now,
      );
      this.store.run(
        "UPDATE project SET updated_at = ? WHERE id = ?",
        now,
        project.id,
      );
    });
    const updated = this.catalog.require(project.id);
    const checkout = updated.checkouts.find(
      (one) => one.repoId === repo.id && one.machineId === input.machineId,
    );
    if (checkout === undefined) {
      throw new Error("Missing Git checkout after binding");
    }
    return { record: updated, checkout };
  }

  unbindCheckout(input: {
    projectId: string;
    repoId: string;
    machineId: string;
  }): ProjectRecord {
    const project = this.#requireGitProject(input.projectId);
    const existing = project.checkouts.find(
      (one) => one.repoId === input.repoId && one.machineId === input.machineId,
    );
    if (existing === undefined) {
      return project;
    }
    const activeTasks = this.#activeTasksInDirectory(
      project.id,
      existing.directoryId,
    );
    if (activeTasks > 0) {
      throw new Refusal(
        "directory_in_use",
        `${existing.directory.path} still has ${activeTasks} active task(s) on this machine.`,
        {
          projectId: project.id,
          directoryId: existing.directoryId,
          tasks: activeTasks,
          conversations: 0,
        },
      );
    }
    const now = this.now();
    this.store.transaction(() => {
      this.store.run(
        "DELETE FROM project_repo_checkout WHERE project_id = ? AND repo_id = ? AND machine_id = ?",
        project.id,
        input.repoId,
        input.machineId,
      );
      this.store.run(
        "UPDATE project SET updated_at = ? WHERE id = ?",
        now,
        project.id,
      );
    });
    return this.catalog.require(project.id);
  }

  setMachineConfig(input: {
    projectId: string;
    machineId: string;
    defaultAgentId?: string | null | undefined;
    rustAcceleration?: string | undefined;
    touchLastUsed?: boolean | undefined;
  }): ProjectRecord {
    const project = this.#requireGitProject(input.projectId);
    if (
      input.rustAcceleration !== undefined &&
      !isRustAccelerationMode(input.rustAcceleration)
    ) {
      throw new Refusal(
        "invalid_rust_acceleration",
        `rustAcceleration must be one of ${RUST_ACCELERATION_MODES.join(", ")}`,
      );
    }
    const existing = project.machineConfigs.find(
      (one) => one.machineId === input.machineId,
    );
    const now = this.now();
    const defaultAgentId =
      input.defaultAgentId !== undefined
        ? input.defaultAgentId
        : (existing?.defaultAgentId ?? null);
    const rustAcceleration =
      input.rustAcceleration ?? existing?.rustAcceleration ?? "inherit";
    const lastUsedAt =
      input.touchLastUsed === true ? now : (existing?.lastUsedAt ?? null);
    this.store.transaction(() => {
      this.store.run(
        `INSERT INTO project_machine_config (
           project_id, machine_id, default_agent_id, rust_acceleration, last_used_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (project_id, machine_id) DO UPDATE SET
           default_agent_id = excluded.default_agent_id,
           rust_acceleration = excluded.rust_acceleration,
           last_used_at = excluded.last_used_at,
           updated_at = excluded.updated_at`,
        project.id,
        input.machineId,
        defaultAgentId,
        rustAcceleration,
        lastUsedAt,
        now,
      );
      this.store.run(
        "UPDATE project SET updated_at = ? WHERE id = ?",
        now,
        project.id,
      );
    });
    return this.catalog.require(project.id);
  }

  touchMachineUsed(projectId: string, machineId: string): void {
    const project = this.catalog.get(projectId);
    if (project === undefined || project.mode !== "git") {
      return;
    }
    const now = this.now();
    this.store.run(
      `INSERT INTO project_machine_config (project_id, machine_id, last_used_at, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (project_id, machine_id) DO UPDATE SET
         last_used_at = excluded.last_used_at,
         updated_at = excluded.updated_at`,
      projectId,
      machineId,
      now,
      now,
    );
  }

  convertToGit(input: {
    projectId: string;
    repos: readonly {
      directoryId: string;
      name: string;
      remoteName: string;
      remoteUrl: string;
      canonicalKey: string;
      defaultBranch: string | null;
    }[];
  }): ProjectRecord {
    const project = this.catalog.require(input.projectId);
    requireEditable(project);
    if (project.mode === "git") {
      return project;
    }
    const originMachineId = project.machineId;
    if (originMachineId === null) {
      return project;
    }
    if (input.repos.length === 0) {
      throw new Refusal(
        "repo_required",
        "Add a Git repository directory with a remote before converting to a Git project.",
        { projectId: project.id },
      );
    }
    if (
      input.repos.length !== project.directories.length ||
      input.repos.some(
        (repo, i) => repo.directoryId !== project.directories[i]?.id,
      )
    ) {
      throw new Refusal(
        "project_changed",
        "Project directories changed. Retry the conversion.",
      );
    }
    const seen = new Set<string>();
    for (const repo of input.repos) {
      if (seen.has(repo.canonicalKey)) {
        throw new Refusal(
          "duplicate_repo",
          `Multiple directories point to the same repository (${repo.canonicalKey}).`,
          { projectId: project.id, canonicalKey: repo.canonicalKey },
        );
      }
      seen.add(repo.canonicalKey);
    }
    const now = this.now();
    this.store.transaction(() => {
      this.store.run(
        `UPDATE project
            SET project_mode = 'git', machine_id = NULL, updated_at = ?
          WHERE id = ?`,
        now,
        project.id,
      );
      input.repos.forEach((repo, position) => {
        const repoId = newId();
        this.store.run(
          `INSERT INTO project_repo (
             id, project_id, position, name, remote_url, canonical_key, default_branch, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          repoId,
          project.id,
          position,
          repo.name,
          repo.remoteUrl,
          repo.canonicalKey,
          project.directories[position]?.defaultBranch ?? null,
          now,
          now,
        );
        this.directories.updateDirectoryRemote(repo.directoryId, {
          remoteUrl: repo.remoteUrl,
          canonicalKey: repo.canonicalKey,
          defaultBranch: repo.defaultBranch,
        });
        this.store.run(
          `INSERT INTO project_repo_checkout (
             project_id, repo_id, machine_id, directory_id, remote_name, preferred_remote_url, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`,
          project.id,
          repoId,
          originMachineId,
          repo.directoryId,
          repo.remoteName,
          now,
          now,
        );
      });
      // Preserve directory links for existing tasks, but move their settings to project_repo.
      this.store.run(
        "UPDATE project_directory SET default_branch = NULL WHERE project_id = ?",
        project.id,
      );
      this.store.run(
        `INSERT INTO project_machine_config (
           project_id, machine_id, default_agent_id, rust_acceleration, last_used_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (project_id, machine_id) DO UPDATE SET
           default_agent_id = excluded.default_agent_id,
           rust_acceleration = excluded.rust_acceleration,
           last_used_at = excluded.last_used_at,
           updated_at = excluded.updated_at`,
        project.id,
        originMachineId,
        null,
        project.rustAcceleration,
        now,
        now,
      );
      this.store.run(
        "UPDATE task SET machine_id = ? WHERE project_id = ? AND machine_id IS NULL",
        originMachineId,
        project.id,
      );
    });
    return this.catalog.require(project.id);
  }

  #activeTasksInDirectory(projectId: string, directoryId: string): number {
    const tasks =
      this.store.readValue(
        sqlNumber,
        `SELECT COUNT(*) FROM task_workspace w
           JOIN task t ON t.id = w.task_id
          WHERE t.project_id = ?
            AND w.directory_id = ?
            AND t.archived_at IS NULL
            AND t.status NOT IN ('done', 'cancelled')`,
        projectId,
        directoryId,
      ) ?? 0;
    const schedules =
      this.store.readValue(
        sqlNumber,
        `SELECT COUNT(*) FROM schedule
          WHERE project_id = ? AND directory_id = ? AND status = 'active'`,
        projectId,
        directoryId,
      ) ?? 0;
    return tasks + schedules;
  }
}
