/*
 * Projects: a piece of work, known by name, that works in one or more directories on one machine.
 * A direct chat uses the project workspace when there are multiple directories. A task belongs to
 * one project and works in some of its directories. What the user wrote about a project
 * (`description`) is told to the agents that work there.
 *
 * A directory is a place of its own (`directory`): a machine and a path, and whether git knows
 * it. One directory may be worked in by several projects (`project_directory`), each listing it
 * at a position of its own; position 0 is the project's primary directory, where a task
 * made from the project's own page works by default. A project may
 * list no directory for a while: its conversations and tasks then say what they need
 * (`project_has_no_directory`) instead of running somewhere arbitrary.
 *
 * Every agent also gets a directory of its own, which is a project too (`agent_home`): a chat with
 * it alone lives there.
 *
 * `addLocalRepoFromPath`: the directory is asked of git, a work tree's root stands in for a
 * directory inside it, and four passes find the directory that is there already (`add`).
 *
 * A directory is on a machine, and a machine may be an SSH host (`ssh/hosts.ts`): such a
 * directory is asked of the host itself, by the caller (`addRemote`), and its path is shown by
 * that host's home. A host that was forgotten leaves its projects recorded and out of the lists
 * (`list`), so they come back when the host is added again.
 */
import {
  MAX_PROJECT_DESCRIPTION,
  RUST_ACCELERATION_MODES,
  sanitizeGitRemote,
  type DeletedProjectView,
  type ProjectCheckoutView,
  type ProjectDirectoryView,
  type ProjectMachineConfigView,
  type ProjectMode,
  type ProjectRepoView,
  type ProjectView,
  type RustAccelerationMode,
} from "@yuki/client-contracts";
import { isValidBranchRef, taskNumberFromBranch } from "@yuki/reposcan";
import { PathRules } from "@yuki/places";
import { homedir } from "node:os";
import { basename } from "node:path";
import {
  compareKey,
  inspect,
  pathKeys,
  type Probe,
  realKey,
  type Repository,
} from "./git";
import type { Row, Store } from "./store";
import { newId } from "./store";
import { Refusal } from "./wire";

/** A directory on a machine: a place, with an identity that outlives the projects using it. */
export interface DirectoryRecord {
  id: string;
  machineId: string;
  path: string;
  /** In a git work tree; null until git has been asked (a machine with no git never hears). */
  git: boolean | null;
  gitRemoteUrl?: string | null;
  gitCanonicalKey?: string | null;
  gitDefaultBranch?: string | null;
  /** Local project override on project_directory. Never written to the shared directory. */
  defaultBranch?: string | null;
  /**
   * Its place in the order of the project it was read for (0 is the primary one). A directory two
   * projects share has one per project, so this is the project's, not the directory's; reading one
   * by its own id says 0.
   */
  position: number;
  createdAt: number;
  updatedAt: number;
}

