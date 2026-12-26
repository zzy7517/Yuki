/*
 * A task's worktree, made: the rules both programs apply — the host on its own machine
 * (`apps/host/src/tasks/workspace.ts`) and the remote program on a machine reached over ssh
 * (`apps/remote/src/daemon/services.ts`) — where each had a copy, line for line, and the two had
 * drifted.
 *
 * What is here is the knowledge: the branch a worktree is made on (`branches.ts`), the git
 * command each step runs, how its answer is read and which way a refusal went (a branch another
 * worktree has, a base that is not there, anything else), and the sentence a page reads a
 * failure by, with git's own words apart for the log. What is not here is how a git process is
 * started on a machine: that is the runner handed in (`GitRunner`), the host's `execFile` and the
 * remote program's process group each staying where it is. The worktree lives outside the
 * project, under the root given (`<root>/task-<number>`, or `task-<number>-<mark>` for
 * another project of the same task): the project's `git status`
 * stays clean, the path is a function of the task (so a rerun finds its way back to the same
 * files), and it stays while the task is open, since it holds the work that is being reviewed; a
 * finished, archived or deleted task's clean worktree is removed, the branch always staying, for
 * it holds the commits and a task brought back makes its worktree again from it — which is
 * `cleanup.ts` now, with what else is read of a worktree and asked of its taking away. A task in
 * `local` mode works in the project's directory itself, and is not here.
 *
 * Git runs in a child process. A failure is a sentence for the task timeline: the project's path and
 * git's own words are for the log, since a page shows a failure only when it is a sentence (the
 * client's `services/problem-text.ts`). A git that is not there is said to be that.
 *
 * The two programs did not say quite the same of a failure, nor read git's answer of whether a
 * directory is in a work tree the same way, and both are one now. Of the build is where a page
 * reads git's own words (`WORDS`) alone.
 */
import {
  hasLayer,
  layerDependency,
  layerPaths,
  LayerRecoveryError,
  prepareLayer,
} from "./layerfs";
import { mkdir, readdir, rmdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  branchNames,
  branchOf,
  isTaskBranchName,
  isValidTaskBranchName,
  taskBranchCandidates,
  taskNumberFromBranch,
  taskNumberIn,
  worktreeDirName,
} from "./branches";
import { isWorktreeCheckout } from "./markers";
import {
  classifyRemoteGitFailure,
  classifyRemoteGitOutput,
  isValidBranchRef,
  nonInteractiveRemoteGitArgs,
} from "./remote-git";

/** Which program is asking: the two differ by where a page reads git's own words. */
export type Build = "host" | "remote";

/** Where a page reads git's words of a worktree that was not made: the host puts them there (`tasks/runner.ts`), or the SSH host's Details. */
const WORDS: Readonly<Record<Build, string>> = {
  host: "Git's own words are in the host's log.",
  remote: "Git's own words are in the SSH host's Details.",
};

/** A git that answered, and not with what was asked of it. */
const refused = (build: Build): string =>
  `Git did not do what the worktree needed. ${WORDS[build]}`;

/**
 * What a failure says, the same on any machine: what it means for the task, and what is to be
 * done. (The remote program said less of each — that the directory is not there, that the project
 * is no repository, that git is not installed — and the host's git, stopped for its time running
 * out, was said to be one that refused.)
 */
const DIRECTORY_MISSING =
  "The project's directory is not there, so the task's worktree could not be made.";
const NO_REPOSITORY =
  "The project is not a git repository, so its tasks can only run in local mode.";
const NOT_A_CHECKOUT =
  "The task's worktree directory is already there and is not a checkout, and it holds files, so it was left in place.";
const GIT_MISSING =
  "Git is not installed on this machine, so the worktree could not be made: install git, or let the task work in the project's directory.";
/** Told apart from any other refusal: the repository is not what did not answer. */
const GIT_TIMED_OUT = "Git did not answer in time.";

/** Every name the task's branch could take is another worktree's: the first of them is named, with where git's words are. */
const namesTaken = (build: Build, names: readonly string[]): string =>
  `Every name this task's branch could take is taken by other worktrees of the repository, ${names[0]} with them. ${WORDS[build]}`;

/** What git says of a directory that is in no work tree (it refuses, saying so). */
const NOT_A_REPOSITORY = /not a git repository/i;
/** What git says of a branch that is checked out in another worktree. */
const TAKEN = /is already used by worktree at/;
/** What git says of a base that is not in the repository. */
const NO_BASE =
  /not a valid object name|unknown revision|invalid reference|not a tree|bad revision|unknown commit/;
/** Control characters that must never appear in a ref or remote argument. */
const CONTROL = /[\u0000-\u001f\u007f]/;

/**
 * Why the worktree could not be made or taken away. `message` is a sentence for a task's
 * timeline, written to the rule a page reads a failure by (the client's
 * `services/problem-text.ts`: it starts with a letter, and holds no path, no code and nothing git
 * said); `said` is what git said, or what was asked of it, for the host's log, and on an SSH
 * machine for that host's Details.
 */
export class WorktreeFailure extends Error {
  constructor(
    message: string,
    readonly said: string,
  ) {
    super(message);
    this.name = "WorktreeFailure";
  }
}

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

/** Only show-ref's explicit negative answer means a task branch is gone. */
export async function taskBranchExists(
  runner: GitRunner,
  cwd: string,
  branch: string,
): Promise<boolean> {
  return refExists(runner, cwd, `refs/heads/${branch}`);
}

