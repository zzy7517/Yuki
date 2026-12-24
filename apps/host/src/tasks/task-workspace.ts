/** One panel for task checkouts and the directories of ordinary conversations.
 * Resolve the binding on every call. The wire never supplies a machine or a root. */
import {
  validWorkspacePath,
  type WorkspaceReply,
} from "@yuki/reposcan/workspace-file";
import {
  diffBatchKey,
  type WorkspaceOpError,
} from "@yuki/reposcan/workspace-ops";
import type {
  WorkspacePrOptions,
  WorkspacePrStage,
  TaskWorkspaceCommitResult,
  TaskWorkspaceDiffBatchEntry,
  TaskWorkspaceDiffBatchItem,
  TaskWorkspaceDiffBatchResult,
  TaskWorkspacePullRequestResult,
  TaskWorkspaceSyncBranchResult,
  TaskWorkspaceTreeResult,
  WorkspaceDiffLine,
  WorkspaceDiffView,
  WorkspaceFileView,
  WorkspacePullRequestView,
  WorkspaceStatusView,
  WorkspaceSyncStrategy,
} from "@yuki/client-contracts";
import { executorOf } from "@yuki/client-contracts";
import { describeConversation } from "../conversations/scope";
import type { Settings } from "../settings";
import {
  compareCheckout,
  committedDiff,
  refreshComparisonRemote,
  remoteRefs,
} from "./workspace-comparison";
import { WorkspaceReview, type ReviewContext } from "./workspace-pr";
import { syncCheckoutBranch } from "./workspace-sync";
import type { MachineOf } from "../machine-work";
import { sanitizeSecretText } from "../redact";
import { Refusal } from "../wire";
import { layerTaskDirectory } from "./layerfs";
import { listFiles, readWorkspaceFile } from "./workspace-files";
import {
  commitAll,
  isRepository,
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
  machineId: string | null;
  kind?: string;
  ownerAgentId?: string | null;
  directories: readonly {
    id: string;
    machineId: string;
    path: string;
    gitDefaultBranch?: string | null;
  }[];
  repos?: readonly {
    id: string;
    defaultBranch?: string | null;
  }[];
  checkouts?: readonly {
    repoId?: string;
    remoteName?: string;
    directory: {
      id: string;
      machineId: string;
      path: string;
      gitDefaultBranch?: string | null;
    };
  }[];
}

