/** One panel for task checkouts and the directories of ordinary conversations.
 * Resolve the binding on every call. The wire never supplies a machine or a root. */
import {
  validWorkspacePath,
  type WorkspaceReply,
} from "@yuki/remote/workspace-file";
import type {
  TaskWorkspaceCommitResult,
  TaskWorkspaceTreeResult,
  WorkspaceDiffLine,
  WorkspaceDiffView,
  WorkspaceFileView,
  WorkspaceStatusView,
} from "@yuki/client-contracts";
import { executorOf } from "@yuki/client-contracts";
import type { Settings } from "../settings";
import {
  compareCheckout,
  committedDiff,
  remoteRefs,
} from "./workspace-comparison";
import type { MachineOf } from "../machine-work";
import { Refusal } from "../wire";
import { layerTaskDirectory } from "./layerfs";
import { listFiles, readWorkspaceFile } from "./workspace-files";
import {
  commitAll,
  readCheckoutDiff,
  readCheckoutEntry,
  readCheckoutStatus,
  requireRepository,
  type Checkout,
} from "./workspace-git";

/** A task as this module reads it: where it works, nothing else of it. */
interface TaskWithWorkspaces {
  layerMachineId?: string;
  id: string;
  assigneeAgentId?: string | null;
  createdBy?: { agentId: string | null };
  projectId: string | null;
  baseBranch?: string | null;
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
interface ProjectOnMachine {
  id: string;
  machineId: string;
  kind?: string;
  ownerAgentId?: string | null;
  directories: readonly { id: string; machineId: string; path: string }[];
}

export type BoundCheckout = Checkout & {
  key: string;
  base: string | null;
  /** The binding's own key: what its terminals are listed and reached by. */
  scope: string;
  /** The directory id this checkout resolved to. */
  directoryId: string;
  /** The machine the directory is on, as the machines list names it. */
  machineId: string;
};

export type Owner = string | { conversationId: string };

interface Chat {
  kind: string;
  taskId?: string;
  workspaceTaskId?: string;
  projectId: string;
  directoryIds: string[];
  members: string[];
}

function insidePath(path: string): void {
  if (!validWorkspacePath(path))
    throw new Refusal("bad_path", "Invalid workspace path");
}

function checked(reply: WorkspaceReply) {
  if ("error" in reply)
    throw new Refusal(
      reply.error,
      "Workspace operation failed: " + reply.error,
    );
  return reply;
}

export interface TaskWorkspaceDeps {
  dataDir?: string;
  settings?: Pick<Settings, "get" | "set">;
  chat?: (id: string) => Chat | undefined;
  machineForAgent?: (id: string) => string | undefined;
  tasks: () => TaskWithWorkspaces[];
  projects: () => ProjectOnMachine[];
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

/** A task's workspace, as the panel asks of it. */
export class TaskWorkspace {
  readonly #deps: TaskWorkspaceDeps;
  readonly #warn: (message: string) => void;

  constructor(deps: TaskWorkspaceDeps) {
    this.#deps = deps;
    this.#warn = deps.warn ?? (() => undefined);
  }

  /**
   * Whether the workspace is a Git repository, and where it is, what git says of it: its
   * branch, and every file that changed with its counts. A plain folder is said so.
   */
  async status(
    taskId: Owner,
    directoryId?: string,
    refreshRemote = false,
  ): Promise<WorkspaceStatusView> {
    const where = await this.#where(taskId, directoryId);
    return this.#status(where, refreshRemote);
  }

  async setComparison(owner: Owner, directoryId?: string, branch?: string) {
    const where = await this.#where(owner, directoryId);
    const settings = this.#deps.settings;
    if (!settings || where.repository === false)
      throw new Refusal("not_a_repository", "No repository here");
    if (branch !== undefined && !(await remoteRefs(where)).refs.has(branch))
      throw new Refusal("bad_args", "Unknown remote branch");
    settings.set(where.key, branch ?? null);
    return this.#status(where, false);
  }

  async #status(
    where: BoundCheckout,
    refreshRemote: boolean,
  ): Promise<WorkspaceStatusView> {
    if (where.repository === false)
      return {
        path: where.path,
        isGit: false,
        branch: null,
        changes: [],
        plus: 0,
        minus: 0,
        truncated: false,
      };
    const status = await readCheckoutStatus(where);
    if (status.isGit) {
      status.comparison = await compareCheckout(
        where,
        status.branch,
        this.#deps.settings?.get(where.key),
        refreshRemote,
      );
    }
    return status;
  }

