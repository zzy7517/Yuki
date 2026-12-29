import { type Store, sqlNumber, newId } from "@yuki/host-core/store";
import type { ProjectCatalog } from "./project-catalog";
import { type Probe, type Repository, compareKey, realKey } from "./git";
import {
  DIRECTORY_COLUMNS,
  directoryOf,
  type ProjectRecord,
  type DirectoryRecord,
} from "./project-records";
import {
  keptOf,
  requireEditable,
  directoryOtherMachine,
  validateBranch,
} from "./project-rules";
import { Refusal } from "@yuki/host-core/wire";

export class ProjectDirectories {
  constructor(
    private readonly store: Store,
    private readonly catalog: ProjectCatalog,
    private readonly probeDirectory: Probe,
    private readonly now: () => number,
  ) {}

  /** Update cached sanitized remote metadata on a directory row. */
  updateDirectoryRemote(
    directoryId: string,
    info: {
      remoteUrl: string | null;
      canonicalKey: string | null;
      defaultBranch: string | null;
    },
  ): void {
    this.store.run(
      `UPDATE directory
          SET git = 1, git_remote_url = ?, git_canonical_key = ?, git_default_branch = ?, updated_at = ?
        WHERE id = ?`,
      info.remoteUrl,
      info.canonicalKey,
      info.defaultBranch,
      this.now(),
      directoryId,
    );
  }

  /** What a directory is to git, as this host asks it. */
  async probe(path: string): Promise<Repository> {
    const result = await this.probeDirectory(path);
    return result;
  }

  /**
   * Whether the directories there already are sit in git work trees: asked of git once, for the
   * rows that never heard (`git` null), and kept (`keptOf`). A machine that cannot be asked, of a
   * directory its markers do not vouch for either, is asked again next time. Returns how many
   * rows were written.
   */
  async probeExisting(): Promise<number> {
    // An SSH host's directory was said of by the host when it was added (`addRemote`), and is
    // never asked of this machine's git.
    const rows = this.store
      .all(`SELECT ${DIRECTORY_COLUMNS} FROM directory WHERE git IS NULL`)
      .map((row) => directoryOf(row))
      .filter((one) => !this.catalog.remote(one.machineId));
    const answers = await Promise.all(
      rows.map(async (one) => ({
        id: one.id,
        found: await this.probeDirectory(one.path).catch(() => {}),
      })),
    );
    let written = 0;
    for (const { id, found } of answers) {
      const kept = found === undefined ? null : keptOf(found);
      if (kept === null) {
        continue;
      }
      written += this.store.run(
        "UPDATE directory SET git = ? WHERE id = ? AND git IS NULL",
        kept ? 1 : 0,
        id,
      ).changes;
    }
    return written;
  }

  async addDirectory(input: {
    projectId: string;
    machineId: string;
    path: string;
    name?: string | undefined;
    /** What the host said of the directory, when the caller asked it (an SSH host). */
    found?: { path: string; repository: boolean } | undefined;
  }): Promise<{
    record: ProjectRecord;
    directory: DirectoryRecord;
    existed: boolean;
  }> {
    const project = this.catalog.require(input.projectId);
    requireEditable(project);
    if (input.machineId !== project.machineId) {
      throw directoryOtherMachine(
        { id: "", path: input.path },
        project.machineId,
      );
    }
    const found =
      input.found === undefined
        ? await this.directoryAt({
            machineId: input.machineId,
            path: input.path,
            ...(input.name === undefined ? {} : { name: input.name }),
          })
        : {
            directory: this.remoteDirectoryAt({
              machineId: input.machineId,
              path: input.found.path,
              repository: input.found.repository,
            }),
            existed: false,
          };
    const directory = found.directory;
    for (const owner of this.catalog.projectsOfDirectory(directory.id)) {
      requireEditable(owner);
    }
    if (directory.machineId !== project.machineId) {
      throw directoryOtherMachine(directory, project.machineId);
    }
    // The probe may have yielded to another request. Read the current link, append
    // and return the fresh list together, including on a repeated request.
    return this.store.transaction(() => {
      if (this.#linked(project.id, directory.id)) {
        return {
          record: this.catalog.require(project.id),
          directory,
          existed: true,
        };
      }
      this.store.run(
        "UPDATE project SET updated_at = ? WHERE id = ?",
        this.now(),
        project.id,
      );
      this.link(project.id, directory.id);
      return {
        record: this.catalog.require(project.id),
        directory: this.catalog.requireDirectory(directory.id),
        existed: false,
      };
    });
  }

