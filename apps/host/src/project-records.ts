import type { RustAccelerationMode, ProjectMode } from "@yuki/client-contracts";
import {
  type Row,
  readColumn,
  sqlNullableText,
  sqlText,
  sqlLiteral,
} from "@yuki/host-core/store";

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

export const DIRECTORY_COLUMNS =
  "id, machine_id, path, git, git_remote_url, git_canonical_key, git_default_branch, created_at, updated_at";

export function directoryOf(row: Row): DirectoryRecord {
  return {
    id: readColumn(row.id, sqlText),
    machineId: readColumn(row.machine_id, sqlText),
    path: readColumn(row.path, sqlText),
    git:
      row.git === null || row.git === undefined ? null : Number(row.git) === 1,
    gitRemoteUrl: readColumn(row.git_remote_url ?? null, sqlNullableText),
    gitCanonicalKey: readColumn(row.git_canonical_key ?? null, sqlNullableText),
    ...(row.project_default_branch !== undefined
      ? {
          defaultBranch: readColumn(
            row.project_default_branch,
            sqlNullableText,
          ),
        }
      : {}),
    gitDefaultBranch: readColumn(
      row.git_default_branch ?? null,
      sqlNullableText,
    ),
    position: row.position === undefined ? 0 : Number(row.position),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function repoOf(row: Row): ProjectRepoRecord {
  return {
    id: readColumn(row.id, sqlText),
    projectId: readColumn(row.project_id, sqlText),
    position: Number(row.position),
    name: readColumn(row.name, sqlText),
    remoteUrl: readColumn(row.remote_url, sqlText),
    canonicalKey: readColumn(row.canonical_key, sqlText),
    defaultBranch: readColumn(row.default_branch ?? null, sqlNullableText),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function machineConfigOf(row: Row): ProjectMachineConfigRecord {
  return {
    projectId: readColumn(row.project_id, sqlText),
    machineId: readColumn(row.machine_id, sqlText),
    defaultAgentId: readColumn(row.default_agent_id ?? null, sqlNullableText),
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

export function recordOf(
  row: Row,
  directories: DirectoryRecord[],
  repos: ProjectRepoRecord[] = [],
  checkouts: ProjectCheckoutRecord[] = [],
  machineConfigs: ProjectMachineConfigRecord[] = [],
): ProjectRecord {
  const mode: ProjectMode = row.project_mode === "git" ? "git" : "local";
  return {
    id: readColumn(row.id, sqlText),
    mode,
    machineId: readColumn(row.machine_id ?? null, sqlNullableText),
    name: readColumn(row.name, sqlText),
    kind: readColumn(row.kind, sqlLiteral("project", "agent_home")),
    ownerAgentId: readColumn(row.owner_agent_id ?? null, sqlNullableText),
    shareReports: Number(row.share_reports) === 1,
    rustAcceleration:
      row.rust_acceleration === "enabled" ||
      row.rust_acceleration === "disabled"
        ? row.rust_acceleration
        : "inherit",
    archived: Number(row.archived) === 1,
    description: readColumn(row.description ?? null, sqlNullableText) ?? "",
    directories,
    primary: directories[0] ?? null,
    repos,
    checkouts,
    machineConfigs,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}
export function checkoutOf(row: Row): ProjectCheckoutRecord {
  return {
    projectId: readColumn(row.checkout_project_id, sqlText),
    repoId: readColumn(row.checkout_repo_id, sqlText),
    machineId: readColumn(row.checkout_machine_id, sqlText),
    directoryId: readColumn(row.checkout_directory_id, sqlText),
    directory: directoryOf(row),
    remoteName: readColumn(row.checkout_remote_name, sqlText),
    preferredRemoteUrl: readColumn(
      row.checkout_preferred_remote_url ?? null,
      sqlNullableText,
    ),
    createdAt: Number(row.checkout_created_at),
    updatedAt: Number(row.checkout_updated_at),
  };
}
