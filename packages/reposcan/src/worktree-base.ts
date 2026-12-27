import { isTaskBranchName, taskNumberFromBranch } from "./branches";
import {
  classifyRemoteGitFailure,
  classifyRemoteGitOutput,
  isValidBranchRef,
  nonInteractiveRemoteGitArgs,
} from "./remote-git";

import {
  type GitRunner,
  WORDS,
  GIT_MISSING,
  WorktreeFailure,
  refExists,
  failed,
} from "./worktree-git";
import type { WorktreeInput, WorktreeBaseSync } from "./worktree-types";
/** Control characters that must never appear in a ref or remote argument. */
const CONTROL = /[\u0000-\u001f\u007f]/u;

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
    for (const line of answer.stdout.split("\n")) {
      const [name, upstream] = line.split("\t");
      if (
        name === fullHead &&
        upstream !== undefined &&
        upstream !== "" &&
        upstream.startsWith("refs/remotes/")
      ) {
        return upstream;
      }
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
  const upstreamLabel = trackingRef.slice("refs/remotes/".length);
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
  if (sym.ok && sym.stdout.trim().startsWith("refs/remotes/")) {
    trackingRef = sym.stdout.trim();
  }
  const shortName = trackingRef.slice("refs/remotes/".length);
  const remotesResult = await runner.ask(
    ["remote"],
    cwd,
    "could not list git remotes",
  );
  if (!remotesResult.ok) {
    throw failed(runner, remotesResult);
  }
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
  if (!remotesResult.ok) {
    throw failed(runner, remotesResult);
  }
  const remotes = remotesResult.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const refs = new Map<string, string>();
  const defaults = new Map<string, string>();
  if (remotes.length === 0) {
    return { remotes, refs, defaults };
  }
  const refsResult = await runner.ask(
    [
      "for-each-ref",
      "--format=%(refname)\t%(objectname)\t%(symref)",
      "refs/remotes/",
    ],
    cwd,
    "could not read remote tracking refs",
  );
  if (!refsResult.ok) {
    throw failed(runner, refsResult);
  }
  const remotePrefix = "refs/remotes/";
  for (const row of refsResult.stdout.split("\n")) {
    if (row === "") {
      continue;
    }
    const [ref, oid, symref] = row.split("\t");
    if (ref === undefined || ref === "" || !ref.startsWith(remotePrefix)) {
      continue;
    }
    const shortName = ref.slice(remotePrefix.length);
    if (
      symref !== undefined &&
      symref !== "" &&
      symref.startsWith(remotePrefix)
    ) {
      defaults.set(shortName, symref.slice(remotePrefix.length));
    } else if (
      oid !== undefined &&
      oid !== "" &&
      !shortName.endsWith("/HEAD")
    ) {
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
  if (remote === undefined) {
    return undefined;
  }
  const remoteBranch = shortName.slice(remote.length + 1);
  if (remoteBranch === "" || remoteBranch === "HEAD") {
    return undefined;
  }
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
  if (!remotes.length) {
    return;
  }
  const preferred = remotes.includes("origin") ? "origin" : remotes[0]!;
  const configured = configuredDefaultBranch
    ?.trim()
    .replace(/^refs\/(heads|remotes)\//u, "");
  if (configured !== undefined && configured !== "" && configured !== "HEAD") {
    const target =
      splitRemoteShortName(remotes, configured) ??
      splitRemoteShortName(remotes, `${preferred}/${configured}`);
    // A user-selected baseline may share the task namespace, e.g. release/stable.
    if (target && taskNumberFromBranch(target.remoteBranch) === undefined) {
      return target;
    }
  }
  for (const name of [
    defaults.get("origin/HEAD"),
    ...defaults.values(),
    refs.has("origin/main") ? "origin/main" : undefined,
    refs.has("origin/master") ? "origin/master" : undefined,
    ...[...refs.keys()].filter((name) => /^[^/]+\/(main|master)$/u.test(name)),
  ]) {
    if (name === undefined || name === "") {
      continue;
    }
    const target = splitRemoteShortName(remotes, name);
    if (target && !isTaskBranchName(target.remoteBranch, taskBranchPrefix)) {
      return target;
    }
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
      { remote, remoteBranch, trackingRef },
      shortName,
      shortName,
    );
  } catch (error) {
    // An authoritative rejection cannot be repaired by reusing a stale tracking ref.
    if (
      !(error instanceof WorktreeFailure) ||
      error.message === GIT_MISSING ||
      classifyRemoteGitOutput(error.said) === "auth" ||
      /couldn't find remote ref/iu.test(error.said)
    ) {
      throw error;
    }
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
export async function resolveBaseSync(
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
      !remotes.length &&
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
            return syncDefaultRemoteTarget(runner, cwd, fallback);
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
    if (oid === undefined) {
      return undefined;
    }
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
    if (await refExists(runner, cwd, from)) {
      return syncLocalBranch(runner, cwd, from.slice("refs/heads/".length));
    }
    return undefined;
  }
  if (from.startsWith("refs/remotes/")) {
    if (await refExists(runner, cwd, from)) {
      return syncRemoteRef(runner, cwd, from);
    }
    return undefined;
  }
  if (await refExists(runner, cwd, `refs/heads/${from}`)) {
    return syncLocalBranch(runner, cwd, from);
  }
  if (
    from.includes("/") &&
    (await refExists(runner, cwd, `refs/remotes/${from}`))
  ) {
    return syncRemoteRef(runner, cwd, `refs/remotes/${from}`);
  }
  const oid = await resolveCommit(runner, cwd, from);
  if (oid === undefined) {
    return undefined;
  }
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