export interface ProjectRepoRecord {
  id: string;
  projectId: string;
  position: number;
  name: string;
  remoteUrl: string;
  canonicalKey: string;
  defaultBranch: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ProjectCheckoutRecord {
  projectId: string;
  repoId: string;
  machineId: string;
  directoryId: string;
  directory: DirectoryRecord;
  remoteName: string;
  preferredRemoteUrl: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ProjectMachineConfigRecord {
  projectId: string;
  machineId: string;
  defaultAgentId: string | null;
  rustAcceleration: RustAccelerationMode;
  lastUsedAt: number | null;
  updatedAt: number;
}

export interface ProjectRecord {
  id: string;
  /** `local` (bound to one machine) or `git` (cross-machine Git project). */
  mode: ProjectMode;
  /** The machine a local project works on; null for a cross-machine Git project. */
  machineId: string | null;
  name: string;
  kind: "project" | "agent_home";
  ownerAgentId: string | null;
  /** Whether the agents of the project are told, at the start of a turn of their own, of the task reports they have not seen. */
  shareReports: boolean;
  adhdMode: boolean;
  /** Project-level Rust build acceleration override: inherit host setting, enable, or disable. */
  rustAcceleration: RustAccelerationMode;
  archived: boolean;
  /** What the user wrote about the project, for the agents that work in it; "" is nothing. */
  description: string;
  /** The directories it works in, in its order; the first is the primary one. May be empty. */
  directories: DirectoryRecord[];
  /** The first of `directories`, or null when the project has none. */
  primary: DirectoryRecord | null;
  /** Git repositories of a Git project, in order. Empty for local projects. */
  repos: ProjectRepoRecord[];
  /** Per-machine checkouts bound to this Git project (excluding forgotten SSH hosts). */
  checkouts: ProjectCheckoutRecord[];
  /** Per-machine preferences for this Git project. */
  machineConfigs: ProjectMachineConfigRecord[];
  createdAt: number;
  updatedAt: number;
}

const COLUMNS =
  "id, project_mode, machine_id, name, kind, owner_agent_id, archived, description, created_at, updated_at, share_reports, adhd_mode, rust_acceleration";

const DIRECTORY_COLUMNS =
  "id, machine_id, path, git, git_remote_url, git_canonical_key, git_default_branch, created_at, updated_at";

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

/** The most a description may hold: it is told to an agent with every task of the project. */
const MAX_DESCRIPTION = MAX_PROJECT_DESCRIPTION;

function directoryOf(row: Row): DirectoryRecord {
  return {
    id: row.id as string,
    machineId: row.machine_id as string,
    path: row.path as string,
    git:
      row.git === null || row.git === undefined ? null : Number(row.git) === 1,
    gitRemoteUrl: (row.git_remote_url as string | null | undefined) ?? null,
    gitCanonicalKey:
      (row.git_canonical_key as string | null | undefined) ?? null,
    ...(row.project_default_branch !== undefined
      ? { defaultBranch: row.project_default_branch as string | null }
      : {}),
    gitDefaultBranch:
      (row.git_default_branch as string | null | undefined) ?? null,
    position: row.position === undefined ? 0 : Number(row.position),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function repoOf(row: Row): ProjectRepoRecord {
  return {
    id: row.id as string,
    projectId: row.project_id as string,
    position: Number(row.position),
    name: row.name as string,
    remoteUrl: row.remote_url as string,
    canonicalKey: row.canonical_key as string,
    defaultBranch: (row.default_branch as string | null | undefined) ?? null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function machineConfigOf(row: Row): ProjectMachineConfigRecord {
  return {
    projectId: row.project_id as string,
    machineId: row.machine_id as string,
    defaultAgentId: (row.default_agent_id as string | null | undefined) ?? null,
    rustAcceleration:
      row.rust_acceleration === "enabled" ||
      row.rust_acceleration === "disabled"
        ? row.rust_acceleration
        : "inherit",
    lastUsedAt:
      row.last_used_at === null || row.last_used_at === undefined
        ? null
        : Number(row.last_used_at),
    updatedAt: Number(row.updated_at),
  };
}

function recordOf(
  row: Row,
  directories: DirectoryRecord[],
  repos: ProjectRepoRecord[] = [],
  checkouts: ProjectCheckoutRecord[] = [],
  machineConfigs: ProjectMachineConfigRecord[] = [],
): ProjectRecord {
  const mode: ProjectMode = row.project_mode === "git" ? "git" : "local";
  return {
    id: row.id as string,
    mode,
    machineId: (row.machine_id as string | null | undefined) ?? null,
    name: row.name as string,
    kind: row.kind as ProjectRecord["kind"],
    ownerAgentId: (row.owner_agent_id as string | null) ?? null,
    shareReports: Number(row.share_reports) === 1,
    adhdMode: Number(row.adhd_mode) === 1,
    rustAcceleration:
      row.rust_acceleration === "enabled" ||
      row.rust_acceleration === "disabled"
        ? row.rust_acceleration
        : "inherit",
    archived: Number(row.archived) === 1,
    description: (row.description as string | null) ?? "",
    directories,
    primary: directories[0] ?? null,
    repos,
    checkouts,
    machineConfigs,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

/**
 * A key to compare a path on an SSH host by, by the host's own rules and not this machine's
 * (`compareKey`, orca's for this machine, goes by the shape of a path and knows nothing of the
 * host it is on): a POSIX path, without a trailing slash but a root's, its case folded only
 * when the host's system is macOS's, where a file system usually folds it. A host that has not
 * said what it is, or said something else, is read as case-sensitive.
 */
export function remoteKey(raw: string, os: string | null | undefined): string {
  const value = raw.normalize("NFC");
  const path = value === "/" ? value : value.replace(/\/+$/, "");
  return os === "darwin" ? path.toLowerCase() : path;
}

/**
 * Unified active working directories of a project across `local` (`project_directory`) and
 * `git` (`project_repo_checkout`) modes, optionally filtered to a single execution machine.
 */
export function effectiveDirectoriesOf(
  project:
    | Pick<ProjectRecord, "mode" | "directories" | "checkouts">
    | undefined,
  machineId?: string | null,
): DirectoryRecord[] {
  if (project === undefined) return [];
  if (project.mode !== "git") {
    const dirs = project.directories ?? [];
    if (machineId === undefined || machineId === null) return [...dirs];
    return dirs.filter((one) => one.machineId === machineId);
  }
  const seen = new Set<string>();
  const out: DirectoryRecord[] = [];
  for (const checkout of project.checkouts ?? []) {
    if (
      machineId !== undefined &&
      machineId !== null &&
      checkout.machineId !== machineId
    )
      continue;
    if (seen.has(checkout.directory.id)) continue;
    seen.add(checkout.directory.id);
    out.push(checkout.directory);
  }
  return out;
}

/** Unified primary working directory of a project across `local` and `git` modes. */
export function effectivePrimaryOf(
  project:
    | Pick<ProjectRecord, "mode" | "directories" | "primary" | "checkouts">
    | undefined,
  machineId?: string | null,
): DirectoryRecord | undefined {
  if (project === undefined) return undefined;
  if (project.mode !== "git") {
    const dirs = project.directories ?? [];
    if (machineId === undefined || machineId === null)
      return project.primary ?? dirs[0];
    return dirs.find((one) => one.machineId === machineId);
  }
  const checkouts = project.checkouts ?? [];
  if (machineId !== undefined && machineId !== null) {
    return checkouts.find((one) => one.machineId === machineId)?.directory;
  }
  return checkouts[0]?.directory;
}

/** What a project's tasks say of it: how many are on the board, how many of those are done, and when one last moved. */
interface TaskFacts {
  total: number;
  done: number;
  /** When a task of the project last changed; null when it has none. */
  last: number | null;
}

const NO_TASKS: TaskFacts = { total: 0, done: 0, last: null };

/**
 * An agent that runs on another machine than the project does: refused, in a sentence a page
 * shows (`agent_other_machine`, the third phase). Whoever is to work in a project is to run on
 * the machine it is on, as the worktree of its tasks and the sessions of its conversations are there.
 */
export const agentOtherMachine = (
  agent: { id: string; name: string },
  machineId: string | null,
): Refusal =>
  new Refusal(
    "agent_other_machine",
    `${agent.name} runs on another machine than this project does: whoever is to work in a project is to run on the machine it is on.`,
    { agentId: agent.id, ...(machineId ? { machineId } : {}) },
  );

/**
 * A directory of another machine than the project's: refused, in a sentence a page shows
 * (`directory_other_machine`). A project's directories are all on its own machine, since one
 * member's session has one directory to start in and a task of the project makes its worktrees
 * there.
 */
export const directoryOtherMachine = (
  directory: { id: string; path: string },
  machineId: string | null,
): Refusal =>
  new Refusal(
    "directory_other_machine",
    `${directory.path} is on another machine than this project: a project's directories are all to be on one machine.`,
    { directoryId: directory.id, ...(machineId ? { machineId } : {}) },
  );

export const machineCheckoutMissing = (
  project: { id: string; name: string },
  machineId: string,
  missingRepoIds: readonly string[],
): Refusal =>
  new Refusal(
    "machine_checkout_missing",
    `${project.name} does not have a bound checkout on that machine yet. Bind an existing directory or clone the repository there first.`,
    {
      projectId: project.id,
      machineId,
      missingRepoIds: missingRepoIds.join(","),
    },
  );

/**
 * What is kept of what git said. Asked, its word is kept. Not asked (there is no git to run),
 * a repository its markers vouch for is kept as one; nothing is kept of the rest, and it is
 * asked again when the host starts.
 */
export const keptOf = (found: Repository): boolean | null =>
  found.asked || found.repository ? found.repository : null;

/** One read of every project's tasks: those on the board (not archived, not cancelled) counted, the rest only dated. */
const FACTS = `
  SELECT project_id AS id,
         COUNT(*) FILTER (WHERE archived_at IS NULL AND status <> 'cancelled') AS total,
         COUNT(*) FILTER (
           WHERE archived_at IS NULL AND status = 'done'
         ) AS done,
         MAX(updated_at) AS last
  FROM task`;
const FACTS_ALL = `${FACTS} GROUP BY project_id`;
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

interface ProjectsOptions {
  home?: string;
  now?: () => number;
  /** The git program directories are asked of; a test hands in a scripted one. */
  git?: string;
  /** What a directory is to git; the machine's git is asked unless a test answers. */
  probe?: Probe;
}

function isRustAccelerationMode(value: string): value is RustAccelerationMode {
  return RUST_ACCELERATION_MODES.some((mode) => mode === value);
}

export class Projects {
  readonly #store: Store;
  readonly #home: string;
  readonly #now: () => number;
  readonly #probe: Probe;

  constructor(store: Store, options: ProjectsOptions = {}) {
    this.#store = store;
    this.#home = options.home ?? homedir();
    this.#now = options.now ?? Date.now;
    const git = options.git ?? "git";
    this.#probe = options.probe ?? ((path) => inspect(path, git));
  }

  /* ---------------------------------------------------------------- projects */

  get(id: string): ProjectRecord | undefined {
    const row = this.#store.get<Row>(
      `SELECT ${COLUMNS} FROM project WHERE id = ? AND deleted_at IS NULL`,
      id,
    );
    if (row === undefined) return undefined;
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
    return this.#store.value<string>(
      "SELECT name FROM project WHERE id = ?",
      id,
    );
  }

  /** Whether a project id exists in SQLite with `deleted_at IS NOT NULL`. */
  isDeleted(id: string): boolean {
    return (
      this.#store.value<number>(
        "SELECT 1 FROM project WHERE id = ? AND deleted_at IS NOT NULL",
        id,
      ) === 1
    );
  }

  /** Clear dangling per-machine default agent pointers when an agent is soft-deleted. */
  clearDeletedAgent(agentId: string): void {
    this.#store.run(
      "UPDATE project_machine_config SET default_agent_id = NULL, updated_at = ? WHERE default_agent_id = ?",
      this.#now(),
      agentId,
    );
  }

  /** Soft-deleted projects' display metadata, for historical tasks, chats, and messages. */
  deleted(): DeletedProjectView[] {
    return this.#store
      .all<Row>(
        `SELECT id, name, project_mode, deleted_at
           FROM project
          WHERE deleted_at IS NOT NULL
          ORDER BY deleted_at`,
      )
      .map((row) => ({
        id: row.id as string,
        name: row.name as string,
        mode: row.project_mode === "git" ? "git" : "local",
        deletedAt: Number(row.deleted_at),
      }));
  }

  /** A project's directory: a refusal names what was asked for. */
  require(id: string): ProjectRecord {
    const record = this.get(id);
    if (record === undefined)
      throw new Refusal("unknown_project", `no project is ${id}`, { id });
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
    return this.#store
      .all<Row>(
        `SELECT ${COLUMNS} FROM project WHERE ${LISTED} ORDER BY created_at`,
      )
      .map((row) => {
        const id = row.id as string;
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
    return this.#store
      .all<Row>(
        `SELECT ${REPO_COLUMNS} FROM project_repo WHERE project_id = ? ORDER BY position`,
        projectId,
      )
      .map(repoOf);
  }

  checkoutsOf(projectId: string): ProjectCheckoutRecord[] {
    return this.#store
      .all<Row>(
        `SELECT c.project_id AS checkout_project_id, c.repo_id AS checkout_repo_id,
                c.machine_id AS checkout_machine_id, c.directory_id AS checkout_directory_id,
                c.remote_name AS checkout_remote_name, c.preferred_remote_url AS checkout_preferred_remote_url,
                c.created_at AS checkout_created_at, c.updated_at AS checkout_updated_at,
                r.position AS position,
                ${DIRECTORY_COLUMNS.split(", ")
                  .map((one) => `d.${one}`)
                  .join(", ")}
           FROM project_repo_checkout c
           JOIN project_repo r ON r.id = c.repo_id
           JOIN directory d ON d.id = c.directory_id
          WHERE c.project_id = ? AND ${CHECKOUT_MACHINE_LISTED}
          ORDER BY r.position, c.created_at`,
        projectId,
      )
      .map((row) => ({
        projectId: row.checkout_project_id as string,
        repoId: row.checkout_repo_id as string,
        machineId: row.checkout_machine_id as string,
        directoryId: row.checkout_directory_id as string,
        directory: directoryOf(row),
        remoteName: row.checkout_remote_name as string,
        preferredRemoteUrl:
          (row.checkout_preferred_remote_url as string | null | undefined) ??
          null,
        createdAt: Number(row.checkout_created_at),
        updatedAt: Number(row.checkout_updated_at),
      }));
  }

  machineConfigsOf(projectId: string): ProjectMachineConfigRecord[] {
    return this.#store
      .all<Row>(
        `SELECT project_id, machine_id, default_agent_id, rust_acceleration, last_used_at, updated_at
           FROM project_machine_config
          WHERE project_id = ?
          ORDER BY COALESCE(last_used_at, 0) DESC, updated_at DESC`,
        projectId,
      )
      .map(machineConfigOf);
  }

  #reposByProject(): Map<string, ProjectRepoRecord[]> {
    const out = new Map<string, ProjectRepoRecord[]>();
    for (const row of this.#store.all<Row>(
      `SELECT ${REPO_COLUMNS} FROM project_repo ORDER BY project_id, position`,
    )) {
      const one = repoOf(row);
      const list = out.get(one.projectId);
      if (list === undefined) out.set(one.projectId, [one]);
      else list.push(one);
    }
    return out;
  }

  #checkoutsByProject(): Map<string, ProjectCheckoutRecord[]> {
    const out = new Map<string, ProjectCheckoutRecord[]>();
    for (const row of this.#store.all<Row>(
      `SELECT c.project_id AS checkout_project_id, c.repo_id AS checkout_repo_id,
              c.machine_id AS checkout_machine_id, c.directory_id AS checkout_directory_id,
              c.remote_name AS checkout_remote_name, c.preferred_remote_url AS checkout_preferred_remote_url,
              c.created_at AS checkout_created_at, c.updated_at AS checkout_updated_at,
              r.position AS position,
              ${DIRECTORY_COLUMNS.split(", ")
                .map((one) => `d.${one}`)
                .join(", ")}
         FROM project_repo_checkout c
         JOIN project_repo r ON r.id = c.repo_id
         JOIN directory d ON d.id = c.directory_id
        WHERE ${CHECKOUT_MACHINE_LISTED}
        ORDER BY c.project_id, r.position, c.created_at`,
    )) {
      const one: ProjectCheckoutRecord = {
        projectId: row.checkout_project_id as string,
        repoId: row.checkout_repo_id as string,
        machineId: row.checkout_machine_id as string,
        directoryId: row.checkout_directory_id as string,
        directory: directoryOf(row),
        remoteName: row.checkout_remote_name as string,
        preferredRemoteUrl:
          (row.checkout_preferred_remote_url as string | null | undefined) ??
          null,
        createdAt: Number(row.checkout_created_at),
        updatedAt: Number(row.checkout_updated_at),
      };
      const list = out.get(one.projectId);
      if (list === undefined) out.set(one.projectId, [one]);
      else list.push(one);
    }
    return out;
  }

  #machineConfigsByProject(): Map<string, ProjectMachineConfigRecord[]> {
    const out = new Map<string, ProjectMachineConfigRecord[]>();
    for (const row of this.#store.all<Row>(
      `SELECT project_id, machine_id, default_agent_id, rust_acceleration, last_used_at, updated_at
         FROM project_machine_config
        ORDER BY project_id, COALESCE(last_used_at, 0) DESC, updated_at DESC`,
    )) {
      const one = machineConfigOf(row);
      const list = out.get(one.projectId);
      if (list === undefined) out.set(one.projectId, [one]);
      else list.push(one);
    }
    return out;
  }