  /**
   * One file's diff against what the workspace's HEAD has. A file new to git has none, and
   * reads as all of it, added.
   */
  async diff(
    taskId: Owner,
    path: string,
    from?: string,
    directoryId?: string,
    committed?: string,
  ): Promise<WorkspaceDiffView> {
    insidePath(path);
    if (from !== undefined) insidePath(from);
    const where = await this.#where(taskId, directoryId);
    if (where.repository === false)
      throw new Refusal("not_a_repository", "No repository here");
    if (committed !== undefined)
      return committedDiff(
        where,
        this.#deps.settings?.get(where.key),
        committed,
        path,
      );
    const head = await readCheckoutDiff(where, path, from);
    if (head !== undefined) return head;
    // Nothing against HEAD: either the file is new to git, or nothing changed. The one path's
    // status says which, and a new file reads as all-added below.
    const entry = await readCheckoutEntry(where, path);
    if (entry === undefined || entry.change === "deleted") {
      // Where the directory is no repository no file has a change to read: that is the reason.
      await requireRepository(where);
      throw new Refusal(
        "no_such_change",
        "that file has no change to read in the task's workspace",
        { path },
      );
    }
    // Partial staging can leave changes in the index but none between HEAD and disk.
    if (entry.change !== "added" && entry.change !== "untracked") {
      return {
        ...entry,
        binary: false,
        truncated: false,
        hunks: [],
        plus: 0,
        minus: 0,
      };
    }
    const read = await this.#file(where, path);
    if (read.kind === "missing")
      throw new Refusal(
        "no_such_change",
        "that file is not in the task's workspace",
        { path },
      );
    if (read.kind === "binary")
      return {
        path,
        from: entry.from,
        change: entry.change,
        binary: true,
        truncated: false,
        hunks: [],
        plus: -1,
        minus: -1,
      };
    return {
      path,
      from: entry.from,
      change: entry.change,
      binary: false,
      truncated: read.truncated,
      hunks: [
        {
          oldStart: 0,
          oldLines: 0,
          newStart: 1,
          newLines: read.lines.length,
          heading: "",
          lines: read.lines.map(
            (text): WorkspaceDiffLine => ({
              kind: "add",
              text,
            }),
          ),
        },
      ],
      plus: read.lines.length,
      minus: 0,
    };
  }

  /** One file of the workspace, read to be read. */
  async file(
    taskId: Owner,
    path: string,
    directoryId?: string,
    image = false,
  ): Promise<WorkspaceFileView> {
    insidePath(path);
    return this.#file(await this.#where(taskId, directoryId), path, { image });
  }

