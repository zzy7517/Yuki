/** Which program is asking: the two differ by where a page reads git's own words. */
export type Build = "host" | "remote";

/**
 * Git's answer to a question: its stdout when it did as asked, else how it did not — there is
 * no git to run, it did not answer in time, or it answered and not as asked — with what it said,
 * or what was asked of it, for the log (`said`).
 */
export type GitReply =
  | { readonly ok: true; readonly stdout: string }
  | {
      readonly ok: false;
      readonly exitCode?: number;
      readonly why: "missing" | "timeout" | "refused";
      readonly said: string;
    };

/**
 * How git is asked on this machine: the one thing each program gives of its own. `what` is the
 * question, for what is said of it in the log when git itself said nothing. A question is asked
 * in `cwd`, as `git -C <cwd> <args>`, with no shell between.
 */
export interface GitRunner {
  readonly build: Build;
  /** Optional custom git executable path (used by tests or custom installations). */
  readonly gitProgram?: string | undefined;
  /** Optional timeout budget (ms) for streaming individual git blobs (`git cat-file blob`). */
  readonly blobTimeoutMs?: number | undefined;
  ask(args: readonly string[], cwd: string, what: string): Promise<GitReply>;
}

/** Worktree lifecycle requests shared by native Git and LayerFS checkouts. */
export interface WorktreeInput {
  readonly projectPath: string;
  readonly projectId: string;
  readonly number: number;
  /** First choice for a fresh branch, never an existing branch to check out. */
  readonly branchName?: string | undefined;
  /** Names held by other tasks, including those without a local Git ref. */
  readonly reservedBranches?: readonly string[] | undefined;
  /** Identity of a same-machine upstream task, independent of its branch spelling. */
  readonly baseTaskNumber?: number | undefined;
  /** Where worktrees live: `<root>/task-<N>`, and `task-<N>-<mark>` for a later project. */
  readonly root: string;
  /**
   * The task's first project. Another project of the same number takes
   * `task-<N>-<the project's mark>`. Absent is the first.
   */
  readonly primary?: boolean | undefined;
  /**
   * A worktree an earlier run left at this path. Used while it is still a checkout,
   * including one made under `<root>/<project id>/task-<N>`. Absent allocates a new directory.
   */
  readonly place?: string | null | undefined;
  /**
   * The branch or commit the worktree starts at, as the task named it (`#N` already resolved to
   * that task's branch). Absent resolves the project's default remote branch (or checkout HEAD
   * when no default remote baseline exists).
   */
  readonly base?: string | null | undefined;
  /**
   * Project-configured default branch name (e.g. `main`, `develop`, or `origin/main`), preferred
   * ahead of `origin/HEAD` / `origin/main` / `origin/master` when `base` is omitted.
   */
  readonly defaultBranch?: string | null | undefined;
  /** The remote bound to this machine's checkout, if any. */
  readonly remoteName?: string;
  /**
   * The branch an earlier run of this task made its worktree on, when its worktree is gone
   * (finished work, and the task brought back): it is made again on it. Absent, the task's
   * first run: the branch is the first of its names that no other task has.
   */
  readonly known?: string | null | undefined;
}

export type WorktreeBaseSyncStatus =
  | "fast_forwarded"
  | "up_to_date"
  | "cached_remote"
  | "local_ahead"
  | "no_upstream"
  | "fixed";

/**
 * Result of resolving and fast-forward-checking the base branch when creating a new task worktree.
 * Only produced on first-time worktree creation, never when reusing an existing checkout or branch.
 */
export interface WorktreeBaseSync {
  readonly status: WorktreeBaseSyncStatus;
  /** The resolved base ref (e.g. `upstream/develop`, `develop`, `v1.0`), or null on detached HEAD. */
  readonly baseRef: string | null;
  /** Local branch name when starting from a local branch. */
  readonly localBranch?: string | undefined;
  /** Tracked remote branch (`<remote>/<branch>`) when an upstream was consulted. */
  readonly upstream?: string | undefined;
  /** The commit OID the new worktree HEAD starts from. */
  readonly startCommit: string;
  /** The commit OID before fast-forwarding, when `status === "fast_forwarded"`. */
  readonly previousCommit?: string | undefined;
  /** Clear explanation of how the starting commit was chosen. */
  readonly note: string;
}

export interface Worktree {
  /** The worktree's root: the path the task shows and the next run finds. */
  readonly path: string;
  /** Where the session works: the worktree's root, or the same subdirectory the project is in. */
  readonly cwd: string;
  readonly branch: string;
  /** Made by this call, and not found from an earlier run. */
  readonly created: boolean;
  readonly layerfs?: true;
  /**
   * Made from the project's checkout though the task named a base: the base was a task's branch
   * (`baseTaskNumber` or a legacy task reference) that is no longer in the repository — taken with its worktree once its work
   * landed (`cleanup.ts`, `deleteMergedBranch`), or by hand — and the checkout is where that work
   * is now. Said so the task's timeline can say it; any other base that is not there is refused.
   */
  readonly baseGone?: true | undefined;
  /** How the starting commit was resolved and synced on first-time creation. */
  readonly baseSync?: WorktreeBaseSync | undefined;
}

export interface TakingInput {
  readonly path: string;
  /**
   * The project's checkout: git is asked there to take the worktree away, and the base is read
   * there. Left out, or not there, git is asked from within the worktree (a leftover's).
   */
  readonly projectPath?: string | undefined;
  /** The branch the worktree is on, to go with it when `deleteBranch` is set. */
  readonly branch?: string | null | undefined;
  /** What "landed" is measured against: the base the task named; absent is the checkout's HEAD. */
  readonly base?: string | null | undefined;
  /** Take it away though it has work not committed. */
  readonly discardChanges?: boolean | undefined;
  /**
   * Delete the branch with the worktree, when every commit of it is in its base. It is git's safe
   * delete (`-d`), so a branch that is not merged, or that another worktree is on, is kept.
   */
  readonly deleteBranch?: boolean | undefined;
  /**
   * Refuse removal when ignored files at risk exist or the ignored-file scan cannot confirm safety.
   * Defaults to `false` for backward compatibility.
   */
  readonly keepIgnoredFiles?: boolean | undefined;
}

/** What became of taking a worktree away. A question git did not answer is thrown (`WorktreeFailure`). */
export type WorktreeTaking =
  | {
      readonly result: "removed";
      /** The branch went with it, was kept (git's own refusal: not merged, or another worktree's), or was not asked for. */
      readonly branch: "deleted" | "kept" | "none";
    }
  | { readonly result: "kept"; readonly why: "uncommitted" | "ignored-files" }
  | { readonly result: "absent" };
