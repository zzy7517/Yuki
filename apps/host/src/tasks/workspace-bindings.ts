import type { Checkout } from "./workspace-git";
import type { WorkspaceReply } from "@yuki/reposcan/workspace-file";
import { Refusal } from "@yuki/host-core/wire";
import type { MachineOf } from "../machine-work";
import { executorOf } from "@yuki/client-contracts";
import { layerTaskDirectory } from "./layerfs";
import { describeConversation } from "../conversations/scope";
import { projectDefaultBranch } from "../git-remotes";
import { branchPrefix } from "./branch-name";
import { matchSwarmDirectoryId } from "./swarm-workspace-match";

/** A task as this module reads it: where it works, nothing else of it. */
interface TaskWithWorkspaces {
  layerMachineId?: string;
  id: string;
  assigneeAgentId?: string | null;
  createdBy?: { agentId: string | null };
  projectId: string | null;
  baseBranch?: string | null;
  baseTaskNumber?: number;
  workspaceMode: "worktree" | "local";
  workspaces: readonly {
    directoryId: string;
    path: string | null;
    baseRef?: string | null;
    baseCommit?: string | null;
    baseSync?: {
      upstream?: string | undefined;
    } | null;
  }[];
}

/** A project as this module reads it: which machine it is on and the directories it works in. */
interface WorkspaceDirectory {
  id: string;
  machineId: string;
  path: string;
  defaultBranch?: string | null;
}

interface ProjectOnMachine {
  mode?: "local" | "git";
  id: string;
  machineId: string | null;
  kind?: string;
  ownerAgentId?: string | null;
  directories: readonly WorkspaceDirectory[];
  repos?: readonly {
    canonicalKey?: string;
    id: string;
    defaultBranch?: string | null;
  }[];
  checkouts?: readonly {
    repoId?: string;
    remoteName?: string;
    directory: WorkspaceDirectory;
  }[];
}

export type BoundCheckout = Checkout & {
  canonicalKey?: string;
  remoteName?: string;
  key: string;
  base: string | null;
  /** Project/directory configured default branch name, if any. */
  defaultBranch?: string | null;
  /** Only an explicit Git ref takes priority over the project's comparison branch. */
  explicitBase?: boolean;
  taskBranchPrefix?: string;
  /** The binding's own key: what its terminals are listed and reached by. */
  scope: string;
  /** The directory id this checkout resolved to. */
  directoryId: string;
  /** The machine the directory is on, as the machines list names it. */
  machineId: string;
  /** The Bug Review subtask can read the parent's checkout but cannot save or commit. */
  readOnly?: boolean;
};

export type Owner = string | { conversationId: string };

interface Chat {
  swarmId?: string | undefined;
  kind: string;
  taskId?: string;
  workspaceTaskId?: string;
  projectId: string;
  directoryIds: string[];
  members: string[];
}

export function checked(
  reply: WorkspaceReply,
): Exclude<WorkspaceReply, { error: string }> {
  if ("error" in reply) {
    throw new Refusal(
      reply.error,
      `Workspace operation failed: ${reply.error}`,
    );
  }
  return reply;
}

export interface TaskWorkspaceDeps {
  dataDir?: string;
  settings?: {
    get(key: string): unknown;
    set(key: string, value: unknown): void;
  };
  chat?: (id: string) => Chat | undefined;
  machineForAgent?: (id: string) => string | undefined;
  task: (id: string) => TaskWithWorkspaces | undefined;
  resolveWorkspaceTaskId?: (taskId: string) => {
    taskId: string;
    readOnly: boolean;
  };
  projects: () => ProjectOnMachine[];
  /** Optional Swarm worker working-copy override (`share`/`branch`/task worktree). */
  swarmLocation?:
    | ((conversationId: string) =>
        | {
            readonly cwd: string;
            readonly taskId?: string | undefined;
          }
        | undefined)
    | undefined;
  /** The machine a workspace is on, as every rule asks of it. */
  machineOf: MachineOf;
  /** This host's own machine: whose files are read from the disk as they are. */
  primaryId: string;
  warn: (message: string) => void;
  /**
   * This machine's own read of a file, as bytes; null where there is none, and the system's error
   * thrown where there may be one and it could not be read. A test hands in its own.
   */
  read?: (path: string) => Promise<Buffer | null>;
}
const dirsOf = (
  one: ProjectOnMachine | undefined,
): readonly WorkspaceDirectory[] => {
  if (one === undefined) {
    return [];
  }
  return one.mode === "git"
    ? (one.checkouts?.map((c) => c.directory) ?? [])
    : one.directories;
};

const unavailableWorkspace = (): Refusal =>
  new Refusal("no_workspace", "This workspace is unavailable");
