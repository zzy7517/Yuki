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
import { type Probe, type Repository, inspect } from "./git";
import { ProjectCatalog } from "./project-catalog";
import { ProjectLifecycle } from "./project-lifecycle";
import { ProjectDirectories } from "./project-directories";
import { type Store, newId } from "@yuki/host-core/store";
import { ProjectViews } from "./project-views";
import { ProjectRepositories } from "./project-repositories";
import type { ProjectRecord, DirectoryRecord } from "./project-records";
import { basename } from "node:path";

interface ProjectsOptions {
  home?: string;
  now?: () => number;
  /** The git program directories are asked of; a test hands in a scripted one. */
  git?: string;
  /** What a directory is to git; the machine's git is asked unless a test answers. */
  probe?: Probe;
}

export class Projects extends ProjectCatalog {
  readonly #now: () => number;
  readonly #lifecycle: ProjectLifecycle;
  readonly update;
  readonly delete;
  readonly createEmpty;
  readonly clearDeletedAgent;
  readonly #directories: ProjectDirectories;
  readonly view;
  readonly views;
  readonly directoryView;
  readonly updateDirectoryRemote;
  readonly probe;
  readonly probeExisting;
  readonly addDirectory;
  readonly setDirectoryDefaultBranch;
  readonly removeDirectory;
  readonly reorderDirectories;
  readonly setPrimaryDirectory;
  readonly usesOf;
  readonly legacyDirectories;
  readonly createGit;
  readonly addRepo;
  readonly updateRepo;
  readonly removeRepo;
  readonly bindCheckout;
  readonly unbindCheckout;
  readonly setMachineConfig;
  readonly touchMachineUsed;
  readonly convertToGit;
  constructor(store: Store, options: ProjectsOptions = {}) {
    super(store);
    const views = new ProjectViews(store, this, options.home);
    this.#now = options.now ?? Date.now;
    const lifecycle = new ProjectLifecycle(store, this, this.#now);
    this.#lifecycle = lifecycle;
    this.clearDeletedAgent = lifecycle.clearDeletedAgent.bind(lifecycle);
    this.update = lifecycle.update.bind(lifecycle);
    this.delete = lifecycle.delete.bind(lifecycle);
    this.createEmpty = lifecycle.createEmpty.bind(lifecycle);
    const git = options.git ?? "git";
    const probe: Probe =
      options.probe ??
      (async (path): Promise<Repository> => {
        const repository = await inspect(path, git);
        return repository;
      });
    const directories = new ProjectDirectories(store, this, probe, this.#now);
    this.#directories = directories;
    const repositories = new ProjectRepositories(
      store,
      this,
      directories,
      this.#now,
    );
    this.view = views.view.bind(views);
    this.views = views.views.bind(views);
    this.directoryView = views.directoryView.bind(views);
    this.updateDirectoryRemote =
      directories.updateDirectoryRemote.bind(directories);
    this.probe = directories.probe.bind(directories);
    this.probeExisting = directories.probeExisting.bind(directories);
    this.addDirectory = directories.addDirectory.bind(directories);
    this.setDirectoryDefaultBranch =
      directories.setDirectoryDefaultBranch.bind(directories);
    this.removeDirectory = directories.removeDirectory.bind(directories);
    this.reorderDirectories = directories.reorderDirectories.bind(directories);
    this.setPrimaryDirectory =
      directories.setPrimaryDirectory.bind(directories);
    this.usesOf = directories.usesOf.bind(directories);
    this.legacyDirectories = directories.legacyDirectories.bind(directories);
    this.createGit = repositories.createGit.bind(repositories);
    this.addRepo = repositories.addRepo.bind(repositories);
    this.updateRepo = repositories.updateRepo.bind(repositories);
    this.removeRepo = repositories.removeRepo.bind(repositories);
    this.bindCheckout = repositories.bindCheckout.bind(repositories);
    this.unbindCheckout = repositories.unbindCheckout.bind(repositories);
    this.setMachineConfig = repositories.setMachineConfig.bind(repositories);
    this.touchMachineUsed = repositories.touchMachineUsed.bind(repositories);
    this.convertToGit = repositories.convertToGit.bind(repositories);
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
      if (known !== undefined) {
        return { record: known, existed: true };
      }
      const record = this.#lifecycle.insertProject({
        machineId: input.machineId,
        name: input.name,
        kind: "project",
        ownerAgentId: null,
        description: "",
      });
      this.#directories.link(record.id, typed.id);
      return { record: this.require(record.id), existed: false };
    }
    const record = this.#lifecycle.insertProject({
      machineId: input.machineId,
      name: input.name,
      kind: "project",
      ownerAgentId: null,
      description: "",
    });
    const directoryId = newId();
    this.#directories.insertDirectory({
      id: directoryId,
      machineId: input.machineId,
      path: input.path,
      git: input.git ?? null,
      position: 0,
      createdAt: this.#now(),
      updatedAt: this.#now(),
    });
    this.#directories.link(record.id, directoryId);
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
    const { directory } = await this.#directories.directoryAt(input);
    const known = this.projectOfDirectory(directory.id);
    if (known !== undefined) {
      return { record: known, existed: true };
    }
    const record = this.#lifecycle.insertProject({
      machineId: directory.machineId,
      name: (input.name?.trim() ?? "") || basename(directory.path),
      kind: "project",
      ownerAgentId: null,
      description: "",
    });
    this.#directories.link(record.id, directory.id);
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
    const directory = this.#directories.remoteDirectoryAt({
      machineId: input.machineId,
      path: input.path,
      repository: input.repository,
    });
    const known = this.projectOfDirectory(directory.id);
    if (known !== undefined) {
      return { record: known, existed: true };
    }
    const record = this.#lifecycle.insertProject({
      machineId: input.machineId,
      name: (input.name?.trim() ?? "") || basename(directory.path),
      kind: "project",
      ownerAgentId: null,
      description: "",
    });
    this.#directories.link(record.id, directory.id);
    return { record: this.require(record.id), existed: false };
  }

  /** An agent's own directory as a project; the agent is its owner. */
  home(input: {
    agentId: string;
    path: string;
    name: string;
    machineId: string;
  }): ProjectRecord {
    const record = this.#lifecycle.insertProject({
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
    this.store.transaction(() => {
      this.#directories.insertDirectory(directory);
      this.#directories.link(record.id, directory.id);
    });
    return this.require(record.id);
  }
}

export { effectiveDirectoriesOf } from "@yuki/host-core/directories";
export type {
  DirectoryRecord,
  ProjectRepoRecord,
  ProjectCheckoutRecord,
  ProjectMachineConfigRecord,
  ProjectRecord,
} from "./project-records";
export {
  remoteKey,
  effectivePrimaryOf,
  agentOtherMachine,
  directoryOtherMachine,
  machineCheckoutMissing,
  keptOf,
} from "./project-rules";
