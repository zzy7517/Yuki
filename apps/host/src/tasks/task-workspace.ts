/** One panel for task checkouts and the directories of ordinary conversations.
 * Resolve the binding on every call. The wire never supplies a machine or a root. */
import { validWorkspacePath } from "@yuki/reposcan/workspace-file";
import { Refusal } from "@yuki/host-core/wire";
import {
  type WorkspaceOpError,
  type WorkspacePullRequestDiffReply,
  canonicalReviewUrl,
  diffBatchKey,
} from "@yuki/reposcan/workspace-ops";
import { sanitizeSecretText } from "../redact";
import {
  type BoundCheckout,
  type TaskWorkspaceDeps,
  WorkspaceBindings,
  type Owner,
  checked,
} from "./workspace-bindings";
import {
  type TaskWorkspacePullRequestResult,
  type WorkspaceStatusView,
  type TaskWorkspacePullRequestDetailsResult,
  type WorkspaceDiffView,
  type TaskWorkspaceDiffBatchItem,
  type TaskWorkspaceDiffBatchResult,
  type TaskWorkspaceDiffBatchEntry,
  type WorkspaceDiffLine,
  type WorkspaceFileView,
  type TaskWorkspaceTreeResult,
  type WorkspaceSearch,
  type WorkspaceSearchResult,
  validWorkspaceSearch,
  type TaskWorkspaceCommitResult,
} from "@yuki/client-contracts";
import {
  remoteRefs,
  refreshComparisonRemote,
  compareCheckout,
  committedDiff,
} from "./workspace-comparison";
import {
  isRepository,
  readCheckoutStatus,
  readCheckoutDiff,
  readCheckoutEntry,
  requireRepository,
  type Checkout,
  commitAll,
} from "./workspace-git";
import { readWorkspaceFile, listFiles } from "./workspace-files";

function insidePath(path: string): void {
  if (!validWorkspacePath(path)) {
    throw new Refusal("bad_path", "Invalid workspace path");
  }
}

function opRefusal(
  code: WorkspaceOpError,
  detail?: string,
  path?: string,
  warn?: (message: string) => void,
): Refusal {
  if (code === "no_workspace") {
    return new Refusal("no_workspace", "This workspace is unavailable");
  }
  if (code === "not_a_repository") {
    return new Refusal("not_a_repository", "No repository here");
  }
  if (code === "bad_path") {
    return new Refusal("bad_path", "Invalid workspace path");
  }
  if (code === "stale_comparison") {
    return new Refusal("stale_comparison", "Refresh the comparison");
  }
  if (code === "no_such_change") {
    return new Refusal(
      "no_such_change",
      "that file has no change to read in the task's workspace",
      path !== undefined && path !== "" ? { path } : undefined,
    );
  }
  if (code === "git_failed") {
    if (detail !== undefined && detail !== "") {
      warn?.(`[taskWorkspace] git_failed: ${sanitizeSecretText(detail)}`);
    }
    return new Refusal("git_failed", "Could not read git status.");
  }
  return new Refusal(code, `Workspace operation failed: ${code}`);
}

/** A task's workspace, as the panel asks of it. */
const PR_CACHE_TTL_MS = 60_000;
const PR_CACHE_EMPTY_TTL_MS = 15_000;
const PR_CACHE_MAX = 64;
const prCacheKey = (
  where: BoundCheckout,
  branch: string,
  linkedUrl?: string,
): string =>
  JSON.stringify([
    where.machineId,
    where.path,
    where.remoteName,
    where.canonicalKey,
    branch,
    linkedUrl,
  ]);

const prBinding = (
  where: BoundCheckout,
): {
  canonicalKey?: string;
  remoteName?: string;
  root: string;
  scope: string;
} => ({
  root: where.path,
  scope: where.scope,
  ...(where.remoteName !== undefined && where.remoteName !== ""
    ? { remoteName: where.remoteName }
    : {}),
  ...(where.canonicalKey !== undefined && where.canonicalKey !== ""
    ? { canonicalKey: where.canonicalKey }
    : {}),
});

export class TaskWorkspace {
  readonly #deps: TaskWorkspaceDeps;
  readonly #bindings: WorkspaceBindings;
  readonly #warn: (message: string) => void;
  readonly #busyWorkspaces = new Set<string>();
  readonly #prCache = new Map<
    string,
    { result: Promise<TaskWorkspacePullRequestResult>; expiresAt: number }
  >();