/** Resolve each owner on its authoritative machine before issuing workspace operations. */
export class WorkspaceBindings {
  readonly #deps: TaskWorkspaceDeps;
  readonly #warn: (message: string) => void;
  constructor(deps: TaskWorkspaceDeps) {
    this.#deps = deps;
    this.#warn = deps.warn;
  }
  async probe(where: BoundCheckout): Promise<void> {
    if (!where.machine.workspace || where.repository !== undefined) {
      return;
    }
    const reply = checked(
      await where.machine.workspace({
        op: "workspace",
        root: where.path,
        scope: where.scope,
      }),
    );
    if (!("root" in reply)) {
      throw new Refusal("no_workspace", "This workspace is unavailable");
    }
    where.repository = reply.git;
  }

  async resolve(
    owner: Owner,
    directoryId?: string,
    options: { probe?: boolean } = {},
  ): Promise<BoundCheckout> {
    const projects = this.#deps.projects();
    const projectOf = (
      id: string | null | undefined,
    ): ProjectOnMachine | undefined =>
      id === null || id === undefined
        ? undefined
        : projects.find((one) => one.id === id);
    const directoryOf = (
      project: ProjectOnMachine | undefined,
      id: string,
    ): WorkspaceDirectory | undefined =>
      dirsOf(project).find((one) => one.id === id) ??
      projects.flatMap((one) => dirsOf(one)).find((one) => one.id === id);
    const shared =
      typeof owner === "string"
        ? this.#deps.resolveWorkspaceTaskId?.(owner)
        : undefined;
    const select = async (): Promise<{
      project: ProjectOnMachine;
      directory: WorkspaceDirectory;
      path: string;
      agents: string[];
      base: string | null;
      explicitBase: boolean;
    }> => {
      let base: string | null = null;
      let explicitBase = false;
      if (typeof owner === "string") {
        const resolvedId = shared?.taskId ?? owner;
        const task = this.#deps.task(resolvedId);
        if (!task) {
          throw new Refusal("no_task", "No such task");
        }
        const holder = projectOf(task.projectId);
        const first = task.workspaces[0]?.directoryId;
        // A task with no workspace row (a note with a project, before a run wrote one) works in the
        // first directory its project lists.
        const id = directoryId ?? first ?? dirsOf(holder)[0]?.id;
        if (id === undefined) {
          throw unavailableWorkspace();
        }
        const bound = task.workspaces.find((one) => one.directoryId === id);
        const found = dirsOf(holder).find((one) => one.id === id);
        const listed =
          bound !== undefined || id === first || task.workspaces.length === 0;
        if (holder === undefined || found === undefined || !listed) {
          throw unavailableWorkspace();
        }
        if (
          id === first &&
          task.baseBranch !== undefined &&
          task.baseBranch !== null &&
          task.baseBranch !== ""
        ) {
          base = task.baseBranch;
          explicitBase = task.baseTaskNumber === undefined;
        } else if (
          bound?.baseSync?.upstream !== undefined &&
          bound.baseSync.upstream !== ""
        ) {
          base = bound.baseSync.upstream;
        } else if (
          bound?.baseRef !== undefined &&
          bound.baseRef !== null &&
          bound.baseRef !== ""
        ) {
          base = bound.baseRef;
        }
        const directory = found;
        let path = directory.path;
        const agent = executorOf(task);
        const agents = agent !== null && agent !== "" ? [agent] : [];
        if (task.layerMachineId !== undefined && task.layerMachineId !== "") {
          if (
            this.#deps.dataDir === undefined ||
            this.#deps.dataDir === "" ||
            task.layerMachineId !== this.#deps.primaryId ||
            directory.machineId !== task.layerMachineId
          ) {
            throw unavailableWorkspace();
          }
          path = layerTaskDirectory(this.#deps.dataDir, task.id);
        } else if (task.workspaceMode === "local") {
          if (
            bound?.path !== undefined &&
            bound.path !== null &&
            bound.path !== "" &&
            bound.path !== directory.path
          ) {
            throw unavailableWorkspace();
          }
          path = directory.path;
        } else {
          if (
            bound?.path === undefined ||
            bound.path === null ||
            bound.path === ""
          ) {
            throw unavailableWorkspace();
          }
          path = bound.path;
        }
        return { project: holder, directory, path, agents, base, explicitBase };
      }
      const chat = this.#deps.chat?.(owner.conversationId);
      const bound = chat ? projectOf(chat.projectId) : undefined;
      const policy = chat
        ? describeConversation(
            {
              taskId: chat.taskId,
              workspaceTaskId: chat.workspaceTaskId,
              directoryIds: chat.directoryIds,
              kind:
                chat.kind === "group" || chat.kind === "captain"
                  ? chat.kind
                  : undefined,
            },
            bound === undefined
              ? undefined
              : {
                  kind: bound.kind === "agent_home" ? "agent_home" : "project",
                },
          )
        : undefined;
      if (
        !chat ||
        policy === undefined ||
        policy.workspace.kind === "task_execution" ||
        policy.workspace.kind === "task_workspace" ||
        chat.kind !== "group" ||
        chat.members.length === 0
      ) {
        throw unavailableWorkspace();
      }
      const swarmLoc = this.#deps.swarmLocation?.(owner.conversationId);
      const hasSwarmCwd = swarmLoc !== undefined && swarmLoc.cwd !== "";
      let matchedSwarmDirId: string | undefined = undefined;
      if (bound !== undefined && hasSwarmCwd) {
        const chatDirs = chat.directoryIds
          .map((dirId) => directoryOf(bound, dirId))
          .filter((dir): dir is WorkspaceDirectory => dir !== undefined);
        const ownerTask =
          swarmLoc.taskId !== undefined && swarmLoc.taskId !== ""
            ? this.#deps.task(swarmLoc.taskId)
            : undefined;
        matchedSwarmDirId = await matchSwarmDirectoryId({
          swarmCwd: swarmLoc.cwd,
          directories: chatDirs,
          taskWorkspaces: ownerTask?.workspaces ?? [],
          primaryId: this.#deps.primaryId,
          machineOf: this.#deps.machineOf,
        });
      }
      // A missing worker binding must never turn into the project's first checkout.
      if (
        (chat.swarmId !== undefined && !hasSwarmCwd) ||
        (hasSwarmCwd &&
          (matchedSwarmDirId === undefined ||
            this.#deps.swarmLocation?.(owner.conversationId)?.cwd !==
              swarmLoc.cwd))
      ) {
        throw unavailableWorkspace();
      }
      const swarmTargetDirId = matchedSwarmDirId ?? chat.directoryIds[0];
      const id = directoryId ?? swarmTargetDirId;
      const found = id === undefined ? undefined : directoryOf(bound, id);
      if (
        bound === undefined ||
        found === undefined ||
        !chat.directoryIds.includes(found.id)
      ) {
        throw unavailableWorkspace();
      }
      const useSwarmCwd = hasSwarmCwd && found.id === swarmTargetDirId;
      return {
        project: bound,
        directory: found,
        agents: chat.members,
        path: useSwarmCwd ? swarmLoc.cwd : found.path,
        base,
        explicitBase,
      };
    };
    const { project, directory, agents, path, base, explicitBase } =
      await select();
    if (
      project.kind === "agent_home" &&
      (agents.length !== 1 || agents[0] !== project.ownerAgentId)
    ) {
      throw unavailableWorkspace();
    }
    const machineFor = this.#deps.machineForAgent;
    if (
      machineFor &&
      agents.some((id) => machineFor(id) !== directory.machineId)
    ) {
      throw unavailableWorkspace();
    }
    const matchedCheckout = project.checkouts?.find(
      (one) => one.directory.id === directory.id,
    );
    const matchedRepo =
      matchedCheckout?.repoId !== undefined && matchedCheckout.repoId !== ""
        ? project.repos?.find((one) => one.id === matchedCheckout.repoId)
        : undefined;
    if (project.mode === "git" && !matchedRepo) {
      throw unavailableWorkspace();
    }
    const checkoutRemote = (matchedCheckout?.remoteName ?? "") || "origin";
    const defaultBranch = projectDefaultBranch(matchedRepo, directory);
    const machine = this.#deps.machineOf(directory.machineId);
    const scope = JSON.stringify([owner, directory.id, directory.machineId]);
    const prefix = this.#deps.settings && branchPrefix(this.#deps.settings);
    const where: BoundCheckout = {
      ...(prefix !== undefined && prefix !== "yuki"
        ? { taskBranchPrefix: prefix }
        : {}),
      ...(matchedRepo?.canonicalKey !== undefined &&
      matchedRepo.canonicalKey !== ""
        ? { canonicalKey: matchedRepo.canonicalKey }
        : {}),
      ...(matchedCheckout ? { remoteName: checkoutRemote } : {}),
      key: `workspace.compare.${JSON.stringify([project.id, directory.id])}`,
      base,
      defaultBranch,
      explicitBase,
      scope,
      directoryId: directory.id,
      path,
      machine,
      machineId: directory.machineId,
      local: directory.machineId === this.#deps.primaryId,
      ...(shared?.readOnly === true ? { readOnly: true } : {}),
      warn: this.#warn,
      ...(this.#deps.read ? { read: this.#deps.read } : {}),
    };
    if (machine.workspace) {
      where.machine = {
        ...machine,
        git: async (
          args,
          cwd,
          what,
          limitMs,
        ): ReturnType<Checkout["machine"]["git"]> => {
          const reply = await machine.git(
            ["--literal-pathspecs", ...args],
            cwd,
            what,
            limitMs,
          );
          return reply;
        },
      };
      if (options.probe !== false) {
        await this.probe(where);
      }
    }
    return where;
  }
}