/** The failure of a question git did not answer as asked, in the sentence of its kind. */
export function failed(
  runner: GitRunner,
  answer: Extract<GitReply, { ok: false }>,
): WorktreeFailure {
  return new WorktreeFailure(
    answer.why === "missing"
      ? GIT_MISSING
      : answer.why === "timeout"
        ? GIT_TIMED_OUT
        : refused(runner.build),
    answer.said,
  );
}

/**
 * Why git would not add the worktree, in a sentence for the timeline that says which of the
 * ways it went: the branch is another worktree's; what the worktree starts at is not there; or
 * anything else. Git's own words stay for the log and the Details.
 */
function refusedBy(
  runner: GitRunner,
  answer: Extract<GitReply, { ok: false }>,
  made: { branch: string; base: string | undefined },
): WorktreeFailure {
  const words = WORDS[runner.build];
  if (TAKEN.test(answer.said))
    return new WorktreeFailure(
      `The branch ${made.branch} is checked out in another worktree of the repository, so this task's could not be made on it. ${words}`,
      answer.said,
    );
  if (made.base !== undefined && NO_BASE.test(answer.said))
    return new WorktreeFailure(
      `The worktree could not be made: what it starts at, ${made.base}, is not in the repository. ${words}`,
      answer.said,
    );
  return failed(runner, answer);
}

export const isDirectory = async (path: string): Promise<boolean> =>
  (await stat(path).catch(() => undefined))?.isDirectory() === true;

const directoryIsEmpty = async (path: string): Promise<boolean> =>
  (await readdir(path)).length === 0;

/** A checkout of its own: validated `.git` directory or linked `.git` file (never an empty `.git`). */
const isCheckout = (path: string): boolean => isWorktreeCheckout(path);

/** `task-<N>` for the task's first project; `task-<N>-<mark>` for another project of that number. */
function worktreePath(
  root: string,
  number: number,
  projectId: string,
  primary: boolean,
): string {
  return join(root, worktreeDirName(number, projectId, primary));
}

interface ResolvedBase {
  readonly start: string;
  readonly sync: WorktreeBaseSync;
}

/** Check whether a full ref name exists in the repository; only exit 1 means absent. */
async function refExists(
  runner: GitRunner,
  cwd: string,
  ref: string,
): Promise<boolean> {
  const result = await runner.ask(
    ["show-ref", "--verify", "--quiet", ref],
    cwd,
    `could not read ${ref} (show-ref --verify --quiet)`,
  );
  if (result.ok) return true;
  if (result.why === "refused" && result.exitCode === 1) return false;
  throw failed(runner, result);
}

/** Resolve a ref or revision expression to a commit OID; undefined if it does not resolve to one. */
async function resolveCommit(
  runner: GitRunner,
  cwd: string,
  spec: string,
): Promise<string | undefined> {
  const result = await runner.ask(
    [
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      `${spec}^{commit}`,
    ],
    cwd,
    `could not resolve ${spec} (rev-parse --verify)`,
  );
  if (result.ok) {
    const oid = result.stdout.trim();
    return oid === "" ? undefined : oid;
  }
  if (result.why === "refused" && result.exitCode === 1) return undefined;
  throw failed(runner, result);
}

/** Read a single git config value; undefined when the key is unset. */
async function configGet(
  runner: GitRunner,
  cwd: string,
  key: string,
): Promise<string | undefined> {
  const result = await runner.ask(
    ["config", "--get", "--", key],
    cwd,
    `could not read git config ${key}`,
  );
  if (result.ok) {
    const value = result.stdout.trim();
    return value === "" ? undefined : value;
  }
  if (result.why === "refused" && result.exitCode === 1) return undefined;
  throw failed(runner, result);
}

/** Non-interactive git `-c` flags for `git fetch`, preserving user GIT_SSH_COMMAND / core.sshCommand. */
async function remoteFetchGitArgs(
  runner: GitRunner,
  cwd: string,
): Promise<string[]> {
  const configured = await configGet(runner, cwd, "core.sshCommand");
  return nonInteractiveRemoteGitArgs(configured);
}

/** Whether `ancestor` is an ancestor of `descendant` (equal commits also count). */
async function isAncestor(
  runner: GitRunner,
  cwd: string,
  ancestor: string,
  descendant: string,
): Promise<boolean> {
  const result = await runner.ask(
    ["merge-base", "--is-ancestor", ancestor, descendant],
    cwd,
    `could not compare ${ancestor} and ${descendant} (merge-base --is-ancestor)`,
  );
  if (result.ok) return true;
  if (result.why === "refused" && result.exitCode === 1) return false;
  throw failed(runner, result);
}

/**
 * Fetch a single remote branch directly into its `refs/remotes/...` tracking ref without touching
 * local heads, HEAD, working tree files, FETCH_HEAD, or branch tracking settings.
 */
