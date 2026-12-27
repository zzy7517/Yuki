import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { runGit, ASK_MS } from "../git";
import type { TasksDeps } from "./dependencies";
import { resolveAssignee } from "./assignee";
import { onThisHost } from "../agent-files";
import {
  type ProjectRecord,
  agentOtherMachine,
  machineCheckoutMissing,
  type DirectoryRecord,
} from "../projects";
import type { NewTaskInput } from "./creation";
import type { TaskWorkspaceMode } from "@yuki/client-contracts";

/** The git program the host runs, where nothing says otherwise. */
export const GIT = "git";

/**
 * Whether a directory is inside a git work tree. A directory that is not there, or cannot be
 * entered, is not in one. Anything else the
 * machine says of the path (a disk that cannot be read, a mount that does not answer) says
 * nothing either way, and is said as a machine that cannot be asked is: a task made there works
 * in a worktree, and a run says what is wrong, never in the directory itself on not knowing. A
 * machine that cannot be asked (no git, no answer in time) says so; a git that says no is a
 * directory that is not in one. Git is asked in the environment every git here is given
 * (`@yuki/reposcan`'s `gitEnv`), for the host's own may name another repository (`GIT_DIR`),
 * which every directory would then seem to be in.
 */
async function isRepository(git: string, path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? error.code
        : undefined;
    if (
      code === "ENOENT" ||
      code === "ENOTDIR" ||
      code === "EACCES" ||
      code === "EPERM"
    ) {
      return false;
    }
    throw new Error("the machine did not answer", { cause: error });
  }
  try {
    await runGit(git, ["rev-parse", "--is-inside-work-tree"], path, ASK_MS);
  } catch (error) {
    // A code that is not a number is a process that did not start (there is no git) or one that
    // was killed (the time ran out). A number is git's own answer, and it is no.
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? error.code
        : undefined;
    if (typeof code !== "number") {
      throw new TypeError("the machine did not answer", { cause: error });
    }
    return false;
  }
  return true;
}

export class TaskPlacement {
  readonly #deps: TasksDeps;

  readonly #isRepository: (path: string) => Promise<boolean>;

  constructor(deps: TasksDeps) {
    this.#deps = deps;
    const git = deps.git ?? GIT;
    this.#isRepository = deps.isRepository ?? isRepository.bind(undefined, git);
  }

  /** Execution machine for an agent name or id; undefined when the agent is unknown. */
  machineForAgent(agentId: string | undefined): string | undefined {
    const resolved = resolveAssignee(agentId, this.#deps.agents);
    if (resolved === undefined) {
      return undefined;
    }
    return this.#deps.agents.get(resolved)?.machineId ?? this.#deps.primary.id;
  }

  /**
   * Whether a machine is this host's own (`agent-files.ts`): where a project's files are read,
   * where its worktrees are made, and the one machine that is there for as long as this host is.
   */
  onThisHost(machineId: string | null | undefined): boolean {
    return onThisHost(this.#deps.primary.id, machineId);
  }

  /**
   * A project on an SSH host needs its host linked (`machine_offline`): the worktree of its
   * tasks is made there, and their sessions run there.
   */
  onThisMachine(
    project: ProjectRecord | undefined,
    targetMachineId?: string | null,
  ): void {
    const machineId = targetMachineId ?? project?.machineId ?? null;
    if (machineId !== null && !this.onThisHost(machineId)) {
      this.#deps.ssh?.requireRuntimes(machineId);
    }
  }

  /**
   * Whoever is to work in a project is to run on the machine it is on
   * (`agent_other_machine`), and the project's SSH host, if it is one's, is to be linked
   * (`machine_offline`). Asked as a task is made, before anything is written.
   */
  executorOn(
    agentId: string,
    projectId: string,
    targetMachineId?: string,
  ): void {
    this.#agentOn(agentId, projectId, targetMachineId);
    const agentMachine =
      this.#deps.agents.get(agentId)?.machineId ?? this.#deps.primary.id;
    const project = this.#deps.projects.get(projectId);
    this.onThisMachine(
      project,
      project?.mode === "git"
        ? (targetMachineId ?? agentMachine)
        : project?.machineId,
    );
  }

  /** Whether the agent runs on the project's machine (`agent_other_machine`); nothing is said of a project or an agent that is not there, which the board speaks of. */
  #agentOn(
    agentId: string,
    projectId: string | null,
    targetMachineId?: string,
  ): void {
    const project =
      projectId === null ? undefined : this.#deps.projects.get(projectId);
    const agent = this.#deps.agents.get(agentId);
    if (project === undefined || agent === undefined) {
      return;
    }
    const machineId = agent.machineId ?? this.#deps.primary.id;
    if (project.mode === "git") {
      if (targetMachineId !== undefined && machineId !== targetMachineId) {
        throw agentOtherMachine(agent, targetMachineId);
      }
      if (
        this.#deps.projects.checkoutsOnMachine(project.id, machineId).length ===
        0
      ) {
        throw machineCheckoutMissing(
          project,
          machineId,
          project.repos.map((one) => one.id),
        );
      }
      return;
    }
    if (machineId !== project.machineId) {
      throw agentOtherMachine(agent, machineId);
    }
  }

  /**
   * Every executor of a batch runs on the project's machine: asked of the page's call before
   * the project's host is (so an agent of another machine's is refused as that, whatever stands).
   */
  executorsOn(
    tasks: readonly NewTaskInput[],
    projectId: string,
    targetMachineId?: string,
  ): void {
    for (const entry of tasks) {
      const agentId = resolveAssignee(entry.assignee, this.#deps.agents);
      if (agentId === undefined) {
        continue;
      }
      this.#agentOn(agentId, projectId, targetMachineId);
    }
  }

  /**
   * The same for a project, as a task made from a project's page needs: on an SSH host, the
   * machine's own git is asked, through its remote program.
   */
  async workspaceIn(
    _project: ProjectRecord,
    directory: DirectoryRecord,
  ): Promise<TaskWorkspaceMode> {
    try {
      if (
        this.onThisHost(directory.machineId) ||
        this.#deps.ssh === undefined
      ) {
        const git = await this.#isRepository(directory.path);
        return git ? "worktree" : "local";
      }
      const probe = await this.#deps.ssh.probe(
        directory.machineId,
        directory.path,
      );
      // The remote program may predate the repository flag. Only an explicit
      // negative response permits writes in the original directory.
      const repository: unknown = probe.repository;
      return repository === false ? "local" : "worktree";
    } catch {
      return "worktree";
    }
  }
}