  setDirectoryDefaultBranch(
    projectId: string,
    directoryId: string,
    value: string | null,
  ): ProjectRecord {
    const project = this.catalog.require(projectId);
    requireEditable(project);
    const directory = project.directories.find((one) => one.id === directoryId);
    if (project.mode !== "local" || !directory) {
      throw new Refusal(
        "directory_not_in_project",
        "Select a directory in this local project.",
      );
    }
    if (directory.git !== true) {
      throw new Refusal("not_git_repository", "Select a Git directory.");
    }
    const branch = validateBranch(value);
    this.store.transaction(() => {
      this.store.run(
        "UPDATE project_directory SET default_branch = ? WHERE project_id = ? AND directory_id = ?",
        branch,
        projectId,
        directoryId,
      );
      this.store.run(
        "UPDATE project SET updated_at = ? WHERE id = ?",
        this.now(),
        projectId,
      );
    });
    return this.catalog.require(projectId);
  }

  /**
   * Take a directory out of the project: nothing on the disk, the directory itself, another
   * project's list, or any task's worktree changes. A directory this project's conversations or
   * tasks work in cannot be removed. Redirecting them would invalidate existing sessions.
   */
  removeDirectory(input: {
    projectId: string;
    directoryId: string;
  }): ProjectRecord {
    const project = this.catalog.require(input.projectId);
    requireEditable(project);
    const directory = this.catalog.requireDirectory(input.directoryId);
    if (!this.#linked(project.id, directory.id)) {
      throw new Refusal(
        "directory_not_in_project",
        `${directory.path} is not one of ${project.name}'s directories`,
        { projectId: project.id, directoryId: directory.id },
      );
    }
    const uses = this.usesOf(project.id, directory.id);
    if (uses.conversations > 0 || uses.tasks > 0 || uses.schedules > 0) {
      throw new Refusal(
        "directory_in_use",
        `${directory.path} is where ${uses.conversations} conversation(s), ${uses.tasks} task(s), and ${uses.schedules} schedule(s) of ${project.name} work.`,
        { projectId: project.id, directoryId: directory.id, ...uses },
      );
    }
    this.store.transaction(() => {
      this.store.run(
        "DELETE FROM project_directory WHERE project_id = ? AND directory_id = ?",
        project.id,
        directory.id,
      );
      this.#renumber(project.id);
      this.store.run(
        "UPDATE project SET updated_at = ? WHERE id = ?",
        this.now(),
        project.id,
      );
    });
    return this.catalog.require(project.id);
  }

  /** The project's directories in the order given: the first is the primary one. */
  reorderDirectories(input: {
    projectId: string;
    directoryIds: readonly string[];
  }): ProjectRecord {
    const project = this.catalog.require(input.projectId);
    requireEditable(project);
    const held = new Set(project.directories.map((one) => one.id));
    const asked = [...new Set(input.directoryIds)];
    for (const id of asked) {
      if (!held.has(id)) {
        throw new Refusal(
          "directory_not_in_project",
          `${id} is not one of ${project.name}'s directories`,
          { projectId: project.id, directoryId: id },
        );
      }
    }
    if (asked.length !== held.size) {
      throw new Refusal(
        "directories_incomplete",
        `${project.name} works in ${held.size} director(ies): every one of them is to be named`,
        {
          projectId: project.id,
          missing: [...held].filter((id) => !asked.includes(id)).join(","),
        },
      );
    }
    if (asked.every((id, at) => project.directories[at]?.id === id)) {
      return project;
    }
    this.store.transaction(() => {
      asked.forEach((id, position) => {
        this.store.run(
          "UPDATE project_directory SET position = ? WHERE project_id = ? AND directory_id = ?",
          position,
          project.id,
          id,
        );
      });
      this.store.run(
        "UPDATE project SET updated_at = ? WHERE id = ?",
        this.now(),
        project.id,
      );
    });
    return this.catalog.require(project.id);
  }