async function fetchRemoteBranch(
  runner: GitRunner,
  cwd: string,
  remote: string,
  remoteBranch: string,
  trackingRef: string,
  branchLabel: string,
  upstreamLabel: string,
): Promise<void> {
  const words = WORDS[runner.build];
  if (
    remote === "" ||
    remote.startsWith("-") ||
    CONTROL.test(remote) ||
    !isValidBranchRef(remoteBranch) ||
    !trackingRef.startsWith("refs/remotes/") ||
    !isValidBranchRef(trackingRef.slice("refs/remotes/".length))
  ) {
    throw new WorktreeFailure(
      `Could not sync ${branchLabel} from ${upstreamLabel} before making the worktree. Check the remote and retry. ${words}`,
      `invalid remote refspec: remote=${remote} branch=${remoteBranch} tracking=${trackingRef}`,
    );
  }
  const gitConfigArgs = await remoteFetchGitArgs(runner, cwd);
  const answer = await runner.ask(
    [
      ...gitConfigArgs,
      "fetch",
      "--quiet",
      "--no-tags",
      "--no-prune",
      "--no-write-fetch-head",
      "--no-recurse-submodules",
      "--refmap=",
      "--",
      remote,
      `+refs/heads/${remoteBranch}:${trackingRef}`,
    ],
    cwd,
    `could not sync ${branchLabel} from ${upstreamLabel}`,
  );
  if (answer.ok) return;
  const kind = classifyRemoteGitFailure(answer);
  if (kind === "no_git") throw failed(runner, answer);
  if (kind === "timeout") {
    throw new WorktreeFailure(
      `Syncing ${branchLabel} from ${upstreamLabel} did not finish in time. Check remote access and retry. ${words}`,
      answer.said,
    );
  }
  if (kind === "auth") {
    throw new WorktreeFailure(
      `Authentication failed while syncing ${branchLabel} from ${upstreamLabel}. Refresh your Git credentials or SSH agent and retry. ${words}`,
      answer.said,
    );
  }
  throw new WorktreeFailure(
    `Could not sync ${branchLabel} from ${upstreamLabel} before making the worktree. Check the remote and retry. ${words}`,
    answer.said,
  );
}

/** Resolve the remote-tracking ref (`refs/remotes/...`) for a local branch's configured upstream. */
async function trackingRefOf(
  runner: GitRunner,
  cwd: string,
  localBranch: string,
  remote: string,
  remoteBranch: string,
): Promise<string> {
  const fullHead = `refs/heads/${localBranch}`;
  const answer = await runner.ask(
    ["for-each-ref", "--format=%(refname)\t%(upstream)", fullHead],
    cwd,
    `could not read upstream ref for ${localBranch}`,
  );
  if (answer.ok) {
    for (const line of answer.stdout.split("\n")) {
      const [name, upstream] = line.split("\t");
      if (name === fullHead && upstream && upstream.startsWith("refs/remotes/"))
        return upstream;
    }
  }
  return `refs/remotes/${remote}/${remoteBranch}`;
}

/**
 * Sync a local base branch with its configured upstream using `pull --ff-only` equivalence,
 * without modifying the local branch, project checkout, working tree, or tracking config.
 */
async function syncLocalBranch(
  runner: GitRunner,
  cwd: string,
  localBranch: string,
): Promise<ResolvedBase | undefined> {
  const localOid = await resolveCommit(
    runner,
    cwd,
    `refs/heads/${localBranch}`,
  );
  if (localOid === undefined) return undefined;
  const remote = await configGet(runner, cwd, `branch.${localBranch}.remote`);
  const merge = await configGet(runner, cwd, `branch.${localBranch}.merge`);
  if (
    remote === undefined ||
    merge === undefined ||
    remote === "." ||
    !merge.startsWith("refs/heads/")
  ) {
    return {
      start: localOid,
      sync: {
        status: "no_upstream",
        baseRef: localBranch,
        localBranch,
        startCommit: localOid,
        note: `Local branch ${localBranch} has no upstream tracking branch; started from local commit.`,
      },
    };
  }
  const remoteBranch = merge.slice("refs/heads/".length);
  const trackingRef = await trackingRefOf(
    runner,
    cwd,
    localBranch,
    remote,
    remoteBranch,
  );
  const upstreamLabel = trackingRef.slice("refs/remotes/".length);
  await fetchRemoteBranch(
    runner,
    cwd,
    remote,
    remoteBranch,
    trackingRef,
    localBranch,
    upstreamLabel,
  );
  const remoteOid = await resolveCommit(runner, cwd, trackingRef);
  if (remoteOid === undefined) {
    throw new WorktreeFailure(
      `Could not sync ${localBranch} from ${upstreamLabel} before making the worktree. Check the remote and retry. ${WORDS[runner.build]}`,
      `tracking ref ${trackingRef} did not resolve to a commit after fetch`,
    );
  }
  if (localOid === remoteOid) {
    return {
      start: localOid,
      sync: {
        status: "up_to_date",
        baseRef: upstreamLabel,
        localBranch,
        upstream: upstreamLabel,
        startCommit: localOid,
        note: `Base branch ${localBranch} is already up to date with ${upstreamLabel}.`,
      },
    };
  }
  if (await isAncestor(runner, cwd, localOid, remoteOid)) {
    return {
      start: remoteOid,
      sync: {
        status: "fast_forwarded",
        baseRef: upstreamLabel,
        localBranch,
        upstream: upstreamLabel,
        startCommit: remoteOid,
        previousCommit: localOid,
        note: `Fast-forwarded worktree start from ${localBranch} to ${upstreamLabel}.`,
      },
    };
  }
  if (await isAncestor(runner, cwd, remoteOid, localOid)) {
    return {
      start: localOid,
      sync: {
        status: "local_ahead",
        baseRef: localBranch,
        localBranch,
        upstream: upstreamLabel,
        startCommit: localOid,
        note: `Local branch ${localBranch} is ahead of ${upstreamLabel}; kept local commit.`,
      },
    };
  }
  throw new WorktreeFailure(
    `Cannot fast-forward ${localBranch} from ${upstreamLabel} because local and remote commits diverged. Reconcile the branch or pick an explicit base, then retry.`,
    `local branch ${localBranch} (${localOid}) and ${upstreamLabel} (${remoteOid}) have diverged`,
  );
}

