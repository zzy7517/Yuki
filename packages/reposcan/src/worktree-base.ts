import {
  parseRemoteRefs,
  resolveDefaultRemoteCandidate,
  selectFallbackNonTaskRemote,
  splitRemoteShortName,
  type NativeRemoteCandidate,
} from "@yuki/native";
import { isTaskBranchName, taskNumberFromBranch } from "./branches";
import {
  classifyRemoteGitFailure,
  classifyRemoteGitOutput,
  hasAsciiControl,
  isValidBranchRef,
  nonInteractiveRemoteGitArgs,
} from "./remote-git";
import { REMOTE_PREFIX, type RemoteRefs } from "./workspace-comparison";
import {
  WORDS,
  GIT_MISSING,
  WorktreeFailure,
  refExists,
  failed,
} from "./worktree-git";
import type {
  GitRunner,
  WorktreeInput,
  WorktreeBaseSync,
} from "./worktree-types";

export type BaseSyncInputKind =
  | "default"
  | "task_branch"
  | "tag_ref"
  | "local_ref"
  | "remote_ref"
  | "unqualified";

export type LocalBranchAncestry =
  | "up_to_date"
  | "fast_forwarded"
  | "local_ahead"
  | "diverged";

/** Parse `git remote` stdout into trimmed, non-empty remote names. */
export function parseRemoteNames(stdout: string): string[] {
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

/** Parse `git remote` and `git for-each-ref refs/remotes/` stdout into remotes, tracking refs, and defaults. */
export function parseRemoteTrackingRefs(
  remotesStdout: string,
  refsStdout: string,
): RemoteRefs & { readonly remotes: string[] } {
  const remotes = parseRemoteNames(remotesStdout);
  if (remotes.length === 0) {
    return { remotes, refs: new Map(), defaults: new Map() };
  }
  return { remotes, ...parseRemoteRefs(refsStdout) };
}

/** Validate a remote fetch target before interpolating it into a Git refspec. */
export function isValidRemoteFetchTarget(target: {
  readonly remote: string;
  readonly remoteBranch: string;
  readonly trackingRef: string;
}): boolean {
  const { remote, remoteBranch, trackingRef } = target;
  return (
    remote !== "" &&
    !remote.startsWith("-") &&
    !hasAsciiControl(remote) &&
    isValidBranchRef(remoteBranch) &&
    trackingRef.startsWith(REMOTE_PREFIX) &&
    isValidBranchRef(trackingRef.slice(REMOTE_PREFIX.length))
  );
}

/** Parse `git for-each-ref --format=%(refname)\t%(upstream) refs/heads/<branch>` or fall back to default tracking ref. */
export function parseUpstreamTrackingRef(
  stdout: string,
  localBranch: string,
  remote: string,
  remoteBranch: string,
): string {
  const fullHead = `refs/heads/${localBranch}`;
  for (const line of stdout.split("\n")) {
    const [name, upstream] = line.split("\t");
    if (
      name === fullHead &&
      upstream !== undefined &&
      upstream !== "" &&
      upstream.startsWith(REMOTE_PREFIX)
    ) {
      return upstream;
    }
  }
  return `${REMOTE_PREFIX}${remote}/${remoteBranch}`;
}

/** Route an explicit or omitted `from` base specification into its resolution strategy. */
export function classifyBaseSyncKind(
  from: string | undefined,
  baseTaskNumber?: number,
): BaseSyncInputKind {
  if (from === undefined || from === "") {
    return "default";
  }
  if (
    baseTaskNumber !== undefined ||
    taskNumberFromBranch(from) !== undefined
  ) {
    return "task_branch";
  }
  if (from.startsWith("refs/tags/")) {
    return "tag_ref";
  }
  if (from.startsWith("refs/heads/")) {
    return "local_ref";
  }
  if (from.startsWith(REMOTE_PREFIX)) {
    return "remote_ref";
  }
  return "unqualified";
}

/** Classify local vs remote commit ancestry for `pull --ff-only` worktree start semantics. */
export function classifyLocalBranchAncestry(input: {
  readonly localOid: string;
  readonly remoteOid: string;
  readonly localIsAncestorOfRemote: boolean;
  readonly remoteIsAncestorOfLocal: boolean;
}): LocalBranchAncestry {
  if (input.localOid === input.remoteOid) {
    return "up_to_date";
  }
  if (input.localIsAncestorOfRemote) {
    return "fast_forwarded";
  }
  if (input.remoteIsAncestorOfLocal) {
    return "local_ahead";
  }
  return "diverged";
}

/**
 * Whether a failed default-remote fetch may safely fall back to the cached local tracking ref.
 * Never falls back on missing git, authentication failures, or authoritative missing remote ref errors.
 */
export function canFallbackToCachedRemote(input: {
  readonly isWorktreeFailure: boolean;
  readonly isGitMissing: boolean;
  readonly failureSaid: string;
  readonly hasCachedOid: boolean;
}): boolean {
  if (
    !input.isWorktreeFailure ||
    input.isGitMissing ||
    classifyRemoteGitOutput(input.failureSaid) === "auth" ||
    /couldn't find remote ref/iu.test(input.failureSaid)
  ) {
    return false;
  }
  return input.hasCachedOid;
}

interface ResolvedBase {
  readonly start: string;
  readonly sync: WorktreeBaseSync;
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
  if (result.why === "refused" && result.exitCode === 1) {
    return undefined;
  }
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
  if (result.why === "refused" && result.exitCode === 1) {
    return undefined;
  }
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
  if (result.ok) {
    return true;
  }
  if (result.why === "refused" && result.exitCode === 1) {
    return false;
  }
  throw failed(runner, result);
}

/**
 * Fetch a single remote branch directly into its `refs/remotes/...` tracking ref without touching
 * local heads, HEAD, working tree files, FETCH_HEAD, or branch tracking settings.
 */
async function fetchRemoteBranch(
  runner: GitRunner,
  cwd: string,
  target: { remote: string; remoteBranch: string; trackingRef: string },
  branchLabel: string,
  upstreamLabel: string,
): Promise<void> {
  const { remote, remoteBranch, trackingRef } = target;
  const words = WORDS[runner.build];
  if (!isValidRemoteFetchTarget(target)) {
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
  if (answer.ok) {
    return;
  }
  const kind = classifyRemoteGitFailure(answer);
  if (kind === "no_git") {
    throw failed(runner, answer);
  }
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
    return parseUpstreamTrackingRef(
      answer.stdout,
      localBranch,
      remote,
      remoteBranch,
    );
  }
  return `${REMOTE_PREFIX}${remote}/${remoteBranch}`;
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
  if (localOid === undefined) {
    return undefined;
  }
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
  const upstreamLabel = trackingRef.slice(REMOTE_PREFIX.length);
  await fetchRemoteBranch(
    runner,
    cwd,
    { remote, remoteBranch, trackingRef },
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
  const localIsAncestorOfRemote =
    localOid === remoteOid
      ? true
      : await isAncestor(runner, cwd, localOid, remoteOid);
  const remoteIsAncestorOfLocal =
    localOid === remoteOid || localIsAncestorOfRemote
      ? false
      : await isAncestor(runner, cwd, remoteOid, localOid);
  switch (
    classifyLocalBranchAncestry({
      localOid,
      remoteOid,
      localIsAncestorOfRemote,
      remoteIsAncestorOfLocal,
    })
  ) {
    case "up_to_date":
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
    case "fast_forwarded":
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
    case "local_ahead":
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
    case "diverged":
      throw new WorktreeFailure(
        `Cannot fast-forward ${localBranch} from ${upstreamLabel} because local and remote commits diverged. Reconcile the branch or pick an explicit base, then retry.`,
        `local branch ${localBranch} (${localOid}) and ${upstreamLabel} (${remoteOid}) have diverged`,
      );
  }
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
  if (sym.ok && sym.stdout.trim().startsWith(REMOTE_PREFIX)) {
    trackingRef = sym.stdout.trim();
  }
  const shortName = trackingRef.slice(REMOTE_PREFIX.length);
  const remotesResult = await runner.ask(
    ["remote"],
    cwd,
    "could not list git remotes",
  );
  if (!remotesResult.ok) {
    throw failed(runner, remotesResult);
  }
  const parsed = splitRemoteShortName(
    parseRemoteNames(remotesResult.stdout),
    shortName,
  );
  if (parsed === undefined) {
    const oid = await resolveCommit(runner, cwd, trackingRef);
    if (oid === undefined) {
      return undefined;
    }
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
  const { remote, remoteBranch } = parsed;
  const beforeOid = await resolveCommit(runner, cwd, trackingRef);
  await fetchRemoteBranch(
    runner,
    cwd,
    { remote, remoteBranch, trackingRef },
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
  if (!remotesResult.ok) {
    throw failed(runner, remotesResult);
  }
  if (parseRemoteNames(remotesResult.stdout).length === 0) {
    return { remotes: [], refs: new Map(), defaults: new Map() };
  }
  const refsResult = await runner.ask(
    [
      "for-each-ref",
      "--format=%(refname)\t%(objectname)\t%(symref)",
      REMOTE_PREFIX,
    ],
    cwd,
    "could not read remote tracking refs",
  );
  if (!refsResult.ok) {
    throw failed(runner, refsResult);
  }
  return parseRemoteTrackingRefs(remotesResult.stdout, refsResult.stdout);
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
  candidate: NativeRemoteCandidate,
): Promise<ResolvedBase> {
  const { remote, remoteBranch, trackingRef, shortName } = candidate;
  const beforeOid = await resolveCommit(runner, cwd, trackingRef);
  try {
    await fetchRemoteBranch(
      runner,
      cwd,
      { remote, remoteBranch, trackingRef },
      shortName,
      shortName,
    );
  } catch (error) {
    // An authoritative rejection cannot be repaired by reusing a stale tracking ref.
    const isFailure = error instanceof WorktreeFailure;
    if (
      !canFallbackToCachedRemote({
        isWorktreeFailure: isFailure,
        isGitMissing: isFailure && error.message === GIT_MISSING,
        failureSaid: isFailure ? error.said : "",
        hasCachedOid: beforeOid !== undefined,
      }) ||
      beforeOid === undefined
    ) {
      throw error;
    }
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
export async function resolveBaseSync(
  runner: GitRunner,
  cwd: string,
  from: string | undefined,
  input: WorktreeInput,
): Promise<ResolvedBase | undefined> {
  const { defaultBranch, remoteName, branchName } = input;
  const taskBranchPrefix = branchName?.slice(0, branchName.lastIndexOf("/"));
  const kind = classifyBaseSyncKind(from, input.baseTaskNumber);
  switch (kind) {
    case "default": {
      const { remotes, refs, defaults } = await readRemoteTrackingRefs(
        runner,
        cwd,
      );
      if (
        remoteName !== undefined &&
        remoteName !== "" &&
        !remotes.includes(remoteName)
      ) {
        throw new WorktreeFailure(
          "The project's Git remote is missing. Check the checkout settings.",
          remoteName,
        );
      }
      // A project can select a branch before the repository has a remote.
      if (
        remotes.length === 0 &&
        defaultBranch !== undefined &&
        defaultBranch !== null &&
        defaultBranch !== ""
      ) {
        const local = defaultBranch.replace(/^refs\/heads\//u, "");
        if (
          isValidBranchRef(local) &&
          taskNumberFromBranch(local) === undefined
        ) {
          const selected = await syncLocalBranch(runner, cwd, local);
          if (selected) {
            return selected;
          }
          throw new WorktreeFailure(
            "The project's default branch is missing. Check the project settings.",
            local,
          );
        }
      }
      // A failed fetch must never change the branch selected for this task.
      const target = resolveDefaultRemoteCandidate(
        remoteName !== undefined && remoteName !== "" ? [remoteName] : remotes,
        refs,
        defaults,
        defaultBranch,
        taskBranchPrefix,
      );
      if (target) {
        return syncDefaultRemoteTarget(runner, cwd, target);
      }
      if (remoteName !== undefined && remoteName !== "" && remotes.length > 1) {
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
            return syncLocalBranch(runner, cwd, localBranch);
          }
          // Main checkout is sitting on a task branch (e.g. `yuki/task-245`): avoid cutting new
          // tasks from it when a unique non-task remote-tracking branch is available.
          const fallback = selectFallbackNonTaskRemote(
            remotes,
            refs,
            taskBranchPrefix,
          );
          if (fallback !== undefined) {
            return syncDefaultRemoteTarget(runner, cwd, fallback);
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
      if (headOid === undefined) {
        return undefined;
      }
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
    case "task_branch": {
      const target = from ?? "";
      // A short ref can resolve to a tag even when a branch exists.
      const oid = await resolveCommit(runner, cwd, `refs/heads/${target}`);
      if (oid === undefined) {
        throw new WorktreeFailure(
          "The upstream task branch could not be read.",
          target,
        );
      }
      return {
        start: oid,
        sync: {
          status: "fixed",
          baseRef: target,
          startCommit: oid,
          note: `Using fixed task base ${target} without remote sync.`,
        },
      };
    }
    case "tag_ref": {
      const target = from ?? "";
      const oid = await resolveCommit(runner, cwd, target);
      if (oid === undefined) {
        return undefined;
      }
      return {
        start: target,
        sync: {
          status: "fixed",
          baseRef: target,
          startCommit: oid,
          note: `Using fixed base ${target} without remote sync.`,
        },
      };
    }
    case "local_ref": {
      const target = from ?? "";
      if (await refExists(runner, cwd, target)) {
        return syncLocalBranch(runner, cwd, target.slice("refs/heads/".length));
      }
      return undefined;
    }
    case "remote_ref": {
      const target = from ?? "";
      if (await refExists(runner, cwd, target)) {
        return syncRemoteRef(runner, cwd, target);
      }
      return undefined;
    }
    case "unqualified": {
      const target = from ?? "";
      if (await refExists(runner, cwd, `refs/heads/${target}`)) {
        return syncLocalBranch(runner, cwd, target);
      }
      if (
        target.includes("/") &&
        (await refExists(runner, cwd, `${REMOTE_PREFIX}${target}`))
      ) {
        return syncRemoteRef(runner, cwd, `${REMOTE_PREFIX}${target}`);
      }
      const oid = await resolveCommit(runner, cwd, target);
      if (oid === undefined) {
        return undefined;
      }
      return {
        start: target,
        sync: {
          status: "fixed",
          baseRef: target,
          startCommit: oid,
          note: `Using fixed base ${target} without remote sync.`,
        },
      };
    }
  }
}
