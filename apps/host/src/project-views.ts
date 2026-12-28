import { homedir } from "node:os";
import {
  type Row,
  type Store,
  readColumn,
  sqlNullableText,
  sqlText,
} from "@yuki/host-core/store";
import type { ProjectCatalog } from "./project-catalog";
import type { ProjectRecord, DirectoryRecord } from "./project-records";
import type {
  ProjectView,
  ProjectRepoView,
  ProjectCheckoutView,
  ProjectMachineConfigView,
  ProjectDirectoryView,
} from "@yuki/client-contracts";
import { basename } from "node:path";
import { PathRules } from "@yuki/places";

/** What a project's tasks say of it: how many are on the board, how many of those are done, and when one last moved. */
interface TaskFacts {
  total: number;
  done: number;
  /** When a task of the project last changed; null when it has none. */
  last: number | null;
}

const NO_TASKS: TaskFacts = { total: 0, done: 0, last: null };

/** One read of every project's tasks: those on the board (not archived, not cancelled) counted, the rest only dated. */
const FACTS = `
  SELECT project_id AS id,
         COUNT(*) FILTER (WHERE archived_at IS NULL AND status <> 'cancelled') AS total,
         COUNT(*) FILTER (
           WHERE archived_at IS NULL AND status = 'done'
         ) AS done,
         MAX(updated_at) AS last
  FROM task`;
// Historical tasks can have no project. Only actual project IDs belong in the list.
const FACTS_ALL = `${FACTS} WHERE project_id IS NOT NULL GROUP BY project_id`;
const FACTS_ONE = `${FACTS} WHERE project_id = ? GROUP BY project_id`;

const factsOf = (row: Row | undefined): TaskFacts =>
  row === undefined
    ? NO_TASKS
    : {
        total: Number(row.total),
        done: Number(row.done),
        last:
          row.last === null || row.last === undefined ? null : Number(row.last),
      };
export class ProjectViews {
  constructor(
    private readonly store: Store,
    private readonly catalog: ProjectCatalog,
    private readonly home: string = homedir(),
  ) {}

  /** The home a path is shown by: the machine's, which an SSH host says of itself when it is reached. */
  #homeOf(machineId: string): string | null {
    if (!this.catalog.remote(machineId)) {
      return this.home;
    }
    const machine = this.store.get(
      "SELECT home FROM machine WHERE id = ?",
      machineId,
    );
    return readColumn(machine?.home ?? null, sqlNullableText);
  }

  #viewOf(record: ProjectRecord, facts: TaskFacts): ProjectView {
    const primary = record.primary;
    const isGit = record.mode === "git";
    const primaryRepo = record.repos[0];
    const display = primary === null ? "" : this.#displayOf(primary);
    return {
      mode: record.mode,
      id: record.id,
      machineId: record.machineId,
      path: primary?.path ?? "",
      display: isGit ? (primaryRepo?.canonicalKey ?? "") : display,
      name: record.name,
      kind: record.kind,
      ownerAgentId: record.ownerAgentId,
      shareReports: record.shareReports,
      rustAcceleration: record.rustAcceleration,
      archived: record.archived,
      // Not yet asked reads as no: the answer comes with the next list.
      git: isGit ? true : primary?.git === true,
      description: record.description,
      tasks: { total: facts.total, done: facts.done },
      lastActivityAt: Math.max(record.updatedAt, facts.last ?? 0),
      directories: record.directories.map((one) => this.directoryView(one)),
      primaryDirectoryId: primary?.id ?? null,
      ...(isGit
        ? {
            repos: record.repos.map(
              (one): ProjectRepoView => ({
                id: one.id,
                position: one.position,
                name: one.name,
                remoteUrl: one.remoteUrl,
                canonicalKey: one.canonicalKey,
                defaultBranch: one.defaultBranch,
                createdAt: one.createdAt,
                updatedAt: one.updatedAt,
              }),
            ),
            checkouts: record.checkouts.map(
              (one): ProjectCheckoutView => ({
                repoId: one.repoId,
                machineId: one.machineId,
                directory: this.directoryView(one.directory),
                remoteName: one.remoteName,
                preferredRemoteUrl: one.preferredRemoteUrl,
                createdAt: one.createdAt,
                updatedAt: one.updatedAt,
              }),
            ),
            machineConfigs: record.machineConfigs.map(
              (one): ProjectMachineConfigView => ({
                machineId: one.machineId,
                defaultAgentId: one.defaultAgentId,
                rustAcceleration: one.rustAcceleration,
                lastUsedAt: one.lastUsedAt,
                updatedAt: one.updatedAt,
              }),
            ),
          }
        : {}),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  /** A directory as a client reads it. */
  directoryView(record: DirectoryRecord): ProjectDirectoryView {
    return {
      id: record.id,
      machineId: record.machineId,
      path: record.path,
      display: this.#displayOf(record),
      name: basename(record.path),
      git: record.git,
      ...(record.defaultBranch !== undefined &&
      record.defaultBranch !== null &&
      record.defaultBranch !== ""
        ? { defaultBranch: record.defaultBranch }
        : {}),
      position: record.position,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  /** The path as a person reads it: short under the home, itself elsewhere. A host that has not said where its home is shows the path itself. */
  #displayOf(record: DirectoryRecord): string {
    const home = this.#homeOf(record.machineId);
    if (home === null || home === "") {
      return record.path;
    }
    const os = this.catalog.remote(record.machineId)
      ? (this.catalog.systemOf(record.machineId) ?? "linux")
      : process.platform;
    return new PathRules(os === "win32" ? "win32" : "posix", home).display(
      record.path,
    );
  }

  /** A project as a client reads it, with what its tasks say of it. */
  view(record: ProjectRecord): ProjectView {
    return this.#viewOf(record, this.#factsOf(record.id));
  }

  /** Every project as a client reads it: its tasks read once for all of them. */
  views(): ProjectView[] {
    const facts = new Map<string, TaskFacts>();
    for (const row of this.store.all(FACTS_ALL)) {
      facts.set(readColumn(row.id, sqlText), factsOf(row));
    }
    return this.catalog
      .list()
      .map((one) => this.#viewOf(one, facts.get(one.id) ?? NO_TASKS));
  }

  #factsOf(id: string): TaskFacts {
    return factsOf(this.store.get(FACTS_ONE, id));
  }
}