  /** Directories a project works in on `machineId`, in repo/project order. */
  directoriesOnMachine(
    projectId: string,
    machineId: string,
  ): DirectoryRecord[] {
    const project = this.get(projectId);
    if (project === undefined) return [];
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
    if (project === undefined || project.mode !== "git") return [];
    return project.checkouts.filter((one) => one.machineId === machineId);
  }

  /** Find the repo & checkout metadata for a directory bound to a Git project. */
  checkoutForDirectory(
    projectId: string,
    directoryId: string,
  ): { repo: ProjectRepoRecord; checkout: ProjectCheckoutRecord } | undefined {
    const project = this.get(projectId);
    if (project === undefined || project.mode !== "git") return undefined;
    const checkout = project.checkouts.find(
      (one) => one.directoryId === directoryId,
    );
    if (checkout === undefined) return undefined;
    const repo = project.repos.find((one) => one.id === checkout.repoId);
    if (repo === undefined) return undefined;
    return { repo, checkout };
  }

  /** Resolve a Git project's repositories on `machineId` to bound directories. */
  resolveGitWorkspaces(
    project: ProjectRecord,
    machineId: string,
    repoIds?: readonly string[],
  ): DirectoryRecord[] {
    if (project.mode !== "git") return this.selection(project.id);
    if (project.repos.length === 0) {
      throw new Refusal(
        "project_has_no_directory",
        `${project.name} has no Git repository configured.`,
        { projectId: project.id },
      );
    }
    const wantedIds =
      repoIds !== undefined && repoIds.length > 0
        ? [...new Set(repoIds.filter((one) => one !== ""))]
        : [project.repos[0]!.id];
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
    const missing = wantedIds.filter((id) => !byRepo.has(id));
    if (missing.length > 0) {
      throw machineCheckoutMissing(project, machineId, missing);
    }
    return wantedIds.map((id) => byRepo.get(id)!.directory);
  }

  /** Known directories on `machineId` matching `canonicalKey`. */
  knownDirectoriesByCanonical(
    machineId: string,
    canonicalKey: string,
  ): DirectoryRecord[] {
    return this.#store
      .all<Row>(
        `SELECT ${DIRECTORY_COLUMNS} FROM directory
          WHERE machine_id = ? AND git_canonical_key = ?
          ORDER BY updated_at DESC`,
        machineId,
        canonicalKey,
      )
      .map(directoryOf);
  }

