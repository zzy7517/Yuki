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
} from "@eta/client-contracts";
import type { MachineOf } from "../machine-work";
import { Refusal } from "../wire";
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
  id: string;
  assigneeAgentId?: string | null;
  createdBy?: { agentId: string | null };
  projectId: string | null;
  workspaceMode: "worktree" | "local";
  workspaces: readonly {
    projectId: string;
    path: string | null;
  }[];
}

/** A project as this module reads it: which machine it is on and where its directory is. */
interface ProjectOnMachine {
  id: string;
  machineId: string;
  kind?: string;
  ownerAgentId?: string | null;
  path: string;
}

type Owner = string | { conversationId: string };

interface Chat {
  kind: string;
  taskId?: string;
  projectId: string;
  projectIds: string[];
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
  chat?: (id: string) => Chat | undefined;
  machineForAgent?: (id: string) => string | undefined;
  tasks: () => TaskWithWorkspaces[];
  projects: () => ProjectOnMachine[];
  /** The machine a workspace is on, as every rule asks of it. */
  machineOf: MachineOf;
  /** This host's own machine: whose files are read from the disk as they are. */
  primaryId: string;
  warn: (message: string) => void;
  /** This machine's own read of a file, as bytes; null where there is none. A test hands in its own. */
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
    projectId?: string,
  ): Promise<WorkspaceStatusView> {
    const where = await this.#where(taskId, projectId);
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
    return readCheckoutStatus(where);
  }

  /**
   * One file's diff against what the workspace's HEAD has. A file new to git has none, and
   * reads as all of it, added.
   */
  async diff(
    taskId: Owner,
    path: string,
    from?: string,
    projectId?: string,
  ): Promise<WorkspaceDiffView> {
    insidePath(path);
    if (from !== undefined) insidePath(from);
    const where = await this.#where(taskId, projectId);
    if (where.repository === false)
      throw new Refusal("not_a_repository", "No repository here");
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
    projectId?: string,
  ): Promise<WorkspaceFileView> {
    insidePath(path);
    return this.#file(await this.#where(taskId, projectId), path);
  }

  async save(
    owner: Owner,
    path: string,
    version: string,
    text: string,
    projectId?: string,
  ): Promise<WorkspaceFileView> {
    insidePath(path);
    return this.#file(await this.#where(owner, projectId), path, {
      version,
      text,
    });
  }

  async #file(
    where: Checkout,
    path: string,
    save?: { version: string; text: string },
  ): Promise<WorkspaceFileView> {
    if (where.machine.workspace) {
      const answer = checked(
        await where.machine.workspace({
          op: "workspace",
          root: where.path,
          scope: where.scope!,
          path,
          ...(save ? { save } : {}),
        }),
      );
      if ("file" in answer) return answer.file;
      throw new Refusal("file_io", "No file returned");
    }
    if (save)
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
    projectId?: string,
  ): Promise<TaskWorkspaceTreeResult> {
    return listFiles(await this.#where(taskId, projectId));
  }

  /** Commit everything the workspace holds, with the message given. */
  async commit(
    taskId: string,
    message: string,
    projectId?: string,
  ): Promise<TaskWorkspaceCommitResult> {
    const words = message.trim();
    if (words === "")
      throw new Refusal("empty_message", "a commit needs its message");
    if (words.length > 10_000)
      throw new Refusal(
        "message_too_long",
        "that commit message is too long to send",
      );
    const where = await this.#where(taskId, projectId);
    if (where.repository === false)
      throw new Refusal("not_a_repository", "No repository here");
    return {
      commit: await commitAll(where, words),
    };
  }

  async #where(owner: Owner, projectId?: string): Promise<Checkout> {
    const projects = this.#deps.projects();
    const find = (id: string | null) => projects.find((one) => one.id === id);
    const unavailable = () =>
      new Refusal("no_workspace", "This workspace is unavailable");
    let project: ProjectOnMachine;
    let path: string;
    let agents: string[];
    if (typeof owner === "string") {
      const task = this.#deps.tasks().find((one) => one.id === owner);
      if (!task) throw new Refusal("no_task", "No such task");
      const id = projectId ?? task.projectId;
      const bound = task.workspaces.find((one) => one.projectId === id);
      const selected = find(id);
      if (
        !selected ||
        (!bound && id !== task.projectId) ||
        selected.machineId !== find(task.projectId)?.machineId
      )
        throw unavailable();
      project = selected;
      const agent = task.assigneeAgentId ?? task.createdBy?.agentId;
      agents = agent ? [agent] : [];
      if (task.workspaceMode === "local") {
        if (bound?.path && bound.path !== project.path) throw unavailable();
        path = project.path;
      } else {
        if (!bound?.path) throw unavailable();
        path = bound.path;
      }
    } else {
      const chat = this.#deps.chat?.(owner.conversationId);
      if (
        !chat ||
        chat.taskId ||
        chat.kind !== "group" ||
        chat.members.length === 0
      )
        throw unavailable();
      const id = projectId ?? chat.projectId;
      const bound = find(id);
      if (
        !bound ||
        !chat.projectIds.includes(id) ||
        bound.machineId !== find(chat.projectId)?.machineId
      )
        throw unavailable();
      project = bound;
      agents = chat.members;
      path = project.path;
    }
    if (
      project.kind === "agent_home" &&
      (agents.length !== 1 || agents[0] !== project.ownerAgentId)
    )
      throw unavailable();
    const machineFor = this.#deps.machineForAgent;
    if (machineFor && agents.some((id) => machineFor(id) !== project.machineId))
      throw unavailable();
    const machine = this.#deps.machineOf(project.machineId);
    const scope = JSON.stringify([owner, project.id, project.machineId]);
    const where: Checkout = {
      scope,
      path,
      machine,
      local: project.machineId === this.#deps.primaryId,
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