  /** One of the project's directories moves to the front; the rest keep their order. */
  setPrimaryDirectory(input: {
    projectId: string;
    directoryId: string;
  }): ProjectRecord {
    const project = this.catalog.require(input.projectId);
    if (project.directories[0]?.id === input.directoryId) {
      return project;
    }
    return this.reorderDirectories({
      projectId: project.id,
      directoryIds: [
        input.directoryId,
        ...project.directories
          .map((one) => one.id)
          .filter((id) => id !== input.directoryId),
      ],
    });
  }

  /**
   * What works in a directory of a project: the conversations of the project bound to it, and
   * the tasks of the project that have a workspace there.
   */
  usesOf(
    projectId: string,
    directoryId: string,
  ): { conversations: number; tasks: number; schedules: number } {
    return {
      conversations:
        this.store.readValue(
          sqlNumber,
          `SELECT COUNT(*) FROM conversation_directory link
             JOIN conversation c ON c.id = link.conversation_id
            WHERE c.project_id = ? AND link.directory_id = ?
              AND (c.swarm_id IS NULL OR c.swarm_id = '')`,
          projectId,
          directoryId,
        ) ?? 0,
      tasks:
        this.store.readValue(
          sqlNumber,
          `SELECT COUNT(*) FROM task_workspace workspace
             JOIN task t ON t.id = workspace.task_id
            WHERE t.project_id = ? AND workspace.directory_id = ?`,
          projectId,
          directoryId,
        ) ?? 0,
      schedules:
        this.store.readValue(
          sqlNumber,
          `SELECT COUNT(*) FROM schedule
            WHERE project_id = ? AND directory_id = ? AND status = 'active'`,
          projectId,
          directoryId,
        ) ?? 0,
    };
  }

  // Legacy projectIds are always project IDs. After migration the original directory
  // can have the very same ID, even when another directory is now primary.
  legacyDirectories(ids: readonly string[], link = false): DirectoryRecord[] {
    const projects = [...new Set(ids)].map((id) => this.catalog.require(id));
    const first = projects[0];
    if (!first) {
      return [];
    }
    const directories = new Map<string, DirectoryRecord>();
    for (const project of projects) {
      if (projects.length > 1) {
        requireEditable(project);
      }
      const directory = this.catalog.requirePrimary(project);
      if (directory.machineId !== first.machineId) {
        throw new Refusal(
          "project_other_machine",
          `Project “${project.name}” is on a different machine`,
          { projectId: project.id, machineId: directory.machineId },
        );
      }
      directories.set(directory.id, directory);
    }
    if (link) {
      for (const id of directories.keys()) {
        if (!this.#linked(first.id, id)) {
          this.link(first.id, id);
        }
      }
    }
    return [...directories.values()];
  }

  /* ---------------------------------------------------------------- making projects */

  /**
   * The directory at a path on a machine, found as `add` finds one, or made there. The four
   * passes of `add` are here so that a directory added to a project and a project added from a
   * directory find the same directory.
   */
  async directoryAt(input: {
    machineId: string;
    path: string;
    name?: string | undefined;
  }): Promise<{ directory: DirectoryRecord; existed: boolean }> {
    const { machineId, path } = input;
    const found = await this.probeDirectory(path);
    const root = found.root ?? path;
    const typed = this.catalog.byKey(machineId, path);
    if (typed !== undefined) {
      return { directory: typed, existed: true };
    }
    if (compareKey(root) !== compareKey(path)) {
      const atRoot = this.catalog.byKey(machineId, root);
      if (atRoot !== undefined) {
        return { directory: atRoot, existed: true };
      }
    }
    const real = await realKey(root);
    if (real !== null) {
      for (const row of this.store.all(
        `SELECT ${DIRECTORY_COLUMNS} FROM directory WHERE machine_id = ?`,
        machineId,
      )) {
        const one = directoryOf(row);
        if ((await realKey(one.path)) === real) {
          return { directory: one, existed: true };
        }
      }
    }
    if (found.mainCheckout !== null) {
      const checkout = await this.#checkoutOf(machineId, found.mainCheckout);
      if (checkout !== undefined) {
        return { directory: checkout, existed: true };
      }
    }
    // Another add may have finished while the links above were followed.
    const raced = this.catalog.byKey(machineId, root);
    if (raced !== undefined) {
      return { directory: raced, existed: true };
    }
    const directory: DirectoryRecord = {
      id: newId(),
      machineId,
      path: root,
      git: keptOf(found),
      position: 0,
      createdAt: this.now(),
      updatedAt: this.now(),
    };
    this.insertDirectory(directory);
    return { directory, existed: false };
  }

