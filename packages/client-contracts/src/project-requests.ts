import type { RustAccelerationMode } from "./rust-acceleration";
import type {
  ProjectView,
  ProjectDirectoryView,
  ProjectRepoView,
  RemoteBranchesResult,
  DiscoveredCheckoutView,
  ProjectCheckoutView,
} from "./product";

/* ------------------------------------------------------------------ projects */

/** A repository found inside a directory, by where it is on the machine. */
export interface NestedRepository {
  path: string;
  /** The last of the path: what a list calls it. */
  name: string;
}

export interface NestedScan {
  /** The directory asked of is a repository itself: it is the project, and nothing below it was looked at. */
  itself: boolean;
  repositories: NestedRepository[];
  /** It stopped at its depth or at its count before it had seen everything. */
  truncated: boolean;
}

export interface ProjectArgs {
  /**
   * The machine defaults to the primary. The path is read by that machine's rules (`~`, drives,
   * backslashes: `places.resolve`) and must be an existing directory there. The project is at
   * the path as given: where a conversation runs is the directory it was given.
   */
  create: {
    path: string;
    machineId?: string;
    name?: string;
  };
  /**
   * A directory that is there, as "Add project" gives one (Yuki's own, after orca's
   * `repos:add`). Read by the machine's rules as `create` reads it, and it must be a directory
   * there; a directory in no git work tree is a project too. In a work tree, the work tree's root
   * is the project: a subdirectory and its root are one project, and so are the same directory
   * under another name (a link) and a linked worktree whose main checkout is a project already.
   * `name` names a new project only; one that is there already keeps its name, and comes back if
   * it was put away. Refused with `not_found` or `not_directory` when the path is not a directory.
   */
  add: {
    path: string;
    machineId?: string;
    name?: string;
    /** When true and the directory has a valid Git remote, create a cross-machine Git project bound here. */
    asGit?: boolean;
  };
  /**
   * A new project (Yuki's own, after orca's `repos:create`): a directory `name` under
   * `parent` (read by the machine's rules, and it must be a directory there), made a git
   * repository with one empty commit on it, since a worktree needs a HEAD, and then added as
   * `add` adds one. The name is one path segment: not empty, no slash, not `.` or `..`
   * (`name_required`, `name_invalid`). A target that is a project already is that project
   * (`existed`); one that is there and not an empty directory is refused (`not_directory`,
   * `target_not_empty`). With no git to run (`no_git`), or a git with no author configured
   * (`git_identity_missing`), nothing is left behind: only what the call made is taken away. The
   * host's words for each are in the error's message.
   */
  createFresh: {
    parent: string;
    name: string;
    machineId?: string;
  };
  /**
   * A new name, a description (what the user wrote for the agents; empty clears it), or putting
   * the project away and bringing it back. Putting one away takes it out of the lists and
   * nothing else: nothing is ever deleted from the disk, and its tasks and conversations stay.
   */
  update: {
    projectId: string;
    name?: string;
    description?: string;
    archived?: boolean;
    /** Whether the project's agents are told of task reports they have not seen. */
    shareReports?: boolean;
    /** Project-level Rust build acceleration mode: inherit host setting, enable, or disable. */
    rustAcceleration?: RustAccelerationMode;
  };
  /**
   * Soft-delete one or more archived projects: hides them from Yuki lists while keeping
   * historical tasks, conversations, sessions, and disk files intact. Refuses active
   * (unarchived) projects, agent home directories, and projects with work in flight.
   */
  delete: {
    projectId?: string;
    projectIds?: string[];
  };
  createEmpty: { name: string; machineId?: string };
  /**
   * A directory the project works in: one that is there (found as `add` finds one, the root of a
   * work tree standing in for a subdirectory), on the project's own machine
   * (`directory_other_machine`). A directory another project already works in is shared, not
   * copied: the same directory has one id, and both projects list it (`existed`). It is added
   * last, so the primary directory does not change; the project keeps the name it had.
   */
  addDirectory: {
    projectId: string;
    path: string;
    machineId?: string;
  };
  /**
   * Take a directory out of the project's list. Nothing on the disk is deleted, the directory
   * keeps its id, and another project that works in it keeps working in it. A directory a
   * conversation or a task of this project works in is refused (`directory_in_use`, with what
   * uses it). Taking away the primary
   * directory makes the next one the primary; taking away the last one leaves the project with
   * no directory (`path` is `""` until one is added), and it cannot start a conversation or a
   * task until it has one (`project_has_no_directory`).
   */
  removeDirectory: {
    projectId: string;
    directoryId: string;
  };
  /**
   * The project's directories in their new order, the first being the primary one. Every id is
   * to be one of the project's directories and every one of them is to be named
   * (`unknown_directory`, `directory_not_in_project`, `directories_incomplete`). Changing which
   * directory is primary moves nothing that exists: a conversation keeps the directory it
   * started in, and a task keeps the workspace it already has.
   */
  reorderDirectories: { projectId: string; directoryIds: string[] };
  /** Set the branch for one Git directory of a local project. Null restores automatic selection. */
  setDirectoryDefaultBranch: {
    projectId: string;
    directoryId: string;
    defaultBranch: string | null;
  };
  /**
   * Make one of the project's directories the primary one: it moves to the front of the order,
   * the rest keep theirs. Nothing that exists moves with it, as `reorderDirectories` says.
   */
  setPrimaryDirectory: { projectId: string; directoryId: string };
  /**
   * The project's files, relative to its directory, listed on the project's own machine. Shallow
   * files come first; `limit` (default 2000, at most 5000) caps the list. `directoryId` reads the
   * files of another directory of the project; absent is the primary one.
   */
  files: { projectId: string; directoryId?: string; limit?: number };
  /**
   * The git repositories inside a directory (Yuki's own, after orca's scan before an import):
   * looked for breadth-first, links not followed, and not inside a repository once one is found;
   * down to the third directory and up to the hundredth repository, `truncated` saying when it
   * stopped at either. `itself` says the directory is a repository: then it is the project, and
   * nothing below it is looked at. The directory has to be one (`not_found`, `not_directory`); on
   * an SSH host, that host has to be connected (`not_connected`).
   */
  scanNested: { path: string; machineId?: string };
  /** Create a cross-machine Git project without requiring a machine binding up front. */
  createGit: {
    name?: string;
    repos: {
      remoteUrl: string;
      defaultBranch?: string | null;
      name?: string;
    }[];
  };
  /** Add another repository to a Git project. */
  addRepo: {
    projectId: string;
    remoteUrl: string;
    defaultBranch?: string | null;
    name?: string;
  };
  /** Update a repository's name, default branch, or sanitized remote URL. */
  updateRepo: {
    projectId: string;
    repoId: string;
    name?: string;
    remoteUrl?: string;
    defaultBranch?: string | null;
  };
  /** Remove a repository from a Git project when no checkout or active task uses it. */
  removeRepo: {
    projectId: string;
    repoId: string;
  };
  /** Read-only query of remote branches for a Git project repository via an available machine. */
  listRemoteBranches: {
    projectId: string;
    repoId: string;
    machineId?: string;
  };
  /** Read-only discovery of existing checkouts matching a Git project's repositories on one machine. */
  discoverCheckouts: {
    projectId: string;
    machineId?: string;
  };
  /** Verify and bind an existing directory on a machine to a repository of a Git project. */
  bindCheckout: {
    projectId: string;
    repoId: string;
    machineId?: string;
    path: string;
    preferredRemoteUrl?: string | null;
  };
  /** Unbind a directory from a Git project on one machine (never deletes files). */
  unbindCheckout: {
    projectId: string;
    repoId: string;
    machineId?: string;
  };
  /** Configure per-machine default executor or Rust acceleration for a Git project. */
  setMachineConfig: {
    projectId: string;
    machineId?: string;
    defaultAgentId?: string | null;
    rustAcceleration?: RustAccelerationMode;
  };
  /** Convert an existing local Git project into a cross-machine Git project in place. */
  convertToGit: {
    projectId: string;
  };
}
export interface ProjectResults {
  /** `existed` when the machine already had a project at that path: that one is returned. */
  create: { project: ProjectView; existed: boolean };
  /** `existed` when the directory, its root or its checkout was a project already: that one is returned. */
  add: { project: ProjectView; existed: boolean };
  /** `existed` only when the target was a project already, before anything was made. */
  createFresh: { project: ProjectView; existed: boolean };
  update: { project: ProjectView };
  /** The project ids that were soft-deleted. */
  delete: { deleted: string[] };
  createEmpty: { project: ProjectView };
  /** `existed` when the project already worked in that directory: it lists it once. */
  addDirectory: {
    project: ProjectView;
    directory: ProjectDirectoryView;
    existed: boolean;
  };
  /** The project as it is after the directory left it. */
  removeDirectory: { project: ProjectView };
  reorderDirectories: { project: ProjectView };
  setDirectoryDefaultBranch: { project: ProjectView };
  setPrimaryDirectory: { project: ProjectView };
  /** `truncated` when more files exist than were returned. */
  files: { files: string[]; truncated: boolean };
  scanNested: NestedScan;
  createGit: { project: ProjectView };
  addRepo: { project: ProjectView; repo: ProjectRepoView };
  updateRepo: { project: ProjectView; repo: ProjectRepoView };
  removeRepo: { project: ProjectView };
  listRemoteBranches: RemoteBranchesResult;
  discoverCheckouts: {
    machineId: string;
    candidates: DiscoveredCheckoutView[];
  };
  bindCheckout: { project: ProjectView; checkout: ProjectCheckoutView };
  unbindCheckout: { project: ProjectView };
  setMachineConfig: { project: ProjectView };
  convertToGit: { project: ProjectView };
}