  async save(
    owner: Owner,
    path: string,
    version: string,
    text: string,
    directoryId?: string,
  ): Promise<WorkspaceFileView> {
    insidePath(path);
    return this.#file(await this.#where(owner, directoryId), path, {
      save: { version, text },
    });
  }

  async #file(
    where: Checkout,
    path: string,
    options: { image?: boolean; save?: { version: string; text: string } } = {},
  ): Promise<WorkspaceFileView> {
    if (where.machine.workspace) {
      const answer = checked(
        await where.machine.workspace({
          op: "workspace",
          root: where.path,
          scope: where.scope!,
          path,
          ...options,
        }),
      );
      if ("file" in answer) return answer.file;
      throw new Refusal("file_io", "No file returned");
    }
    if (options.save)
      throw new Refusal("read_only", "Upgrade the remote program to save");
    const read = await readWorkspaceFile(where, path);
    return {
      path,
      kind: read.kind,
      lines: read.kind === "text" ? read.lines : [],
      truncated: read.kind === "text" ? read.truncated : false,
    };
  }

  /** The workspace's files, relative to it, as its machine walks them. */
  async tree(
    taskId: Owner,
    directoryId?: string,
  ): Promise<TaskWorkspaceTreeResult> {
    return listFiles(await this.#where(taskId, directoryId));
  }

  /** Commit everything the workspace holds, with the message given. */
  async commit(
    taskId: string,
    message: string,
    directoryId?: string,
  ): Promise<TaskWorkspaceCommitResult> {
    const words = message.trim();
    if (words === "")
      throw new Refusal("empty_message", "a commit needs its message");
    if (words.length > 10_000)
      throw new Refusal(
        "message_too_long",
        "that commit message is too long to send",
      );
    const where = await this.#where(taskId, directoryId);
    if (where.repository === false)
      throw new Refusal("not_a_repository", "No repository here");
    const commit = await commitAll(where, words);
    if (
      this.#deps.tasks().find((one) => one.id === taskId)?.workspaceMode ===
      "worktree"
    )
      await where.machine.checkpoint?.(where.path).catch((error) => {
        // A failed checkpoint cannot undo a Git commit or justify committing it twice.
        this.#warn(
          "[tasks] could not checkpoint the committed workspace: " +
            String(error),
        );
      });
    return { commit };
  }

  /** The binding of a task or conversation, resolved as every call resolves it. */
  async where(owner: Owner, directoryId?: string): Promise<BoundCheckout> {
    return this.#where(owner, directoryId);
  }

  async #where(owner: Owner, directoryId?: string): Promise<BoundCheckout> {
    const projects = this.#deps.projects();
    const projectOf = (id: string | null | undefined) =>
      id === null || id === undefined
        ? undefined
        : projects.find((one) => one.id === id);
    const directoryOf = (project: ProjectOnMachine | undefined, id: string) =>
      project?.directories.find((one) => one.id === id) ??
      projects.flatMap((one) => one.directories).find((one) => one.id === id);
    const unavailable = () =>
      new Refusal("no_workspace", "This workspace is unavailable");
    let project: ProjectOnMachine;
    let directory: { id: string; machineId: string; path: string };
    let path: string;
    let agents: string[];
    let base: string | null = null;
    const same = (one: ProjectOnMachine | undefined, id: string) =>
      one !== undefined && one.directories.some((held) => held.id === id);
    if (typeof owner === "string") {
      const task = this.#deps.tasks().find((one) => one.id === owner);
      if (!task) throw new Refusal("no_task", "No such task");
      const holder = projectOf(task.projectId);
      const first = task.workspaces[0]?.directoryId;
      // A task with no workspace row (a note with a project, before a run wrote one) works in the
      // first directory its project lists.
      const id = directoryId ?? first ?? holder?.directories[0]?.id;
      if (id === undefined) throw unavailable();
      const bound = task.workspaces.find((one) => one.directoryId === id);
      const found = directoryOf(holder, id);
      const listed =
        bound !== undefined || id === first || task.workspaces.length === 0;
      if (
        holder === undefined ||
        found === undefined ||
        !listed ||
        !same(holder, id)
      )
        throw unavailable();
      if (bound?.baseSync?.upstream) base = bound.baseSync.upstream;
      else if (bound?.baseRef) base = bound.baseRef;
      else if (id === first) base = task.baseBranch ?? null;
      project = holder;
      directory = found;
      const agent = executorOf(task);
      agents = agent ? [agent] : [];
      if (task.layerMachineId) {
        if (
          !this.#deps.dataDir ||
          task.layerMachineId !== this.#deps.primaryId ||
          directory.machineId !== task.layerMachineId
        )
          throw unavailable();
        path = layerTaskDirectory(this.#deps.dataDir, task.id);
      } else if (task.workspaceMode === "local") {
        if (bound?.path && bound.path !== directory.path) throw unavailable();
        path = directory.path;
      } else {
        if (!bound?.path) throw unavailable();
        path = bound.path;
      }
    } else {
      const chat = this.#deps.chat?.(owner.conversationId);
      if (
        !chat ||
        chat.taskId ||
        chat.workspaceTaskId ||
        chat.kind !== "group" ||
        chat.members.length === 0
      )
        throw unavailable();
      const id = directoryId ?? chat.directoryIds[0];
      const bound = projectOf(chat.projectId);
      const found = id === undefined ? undefined : directoryOf(bound, id);
      if (
        bound === undefined ||
        found === undefined ||
        !chat.directoryIds.includes(found.id)
      )
        throw unavailable();
      project = bound;
      directory = found;
      agents = chat.members;
      path = directory.path;
    }
    if (
      project.kind === "agent_home" &&
      (agents.length !== 1 || agents[0] !== project.ownerAgentId)
    )
      throw unavailable();
    const machineFor = this.#deps.machineForAgent;
    if (
      machineFor &&
      agents.some((id) => machineFor(id) !== directory.machineId)
    )
      throw unavailable();
    const machine = this.#deps.machineOf(directory.machineId);
    const scope = JSON.stringify([owner, directory.id, directory.machineId]);
    const where: BoundCheckout = {
      key: "workspace.compare." + JSON.stringify([project.id, directory.id]),
      base,
      scope,
      directoryId: directory.id,
      path,
      machine,
      machineId: directory.machineId,
      local: directory.machineId === this.#deps.primaryId,
      warn: this.#warn,
      ...(this.#deps.read ? { read: this.#deps.read } : {}),
    };
    if (machine.workspace) {
      const reply = checked(
        await machine.workspace({ op: "workspace", root: path, scope }),
      );
      if (!("root" in reply)) throw unavailable();
      where.repository = reply.git;
      where.machine = {
        ...machine,
        git: (args, cwd, what) =>
          machine.git(["--literal-pathspecs", ...args], cwd, what),
      };
    }
    return where;
  }
}