  /** Update cached sanitized remote metadata on a directory row. */
  updateDirectoryRemote(
    directoryId: string,
    info: {
      remoteUrl: string | null;
      canonicalKey: string | null;
      defaultBranch: string | null;
    },
  ): void {
    this.#store.run(
      `UPDATE directory
          SET git = 1, git_remote_url = ?, git_canonical_key = ?, git_default_branch = ?, updated_at = ?
        WHERE id = ?`,
      info.remoteUrl,
      info.canonicalKey,
      info.defaultBranch,
      this.#now(),
      directoryId,
    );
  }

  /** Every project's directories, in their order, from one read. */
  #directoriesByProject(): Map<string, DirectoryRecord[]> {
    const out = new Map<string, DirectoryRecord[]>();
    for (const row of this.#store.all<Row>(
      `SELECT link.project_id AS project_id, link.position AS position, link.default_branch AS project_default_branch,
              ${DIRECTORY_COLUMNS.split(", ")
                .map((one) => `d.${one}`)
                .join(", ")}
         FROM project_directory link JOIN directory d ON d.id = link.directory_id
         ORDER BY link.project_id, link.position`,
    )) {
      const projectId = row.project_id as string;
      const one = directoryOf(row);
      const known = out.get(projectId);
      if (known === undefined) out.set(projectId, [one]);
      else known.push(one);
    }
    return out;
  }

  /** Whether the machine a project is on is an SSH host's (`ssh/hosts.ts`), not this one. */
  #remote(machineId: string): boolean {
    return (
      this.#store.get<Row>(
        "SELECT 1 FROM machine WHERE id = ? AND kind = 'ssh'",
        machineId,
      ) !== undefined
    );
  }

  /** The home a path is shown by: the machine's, which an SSH host says of itself when it is reached. */
  #homeOf(machineId: string): string | null {
    if (!this.#remote(machineId)) return this.#home;
    const machine = this.#store.get<Row>(
      "SELECT home FROM machine WHERE id = ?",
      machineId,
    );
    return (machine?.home as string | null | undefined) ?? null;
  }

  /** The system an SSH host said it has (`uname -s`, lower-cased); null until it is reached, and for this machine. */
  #systemOf(machineId: string): string | null {
    if (!this.#remote(machineId)) return null;
    const machine = this.#store.get<Row>(
      "SELECT os FROM machine WHERE id = ?",
      machineId,
    );
    return (machine?.os as string | null | undefined) ?? null;
  }

  /* ---------------------------------------------------------------- directories */

  /** A directory by its id: its own, not the project's. */
  directory(id: string): DirectoryRecord | undefined {
    const row = this.#store.get<Row>(
      `SELECT ${DIRECTORY_COLUMNS} FROM directory WHERE id = ?`,
      id,
    );
    return row === undefined ? undefined : directoryOf(row);
  }

  /** A directory, or a refusal that names it (`unknown_directory`). */
  requireDirectory(id: string): DirectoryRecord {
    const record = this.directory(id);
    if (record === undefined)
      throw new Refusal("unknown_directory", `no directory is ${id}`, { id });
    return record;
  }

  /** The directories a project works in, in its order; empty for a project that lists none. */
  directoriesOf(projectId: string): DirectoryRecord[] {
    return this.#store
      .all<Row>(
        `SELECT link.position AS position, link.default_branch AS project_default_branch,
                ${DIRECTORY_COLUMNS.split(", ")
                  .map((one) => `d.${one}`)
                  .join(", ")}
           FROM project_directory link JOIN directory d ON d.id = link.directory_id
           WHERE link.project_id = ? ORDER BY link.position`,
        projectId,
      )
      .map(directoryOf);
  }

  /** A project's primary directory. Undefined while it lists none. */
  primaryOf(projectId: string): DirectoryRecord | undefined {
    return this.#store
      .all<Row>(
        `SELECT link.position AS position, link.default_branch AS project_default_branch,
                ${DIRECTORY_COLUMNS.split(", ")
                  .map((one) => `d.${one}`)
                  .join(", ")}
           FROM project_directory link JOIN directory d ON d.id = link.directory_id
           WHERE link.project_id = ? ORDER BY link.position LIMIT 1`,
        projectId,
      )
      .map(directoryOf)[0];
  }

  /**
   * The primary directory of a project that is to work somewhere, or a refusal a page can act
   * on: a project with no directory says so (`project_has_no_directory`) rather than running in
   * a directory nobody chose.
   */
  requirePrimary(project: { id: string; name: string }): DirectoryRecord {
    const directory = this.primaryOf(project.id);
    if (directory === undefined)
      throw new Refusal(
        "project_has_no_directory",
        `${project.name} works in no directory: add one to the project before working in it.`,
        { projectId: project.id },
      );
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
    if (directory === undefined)
      throw new Refusal(
        "project_has_no_directory",
        `${project.name} works in no directory: add one to the project before working in it.`,
        { projectId: project.id },
      );
    return directory;
  }

  /** The projects that work in a directory (across both `project_directory` and `project_repo_checkout`). */
  projectsOfDirectory(directoryId: string): ProjectRecord[] {
    return this.#store
      .all<Row>(
        `SELECT project_id FROM project_directory WHERE directory_id = ?
         UNION
         SELECT project_id FROM project_repo_checkout WHERE directory_id = ?`,
        directoryId,
        directoryId,
      )
      .map((row) => this.get(row.project_id as string))
      .filter((one): one is ProjectRecord => one !== undefined);
  }

  /**
   * The project a directory is best known as: the oldest one that works in it. A directory no
   * project lists any more has none, and what names it still says so itself.
   */
  projectOfDirectory(directoryId: string): ProjectRecord | undefined {
    return this.projectsOfDirectory(directoryId).sort(
      (left, right) => left.createdAt - right.createdAt,
    )[0];
  }

  /** The project at a path on a machine, when a directory there is that project's primary one. */
  at(machineId: string, path: string): DirectoryRecord | undefined {
    const row = this.#store.get<Row>(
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
    if (exact !== undefined) return exact;
    const key = compareKey(path);
    for (const row of this.#store.all<Row>(
      `SELECT ${DIRECTORY_COLUMNS} FROM directory WHERE machine_id = ?`,
      machineId,
    )) {
      const one = directoryOf(row);
      if (compareKey(one.path) === key) return one;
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
    if (typed !== undefined) return typed;
    const keys = new Set(await pathKeys(path));
    for (const row of this.#store.all<Row>(
      `SELECT ${DIRECTORY_COLUMNS} FROM directory WHERE machine_id = ?`,
      machineId,
    )) {
      const one = directoryOf(row);
      if (keys.has(compareKey(one.path))) return one;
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
    const directory = this.#findRemoteDirectory(machineId, path);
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
    const row = this.#store.get<Row>(
      `SELECT ${COLUMNS} FROM project WHERE owner_agent_id = ? AND kind = 'agent_home' AND deleted_at IS NULL`,
      agentId,
    );
    return row === undefined
      ? undefined
      : recordOf(row, this.directoriesOf(row.id as string));
  }

  /** What a directory is to git, as this host asks it. */
  probe(path: string): Promise<Repository> {
    return this.#probe(path);
  }

  /* ---------------------------------------------------------------- making projects */

  /**
   * The directory at a path on a machine, found as `add` finds one, or made there. The four
   * passes of `add` are here so that a directory added to a project and a project added from a
   * directory find the same directory.
   */
  async #directoryAt(input: {
    machineId: string;
    path: string;
    name?: string | undefined;
  }): Promise<{ directory: DirectoryRecord; existed: boolean }> {
    const { machineId, path } = input;
    const found = await this.#probe(path);
    const root = found.root ?? path;
    const typed = this.byKey(machineId, path);
    if (typed !== undefined) return { directory: typed, existed: true };
    if (compareKey(root) !== compareKey(path)) {
      const atRoot = this.byKey(machineId, root);
      if (atRoot !== undefined) return { directory: atRoot, existed: true };
    }
    const real = await realKey(root);
    if (real !== null) {
      for (const row of this.#store.all<Row>(
        `SELECT ${DIRECTORY_COLUMNS} FROM directory WHERE machine_id = ?`,
        machineId,
      )) {
        const one = directoryOf(row);
        if ((await realKey(one.path)) === real)
          return { directory: one, existed: true };
      }
    }
    if (found.mainCheckout !== null) {
      const checkout = await this.#checkoutOf(machineId, found.mainCheckout);
      if (checkout !== undefined) return { directory: checkout, existed: true };
    }
    // Another add may have finished while the links above were followed.
    const raced = this.byKey(machineId, root);
    if (raced !== undefined) return { directory: raced, existed: true };
    const directory: DirectoryRecord = {
      id: newId(),
      machineId,
      path: root,
      git: keptOf(found),
      position: 0,
      createdAt: this.#now(),
      updatedAt: this.#now(),
    };
    this.#insertDirectory(directory);
    return { directory, existed: false };
  }

  /**
   * A project at a directory, made if no project works there, as a new conversation needs one.
   * `existed` says which: a project that worked in the directory already is returned, with the
   * name it had. The path is kept as it was given: where a conversation runs is the directory it
   * was given, not the root of the work tree above it (`add` is what stands a root in for a
   * subdirectory). `git` is what the caller heard of the directory (`probe`, and `keptOf` for
   * what to keep); left out, nothing was heard, and it is asked of when the host starts next.
   */
  ensure(input: {
    machineId: string;
    path: string;
    name: string;
    git?: boolean | null;
  }): { record: ProjectRecord; existed: boolean } {
    const typed = this.at(input.machineId, input.path);
    if (typed !== undefined) {
      const known = this.projectOfDirectory(typed.id);
      if (known !== undefined) return { record: known, existed: true };
      const record = this.#insertProject({
        machineId: input.machineId,
        name: input.name,
        kind: "project",
        ownerAgentId: null,
        description: "",
      });
      this.#link(record.id, typed.id);
      return { record: this.require(record.id), existed: false };
    }
    const record = this.#insertProject({
      machineId: input.machineId,
      name: input.name,
      kind: "project",
      ownerAgentId: null,
      description: "",
    });
    this.#insertDirectory({
      id: newId(),
      machineId: input.machineId,
      path: input.path,
      git: input.git ?? null,
      position: 0,
      createdAt: this.#now(),
      updatedAt: this.#now(),
    });
    this.#link(record.id, this.at(input.machineId, input.path)!.id);
    return { record: this.require(record.id), existed: false };
  }

  /**
   * A directory as a project, as "Add project" gives one: orca's `addLocalRepoFromPath`. In a git
   * work tree the root stands in for the directory chosen, so a subdirectory and its root are one
   * directory; then the paths above (`#directoryAt`) find the directory that is there already.
   * When that directory is a project's, that project is what comes back (`existed`); when no
   * project works in it, a project is made around it. A directory in no work tree is a directory
   * too, in the directory itself.
   */
  async add(input: {
    machineId: string;
    path: string;
    name?: string | undefined;
  }): Promise<{ record: ProjectRecord; existed: boolean }> {
    const { directory } = await this.#directoryAt(input);
    const known = this.projectOfDirectory(directory.id);
    if (known !== undefined) return { record: known, existed: true };
    const record = this.#insertProject({
      machineId: directory.machineId,
      name: input.name?.trim() || basename(directory.path),
      kind: "project",
      ownerAgentId: null,
      description: "",
    });
    this.#link(record.id, directory.id);
    return { record: this.require(record.id), existed: false };
  }

  /**
   * A directory on an SSH host as a project, as "Add project" gives one there: the caller
   * asked the host whether the directory is in a work tree, and `path` is the root of it when
   * it is (`ssh/hosts.ts`, `probe`). The links of this machine are no help on another one, so
   * the directory is found again by its path as given, compared by the host's own rules
   * (`remoteKey`: its paths are POSIX, and their case matters only where the host's system
   * folds it), and a directory in no work tree is a directory too, as it is here.
   */
  addRemote(input: {
    machineId: string;
    path: string;
    repository: boolean;
    name?: string | undefined;
  }): { record: ProjectRecord; existed: boolean } {
    const directory = this.#remoteDirectoryAt({
      machineId: input.machineId,
      path: input.path,
      repository: input.repository,
    });
    const known = this.projectOfDirectory(directory.id);
    if (known !== undefined) return { record: known, existed: true };
    const record = this.#insertProject({
      machineId: input.machineId,
      name: input.name?.trim() || basename(directory.path),
      kind: "project",
      ownerAgentId: null,
      description: "",
    });
    this.#link(record.id, directory.id);
    return { record: this.require(record.id), existed: false };
  }

  #findRemoteDirectory(
    machineId: string,
    path: string,
  ): DirectoryRecord | undefined {
    const typed = this.at(machineId, path);
    if (typed !== undefined) return typed;
    const os = this.#systemOf(machineId);
    const key = remoteKey(path, os);
    for (const row of this.#store.all<Row>(
      `SELECT ${DIRECTORY_COLUMNS} FROM directory WHERE machine_id = ?`,
      machineId,
    )) {
      const one = directoryOf(row);
      if (remoteKey(one.path, os) === key) return one;
    }
    return undefined;
  }

  /**
   * The directory at a path on an SSH host, found by that host's own rules or made: the answer
   * the host gave of it (`repository`) is kept as what git says of it.
   */
  #remoteDirectoryAt(input: {
    machineId: string;
    path: string;
    repository: boolean;
  }): DirectoryRecord {
    const existing = this.#findRemoteDirectory(input.machineId, input.path);
    if (existing !== undefined) return existing;
    const directory: DirectoryRecord = {
      id: newId(),
      machineId: input.machineId,
      path: input.path,
      git: input.repository,
      position: 0,
      createdAt: this.#now(),
      updatedAt: this.#now(),
    };
    this.#insertDirectory(directory);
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
    for (const row of this.#store.all<Row>(
      `SELECT ${DIRECTORY_COLUMNS} FROM directory WHERE machine_id = ?`,
      machineId,
    )) {
      const one = directoryOf(row);
      if (compareKey(one.path) !== main) continue;
      if (one.git === null) {
        const found = await this.#probe(one.path).catch(() => undefined);
        const kept = found === undefined ? null : keptOf(found);
        if (kept === null) continue;
        this.#store.run(
          "UPDATE directory SET git = ? WHERE id = ? AND git IS NULL",
          kept ? 1 : 0,
          one.id,
        );
        if (!kept) continue;
      } else if (one.git !== true) continue;
      return this.directory(one.id) ?? one;
    }
    return undefined;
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
    const rows = this.#store
      .all<Row>(`SELECT ${DIRECTORY_COLUMNS} FROM directory WHERE git IS NULL`)
      .map(directoryOf)
      .filter((one) => !this.#remote(one.machineId));
    const answers = await Promise.all(
      rows.map(async (one) => ({
        id: one.id,
        found: await this.#probe(one.path).catch(() => undefined),
      })),
    );
    let written = 0;
    for (const { id, found } of answers) {
      const kept = found === undefined ? null : keptOf(found);
      if (kept === null) continue;
      written += this.#store.run(
        "UPDATE directory SET git = ? WHERE id = ? AND git IS NULL",
        kept ? 1 : 0,
        id,
      ).changes;
    }
    return written;
  }

  /** An agent's own directory as a project; the agent is its owner. */
  home(input: {
    agentId: string;
    path: string;
    name: string;
    machineId: string;
  }): ProjectRecord {
    const record = this.#insertProject({
      machineId: input.machineId,
      name: input.name,
      kind: "agent_home",
      ownerAgentId: input.agentId,
      description: "",
    });
    const directory: DirectoryRecord = {
      id: newId(),
      machineId: input.machineId,
      path: input.path,
      git: null,
      position: 0,
      createdAt: this.#now(),
      updatedAt: this.#now(),
    };
    this.#store.transaction(() => {
      this.#insertDirectory(directory);
      this.#link(record.id, directory.id);
    });
    return this.require(record.id);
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
      adhdMode?: boolean;
      rustAcceleration?: string;
    },
  ): ProjectRecord {
    const current = this.require(id);
    if (
      change.shareReports !== undefined ||
      change.adhdMode !== undefined ||
      change.rustAcceleration !== undefined
    )
      this.#checkEditable(current);
    const requested = change.rustAcceleration;
    if (requested !== undefined && !isRustAccelerationMode(requested)) {
      throw new Refusal(
        "invalid_rust_acceleration",
        `rustAcceleration must be one of ${RUST_ACCELERATION_MODES.join(", ")}`,
      );
    }
    const name = change.name?.trim();
    if (change.name !== undefined && name === "")
      throw new Refusal("name_required", "a project needs a name");
    if (
      change.description !== undefined &&
      change.description.length > MAX_DESCRIPTION
    )
      throw new Refusal(
        "description_too_long",
        `a project's description is at most ${MAX_DESCRIPTION} characters`,
        { max: MAX_DESCRIPTION },
      );
    const next = {
      name: name ?? current.name,
      description: change.description ?? current.description,
      archived: change.archived ?? current.archived,
      adhdMode: change.adhdMode ?? current.adhdMode,
    };
    const shareReports = change.shareReports ?? current.shareReports;
    const rustAcceleration = requested ?? current.rustAcceleration;
    if (
      next.name === current.name &&
      next.description === current.description &&
      next.archived === current.archived &&
      next.adhdMode === current.adhdMode &&
      shareReports === current.shareReports &&
      rustAcceleration === current.rustAcceleration
    )
      return current;
    this.#store.run(
      "UPDATE project SET name = ?, description = ?, archived = ?, adhd_mode = ?, share_reports = ?, rust_acceleration = ?, updated_at = ? WHERE id = ?",
      next.name,
      next.description,
      next.archived ? 1 : 0,
      next.adhdMode ? 1 : 0,
      shareReports ? 1 : 0,
      rustAcceleration,
      this.#now(),
      id,
    );
    return this.require(id);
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
    return this.#store.transaction(() => {
      const targets: ProjectRecord[] = [];
      for (const id of ids) {
        const project = this.require(id);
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
        if (this.#hasWorkInFlight(project.id)) {
          throw new Refusal(
            "project_in_use",
            `${project.name} still has active work in flight. Wait for it to finish or stop it before deleting.`,
            { projectId: project.id, name: project.name },
          );
        }
        targets.push(project);
      }
      const now = this.#now();
      for (const project of targets) {
        this.#store.run(
          "UPDATE project SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL",
          now,
          now,
          project.id,
        );
      }
      return targets.map((one) => one.id);
    });
  }

  #hasWorkInFlight(projectId: string): boolean {
    const busy = this.#store.value<number>(
      `SELECT 1 FROM (SELECT ? AS target_id) WHERE
        EXISTS (
          SELECT 1 FROM message m
            JOIN conversation c ON c.id = m.conversation_id
           WHERE c.project_id = target_id
             AND m.status IN ('queued', 'working', 'waiting_for_input', 'stopping')
        )
        OR EXISTS (
          SELECT 1 FROM task_run r
            JOIN task t ON t.id = r.task_id
           WHERE t.project_id = target_id
             AND r.status IN ('queued', 'starting', 'running')
        )
        OR EXISTS (
          SELECT 1 FROM agent_request
           WHERE status IN ('queued', 'working')
             AND (from_project_id = target_id OR to_project_id = target_id)
        )
        OR EXISTS (
          SELECT 1 FROM task_question q
            JOIN task t ON t.id = q.task_id
           WHERE t.project_id = target_id
             AND q.status = 'pending'
        )
        OR EXISTS (
          SELECT 1 FROM schedule_run r
            JOIN schedule s ON s.id = r.schedule_id
           WHERE s.project_id = target_id
             AND r.status = 'running'
        )`,
      projectId,
    );
    return busy !== undefined;
  }

  /* ---------------------------------------------------------------- a project's directories */

  /**
   * A directory the project works in: the directory that is there (found as `add` finds one, on
   * the project's own machine), found or made, and linked last. `existed` says whether the
   * project listed it already; a directory another project works in is shared, not copied.
   */
  #checkEditable(project: ProjectRecord): void {
    if (project.kind === "agent_home")
      throw new Refusal(
        "not_your_home",
        "An agent's home directory is private",
      );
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
    const project = this.require(input.projectId);
    this.#checkEditable(project);
    if (input.machineId !== project.machineId)
      throw directoryOtherMachine(
        { id: "", path: input.path },
        project.machineId,
      );
    const found =
      input.found === undefined
        ? await this.#directoryAt({
            machineId: input.machineId,
            path: input.path,
            ...(input.name === undefined ? {} : { name: input.name }),
          })
        : {
            directory: this.#remoteDirectoryAt({
              machineId: input.machineId,
              path: input.found.path,
              repository: input.found.repository,
            }),
            existed: false,
          };
    const directory = found.directory;
    for (const owner of this.projectsOfDirectory(directory.id))
      this.#checkEditable(owner);
    if (directory.machineId !== project.machineId)
      throw directoryOtherMachine(directory, project.machineId);
    // The probe may have yielded to another request. Read the current link, append
    // and return the fresh list together, including on a repeated request.
    return this.#store.transaction(() => {
      if (this.#linked(project.id, directory.id))
        return { record: this.require(project.id), directory, existed: true };
      this.#store.run(
        "UPDATE project SET updated_at = ? WHERE id = ?",
        this.#now(),
        project.id,
      );
      this.#link(project.id, directory.id);
      return {
        record: this.require(project.id),
        directory: this.requireDirectory(directory.id),
        existed: false,
      };
    });
  }

  setDirectoryDefaultBranch(
    projectId: string,
    directoryId: string,
    value: string | null,
  ) {
    const project = this.require(projectId);
    this.#checkEditable(project);
    const directory = project.directories.find((one) => one.id === directoryId);
    if (project.mode !== "local" || !directory)
      throw new Refusal(
        "directory_not_in_project",
        "Select a directory in this local project.",
      );
    if (directory.git !== true)
      throw new Refusal("not_git_repository", "Select a Git directory.");
    const branch = this.#validateBranch(value);
    this.#store.transaction(() => {
      this.#store.run(
        "UPDATE project_directory SET default_branch = ? WHERE project_id = ? AND directory_id = ?",
        branch,
        projectId,
        directoryId,
      );
      this.#store.run(
        "UPDATE project SET updated_at = ? WHERE id = ?",
        this.#now(),
        projectId,
      );
    });
    return this.require(projectId);
  }

  /* ---------------------------------------------------------------- git projects */

  #requireGitProject(id: string): ProjectRecord {
    const project = this.require(id);
    this.#checkEditable(project);
    if (project.mode !== "git") {
      throw new Refusal(
        "not_git_project",
        `${project.name} is a local project, not a Git project.`,
        { projectId: project.id },
      );
    }
    return project;
  }

  #validateBranch(branch: string | null | undefined): string | null {
    if (branch === undefined || branch === null) return null;
    const trimmed = branch.trim();
    if (trimmed === "") return null;
    if (
      !isValidBranchRef(trimmed) ||
      trimmed === "HEAD" ||
      taskNumberFromBranch(trimmed) !== undefined
    ) {
      throw new Refusal("invalid_branch", "Enter a valid Git branch name.");
    }
    return trimmed;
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
        name: one.name?.trim() || sanitized.repoName,
        defaultBranch: this.#validateBranch(one.defaultBranch),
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
    const projectName = input.name?.trim() || parsed[0]!.name;
    if (projectName === "") {
      throw new Refusal("name_required", "A project needs a name.");
    }
    const now = this.#now();
    const projectId = newId();
    this.#store.transaction(() => {
      this.#store.run(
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
        this.#store.run(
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
    return this.require(projectId);
  }

  addRepo(input: {
    projectId: string;
    remoteUrl: string;
    defaultBranch?: string | null | undefined;
    name?: string | undefined;
  }): { record: ProjectRecord; repo: ProjectRepoRecord } {
    const project = this.#requireGitProject(input.projectId);
    const sanitized = sanitizeGitRemote(input.remoteUrl);
    if (!sanitized.ok) throw new Refusal(sanitized.code, sanitized.reason);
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
    const now = this.#now();
    const position = project.repos.length;
    const repoName = input.name?.trim() || sanitized.repoName;
    const defaultBranch = this.#validateBranch(input.defaultBranch);
    this.#store.transaction(() => {
      this.#store.run(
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
      this.#store.run(
        "UPDATE project SET updated_at = ? WHERE id = ?",
        now,
        project.id,
      );
    });
    const updated = this.require(project.id);
    const repo = updated.repos.find((one) => one.id === repoId)!;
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
      if (!sanitized.ok) throw new Refusal(sanitized.code, sanitized.reason);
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
        ? this.#validateBranch(input.defaultBranch)
        : current.defaultBranch;
    const now = this.#now();
    this.#store.transaction(() => {
      this.#store.run(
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
      this.#store.run(
        "UPDATE project SET updated_at = ? WHERE id = ?",
        now,
        project.id,
      );
    });
    const updated = this.require(project.id);
    const repo = updated.repos.find((one) => one.id === current.id)!;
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
    const now = this.#now();
    this.#store.transaction(() => {
      this.#store.run("DELETE FROM project_repo WHERE id = ?", current.id);
      const left = this.reposOf(project.id);
      left.forEach((one, position) => {
        this.#store.run(
          "UPDATE project_repo SET position = ? WHERE id = ?",
          position,
          one.id,
        );
      });
      this.#store.run(
        "UPDATE project SET updated_at = ? WHERE id = ?",
        now,
        project.id,
      );
    });
    return this.require(project.id);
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
      if (!sanitized.ok) throw new Refusal(sanitized.code, sanitized.reason);
      preferredRemoteUrl = sanitized.remoteUrl;
    }

    const directory = input.isRemote
      ? this.#remoteDirectoryAt({
          machineId: input.machineId,
          path: input.path,
          repository: true,
        })
      : (
          await this.#directoryAt({
            machineId: input.machineId,
            path: input.path,
          })
        ).directory;
    for (const owner of this.projectsOfDirectory(directory.id))
      this.#checkEditable(owner);

    const now = this.#now();
    this.#store.transaction(() => {
      this.updateDirectoryRemote(directory.id, {
        remoteUrl: input.remoteUrl,
        canonicalKey: input.canonicalKey,
        defaultBranch: input.defaultBranch,
      });
      this.#store.run(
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
      this.#store.run(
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
      this.#store.run(
        "UPDATE project SET updated_at = ? WHERE id = ?",
        now,
        project.id,
      );
    });
    const updated = this.require(project.id);
    const checkout = updated.checkouts.find(
      (one) => one.repoId === repo.id && one.machineId === input.machineId,
    )!;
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
    if (existing === undefined) return project;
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
    const now = this.#now();
    this.#store.transaction(() => {
      this.#store.run(
        "DELETE FROM project_repo_checkout WHERE project_id = ? AND repo_id = ? AND machine_id = ?",
        project.id,
        input.repoId,
        input.machineId,
      );
      this.#store.run(
        "UPDATE project SET updated_at = ? WHERE id = ?",
        now,
        project.id,
      );
    });
    return this.require(project.id);
  }

  setMachineConfig(input: {
    projectId: string;
    machineId: string;
    defaultAgentId?: string | null | undefined;
    rustAcceleration?: RustAccelerationMode | undefined;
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
    const now = this.#now();
    const defaultAgentId =
      input.defaultAgentId !== undefined
        ? input.defaultAgentId
        : (existing?.defaultAgentId ?? null);
    const rustAcceleration =
      input.rustAcceleration ?? existing?.rustAcceleration ?? "inherit";
    const lastUsedAt =
      input.touchLastUsed === true ? now : (existing?.lastUsedAt ?? null);
    this.#store.transaction(() => {
      this.#store.run(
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
      this.#store.run(
        "UPDATE project SET updated_at = ? WHERE id = ?",
        now,
        project.id,
      );
    });
    return this.require(project.id);
  }

  touchMachineUsed(projectId: string, machineId: string): void {
    const project = this.get(projectId);
    if (project === undefined || project.mode !== "git") return;
    const now = this.#now();
    this.#store.run(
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
    const project = this.require(input.projectId);
    this.#checkEditable(project);
    if (project.mode === "git") return project;
    const originMachineId = project.machineId;
    if (originMachineId === null) return project;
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
    const now = this.#now();
    this.#store.transaction(() => {
      this.#store.run(
        `UPDATE project
            SET project_mode = 'git', machine_id = NULL, updated_at = ?
          WHERE id = ?`,
        now,
        project.id,
      );
      input.repos.forEach((repo, position) => {
        const repoId = newId();
        this.#store.run(
          `INSERT INTO project_repo (
             id, project_id, position, name, remote_url, canonical_key, default_branch, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          repoId,
          project.id,
          position,
          repo.name,
          repo.remoteUrl,
          repo.canonicalKey,
          project.directories[position]!.defaultBranch ?? null,
          now,
          now,
        );
        this.updateDirectoryRemote(repo.directoryId, {
          remoteUrl: repo.remoteUrl,
          canonicalKey: repo.canonicalKey,
          defaultBranch: repo.defaultBranch,
        });
        this.#store.run(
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
      this.#store.run(
        "UPDATE project_directory SET default_branch = NULL WHERE project_id = ?",
        project.id,
      );
      this.#store.run(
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
      this.#store.run(
        "UPDATE task SET machine_id = ? WHERE project_id = ? AND machine_id IS NULL",
        originMachineId,
        project.id,
      );
    });
    return this.require(project.id);
  }

  #activeTasksInDirectory(projectId: string, directoryId: string): number {
    const tasks = Number(
      this.#store.value<number>(
        `SELECT COUNT(*) FROM task_workspace w
           JOIN task t ON t.id = w.task_id
          WHERE t.project_id = ?
            AND w.directory_id = ?
            AND t.archived_at IS NULL
            AND t.status NOT IN ('done', 'cancelled')`,
        projectId,
        directoryId,
      ) ?? 0,
    );
    const schedules = Number(
      this.#store.value<number>(
        `SELECT COUNT(*) FROM schedule
          WHERE project_id = ? AND directory_id = ? AND status = 'active'`,
        projectId,
        directoryId,
      ) ?? 0,
    );
    return tasks + schedules;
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
    const project = this.require(input.projectId);
    this.#checkEditable(project);
    const directory = this.requireDirectory(input.directoryId);
    if (!this.#linked(project.id, directory.id))
      throw new Refusal(
        "directory_not_in_project",
        `${directory.path} is not one of ${project.name}'s directories`,
        { projectId: project.id, directoryId: directory.id },
      );
    const uses = this.usesOf(project.id, directory.id);
    if (uses.conversations > 0 || uses.tasks > 0 || uses.schedules > 0) {
      throw new Refusal(
        "directory_in_use",
        `${directory.path} is where ${uses.conversations} conversation(s), ${uses.tasks} task(s), and ${uses.schedules} schedule(s) of ${project.name} work.`,
        { projectId: project.id, directoryId: directory.id, ...uses },
      );
    }
    this.#store.transaction(() => {
      this.#store.run(
        "DELETE FROM project_directory WHERE project_id = ? AND directory_id = ?",
        project.id,
        directory.id,
      );
      this.#renumber(project.id);
      this.#store.run(
        "UPDATE project SET updated_at = ? WHERE id = ?",
        this.#now(),
        project.id,
      );
    });
    return this.require(project.id);
  }

  /** The project's directories in the order given: the first is the primary one. */
  reorderDirectories(input: {
    projectId: string;
    directoryIds: readonly string[];
  }): ProjectRecord {
    const project = this.require(input.projectId);
    this.#checkEditable(project);
    const held = new Set(project.directories.map((one) => one.id));
    const asked = [...new Set(input.directoryIds)];
    for (const id of asked)
      if (!held.has(id))
        throw new Refusal(
          "directory_not_in_project",
          `${id} is not one of ${project.name}'s directories`,
          { projectId: project.id, directoryId: id },
        );
    if (asked.length !== held.size)
      throw new Refusal(
        "directories_incomplete",
        `${project.name} works in ${held.size} director(ies): every one of them is to be named`,
        {
          projectId: project.id,
          missing: [...held].filter((id) => !asked.includes(id)).join(","),
        },
      );
    if (asked.every((id, at) => project.directories[at]?.id === id))
      return project;
    this.#store.transaction(() => {
      asked.forEach((id, position) =>
        this.#store.run(
          "UPDATE project_directory SET position = ? WHERE project_id = ? AND directory_id = ?",
          position,
          project.id,
          id,
        ),
      );
      this.#store.run(
        "UPDATE project SET updated_at = ? WHERE id = ?",
        this.#now(),
        project.id,
      );
    });
    return this.require(project.id);
  }

  /** One of the project's directories moves to the front; the rest keep their order. */
  setPrimaryDirectory(input: {
    projectId: string;
    directoryId: string;
  }): ProjectRecord {
    const project = this.require(input.projectId);
    if (project.directories[0]?.id === input.directoryId) return project;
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
      conversations: Number(
        this.#store.value<number>(
          `SELECT COUNT(*) FROM conversation_directory link
             JOIN conversation c ON c.id = link.conversation_id
            WHERE c.project_id = ? AND link.directory_id = ?`,
          projectId,
          directoryId,
        ) ?? 0,
      ),
      tasks: Number(
        this.#store.value<number>(
          `SELECT COUNT(*) FROM task_workspace workspace
             JOIN task t ON t.id = workspace.task_id
            WHERE t.project_id = ? AND workspace.directory_id = ?`,
          projectId,
          directoryId,
        ) ?? 0,
      ),
      schedules: Number(
        this.#store.value<number>(
          `SELECT COUNT(*) FROM schedule
            WHERE project_id = ? AND directory_id = ? AND status = 'active'`,
          projectId,
          directoryId,
        ) ?? 0,
      ),
    };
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
    if (asked.length === 0)
      return [this.requireEffectivePrimary(project, machineId)];
    const held = effectiveDirectoriesOf(project, machineId);
    return asked.map((id) => {
      const one = held.find((directory) => directory.id === id);
      if (one === undefined) {
        // A directory that is gone is not the project's, and a client is told which it is: one it
        // can forget, or one of another project's it may not name here.
        if (this.directory(id) === undefined)
          throw new Refusal("unknown_directory", `no directory is ${id}`, {
            directoryId: id,
          });
        throw new Refusal(
          "directory_not_in_project",
          `${id} is not one of ${project.name}'s directories`,
          { projectId: project.id, directoryId: id },
        );
      }
      return one;
    });
  }

  // Legacy projectIds are always project IDs. After migration the original directory
  // can have the very same ID, even when another directory is now primary.
  legacyDirectories(ids: readonly string[], link = false): DirectoryRecord[] {
    const projects = [...new Set(ids)].map((id) => this.require(id));
    const first = projects[0];
    if (!first) return [];
    const directories = new Map<string, DirectoryRecord>();
    for (const project of projects) {
      if (projects.length > 1) this.#checkEditable(project);
      const directory = this.requirePrimary(project);
      if (directory.machineId !== first.machineId)
        throw new Refusal(
          "project_other_machine",
          `Project “${project.name}” is on a different machine`,
          { projectId: project.id, machineId: directory.machineId },
        );
      directories.set(directory.id, directory);
    }
    if (link) {
      for (const id of directories.keys())
        if (!this.#linked(first.id, id)) this.#link(first.id, id);
    }
    return [...directories.values()];
  }

  /* ---------------------------------------------------------------- reading */

  createEmpty(machineId: string, name: string): ProjectRecord {
    if (!name.trim())
      throw new Refusal("name_required", "A project needs a name");
    return this.#insertProject({
      machineId,
      name: name.trim(),
      kind: "project",
      ownerAgentId: null,
      description: "",
    });
  }

  #insertProject(input: {
    machineId: string;
    name: string;
    kind: ProjectRecord["kind"];
    ownerAgentId: string | null;
    description: string;
  }): ProjectRecord {
    const now = this.#now();
    const record: ProjectRecord = {
      id: newId(),
      mode: "local",
      machineId: input.machineId,
      name: input.name,
      kind: input.kind,
      ownerAgentId: input.ownerAgentId,
      shareReports: false,
      adhdMode: false,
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
    this.#store.run(
      "INSERT INTO project (id, machine_id, name, kind, owner_agent_id, archived, description, created_at, updated_at, leader_agent_id, share_reports, follows_home) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, NULL, 0, 0)",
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

  #insertDirectory(record: DirectoryRecord): void {
    this.#store.run(
      "INSERT INTO directory (id, machine_id, path, git, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      record.id,
      record.machineId,
      record.path,
      record.git === null ? null : record.git ? 1 : 0,
      record.createdAt,
      record.updatedAt,
    );
  }

  /** Link a directory to a project, last. */
  #link(projectId: string, directoryId: string): void {
    const position = Number(
      this.#store.value<number>(
        "SELECT COALESCE(MAX(position), -1) + 1 FROM project_directory WHERE project_id = ?",
        projectId,
      ) ?? 0,
    );
    this.#store.run(
      "INSERT OR IGNORE INTO project_directory (project_id, directory_id, position) VALUES (?, ?, ?)",
      projectId,
      directoryId,
      position,
    );
  }

  #linked(projectId: string, directoryId: string): boolean {
    return (
      this.#store.get<Row>(
        "SELECT 1 FROM project_directory WHERE project_id = ? AND directory_id = ?",
        projectId,
        directoryId,
      ) !== undefined
    );
  }

  /** The project's order, 0 first, with no ties. */
  #renumber(projectId: string): void {
    const ids = this.directoriesOf(projectId).map((one) => one.id);
    ids.forEach((id, position) =>
      this.#store.run(
        "UPDATE project_directory SET position = ? WHERE project_id = ? AND directory_id = ?",
        position,
        projectId,
        id,
      ),
    );
  }

  #viewOf(record: ProjectRecord, facts: TaskFacts): ProjectView {
    const primary = record.primary;
    const isGit = record.mode === "git";
    const primaryRepo = record.repos[0] ?? null;
    return {
      mode: record.mode,
      id: record.id,
      machineId: record.machineId,
      path: primary?.path ?? "",
      display: isGit
        ? (primaryRepo?.canonicalKey ?? "")
        : primary === null
          ? ""
          : this.#displayOf(primary),
      name: record.name,
      kind: record.kind,
      ownerAgentId: record.ownerAgentId,
      shareReports: record.shareReports,
      adhdMode: record.adhdMode,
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
      ...(record.defaultBranch ? { defaultBranch: record.defaultBranch } : {}),
      position: record.position,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  /** The path as a person reads it: short under the home, itself elsewhere. A host that has not said where its home is shows the path itself. */
  #displayOf(record: DirectoryRecord): string {
    const home = this.#homeOf(record.machineId);
    if (home === null || home === "") return record.path;
    const os = this.#remote(record.machineId)
      ? (this.#systemOf(record.machineId) ?? "linux")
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
    for (const row of this.#store.all<Row>(FACTS_ALL))
      facts.set(row.id as string, factsOf(row));
    return this.list().map((one) =>
      this.#viewOf(one, facts.get(one.id) ?? NO_TASKS),
    );
  }

  #factsOf(id: string): TaskFacts {
    return factsOf(this.#store.get<Row>(FACTS_ONE, id));
  }
}