export type BoundCheckout = Checkout & {
  remoteName?: string;
  key: string;
  base: string | null;
  /** Project/directory configured default branch name, if any. */
  defaultBranch?: string | null;
  /** Whether `base` came from an explicit user-supplied `task.baseBranch`. */
  explicitBase?: boolean;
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

function opRefusal(
  code: WorkspaceOpError,
  detail?: string,
  path?: string,
  warn?: (message: string) => void,
): Refusal {
  if (code === "no_workspace")
    return new Refusal("no_workspace", "This workspace is unavailable");
  if (code === "not_a_repository")
    return new Refusal("not_a_repository", "No repository here");
  if (code === "bad_path")
    return new Refusal("bad_path", "Invalid workspace path");
  if (code === "stale_comparison")
    return new Refusal("stale_comparison", "Refresh the comparison");
  if (code === "no_such_change")
    return new Refusal(
      "no_such_change",
      "that file has no change to read in the task's workspace",
      path ? { path } : undefined,
    );
  if (code === "git_failed") {
    if (detail) {
      warn?.(`[taskWorkspace] git_failed: ${sanitizeSecretText(detail)}`);
    }
    return new Refusal("git_failed", "Could not read git status.");
  }
  return new Refusal(code, "Workspace operation failed: " + code);
}

export interface TaskWorkspaceDeps {
  dataDir?: string;
  settings?: Pick<Settings, "get" | "set">;
  chat?: (id: string) => Chat | undefined;
  machineForAgent?: (id: string) => string | undefined;
  reviewContext?: (taskId: string, where: BoundCheckout) => ReviewContext;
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
const PR_CACHE_TTL_MS = 60_000;
const PR_CACHE_EMPTY_TTL_MS = 15_000;
const PR_CACHE_MAX = 64;

export class TaskWorkspace {
  readonly #deps: TaskWorkspaceDeps;
  readonly #warn: (message: string) => void;
  readonly #prProgress = new Map<string, WorkspacePrStage>();
  readonly #busyWorkspaces = new Set<string>();
  readonly #prCache = new Map<
    string,
    { value: WorkspacePullRequestView | null; expiresAt: number }
  >();
  readonly #prInFlight = new Map<
    string,
    Promise<WorkspacePullRequestView | null>
  >();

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
    const where = await this.#where(taskId, directoryId, { probe: false });
    return this.#statusFast(where, refreshRemote);
  }

  #rememberPr(key: string, value: WorkspacePullRequestView | null) {
    this.#prCache.delete(key);
    this.#prCache.set(key, {
      value,
      expiresAt: Date.now() + (value ? PR_CACHE_TTL_MS : PR_CACHE_EMPTY_TTL_MS),
    });
    while (this.#prCache.size > PR_CACHE_MAX) {
      const oldest = this.#prCache.keys().next().value;
      if (oldest === undefined) break;
      this.#prCache.delete(oldest);
    }
  }

  /**
   * Non-blocking, TTL-cached lookup of the PR/MR for the workspace's current branch.
   * Never throws on missing CLI/network/remote capability; returns `{ pullRequest: null }`.
   */
  async pullRequest(
    owner: Owner,
    directoryId?: string,
    options: { branch?: string; refresh?: boolean } = {},
  ): Promise<TaskWorkspacePullRequestResult> {
    const where = await this.#where(owner, directoryId, { probe: false });
    if (where.repository === false || !where.machine.workspacePullRequest) {
      return { pullRequest: null };
    }
    const branch = options.branch?.trim() || "";
    const cacheKey = JSON.stringify([where.machineId, where.path, branch]);
    const now = Date.now();
    if (!options.refresh) {
      const cached = this.#prCache.get(cacheKey);
      if (cached && cached.expiresAt > now) {
        return { pullRequest: cached.value };
      }
      const pending = this.#prInFlight.get(cacheKey);
      if (pending) {
        const value = await pending;
        return { pullRequest: this.#prCache.get(cacheKey)?.value ?? value };
      }
    }
    const lookup = where.machine
      .workspacePullRequest({
        root: where.path,
        scope: where.scope,
        ...(branch ? { branch } : {}),
      })
      .then((reply) => reply?.pullRequest ?? null)
      .catch(() => null);
    this.#prInFlight.set(cacheKey, lookup);
    try {
      const value = await lookup;
      if (this.#prInFlight.get(cacheKey) !== lookup)
        return { pullRequest: this.#prCache.get(cacheKey)?.value ?? value };
      this.#rememberPr(cacheKey, value);
      return { pullRequest: value };
    } finally {
      if (this.#prInFlight.get(cacheKey) === lookup) {
        this.#prInFlight.delete(cacheKey);
      }
    }
  }

  async pullRequestProgress(taskId: string, directoryId?: string) {
    if (!this.#prProgress.size) return { stage: null };
    const where = await this.#where(taskId, directoryId, { probe: false });
    return { stage: this.#prProgress.get(where.scope) ?? null };
  }

  async #exclusive<T>(where: BoundCheckout, work: () => Promise<T>) {
    const key = JSON.stringify([where.machineId, where.path]);
    if (this.#busyWorkspaces.has(key))
      throw new Refusal(
        "git_in_progress",
        "Workspace Git operation in progress",
      );
    this.#busyWorkspaces.add(key);
    try {
      return await work();
    } finally {
      this.#busyWorkspaces.delete(key);
      this.#prProgress.delete(where.scope);
    }
  }

  async push(taskId: string, directoryId?: string, branch?: string) {
    const where = await this.#where(taskId, directoryId);
    return this.#exclusive(where, async () => {
      const review = new WorkspaceReview(
        where,
        { branch },
        { title: "", description: "" },
        () => {},
      );
      const source = await review.inspect();
      return review.push(source);
    });
  }

  #review(taskId: string, where: BoundCheckout, options: WorkspacePrOptions) {
    this.#prProgress.set(where.scope, "checking");
    return new WorkspaceReview(
      where,
      options,
      this.#deps.reviewContext?.(taskId, where) ?? {
        title: "",
        description: "",
      },
      (stage) => this.#prProgress.set(where.scope, stage),
    );
  }

  async previewPullRequest(
    taskId: string,
    directoryId: string | undefined,
    options: WorkspacePrOptions,
  ) {
    const where = await this.#where(taskId, directoryId);
    return this.#exclusive(where, async () => {
      const review = this.#review(taskId, where, options);
      const source = await review.inspect();
      return review.preview(
        source,
        await review.repo(source.remote),
        await review.loadBase(source, false),
      );
    });
  }

  async createPullRequest(
    taskId: string,
    directoryId: string | undefined,
    options: WorkspacePrOptions = {},
  ) {
    const where = await this.#where(taskId, directoryId);
    return this.#exclusive(where, async () => {
      const result = await this.#review(taskId, where, options).create(
        async (message) => {
          await this.#commit(where, taskId, message);
        },
      );
      for (const branch of ["", result.branch]) {
        const key = JSON.stringify([where.machineId, where.path, branch]);
        this.#prInFlight.delete(key);
        this.#prCache.delete(key);
        if (branch) this.#rememberPr(key, result.pullRequest);
      }
      return result;
    });
  }

  async setComparison(owner: Owner, directoryId?: string, branch?: string) {
    const where = await this.#where(owner, directoryId);
    const settings = this.#deps.settings;
    if (!settings || where.repository === false)
      throw new Refusal("not_a_repository", "No repository here");
    if (branch !== undefined && !(await remoteRefs(where)).refs.has(branch))
      throw new Refusal("bad_args", "Unknown remote branch");
    settings.set(where.key, branch ?? null);
    return this.#statusFast(where, false);
  }

  /**
   * Synchronize the workspace's current branch with its comparison target via rebase or merge.
   * Requires a clean working tree and aborts atomically on conflict without losing user changes.
   */
  async syncBranch(
    owner: Owner,
    strategy: WorkspaceSyncStrategy,
    options: {
      directoryId?: string | undefined;
      target?: string | undefined;
      fetchRemote?: boolean | undefined;
    } = {},
  ): Promise<TaskWorkspaceSyncBranchResult> {
    const where = await this.#where(owner, options.directoryId);
    if (where.repository === false)
      throw new Refusal("not_a_repository", "No repository here");
    return this.#exclusive(where, async () => {
      const saved = this.#deps.settings?.get(where.key);
      const result = await syncCheckoutBranch(where, {
        strategy,
        savedComparison: saved,
        target: options.target,
        fetchRemote: options.fetchRemote,
      });
      if (
        result.outcome === "synced" &&
        typeof owner === "string" &&
        this.#deps.tasks().find((one) => one.id === owner)?.workspaceMode ===
          "worktree"
      ) {
        await where.machine.checkpoint?.(where.path).catch((error) => {
          this.#warn(
            "[tasks] could not checkpoint the synced workspace: " +
              String(error),
          );
        });
      }
      const status = await this.#statusFast(where, false);
      if (
        options.fetchRemote !== false &&
        status.comparison &&
        status.comparison.target === result.target &&
        status.comparison.freshness === "cached"
      ) {
        status.comparison = { ...status.comparison, freshness: "fetched" };
      }
      return { ...result, status };
    });
  }

  async #statusFast(
    where: BoundCheckout,
    refreshRemote: boolean,
  ): Promise<WorkspaceStatusView> {
    if (where.machine.workspaceStatus && !this.#deps.read) {
      const saved = this.#deps.settings?.get(where.key);
      const reply = await where.machine.workspaceStatus({
        root: where.path,
        scope: where.scope,
        base: where.base,
        defaultBranch: where.defaultBranch ?? null,
        ...(where.explicitBase ? { explicitBase: true } : {}),
        ...(typeof saved === "string" ? { savedComparison: saved } : {}),
        ...(refreshRemote ? { refreshRemote: true } : {}),
      });
      if (reply !== undefined) {
        if ("error" in reply)
          throw opRefusal(reply.error, reply.detail, undefined, this.#warn);
        return reply.status;
      }
    }
    await this.#probe(where);
    return this.#status(where, refreshRemote);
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
    const saved = this.#deps.settings?.get(where.key);
    let prefetched: "fetched" | "failed" | undefined;
    if (
      refreshRemote &&
      (where.repository === true || (await isRepository(where)))
    ) {
      prefetched = await refreshComparisonRemote(where, saved);
    }
    const status = await readCheckoutStatus(where);
    if (status.isGit) {
      status.comparison = await compareCheckout(
        where,
        status.branch,
        saved,
        prefetched ?? false,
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
    const where = await this.#where(taskId, directoryId, { probe: false });
    if (where.machine.workspaceDiff && !this.#deps.read) {
      const saved = this.#deps.settings?.get(where.key);
      const reply = await where.machine.workspaceDiff({
        root: where.path,
        scope: where.scope,
        path,
        ...(from !== undefined ? { from } : {}),
        base: where.base,
        defaultBranch: where.defaultBranch ?? null,
        ...(where.explicitBase ? { explicitBase: true } : {}),
        ...(typeof saved === "string" ? { savedComparison: saved } : {}),
        ...(committed !== undefined ? { committed } : {}),
      });
      if (reply !== undefined) {
        if ("error" in reply)
          throw opRefusal(reply.error, reply.detail, path, this.#warn);
        return reply.diff;
      }
    }
    await this.#probe(where);
    return this.#diffFallback(where, path, from, committed);
  }

  /** Multi-file batch diff for the "View all" waterfall tab; 1 RTT on capable daemons. */
  async diffBatch(
    owner: Owner,
    items: readonly TaskWorkspaceDiffBatchItem[],
    directoryId?: string,
    committed?: string,
  ): Promise<TaskWorkspaceDiffBatchResult> {
    const where = await this.#where(owner, directoryId, { probe: false });
    if (items.length === 0) return { results: {} };
    if (where.machine.workspaceDiffBatch && !this.#deps.read) {
      const saved = this.#deps.settings?.get(where.key);
      const reply = await where.machine.workspaceDiffBatch({
        root: where.path,
        scope: where.scope,
        items,
        base: where.base,
        defaultBranch: where.defaultBranch ?? null,
        ...(where.explicitBase ? { explicitBase: true } : {}),
        ...(typeof saved === "string" ? { savedComparison: saved } : {}),
        ...(committed !== undefined ? { committed } : {}),
      });
      if (reply !== undefined) {
        if ("error" in reply)
          throw opRefusal(reply.error, reply.detail, undefined, this.#warn);
        const mapped: Record<string, TaskWorkspaceDiffBatchEntry> = {};
        for (const [key, entry] of Object.entries(reply.results)) {
          if (entry.ok) {
            mapped[key] = { ok: true, diff: entry.diff };
          } else {
            const refusal = opRefusal(
              entry.error,
              entry.detail,
              undefined,
              this.#warn,
            );
            mapped[key] = {
              ok: false,
              code: refusal.problem.code,
              message: refusal.message,
            };
          }
        }
        return {
          results: mapped,
          ...(reply.truncated ? { truncated: true } : {}),
        };
      }
    }
    await this.#probe(where);
    if (where.repository === false)
      throw new Refusal("not_a_repository", "No repository here");
    const results: Record<string, TaskWorkspaceDiffBatchEntry> = {};
    const limit = 4;
    for (let at = 0; at < items.length; at += limit) {
      const slice = items.slice(at, at + limit);
      await Promise.all(
        slice.map(async (item) => {
          const key = diffBatchKey(item.path, item.from);
          try {
            insidePath(item.path);
            if (item.from !== undefined) insidePath(item.from);
            const diff = await this.#diffFallback(
              where,
              item.path,
              item.from,
              committed,
            );
            results[key] = { ok: true, diff };
          } catch (error) {
            if (
              error instanceof Refusal &&
              error.problem.code === "stale_comparison"
            )
              throw error;
            results[key] = {
              ok: false,
              code:
                error instanceof Refusal ? error.problem.code : "git_failed",
              message: error instanceof Error ? error.message : String(error),
            };
          }
        }),
      );
    }
    return { results };
  }

  async #diffFallback(
    where: BoundCheckout,
    path: string,
    from?: string,
    committed?: string,
  ): Promise<WorkspaceDiffView> {
    if (where.repository === false)
      throw new Refusal("not_a_repository", "No repository here");
    if (committed !== undefined)
      return committedDiff(
        where,
        this.#deps.settings?.get(where.key),
        committed,
        path,
        from,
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
    // `workspaceFile` validates the root directory and permissions directly, saving a round-trip.
    return this.#file(
      await this.#where(taskId, directoryId, { probe: false }),
      path,
      { image },
    );
  }

  async save(
    owner: Owner,
    path: string,
    version: string,
    text: string,
    directoryId?: string,
  ): Promise<WorkspaceFileView> {
    insidePath(path);
    return this.#file(
      await this.#where(owner, directoryId, { probe: false }),
      path,
      {
        save: { version, text },
      },
    );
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
    return this.#exclusive(where, () => this.#commit(where, taskId, words));
  }

  async #commit(where: BoundCheckout, taskId: string, words: string) {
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

  async #probe(where: BoundCheckout): Promise<void> {
    if (!where.machine.workspace || where.repository !== undefined) return;
    const reply = checked(
      await where.machine.workspace({
        op: "workspace",
        root: where.path,
        scope: where.scope,
      }),
    );
    if (!("root" in reply))
      throw new Refusal("no_workspace", "This workspace is unavailable");
    where.repository = reply.git;
  }

  async #where(
    owner: Owner,
    directoryId?: string,
    options: { probe?: boolean } = {},
  ): Promise<BoundCheckout> {
    const projects = this.#deps.projects();
    const projectOf = (id: string | null | undefined) =>
      id === null || id === undefined
        ? undefined
        : projects.find((one) => one.id === id);
    const dirsOf = (one: ProjectOnMachine | undefined) =>
      one === undefined
        ? []
        : [
            ...one.directories,
            ...(one.checkouts?.map((c) => c.directory) ?? []),
          ];
    const directoryOf = (project: ProjectOnMachine | undefined, id: string) =>
      dirsOf(project).find((one) => one.id === id) ??
      projects.flatMap((one) => dirsOf(one)).find((one) => one.id === id);
    const unavailable = () =>
      new Refusal("no_workspace", "This workspace is unavailable");
    let project: ProjectOnMachine;
    let directory: {
      id: string;
      machineId: string;
      path: string;
      gitDefaultBranch?: string | null;
    };
    let path: string;
    let agents: string[];
    let base: string | null = null;
    let explicitBase = false;
    const same = (one: ProjectOnMachine | undefined, id: string) =>
      one !== undefined && dirsOf(one).some((held) => held.id === id);
    if (typeof owner === "string") {
      const task = this.#deps.tasks().find((one) => one.id === owner);
      if (!task) throw new Refusal("no_task", "No such task");
      const holder = projectOf(task.projectId);
      const first = task.workspaces[0]?.directoryId;
      // A task with no workspace row (a note with a project, before a run wrote one) works in the
      // first directory its project lists.
      const id = directoryId ?? first ?? dirsOf(holder)[0]?.id;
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
      if (id === first && task.baseBranch) {
        base = task.baseBranch;
        explicitBase = true;
      } else if (bound?.baseSync?.upstream) {
        base = bound.baseSync.upstream;
      } else if (bound?.baseRef) {
        base = bound.baseRef;
      }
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
      )
        throw unavailable();
      const id = directoryId ?? chat.directoryIds[0];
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
    const matchedCheckout = project.checkouts?.find(
      (one) => one.directory.id === directory.id,
    );
    const matchedRepo = matchedCheckout?.repoId
      ? project.repos?.find((one) => one.id === matchedCheckout.repoId)
      : undefined;
    const rawDefault =
      matchedRepo?.defaultBranch ?? directory.gitDefaultBranch ?? null;
    const checkoutRemote = matchedCheckout?.remoteName || "origin";
    const defaultBranch =
      rawDefault === null
        ? null
        : matchedCheckout !== undefined &&
            checkoutRemote !== "origin" &&
            !rawDefault.startsWith(`${checkoutRemote}/`)
          ? `${checkoutRemote}/${rawDefault}`
          : rawDefault;
    const machine = this.#deps.machineOf(directory.machineId);
    const scope = JSON.stringify([owner, directory.id, directory.machineId]);
    const where: BoundCheckout = {
      remoteName: checkoutRemote,
      key: "workspace.compare." + JSON.stringify([project.id, directory.id]),
      base,
      defaultBranch,
      explicitBase,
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
      where.machine = {
        ...machine,
        git: (args, cwd, what, limitMs) =>
          machine.git(["--literal-pathspecs", ...args], cwd, what, limitMs),
      };
      if (options.probe !== false) await this.#probe(where);
    }
    return where;
  }
}
