import {
  DIRECTORY_COLUMNS,
  type ProjectRecord,
  recordOf,
  type ProjectRepoRecord,
  repoOf,
  type ProjectCheckoutRecord,
  checkoutOf,
  type ProjectMachineConfigRecord,
  machineConfigOf,
  type DirectoryRecord,
  directoryOf,
} from "./project-records";
import {
  type Store,
  sqlText,
  sqlNumber,
  readColumn,
  sqlNullableText,
} from "@yuki/host-core/store";
import type { DeletedProjectView } from "@yuki/client-contracts";
import { Refusal } from "@yuki/host-core/wire";
import {
  machineCheckoutMissing,
  effectivePrimaryOf,
  remoteKey,
} from "./project-rules";
import { compareKey, pathKeys } from "./git";
import { effectiveDirectoriesOf } from "@yuki/host-core/directories";

const COLUMNS =
  "id, project_mode, machine_id, name, kind, owner_agent_id, archived, description, created_at, updated_at, share_reports, rust_acceleration";

const REPO_COLUMNS =
  "id, project_id, position, name, remote_url, canonical_key, default_branch, created_at, updated_at";

/** A project is listed unless it was soft-deleted or its machine is an SSH host that was forgotten (`ssh_host.removed_at`). */
const LISTED = `project.deleted_at IS NULL
  AND (project.machine_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM machine m LEFT JOIN ssh_host s ON s.machine_id = m.id
    WHERE m.id = project.machine_id AND m.kind = 'ssh' AND (s.id IS NULL OR s.removed_at IS NOT NULL)
  ))`;

const CHECKOUT_MACHINE_LISTED = `NOT EXISTS (
  SELECT 1 FROM machine m LEFT JOIN ssh_host s ON s.machine_id = m.id
  WHERE m.id = c.machine_id AND m.kind = 'ssh' AND (s.id IS NULL OR s.removed_at IS NOT NULL)
)`;
const CHECKOUT_COLUMNS = `SELECT c.project_id AS checkout_project_id, c.repo_id AS checkout_repo_id,
                c.machine_id AS checkout_machine_id, c.directory_id AS checkout_directory_id,
                c.remote_name AS checkout_remote_name, c.preferred_remote_url AS checkout_preferred_remote_url,
                c.created_at AS checkout_created_at, c.updated_at AS checkout_updated_at,
                r.position AS position,
                ${DIRECTORY_COLUMNS.split(", ")
                  .map((one) => `d.${one}`)
                  .join(", ")}
           FROM project_repo_checkout c
           JOIN project_repo r ON r.id = c.repo_id
           JOIN directory d ON d.id = c.directory_id`;

export class ProjectCatalog {
  constructor(protected readonly store: Store) {}

  /* ---------------------------------------------------------------- projects */

  get(id: string): ProjectRecord | undefined {
    const row = this.store.get(
      `SELECT ${COLUMNS} FROM project WHERE id = ? AND deleted_at IS NULL`,
      id,
    );
    if (row === undefined) {
      return undefined;
    }
    const isGit = row.project_mode === "git";
    return recordOf(
      row,
      this.directoriesOf(id),
      isGit ? this.reposOf(id) : [],
      isGit ? this.checkoutsOf(id) : [],
      isGit ? this.machineConfigsOf(id) : [],
    );
  }

  /** A project's name, including one that has been soft-deleted, for historical display. */
  nameOf(id: string): string | undefined {
    return this.store.readValue(
      sqlText,
      "SELECT name FROM project WHERE id = ?",
      id,
    );
  }

  /** Whether a project id exists in SQLite with `deleted_at IS NOT NULL`. */
  isDeleted(id: string): boolean {
    return (
      this.store.readValue(
        sqlNumber,
        "SELECT 1 FROM project WHERE id = ? AND deleted_at IS NOT NULL",
        id,
      ) === 1
    );
  }

  /** Soft-deleted projects' display metadata, for historical tasks, chats, and messages. */
  deleted(): DeletedProjectView[] {
    return this.store
      .all(
        `SELECT id, name, project_mode, deleted_at
           FROM project
          WHERE deleted_at IS NOT NULL
          ORDER BY deleted_at`,
      )
      .map((row) => ({
        id: readColumn(row.id, sqlText),
        name: readColumn(row.name, sqlText),
        mode: row.project_mode === "git" ? "git" : "local",
        deletedAt: Number(row.deleted_at),
      }));
  }