/** Sync an explicit remote-tracking base ref (`refs/remotes/<remote>/<branch>`). */
async function syncRemoteRef(
  runner: GitRunner,
  cwd: string,
  ref: string,
): Promise<ResolvedBase | undefined> {
  let trackingRef = ref;
  const sym = await runner.ask(
    ["symbolic-ref", "--quiet", trackingRef],
    cwd,
    `could not read symbolic ref ${trackingRef}`,
  );
  if (sym.ok && sym.stdout.trim().startsWith("refs/remotes/"))
    trackingRef = sym.stdout.trim();
  const shortName = trackingRef.slice("refs/remotes/".length);
  const remotesResult = await runner.ask(
    ["remote"],
    cwd,
    "could not list git remotes",
  );
  if (!remotesResult.ok) throw failed(runner, remotesResult);
  const remotes = remotesResult.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .sort((left, right) => right.length - left.length);
  const remote = remotes.find((name) => shortName.startsWith(`${name}/`));
  const remoteBranch =
    remote === undefined ? "" : shortName.slice(remote.length + 1);
  if (remote === undefined || remoteBranch === "" || remoteBranch === "HEAD") {
    const oid = await resolveCommit(runner, cwd, trackingRef);
    if (oid === undefined) return undefined;
    return {
      start: oid,
      sync: {
        status: "fixed",
        baseRef: shortName,
        startCommit: oid,
        note: `Using fixed base ${shortName} without remote sync.`,
      },
    };
  }
  const beforeOid = await resolveCommit(runner, cwd, trackingRef);
  await fetchRemoteBranch(
    runner,
    cwd,
    remote,
    remoteBranch,
    trackingRef,
    shortName,
    shortName,
  );
  const afterOid = await resolveCommit(runner, cwd, trackingRef);
  if (afterOid === undefined) {
    throw new WorktreeFailure(
      `Could not sync ${shortName} from ${shortName} before making the worktree. Check the remote and retry. ${WORDS[runner.build]}`,
      `tracking ref ${trackingRef} did not resolve to a commit after fetch`,
    );
  }
  if (beforeOid !== undefined && beforeOid !== afterOid) {
    return {
      start: afterOid,
      sync: {
        status: "fast_forwarded",
        baseRef: shortName,
        upstream: shortName,
        startCommit: afterOid,
        previousCommit: beforeOid,
        note: `Fetched latest ${shortName} for worktree start.`,
      },
    };
  }
  return {
    start: afterOid,
    sync: {
      status: "up_to_date",
      baseRef: shortName,
      upstream: shortName,
      startCommit: afterOid,
      note: `Remote base ${shortName} is already up to date.`,
    },
  };
}

interface DefaultRemoteCandidate {
  readonly remote: string;
  readonly remoteBranch: string;
  readonly trackingRef: string;
  readonly shortName: string;
}

/** Read configured git remotes and `refs/remotes/*` tracking refs + symbolic HEADs. */
async function readRemoteTrackingRefs(
  runner: GitRunner,
  cwd: string,
): Promise<{
  readonly remotes: string[];
  readonly refs: Map<string, string>;
  readonly defaults: Map<string, string>;
}> {
  const remotesResult = await runner.ask(
    ["remote"],
    cwd,
    "could not list git remotes",
  );
  if (!remotesResult.ok) throw failed(runner, remotesResult);
  const remotes = remotesResult.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const refs = new Map<string, string>();
  const defaults = new Map<string, string>();
  if (remotes.length === 0) return { remotes, refs, defaults };
  const refsResult = await runner.ask(
    [
      "for-each-ref",
      "--format=%(refname)\t%(objectname)\t%(symref)",
      "refs/remotes/",
    ],
    cwd,
    "could not read remote tracking refs",
  );
  if (!refsResult.ok) throw failed(runner, refsResult);
  const remotePrefix = "refs/remotes/";
  for (const row of refsResult.stdout.split("\n")) {
    if (row === "") continue;
    const [ref, oid, symref] = row.split("\t");
    if (!ref || !ref.startsWith(remotePrefix)) continue;
    const shortName = ref.slice(remotePrefix.length);
    if (symref && symref.startsWith(remotePrefix)) {
      defaults.set(shortName, symref.slice(remotePrefix.length));
    } else if (oid && !shortName.endsWith("/HEAD")) {
      refs.set(shortName, oid);
    }
  }
  return { remotes, refs, defaults };
}

/** Split `<remote>/<branch>` against known remote names (longest match first for remotes with `/`). */
function splitRemoteShortName(
  remotes: readonly string[],
  shortName: string,
): DefaultRemoteCandidate | undefined {
  const sorted = [...remotes].sort((left, right) => right.length - left.length);
  const remote = sorted.find((name) => shortName.startsWith(`${name}/`));
  if (remote === undefined) return undefined;
  const remoteBranch = shortName.slice(remote.length + 1);
  if (remoteBranch === "" || remoteBranch === "HEAD") return undefined;
  return {
    remote,
    remoteBranch,
    trackingRef: `refs/remotes/${remote}/${remoteBranch}`,
    shortName: `${remote}/${remoteBranch}`,
  };
}