  constructor(deps: TaskWorkspaceDeps) {
    this.#deps = deps;
    this.#bindings = new WorkspaceBindings(deps);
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
    const where = await this.#bindings.resolve(taskId, directoryId, {
      probe: false,
    });
    return this.#statusFast(where, refreshRemote);
  }

  // One entry serves all readers, both while the CLI is running and during its TTL.
  #rememberPr(
    key: string,
    read: Promise<TaskWorkspacePullRequestResult>,
  ): { result: Promise<TaskWorkspacePullRequestResult>; expiresAt: number } {
    const settle = async (): Promise<TaskWorkspacePullRequestResult> => {
      const reply = await read;
      const latest = this.#prCache.get(key);
      // A refresh or creation supersedes this lookup, including an explicit null.
      if (latest !== entry) {
        return latest?.result ?? { pullRequest: null };
      }
      latest.expiresAt =
        Date.now() +
        (reply.pullRequest ? PR_CACHE_TTL_MS : PR_CACHE_EMPTY_TTL_MS);
      return reply;
    };
    const entry = { result: settle(), expiresAt: Infinity };
    this.#prCache.delete(key);
    this.#prCache.set(key, entry);
    while (this.#prCache.size > PR_CACHE_MAX) {
      const oldest = this.#prCache.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.#prCache.delete(oldest);
    }
    return entry;
  }

  /**
   * Non-blocking, TTL-cached lookup of a saved link or the workspace's current PR/MR.
   * Never throws on missing CLI/network/remote capability; returns `{ pullRequest: null }`.
   */
  async pullRequest(
    owner: Owner,
    directoryId?: string,
    options: { branch?: string; linkedUrl?: string; refresh?: boolean } = {},
  ): Promise<TaskWorkspacePullRequestResult> {
    const where = await this.#bindings.resolve(owner, directoryId, {
      probe: false,
    });
    if (where.repository === false || !where.machine.workspacePullRequest) {
      return { pullRequest: null };
    }
    const branch = (options.branch?.trim() ?? "") || "";
    const { linkedUrl } = options;
    const cacheKey = prCacheKey(where, branch, linkedUrl);
    const cached = this.#prCache.get(cacheKey);
    if (options.refresh !== true && cached && cached.expiresAt > Date.now()) {
      return cached.result;
    }
    const lookup = async (): Promise<TaskWorkspacePullRequestResult> => {
      try {
        const reply = await where.machine.workspacePullRequest?.({
          ...prBinding(where),
          ...(branch ? { branch } : {}),
          ...(linkedUrl !== undefined ? { linkedUrl } : {}),
        });
        // An older daemon ignores linkedUrl and may return the current branch instead.
        const pr = reply?.pullRequest;
        if (
          linkedUrl !== undefined &&
          pr &&
          (canonicalReviewUrl(pr.url) !== linkedUrl ||
            !linkedUrl.endsWith(`/${pr.number}`))
        ) {
          return { pullRequest: null };
        }
        return reply ?? { pullRequest: null };
      } catch {
        return { pullRequest: null };
      }
    };
    return this.#rememberPr(cacheKey, lookup()).result;
  }

  /** Use the checkout only to choose the machine and CLI environment, never as the diff source. */
  async pullRequestDiff(
    taskId: string,
    url: string,
    directoryId?: string,
  ): Promise<WorkspacePullRequestDiffReply> {
    const where = await this.#bindings.resolve(taskId, directoryId, {
      probe: false,
    });
    if (!where.machine.workspacePullRequestDiff) {
      return { error: "unsupported" };
    }
    const reply = await where.machine.workspacePullRequestDiff({
      root: where.path,
      url,
    });
    if ("error" in reply) {
      return reply;
    }
    if (reply.url !== url || !Array.isArray(reply.diffs)) {
      return { error: "unavailable" };
    }
    return reply;
  }

  /** The open checks panel needs a fresh read and distinguishes failure from a missing PR. */
  async pullRequestDetails(
    owner: Owner,
    branch: string,
    directoryId?: string,
  ): Promise<TaskWorkspacePullRequestDetailsResult> {
    const where = await this.#bindings.resolve(owner, directoryId, {
      probe: false,
    });
    return this.review(where, branch);
  }

  async review(
    where: BoundCheckout,
    branch: string,
    delivery = false,
  ): Promise<TaskWorkspacePullRequestDetailsResult> {
    const unavailable = { details: null, error: "unavailable" } as const;
    if (where.repository === false) {
      return { details: null };
    }
    try {
      const reply = await where.machine.workspacePullRequestDetails?.({
        ...prBinding(where),
        branch,
        ...(delivery ? { delivery: true } : {}),
      });
      return reply ?? unavailable;
    } catch {
      return unavailable;
    }
  }

  async #exclusive<T>(
    where: BoundCheckout,
    work: () => Promise<T>,
  ): Promise<T> {
    const key = JSON.stringify([where.machineId, where.path]);
    if (this.#busyWorkspaces.has(key)) {
      throw new Refusal(
        "git_in_progress",
        "Workspace Git operation in progress",
      );
    }
    this.#busyWorkspaces.add(key);
    try {
      return await work();
    } finally {
      this.#busyWorkspaces.delete(key);
    }
  }

  async setComparison(
    owner: Owner,
    directoryId?: string,
    branch?: string,
  ): Promise<WorkspaceStatusView> {
    const where = await this.#bindings.resolve(owner, directoryId);
    const settings = this.#deps.settings;
    if (!settings || where.repository === false) {
      throw new Refusal("not_a_repository", "No repository here");
    }
    if (branch !== undefined) {
      const remote = await remoteRefs(where);
      if (!remote.refs.has(branch)) {
        throw new Refusal("bad_args", "Unknown remote branch");
      }
    }
    settings.set(where.key, branch ?? null);
    return this.#statusFast(where, false);
  }

  #comparisonOptions(where: BoundCheckout) {
    const saved = this.#deps.settings?.get(where.key);
    return {
      root: where.path,
      scope: where.scope,
      base: where.base,
      ...(where.remoteName !== undefined && where.remoteName !== ""
        ? { remoteName: where.remoteName }
        : {}),
      defaultBranch: where.defaultBranch ?? null,
      ...(where.explicitBase === true ? { explicitBase: true } : {}),
      ...(where.taskBranchPrefix !== undefined
        ? { taskBranchPrefix: where.taskBranchPrefix }
        : {}),
      ...(typeof saved === "string" ? { savedComparison: saved } : {}),
    };
  }

  async #statusFast(
    where: BoundCheckout,
    refreshRemote: boolean,
  ): Promise<WorkspaceStatusView> {
    if (where.machine.workspaceStatus && !this.#deps.read) {
      const reply = await where.machine.workspaceStatus({
        ...this.#comparisonOptions(where),
        ...(refreshRemote ? { refreshRemote: true } : {}),
      });
      if (reply !== undefined) {
        if ("error" in reply) {
          throw opRefusal(reply.error, reply.detail, undefined, this.#warn);
        }
        return reply.status;
      }
    }
    await this.#bindings.probe(where);
    return this.#status(where, refreshRemote);
  }

  async #status(
    where: BoundCheckout,
    refreshRemote: boolean,
  ): Promise<WorkspaceStatusView> {
    if (where.repository === false) {
      return {
        path: where.path,
        isGit: false,
        branch: null,
        changes: [],
        plus: 0,
        minus: 0,
        truncated: false,
      };
    }
    const saved = this.#deps.settings?.get(where.key);
    let prefetched: "fetched" | "failed" | undefined;
    if (
      refreshRemote &&
      (where.repository === true || (await isRepository(where)))
    ) {
      prefetched = await refreshComparisonRemote(where, saved);
    }
    const status = await readCheckoutStatus(where);
    if (status.isGit === true) {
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
    if (from !== undefined) {
      insidePath(from);
    }
    const where = await this.#bindings.resolve(taskId, directoryId, {
      probe: false,
    });
    if (where.machine.workspaceDiff && !this.#deps.read) {
      const reply = await where.machine.workspaceDiff({
        ...this.#comparisonOptions(where),
        path,
        ...(from !== undefined ? { from } : {}),
        ...(committed !== undefined ? { committed } : {}),
      });
      if (reply !== undefined) {
        if ("error" in reply) {
          throw opRefusal(reply.error, reply.detail, path, this.#warn);
        }
        return reply.diff;
      }
    }
    await this.#bindings.probe(where);
    return this.#diffFallback(where, path, from, committed);
  }

  /** Multi-file batch diff for the "View all" waterfall tab; 1 RTT on capable daemons. */
  async diffBatch(
    owner: Owner,
    items: readonly TaskWorkspaceDiffBatchItem[],
    directoryId?: string,
    committed?: string,
  ): Promise<TaskWorkspaceDiffBatchResult> {
    const where = await this.#bindings.resolve(owner, directoryId, {
      probe: false,
    });
    if (items.length === 0) {
      return { results: {} };
    }
    if (where.machine.workspaceDiffBatch && !this.#deps.read) {
      const reply = await where.machine.workspaceDiffBatch({
        ...this.#comparisonOptions(where),
        items,
        ...(committed !== undefined ? { committed } : {}),
      });
      if (reply !== undefined) {
        if ("error" in reply) {
          throw opRefusal(reply.error, reply.detail, undefined, this.#warn);
        }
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
          ...(reply.truncated === true ? { truncated: true } : {}),
        };
      }
    }
    await this.#bindings.probe(where);
    if (where.repository === false) {
      throw new Refusal("not_a_repository", "No repository here");
    }
    const results: Record<string, TaskWorkspaceDiffBatchEntry> = {};
    const limit = 4;
    for (let at = 0; at < items.length; at += limit) {
      const slice = items.slice(at, at + limit);
      await Promise.all(
        slice.map(async (item) => {
          const key = diffBatchKey(item.path, item.from);
          try {
            insidePath(item.path);
            if (item.from !== undefined) {
              insidePath(item.from);
            }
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
            ) {
              throw error;
            }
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
    if (where.repository === false) {
      throw new Refusal("not_a_repository", "No repository here");
    }
    if (committed !== undefined) {
      return committedDiff(
        where,
        this.#deps.settings?.get(where.key),
        committed,
        path,
        from,
      );
    }
    const head = await readCheckoutDiff(where, path, from);
    if (head !== undefined) {
      return head;
    }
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
    if (read.kind === "missing") {
      throw new Refusal(
        "no_such_change",
        "that file is not in the task's workspace",
        { path },
      );
    }
    if (read.kind === "binary") {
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
    }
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
      await this.#bindings.resolve(taskId, directoryId, { probe: false }),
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
    const where = await this.#bindings.resolve(owner, directoryId, {
      probe: false,
    });
    if (where.readOnly === true) {
      throw new Refusal("read_only", "Bug Review workspace is read-only");
    }
    return this.#file(where, path, { save: { version, text } });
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
      if ("file" in answer) {
        return answer.file;
      }
      throw new Refusal("file_io", "No file returned");
    }
    if (options.save) {
      throw new Refusal("read_only", "Upgrade the remote program to save");
    }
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
    return listFiles(await this.#bindings.resolve(taskId, directoryId));
  }

  async search(
    owner: Owner,
    search: WorkspaceSearch,
    directoryId?: string,
  ): Promise<WorkspaceSearchResult> {
    if (!validWorkspaceSearch(search)) {
      throw new Refusal("bad_args", "Invalid workspace search");
    }
    const where = await this.#bindings.resolve(owner, directoryId, {
      probe: false,
    });
    if (where.machine.workspace) {
      const reply = checked(
        await where.machine.workspace({
          op: "workspace",
          root: where.path,
          scope: where.scope,
          search,
        }),
      );
      if ("search" in reply) {
        return reply.search;
      }
      // Older daemons treat a request without a file path as a root probe.
    }
    throw new Refusal(
      "unsupported",
      "Upgrade the remote program to search files",
    );
  }

  /** Commit everything the workspace holds, with the message given. */
  async commit(
    taskId: string,
    message: string,
    directoryId?: string,
  ): Promise<TaskWorkspaceCommitResult> {
    const words = message.trim();
    if (words === "") {
      throw new Refusal("empty_message", "a commit needs its message");
    }
    if (words.length > 10_000) {
      throw new Refusal(
        "message_too_long",
        "that commit message is too long to send",
      );
    }
    const where = await this.#bindings.resolve(taskId, directoryId);
    if (where.readOnly === true) {
      throw new Refusal("read_only", "Bug Review workspace is read-only");
    }
    if (where.repository === false) {
      throw new Refusal("not_a_repository", "No repository here");
    }
    return this.#exclusive(where, () => this.#commit(where, taskId, words));
  }

  async #commit(
    where: BoundCheckout,
    taskId: string,
    words: string,
  ): Promise<{ commit: string }> {
    const commit = await commitAll(where, words);
    if (
      this.#deps.tasks().find((one) => one.id === taskId)?.workspaceMode ===
      "worktree"
    ) {
      await where.machine.checkpoint?.(where.path).catch((error) => {
        // A failed checkpoint cannot undo a Git commit or justify committing it twice.
        this.#warn(
          "[tasks] could not checkpoint the committed workspace: " +
            String(error),
        );
      });
    }
    return { commit };
  }

  /** The binding of a task or conversation, resolved as every call resolves it. */
  async where(
    owner: Owner,
    directoryId?: string,
    options?: { probe?: boolean },
  ): Promise<BoundCheckout> {
    const where = await this.#bindings.resolve(owner, directoryId, options);
    return where;
  }
}
export type {
  BoundCheckout,
  Owner,
  TaskWorkspaceDeps,
} from "./workspace-bindings";