  /** A project's directory: a refusal names what was asked for. */
  require(id: string): ProjectRecord {
    const record = this.get(id);
    if (record === undefined) {
      throw new Refusal("unknown_project", `no project is ${id}`, { id });
    }
    return record;
  }

  /**
   * Every project, the oldest first, but those of an SSH host that was forgotten: they stay
   * recorded (a task or a conversation of theirs is theirs still) and are not listed, so they
   * leave every page with the host and come back when it is added again. Found by id or by
   * its machine and path, one is there as it was.
   */
  list(): ProjectRecord[] {
    const directories = this.#directoriesByProject();
    const repos = this.#reposByProject();
    const checkouts = this.#checkoutsByProject();
    const machineConfigs = this.#machineConfigsByProject();
    return this.store
      .all(`SELECT ${COLUMNS} FROM project WHERE ${LISTED} ORDER BY created_at`)
      .map((row) => {
        const id = readColumn(row.id, sqlText);
        const isGit = row.project_mode === "git";
        return recordOf(
          row,
          directories.get(id) ?? [],
          isGit ? (repos.get(id) ?? []) : [],
          isGit ? (checkouts.get(id) ?? []) : [],
          isGit ? (machineConfigs.get(id) ?? []) : [],
        );
      });
  }

  reposOf(projectId: string): ProjectRepoRecord[] {
    return this.store
      .all(
        `SELECT ${REPO_COLUMNS} FROM project_repo WHERE project_id = ? ORDER BY position`,
        projectId,
      )
      .map((row) => repoOf(row));
  }

  checkoutsOf(projectId: string): ProjectCheckoutRecord[] {
    return this.store
      .all(
        `${CHECKOUT_COLUMNS}
          WHERE c.project_id = ? AND ${CHECKOUT_MACHINE_LISTED}
          ORDER BY r.position, c.created_at`,
        projectId,
      )
      .map((row) => checkoutOf(row));
  }

  machineConfigsOf(projectId: string): ProjectMachineConfigRecord[] {
    return this.store
      .all(
        `SELECT project_id, machine_id, default_agent_id, rust_acceleration, last_used_at, updated_at
           FROM project_machine_config
          WHERE project_id = ?
          ORDER BY COALESCE(last_used_at, 0) DESC, updated_at DESC`,
        projectId,
      )
      .map((row) => machineConfigOf(row));
  }