/**
 * Select one remote branch before fetching when `base` is omitted:
 * 1. Project-configured `defaultBranch` (ignoring legacy task references)
 * 2. `origin/HEAD`, then any `<remote>/HEAD` symbolic ref
 * 3. `origin/main`, `origin/master`, then any `<remote>/(main|master)` tracking ref
 */
function resolveDefaultRemoteCandidate(
  remotes: readonly string[],
  refs: ReadonlyMap<string, string>,
  defaults: ReadonlyMap<string, string>,
  configuredDefaultBranch?: string | null | undefined,
  taskBranchPrefix?: string,
): DefaultRemoteCandidate | undefined {
  if (!remotes.length) return;
  const preferred = remotes.includes("origin") ? "origin" : remotes[0]!;
  const configured = configuredDefaultBranch
    ?.trim()
    .replace(/^refs\/(heads|remotes)\//, "");
  if (configured && configured !== "HEAD") {
    const target =
      splitRemoteShortName(remotes, configured) ??
      splitRemoteShortName(remotes, preferred + "/" + configured);
    // A user-selected baseline may share the task namespace, e.g. release/stable.
    if (target && taskNumberFromBranch(target.remoteBranch) === undefined)
      return target;
  }
  for (const name of [
    defaults.get("origin/HEAD"),
    ...defaults.values(),
    refs.has("origin/main") ? "origin/main" : undefined,
    refs.has("origin/master") ? "origin/master" : undefined,
    ...[...refs.keys()].filter((name) => /^[^/]+\/(main|master)$/.test(name)),
  ]) {
    if (!name) continue;
    const target = splitRemoteShortName(remotes, name);
    if (target && !isTaskBranchName(target.remoteBranch, taskBranchPrefix))
      return target;
  }
  return undefined;
}

/**
 * Lightweight single-branch fetch of the default remote baseline without modifying local HEAD,
 * local branches, or the working tree. Falls back safely to the cached local remote-tracking ref
 * when offline or the remote is unreachable (but still fails loudly on missing git or explicit
 * authentication failures).
 */
async function syncDefaultRemoteTarget(
  runner: GitRunner,
  cwd: string,
  candidate: DefaultRemoteCandidate,
): Promise<ResolvedBase> {
  const { remote, remoteBranch, trackingRef, shortName } = candidate;
  const beforeOid = await resolveCommit(runner, cwd, trackingRef);
  try {
    await fetchRemoteBranch(
      runner,
      cwd,
      remote,
      remoteBranch,
      trackingRef,
      shortName,
      shortName,
    );
  } catch (error) {
    // An authoritative rejection cannot be repaired by reusing a stale tracking ref.
    if (
      !(error instanceof WorktreeFailure) ||
      error.message === GIT_MISSING ||
      classifyRemoteGitOutput(error.said) === "auth" ||
      /couldn't find remote ref/i.test(error.said)
    )
      throw error;
    if (beforeOid !== undefined) {
      return {
        start: beforeOid,
        sync: {
          status: "cached_remote",
          baseRef: shortName,
          upstream: shortName,
          startCommit: beforeOid,
          note: `Could not reach ${shortName}; started from cached remote-tracking ref.`,
        },
      };
    }
    throw error;
  }
  const afterOid = await resolveCommit(runner, cwd, trackingRef);
  if (afterOid === undefined) {
    if (beforeOid !== undefined) {
      return {
        start: beforeOid,
        sync: {
          status: "cached_remote",
          baseRef: shortName,
          upstream: shortName,
          startCommit: beforeOid,
          note: `Could not resolve updated ${shortName}; started from cached remote-tracking ref.`,
        },
      };
    }
    throw new WorktreeFailure(
      `Could not sync ${shortName} from ${shortName} before making the worktree. Check the remote and retry. ${WORDS[runner.build]}`,
      `tracking ref ${trackingRef} did not resolve to a commit after fetch`,
    );
  }
  if (beforeOid !== undefined && beforeOid !== afterOid) {
    return {
      start: afterOid,
      sync: {
        status: "fast_forwarded",
        baseRef: shortName,
        upstream: shortName,
        startCommit: afterOid,
        previousCommit: beforeOid,
        note: `Fetched latest ${shortName} for worktree start.`,
      },
    };
  }
  return {
    start: afterOid,
    sync: {
      status: "up_to_date",
      baseRef: shortName,
      upstream: shortName,
      startCommit: afterOid,
      note: `Default remote base ${shortName} is already up to date.`,
    },
  };
}

/**
 * Determine the worktree's starting commit on first-time creation:
 * - When `from` is omitted, resolve the project's default remote branch (configured `defaultBranch`,
 *   `origin/HEAD`, `<remote>/HEAD`, `origin/main`, `origin/master`, `<remote>/(main|master)`) via
 *   a lightweight single-branch fetch (falling back safely to cached remote-tracking ref when offline),
 *   so new tasks are never polluted by detached HEAD or leftover branches in the project checkout.
 * - For custom-branch repos without a default remote branch (or local-only repos), sync a non-task
 *   local branch with `pull --ff-only` equivalence, avoiding task branches.
 * - Preserve fixed baselines (commits, tags, `#N` task branches) and explicit branch targets.
 */
async function resolveBaseSync(
  runner: GitRunner,
  cwd: string,
  from: string | undefined,
  input: WorktreeInput,
): Promise<ResolvedBase | undefined> {
  const { defaultBranch, remoteName, branchName } = input;
  const taskBranchPrefix = branchName?.slice(0, branchName.lastIndexOf("/"));
  if (from === undefined || from === "") {
    const { remotes, refs, defaults } = await readRemoteTrackingRefs(
      runner,
      cwd,
    );
    if (remoteName && !remotes.includes(remoteName)) {
      throw new WorktreeFailure(
        "The project's Git remote is missing. Check the checkout settings.",
        remoteName,
      );
    }
    // A project can select a branch before the repository has a remote.
    if (!remotes.length && defaultBranch) {
      const local = defaultBranch.replace(/^refs\/heads\//, "");
      if (
        isValidBranchRef(local) &&
        taskNumberFromBranch(local) === undefined
      ) {
        const selected = await syncLocalBranch(runner, cwd, local);
        if (selected) return selected;
        throw new WorktreeFailure(
          "The project's default branch is missing. Check the project settings.",
          local,
        );
      }
    }
    // A failed fetch must never change the branch selected for this task.
    const target = resolveDefaultRemoteCandidate(
      remoteName ? [remoteName] : remotes,
      refs,
      defaults,
      defaultBranch,
      taskBranchPrefix,
    );
    if (target) return syncDefaultRemoteTarget(runner, cwd, target);
    if (remoteName && remotes.length > 1) {
      throw new WorktreeFailure(
        "Set a default branch for this repository in project settings.",
        remoteName,
      );
    }
    const head = await runner.ask(
      ["symbolic-ref", "--quiet", "HEAD"],
      cwd,
      "could not read project HEAD (symbolic-ref --quiet HEAD)",
    );
    if (head.ok) {
      const ref = head.stdout.trim();
      if (ref.startsWith("refs/heads/")) {
        const localBranch = ref.slice("refs/heads/".length);
        if (!isTaskBranchName(localBranch, taskBranchPrefix)) {
          return await syncLocalBranch(runner, cwd, localBranch);
        }
        // Main checkout is sitting on a task branch (e.g. `yuki/task-245`): avoid cutting new
        // tasks from it when a unique non-task remote-tracking branch is available.
        const nonTaskRemotes = [...refs.keys()].filter((name) => {
          const parsed = splitRemoteShortName(remotes, name);
          return (
            parsed !== undefined &&
            !isTaskBranchName(parsed.remoteBranch, taskBranchPrefix)
          );
        });
        if (nonTaskRemotes.length === 1) {
          const fallback = splitRemoteShortName(remotes, nonTaskRemotes[0]!);
          if (fallback !== undefined) {
            return await syncDefaultRemoteTarget(runner, cwd, fallback);
          }
        }
        // Preserve the project checkout as a last resort in repositories with no conventional default.
        return (
          (await syncLocalBranch(runner, cwd, "main")) ??
          (await syncLocalBranch(runner, cwd, "master")) ??
          (await syncLocalBranch(runner, cwd, localBranch))
        );
      }
    } else if (!(head.why === "refused" && head.exitCode === 1)) {
      throw failed(runner, head);
    }
    const headOid = await resolveCommit(runner, cwd, "HEAD");
    if (headOid === undefined) return undefined;
    return {
      start: headOid,
      sync: {
        status: "no_upstream",
        baseRef: null,
        startCommit: headOid,
        note: "Project checkout is on a detached HEAD with no upstream; started from local commit.",
      },
    };
  }
  if (
    input.baseTaskNumber !== undefined ||
    taskNumberFromBranch(from) !== undefined
  ) {
    // A short ref can resolve to a tag even when a branch exists.
    const oid = await resolveCommit(runner, cwd, `refs/heads/${from}`);
    if (oid === undefined) {
      throw new WorktreeFailure(
        "The upstream task branch could not be read.",
        from,
      );
    }
    return {
      start: oid,
      sync: {
        status: "fixed",
        baseRef: from,
        startCommit: oid,
        note: `Using fixed task base ${from} without remote sync.`,
      },
    };
  }
  if (from.startsWith("refs/tags/")) {
    const oid = await resolveCommit(runner, cwd, from);
    if (oid === undefined) return undefined;
    return {
      start: from,
      sync: {
        status: "fixed",
        baseRef: from,
        startCommit: oid,
        note: `Using fixed base ${from} without remote sync.`,
      },
    };
  }
  if (from.startsWith("refs/heads/")) {
    if (await refExists(runner, cwd, from))
      return await syncLocalBranch(
        runner,
        cwd,
        from.slice("refs/heads/".length),
      );
    return undefined;
  }
  if (from.startsWith("refs/remotes/")) {
    if (await refExists(runner, cwd, from))
      return await syncRemoteRef(runner, cwd, from);
    return undefined;
  }
  if (await refExists(runner, cwd, `refs/heads/${from}`))
    return await syncLocalBranch(runner, cwd, from);
  if (
    from.includes("/") &&
    (await refExists(runner, cwd, `refs/remotes/${from}`))
  )
    return await syncRemoteRef(runner, cwd, `refs/remotes/${from}`);
  const oid = await resolveCommit(runner, cwd, from);
  if (oid === undefined) return undefined;
  return {
    start: from,
    sync: {
      status: "fixed",
      baseRef: from,
      startCommit: oid,
      note: `Using fixed base ${from} without remote sync.`,
    },
  };
}

/**
 * Make the worktree of a task, or find the one an earlier run made (`WorktreeInput`). The
 * worktree is on an unused branch and starts at the commit the project's checkout is on unless
 * the task names another. A worktree still there from an earlier run is used as it is, on
 * whatever branch it was made on. A project that is no repository is said to be that, as a task
 * in `local` mode works in its directory; so is a git that is not there.
 */
export async function prepareWorktree(
  runner: GitRunner,
  input: WorktreeInput,
): Promise<Worktree> {
  const build = runner.build;
  const base = input.base?.trim();
  const known = input.known?.trim() || undefined;
  if (!Number.isInteger(input.number) || input.number < 1)
    throw new WorktreeFailure(
      "The task has no number a worktree can be made for.",
      `number is ${String(input.number)}`,
    );
  /** Git's stdout, or the failure thrown. */
  const ask = async (
    args: readonly string[],
    cwd: string,
    what: string,
  ): Promise<string> => {
    const answer = await runner.ask(args, cwd, what);
    if (answer.ok) return answer.stdout;
    throw failed(runner, answer);
  };
  if (!(await isDirectory(input.projectPath)))
    throw new WorktreeFailure(
      DIRECTORY_MISSING,
      `no such directory: ${input.projectPath}`,
    );
  // Whether the project is in a work tree, by git's own word of it: a directory inside the `.git`
  // of a repository is answered `false`. git's own "no" is a directory that is not in one; any
  // other way the question fails is the failure it is (a git that is not there, that did not
  // answer in time, that refused the directory).
  const question = await runner.ask(
    ["rev-parse", "--is-inside-work-tree"],
    input.projectPath,
    "could not make the worktree (rev-parse --is-inside-work-tree)",
  );
  let inside: boolean;
  if (question.ok) inside = question.stdout.trim() === "true";
  else if (NOT_A_REPOSITORY.test(question.said)) inside = false;
  else throw failed(runner, question);
  if (!inside)
    throw new WorktreeFailure(
      NO_REPOSITORY,
      `${input.projectPath} is not a git repository`,
    );
  // The project may be a directory of the repository: the worktree has the same one.
  const prefix = (
    await ask(
      ["rev-parse", "--show-prefix"],
      input.projectPath,
      "could not make the worktree (rev-parse --show-prefix)",
    )
  )
    .trim()
    .replace(/\/$/, "");
  const allocated = worktreePath(
    input.root,
    input.number,
    input.projectId,
    input.primary !== false,
  );
  // An earlier run's directory stays the worktree while it is still a checkout, so a task
  // made under the longer path is not given a second one.
  const remembered = input.place?.trim() ?? "";
  const path =
    remembered !== "" &&
    remembered !== allocated &&
    (await isDirectory(remembered)) &&
    (await isCheckout(remembered))
      ? remembered
      : allocated;
  const cwd = prefix === "" ? path : join(path, prefix);
  const layer = async (
    branch?: string,
    start?: string,
    gone?: true,
    resolvedStart?: string,
  ) => {
    try {
      return await prepareLayer(
        runner,
        input,
        path,
        cwd,
        branch,
        start,
        gone,
        resolvedStart,
      );
    } catch (error) {
      throw new WorktreeFailure(
        error instanceof LayerRecoveryError
          ? "LayerFS needs recovery. Keep the workspace and its unsaved changes. Check " +
              (build === "host" ? "the host log" : "the SSH host's Details") +
              " before retrying."
          : "The task workspace could not be opened. " + WORDS[build],
        String(error),
      );
    }
  };
  const alternate = async (): Promise<Worktree> => {
    if (input.primary !== false) {
      const secondary = await prepareWorktree(runner, {
        ...input,
        primary: false,
      });
      return secondary;
    }
    throw new WorktreeFailure(
      "This task's worktree directory is occupied by another checkout.",
      path,
    );
  };
  const saved = await layer();
  if (saved === "occupied") {
    return alternate();
  }
  if (saved) return saved;
  // After unmount the alternate path can be absent even though its snapshot remains.
  if (
    known !== undefined &&
    input.primary !== false &&
    !remembered &&
    (await hasLayer(
      worktreePath(input.root, input.number, input.projectId, false),
    ))
  ) {
    return alternate();
  }
  // Reuse an earlier checkout on its actual branch, including a manual rename.
  // A directory with no `.git` of its own is not that worktree (`rev-parse` would answer for a
  // repository above it). An empty one, left when `worktree add` stopped after making the
  // directory, is cleared and made again. One that holds files is left, so they are not thrown
  // away, and the task is told.
  if (await isDirectory(path)) {
    if (await isCheckout(path)) {
      // Host-local task numbers can coincide on a shared machine. A known branch survives
      // cleanup, but only the recorded path identifies a checkout we can reuse.
      if (input.branchName !== undefined && remembered !== path) {
        return alternate();
      }
      const on = await ask(
        ["branch", "--show-current"],
        path,
        "could not read the current worktree branch",
      )
        .then((out) => out.trim())
        .catch(() => "");
      return {
        path,
        cwd,
        branch:
          on === "" || on === "HEAD" ? (known ?? branchOf(input.number)) : on,
        created: false,
      };
    }
    if (!(await directoryIsEmpty(path)))
      throw new WorktreeFailure(
        NOT_A_CHECKOUT,
        `not a checkout and not empty: ${path}`,
      );
    // A concurrent checkout may have populated this directory since the empty check.
    await rmdir(path);
  }
  await mkdir(dirname(path), { recursive: true });
  // Only a recorded branch can be reused. A new task must allocate an unused ref.
  const preferred = known === undefined ? input.branchName : undefined;
  const name = known ?? preferred;
  const names =
    name === undefined ? branchNames(input.number, input.projectId) : [name];
  let candidates: Iterable<string> = names;
  const tags = new Set<string>();
  if (preferred !== undefined) {
    if (!isValidTaskBranchName(preferred)) {
      throw new WorktreeFailure(
        "Invalid task branch name.",
        "invalid branchName",
      );
    }
    const namespace = preferred.split("/")[0];
    const refs = await ask(
      [
        "for-each-ref",
        "--format=%(refname)",
        `refs/heads/${namespace}*`,
        `refs/heads/${namespace}*/**`,
        `refs/remotes/*/${namespace}*`,
        `refs/remotes/*/${namespace}*/**`,
        `refs/tags/${namespace}*/**`,
      ],
      input.projectPath,
      "could not list existing task branches",
    );
    const occupied = [...(input.reservedBranches ?? [])];
    for (const ref of refs.split(/\r?\n/u)) {
      if (ref.startsWith("refs/tags/")) {
        tags.add(ref.slice("refs/tags/".length));
      } else {
        occupied.push(ref.replace(/^refs\/(?:heads|remotes\/[^/]+)\//u, ""));
      }
    }
    candidates = taskBranchCandidates(preferred, occupied);
  }
  if (
    known !== undefined &&
    (!isValidBranchRef(known) ||
      input.reservedBranches?.includes(known) === true)
  ) {
    throw new WorktreeFailure(
      "The previous task branch is invalid or reserved by another task.",
      known,
    );
  }
  for (const branch of candidates) {
    if (tags.has(branch)) {
      continue;
    }
    const exists = await taskBranchExists(runner, input.projectPath, branch);
    if (exists && branch !== known) continue;
    // The path comes before the base only once the branch is new (`worktree add -b <branch>
    // <path> <base>`), so a base is asked of only here. One that names a task's branch may be
    // gone, and is then no base: the worktree starts where that task's work is, the checkout's
    // HEAD. A run refused on a name that is gone says nothing useful, and a dependency's work
    // being in the checkout is exactly why its branch went. Asked of the machine's own git, so
    // it is one rule on a machine reached over ssh as well.
    let from = base;
    let baseGone: true | undefined;
    if (
      !exists &&
      base !== undefined &&
      (input.baseTaskNumber ?? taskNumberIn(base)) !== undefined &&
      !(await taskBranchExists(runner, input.projectPath, base))
    ) {
      from = undefined;
      baseGone = true;
    }
    // Only on first-time creation (never on reuse, rerun of a known branch, or LayerFS task
    // dependency): sync the selected base branch with its upstream using pull --ff-only semantics.
    const resolved =
      !exists &&
      known === undefined &&
      !(
        baseGone === true &&
        base !== undefined &&
        (await layerDependency(input, base))
      )
        ? await resolveBaseSync(runner, input.projectPath, from, input)
        : undefined;
    const startRef =
      resolved?.start ??
      (from !== undefined && from !== "" && input.baseTaskNumber !== undefined
        ? `refs/heads/${from}`
        : from);
    const mounted = await layer(
      branch,
      exists ? `refs/heads/${branch}` : base,
      baseGone,
      exists ? undefined : startRef,
    );
    if (mounted === "occupied") {
      return alternate();
    }
    if (mounted) {
      return {
        ...mounted,
        ...(resolved === undefined ? {} : { baseSync: resolved.sync }),
      };
    }
    const made = await runner.ask(
      exists
        ? ["worktree", "add", path, branch]
        : [
            "worktree",
            "add",
            "--no-track",
            "-b",
            branch,
            path,
            ...(startRef === undefined || startRef === "" ? [] : [startRef]),
          ],
      input.projectPath,
      `could not make the worktree (worktree add ${branch})`,
    );
    if (!made.ok) {
      // A competing writer can create the ref after our probe. A failed hook can leave a checkout.
      if (
        preferred !== undefined &&
        made.why === "refused" &&
        !(await isDirectory(path)) &&
        (await taskBranchExists(runner, input.projectPath, branch))
      ) {
        continue;
      }
      throw refusedBy(runner, made, { branch, base });
    }
    return {
      path,
      cwd,
      branch,
      created: true,
      ...(baseGone === undefined ? {} : { baseGone }),
      ...(resolved === undefined ? {} : { baseSync: resolved.sync }),
    };
  }
  throw new WorktreeFailure(
    namesTaken(build, names),
    `every name of the task's branch is taken: ${names.join(", ")}`,
  );
}

/** The worktrees git knows of a repository, one path each. */
export async function listWorktrees(
  runner: GitRunner,
  projectPath: string,
  root?: string,
): Promise<string[]> {
  const answer = await runner.ask(
    ["worktree", "list", "--porcelain"],
    projectPath,
    "could not list the worktrees",
  );
  if (!answer.ok) throw failed(runner, answer);
  const paths = answer.stdout
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length));
  return root ? [...paths, ...(await layerPaths(root, projectPath))] : paths;
}