  /**
   * The directory at a path on an SSH host, found by that host's own rules or made: the answer
   * the host gave of it (`repository`) is kept as what git says of it.
   */
  remoteDirectoryAt(input: {
    machineId: string;
    path: string;
    repository: boolean;
  }): DirectoryRecord {
    const existing = this.catalog.findRemoteDirectory(
      input.machineId,
      input.path,
    );
    if (existing !== undefined) {
      return existing;
    }
    const directory: DirectoryRecord = {
      id: newId(),
      machineId: input.machineId,
      path: input.path,
      git: input.repository,
      position: 0,
      createdAt: this.now(),
      updatedAt: this.now(),
    };
    this.insertDirectory(directory);
    return directory;
  }

  /**
   * The directory at a main checkout's root, when it is a git checkout: a linked worktree of it
   * is that directory. A directory there that was never asked whether it is one (`git` null: the
   * host's own asking has not reached it yet) is asked now, and keeps the answer.
   */
  async #checkoutOf(
    machineId: string,
    mainCheckout: string,
  ): Promise<DirectoryRecord | undefined> {
    const main = compareKey(mainCheckout);
    for (const row of this.store.all(
      `SELECT ${DIRECTORY_COLUMNS} FROM directory WHERE machine_id = ?`,
      machineId,
    )) {
      const one = directoryOf(row);
      if (compareKey(one.path) !== main) {
        continue;
      }
      if (one.git === null) {
        const found = await this.probeDirectory(one.path).catch(() => {});
        const kept = found === undefined ? null : keptOf(found);
        if (kept === null) {
          continue;
        }
        this.store.run(
          "UPDATE directory SET git = ? WHERE id = ? AND git IS NULL",
          kept ? 1 : 0,
          one.id,
        );
        if (!kept) {
          continue;
        }
      } else if (!one.git) {
        continue;
      }
      return this.catalog.directory(one.id) ?? one;
    }
    return undefined;
  }

  insertDirectory(record: DirectoryRecord): void {
    this.store.run(
      "INSERT INTO directory (id, machine_id, path, git, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      record.id,
      record.machineId,
      record.path,
      record.git === null ? null : Number(record.git),
      record.createdAt,
      record.updatedAt,
    );
  }

  /** Link a directory to a project, last. */
  link(projectId: string, directoryId: string): void {
    const position =
      this.store.readValue(
        sqlNumber,
        "SELECT COALESCE(MAX(position), -1) + 1 FROM project_directory WHERE project_id = ?",
        projectId,
      ) ?? 0;
    this.store.run(
      "INSERT OR IGNORE INTO project_directory (project_id, directory_id, position) VALUES (?, ?, ?)",
      projectId,
      directoryId,
      position,
    );
  }

  #linked(projectId: string, directoryId: string): boolean {
    return (
      this.store.get(
        "SELECT 1 FROM project_directory WHERE project_id = ? AND directory_id = ?",
        projectId,
        directoryId,
      ) !== undefined
    );
  }

  /** The project's order, 0 first, with no ties. */
  #renumber(projectId: string): void {
    const ids = this.catalog.directoriesOf(projectId).map((one) => one.id);
    ids.forEach((id, position) => {
      this.store.run(
        "UPDATE project_directory SET position = ? WHERE project_id = ? AND directory_id = ?",
        position,
        projectId,
        id,
      );
    });
  }
}