  #reposByProject(): Map<string, ProjectRepoRecord[]> {
    const out = new Map<string, ProjectRepoRecord[]>();
    for (const row of this.store.all(
      `SELECT ${REPO_COLUMNS} FROM project_repo ORDER BY project_id, position`,
    )) {
      const one = repoOf(row);
      const list = out.get(one.projectId);
      if (list === undefined) {
        out.set(one.projectId, [one]);
      } else {
        list.push(one);
      }
    }
    return out;
  }

  #checkoutsByProject(): Map<string, ProjectCheckoutRecord[]> {
    const out = new Map<string, ProjectCheckoutRecord[]>();
    for (const row of this.store.all(
      `${CHECKOUT_COLUMNS}
        WHERE ${CHECKOUT_MACHINE_LISTED}
        ORDER BY c.project_id, r.position, c.created_at`,
    )) {
      const one = checkoutOf(row);
      const list = out.get(one.projectId);
      if (list === undefined) {
        out.set(one.projectId, [one]);
      } else {
        list.push(one);
      }
    }
    return out;
  }

  #machineConfigsByProject(): Map<string, ProjectMachineConfigRecord[]> {
    const out = new Map<string, ProjectMachineConfigRecord[]>();
    for (const row of this.store.all(
      `SELECT project_id, machine_id, default_agent_id, rust_acceleration, last_used_at, updated_at
         FROM project_machine_config
        ORDER BY project_id, COALESCE(last_used_at, 0) DESC, updated_at DESC`,
    )) {
      const one = machineConfigOf(row);
      const list = out.get(one.projectId);
      if (list === undefined) {
        out.set(one.projectId, [one]);
      } else {
        list.push(one);
      }
    }
    return out;
  }

  /** Directories a project works in on `machineId`, in repo/project order. */
  directoriesOnMachine(
    projectId: string,
    machineId: string,
  ): DirectoryRecord[] {
    const project = this.get(projectId);
    if (project === undefined) {
      return [];
    }
    if (project.mode === "local") {
      return project.machineId === machineId ? project.directories : [];
    }
    return project.checkouts
      .filter((one) => one.machineId === machineId)
      .map((one) => one.directory);
  }

  /** Bound checkouts of a Git project on `machineId`, in repo order. */
  checkoutsOnMachine(
    projectId: string,
    machineId: string,
  ): ProjectCheckoutRecord[] {
    const project = this.get(projectId);
    if (project === undefined || project.mode !== "git") {
      return [];
    }
    return project.checkouts.filter((one) => one.machineId === machineId);
  }

  /** Find the repo & checkout metadata for a directory bound to a Git project. */
  checkoutForDirectory(
    projectId: string,
    directoryId: string,
  ): { repo: ProjectRepoRecord; checkout: ProjectCheckoutRecord } | undefined {
    const project = this.get(projectId);
    if (project === undefined || project.mode !== "git") {
      return undefined;
    }
    const checkout = project.checkouts.find(
      (one) => one.directoryId === directoryId,
    );
    if (checkout === undefined) {
      return undefined;
    }
    const repo = project.repos.find((one) => one.id === checkout.repoId);
    if (repo === undefined) {
      return undefined;
    }
    return { repo, checkout };
  }

  /** Resolve a Git project's repositories on `machineId` to bound directories. */
  resolveGitWorkspaces(
    project: ProjectRecord,
    machineId: string,
    repoIds?: readonly string[],
  ): DirectoryRecord[] {
    if (project.mode !== "git") {
      return this.selection(project.id);
    }
    const first = project.repos[0];
    if (first === undefined) {
      throw new Refusal(
        "project_has_no_directory",
        `${project.name} has no Git repository configured.`,
        { projectId: project.id },
      );
    }
    const wantedIds =
      repoIds !== undefined && repoIds.length > 0
        ? [...new Set(repoIds.filter((one) => one !== ""))]
        : [first.id];
    const repoMap = new Map(project.repos.map((one) => [one.id, one]));
    for (const id of wantedIds) {
      if (!repoMap.has(id)) {
        throw new Refusal(
          "unknown_repo",
          `${id} is not a repository of ${project.name}.`,
          { projectId: project.id, repoId: id },
        );
      }
    }
    const byRepo = new Map(
      project.checkouts
        .filter((one) => one.machineId === machineId)
        .map((one) => [one.repoId, one]),
    );
    const missing: string[] = [];
    const selected: DirectoryRecord[] = [];
    for (const id of wantedIds) {
      const checkout = byRepo.get(id);
      if (checkout === undefined) {
        missing.push(id);
      } else {
        selected.push(checkout.directory);
      }
    }
    if (missing.length > 0) {
      throw machineCheckoutMissing(project, machineId, missing);
    }
    return selected;
  }

  /** Known directories on `machineId` matching `canonicalKey`. */
  knownDirectoriesByCanonical(
    machineId: string,
    canonicalKey: string,
  ): DirectoryRecord[] {
    return this.store
      .all(
        `SELECT ${DIRECTORY_COLUMNS} FROM directory
          WHERE machine_id = ? AND git_canonical_key = ?
          ORDER BY updated_at DESC`,
        machineId,
        canonicalKey,
      )
      .map((row) => directoryOf(row));
  }

  /** Every project's directories, in their order, from one read. */
  #directoriesByProject(): Map<string, DirectoryRecord[]> {
    const out = new Map<string, DirectoryRecord[]>();
    for (const row of this.store.all(
      `SELECT link.project_id AS project_id, link.position AS position, link.default_branch AS project_default_branch,
              ${DIRECTORY_COLUMNS.split(", ")
                .map((one) => `d.${one}`)
                .join(", ")}
         FROM project_directory link JOIN directory d ON d.id = link.directory_id
         ORDER BY link.project_id, link.position`,
    )) {
      const projectId = readColumn(row.project_id, sqlText);
      const one = directoryOf(row);
      const known = out.get(projectId);
      if (known === undefined) {
        out.set(projectId, [one]);
      } else {
        known.push(one);
      }
    }
    return out;
  }

  /** Whether the machine a project is on is an SSH host's (`ssh/hosts.ts`), not this one. */
  remote(machineId: string): boolean {
    return (
      this.store.get(
        "SELECT 1 FROM machine WHERE id = ? AND kind = 'ssh'",
        machineId,
      ) !== undefined
    );
  }

  /** The system an SSH host said it has (`uname -s`, lower-cased); null until it is reached, and for this machine. */
  systemOf(machineId: string): string | null {
    if (!this.remote(machineId)) {
      return null;
    }
    const machine = this.store.get(
      "SELECT os FROM machine WHERE id = ?",
      machineId,
    );
    return readColumn(machine?.os ?? null, sqlNullableText);
  }

  /* ---------------------------------------------------------------- directories */

  /** A directory by its id: its own, not the project's. */
  directory(id: string): DirectoryRecord | undefined {
    const row = this.store.get(
      `SELECT ${DIRECTORY_COLUMNS} FROM directory WHERE id = ?`,
      id,
    );
    return row === undefined ? undefined : directoryOf(row);
  }

  /** A directory, or a refusal that names it (`unknown_directory`). */
  requireDirectory(id: string): DirectoryRecord {
    const record = this.directory(id);
    if (record === undefined) {
      throw new Refusal("unknown_directory", `no directory is ${id}`, { id });
    }
    return record;
  }

  /** The directories a project works in, in its order; empty for a project that lists none. */
  directoriesOf(projectId: string): DirectoryRecord[] {
    return this.store
      .all(
        `SELECT link.position AS position, link.default_branch AS project_default_branch,
                ${DIRECTORY_COLUMNS.split(", ")
                  .map((one) => `d.${one}`)
                  .join(", ")}
           FROM project_directory link JOIN directory d ON d.id = link.directory_id
           WHERE link.project_id = ? ORDER BY link.position`,
        projectId,
      )
      .map((row) => directoryOf(row));
  }

  /** A project's primary directory. Undefined while it lists none. */
  primaryOf(projectId: string): DirectoryRecord | undefined {
    return this.store
      .all(
        `SELECT link.position AS position, link.default_branch AS project_default_branch,
                ${DIRECTORY_COLUMNS.split(", ")
                  .map((one) => `d.${one}`)
                  .join(", ")}
           FROM project_directory link JOIN directory d ON d.id = link.directory_id
           WHERE link.project_id = ? ORDER BY link.position LIMIT 1`,
        projectId,
      )
      .map((row) => directoryOf(row))[0];
  }

  /**
   * The primary directory of a project that is to work somewhere, or a refusal a page can act
   * on: a project with no directory says so (`project_has_no_directory`) rather than running in
   * a directory nobody chose.
   */
  requirePrimary(project: { id: string; name: string }): DirectoryRecord {
    const directory = this.primaryOf(project.id);
    if (directory === undefined) {
      throw new Refusal(
        "project_has_no_directory",
        `${project.name} works in no directory: add one to the project before working in it.`,
        { projectId: project.id },
      );
    }
    return directory;
  }

  /**
   * The effective primary directory of a local or Git project (optionally scoped to `machineId`),
   * or a `project_has_no_directory` refusal.
   */
  requireEffectivePrimary(
    project: Pick<
      ProjectRecord,
      "id" | "name" | "mode" | "directories" | "primary" | "checkouts"
    >,
    machineId?: string | null,
  ): DirectoryRecord {
    const directory = effectivePrimaryOf(project, machineId);
    if (directory === undefined) {
      throw new Refusal(
        "project_has_no_directory",
        `${project.name} works in no directory: add one to the project before working in it.`,
        { projectId: project.id },
      );
    }
    return directory;
  }

  /** The projects that work in a directory (across both `project_directory` and `project_repo_checkout`). */
  projectsOfDirectory(directoryId: string): ProjectRecord[] {
    return this.store
      .all(
        `SELECT project_id FROM project_directory WHERE directory_id = ?
         UNION
         SELECT project_id FROM project_repo_checkout WHERE directory_id = ?`,
        directoryId,
        directoryId,
      )
      .map((row) => this.get(readColumn(row.project_id, sqlText)))
      .filter((one): one is ProjectRecord => one !== undefined);
  }

  /**
   * The project a directory is best known as: the oldest one that works in it. A directory no
   * project lists any more has none, and what names it still says so itself.
   */
  projectOfDirectory(directoryId: string): ProjectRecord | undefined {
    return this.projectsOfDirectory(directoryId).toSorted(
      (left, right) => left.createdAt - right.createdAt,
    )[0];
  }

  /** The project at a path on a machine, when a directory there is that project's primary one. */
  at(machineId: string, path: string): DirectoryRecord | undefined {
    const row = this.store.get(
      `SELECT ${DIRECTORY_COLUMNS} FROM directory WHERE machine_id = ? AND path = ?`,
      machineId,
      path,
    );
    return row === undefined ? undefined : directoryOf(row);
  }

  /**
   * The directory at a path on a machine, compared as paths are compared (`compareKey`: one
   * spelling of the same characters), not as the row happens to spell it. This machine's paths;
   * a directory on an SSH host is found by the host's own rules (`addRemote`).
   */
  byKey(machineId: string, path: string): DirectoryRecord | undefined {
    const exact = this.at(machineId, path);
    if (exact !== undefined) {
      return exact;
    }
    const key = compareKey(path);
    for (const row of this.store.all(
      `SELECT ${DIRECTORY_COLUMNS} FROM directory WHERE machine_id = ?`,
      machineId,
    )) {
      const one = directoryOf(row);
      if (compareKey(one.path) === key) {
        return one;
      }
    }
    return undefined;
  }

  /**
   * The directory at a path however it is written: as given, or as its links resolve (a parent
   * that is a link). For a directory a call is about to make, as orca's `repos:create` finds the
   * project there already.
   */
  async atSpellings(
    machineId: string,
    path: string,
  ): Promise<DirectoryRecord | undefined> {
    const typed = this.at(machineId, path);
    if (typed !== undefined) {
      return typed;
    }
    const keys = new Set(await pathKeys(path));
    for (const row of this.store.all(
      `SELECT ${DIRECTORY_COLUMNS} FROM directory WHERE machine_id = ?`,
      machineId,
    )) {
      const one = directoryOf(row);
      if (keys.has(compareKey(one.path))) {
        return one;
      }
    }
    return undefined;
  }

  /**
   * The project that works at a path on a machine: the oldest project of the directory there,
   * when there is one. A path no project works in has none.
   */
  projectAt(machineId: string, path: string): ProjectRecord | undefined {
    const directory = this.at(machineId, path);
    return directory === undefined
      ? undefined
      : this.projectOfDirectory(directory.id);
  }

  /**
   * The project at a path on an SSH host, matched by that host's own path rules (`remoteKey`)
   * without resolving through the local machine's filesystem (`realpath`).
   */
  remoteProjectAt(machineId: string, path: string): ProjectRecord | undefined {
    const directory = this.findRemoteDirectory(machineId, path);
    return directory === undefined
      ? undefined
      : this.projectOfDirectory(directory.id);
  }

  /** The same, for a path however it is spelled (a link, another case). */
  async projectAtSpellings(
    machineId: string,
    path: string,
  ): Promise<ProjectRecord | undefined> {
    const directory = await this.atSpellings(machineId, path);
    return directory === undefined
      ? undefined
      : this.projectOfDirectory(directory.id);
  }

  /** The directory that is an agent's own, and the project it is. */
  homeOf(agentId: string): ProjectRecord | undefined {
    const row = this.store.get(
      `SELECT ${COLUMNS} FROM project WHERE owner_agent_id = ? AND kind = 'agent_home' AND deleted_at IS NULL`,
      agentId,
    );
    return row === undefined
      ? undefined
      : recordOf(row, this.directoriesOf(readColumn(row.id, sqlText)));
  }

  findRemoteDirectory(
    machineId: string,
    path: string,
  ): DirectoryRecord | undefined {
    const typed = this.at(machineId, path);
    if (typed !== undefined) {
      return typed;
    }
    const os = this.systemOf(machineId);
    const key = remoteKey(path, os);
    for (const row of this.store.all(
      `SELECT ${DIRECTORY_COLUMNS} FROM directory WHERE machine_id = ?`,
      machineId,
    )) {
      const one = directoryOf(row);
      if (remoteKey(one.path, os) === key) {
        return one;
      }
    }
    return undefined;
  }

  /* ---------------------------------------------------------------- selections */

  /**
   * The directories a project works in for one call: the ones it names, in that order (each has
   * to be one of the project's), or the project's effective primary directory alone. A project with
   * no directory says so (`project_has_no_directory`).
   */
  selection(
    projectId: string,
    named?: readonly string[],
    machineId?: string | null,
  ): DirectoryRecord[] {
    const project = this.require(projectId);
    const asked = [...new Set((named ?? []).filter((id) => id !== ""))];
    if (asked.length === 0) {
      return [this.requireEffectivePrimary(project, machineId)];
    }
    const held = effectiveDirectoriesOf(project, machineId);
    return asked.map((id) => {
      const one = held.find((directory) => directory.id === id);
      if (one === undefined) {
        // A directory that is gone is not the project's, and a client is told which it is: one it
        // can forget, or one of another project's it may not name here.
        if (this.directory(id) === undefined) {
          throw new Refusal("unknown_directory", `no directory is ${id}`, {
            directoryId: id,
          });
        }
        throw new Refusal(
          "directory_not_in_project",
          `${id} is not one of ${project.name}'s directories`,
          { projectId: project.id, directoryId: id },
        );
      }
      return one;
    });
  }
}
