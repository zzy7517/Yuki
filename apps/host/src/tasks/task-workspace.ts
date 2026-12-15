/*
 * A task's workspace as its panel asks of it — the five calls `tasks/index.ts` wires to
 * `taskWorkspace`: which directory on which machine is the workspace of a task, and what is
 * asked of it, in the words the panel reads (`client-contracts`'s `task-workspace.ts`).
 *
 * What is asked is two things, kept apart as they are there: what git says of the directory
 * (`workspace-git.ts`) — whether it is a repository, the files that changed, one file's diff, a
 * commit — and its files (`workspace-files.ts`), which need no git and read the same in a plain
 * folder. The two meet once, here: a file new to git has no diff to read, and reads as all of
 * it, added.
 *
 * Where the workspace is: a worktree a run made (one a project, for a task that works in
 * several), or, for a task that works in `local`, the project's own directory. A task whose runs
 * have not made a worktree yet has no directory to ask of, and is refused (`no_workspace`) rather
 * than read somewhere it does not work.
 */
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
  path: string;
}

export interface TaskWorkspaceDeps {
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
    taskId: string,
    projectId?: string,
  ): Promise<WorkspaceStatusView> {
    return readCheckoutStatus(await this.#where(taskId, projectId));
  }

  /**
   * One file's diff against what the workspace's HEAD has. A file new to git has none, and
   * reads as all of it, added.
   */
  async diff(
    taskId: string,
    path: string,
    from?: string,
    projectId?: string,
  ): Promise<WorkspaceDiffView> {
    insidePath(path);
    if (from !== undefined) insidePath(from);
    const where = await this.#where(taskId, projectId);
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
    const read = await readWorkspaceFile(where, path);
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
    taskId: string,
    path: string,
    projectId?: string,
  ): Promise<WorkspaceFileView> {
    insidePath(path);
    const read = await readWorkspaceFile(
      await this.#where(taskId, projectId),
      path,
    );
    return {
      path,
      kind: read.kind,
      lines: read.kind === "text" ? read.lines : [],
      truncated: read.kind === "text" ? read.truncated : false,
    };
  }

  /** The workspace's files, relative to it, as its machine walks them. */
  async tree(
    taskId: string,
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
    return {
      commit: await commitAll(await this.#where(taskId, projectId), words),
    };
  }

  /* ---------------------------------------------------------------- where */

  /**
   * The workspace a call asks of: the one of the project named, else the task's first that a
   * run has made. A worktree that no run has made, or that the cleanup took away, is refused
   * (`no_workspace`) — the project's own directory is never read in its place. A task that works
   * in `local` is the other way round: it has no worktree to find, and where it works is the
   * project's own directory, which no run has to make.
   */
  async #where(taskId: string, projectId?: string): Promise<Checkout> {
    const task = this.#deps.tasks().find((one) => one.id === taskId);
    if (task === undefined)
      throw new Refusal("no_task", "there is no such task", { taskId });
    const projects = this.#deps.projects();
    const projectAt = (id: string | undefined) =>
      id === undefined ? undefined : projects.find((one) => one.id === id);
    const of = (project: ProjectOnMachine): Checkout => ({
      path: project.path,
      machine: this.#deps.machineOf(project.machineId),
      local: project.machineId === this.#deps.primaryId,
      warn: this.#warn,
      ...(this.#deps.read === undefined ? {} : { read: this.#deps.read }),
    });
    const inLocal =
      task.workspaceMode === "local" &&
      (projectId === undefined || projectId === task.projectId);
    if (inLocal) {
      const project = projectAt(task.projectId ?? undefined);
      if (project === undefined)
        throw new Refusal("no_workspace", "the task's project is gone", {
          taskId,
        });
      // A run that wrote its directory down names it; it is the project's own either way.
      const written = task.workspaces.find(
        (one) => one.projectId === task.projectId,
      )?.path;
      const checkout = of(project);
      return written === undefined || written === null
        ? checkout
        : { ...checkout, path: written };
    }
    const made =
      projectId === undefined
        ? task.workspaces.find((one) => one.path !== null)
        : task.workspaces.find((one) => one.projectId === projectId);
    if (made === undefined || made.path === null)
      throw new Refusal(
        "no_workspace",
        "the task has no workspace to read: a run makes one when it starts",
        { taskId },
      );
    const project = projectAt(made.projectId);
    if (project === undefined)
      throw new Refusal("no_workspace", "the task's project is gone", {
        taskId,
      });
    return { ...of(project), path: made.path };
  }
}

/**
 * A path a call names, as it must be to be asked of: relative to the workspace, inside it, and
 * git's own `--` after it keeps it a path whatever it starts with. Anything else is refused
 * (`bad_path`) rather than read.
 */
function insidePath(path: string): void {
  const bad =
    path === "" ||
    path.length > 4096 ||
    path.includes("\0") ||
    path.startsWith("/") ||
    path.startsWith("\\") ||
    /^[a-zA-Z]:/.test(path);
  if (bad)
    throw new Refusal("bad_path", "that is not a path in the workspace", {
      path,
    });
  for (const part of path.split(/[\\/]+/))
    if (part === "" || part === "." || part === "..")
      throw new Refusal("bad_path", "that is not a path in the workspace", {
        path,
      });
}
