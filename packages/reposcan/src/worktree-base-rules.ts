import {
  resolveDefaultRemoteCandidate as nativeResolveDefaultRemoteCandidate,
  selectFallbackNonTaskRemote as nativeSelectFallbackNonTaskRemote,
  splitRemoteShortName as nativeSplitRemoteShortName,
} from "@yuki/native";
import { taskNumberFromBranch } from "./branches";
import {
  classifyRemoteGitOutput,
  hasAsciiControl,
  isValidBranchRef,
} from "./remote-git";
import {
  REMOTE_PREFIX,
  parseRemoteRefs,
  type RemoteRefs,
} from "./workspace-comparison-rules";

export interface DefaultRemoteCandidate {
  readonly remote: string;
  readonly remoteBranch: string;
  readonly trackingRef: string;
  readonly shortName: string;
}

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

/** Split `<remote>/<branch>` against known remote names (longest match first) via Blood (`yuki_worktree_base`). */
export function splitRemoteShortName(
  remotes: readonly string[],
  shortName: string,
): DefaultRemoteCandidate | undefined {
  return nativeSplitRemoteShortName(remotes, shortName);
}

/**
 * Select one remote branch before fetching when `base` is omitted via Blood (`yuki_worktree_base`):
 * 1. Project-configured `defaultBranch` (ignoring legacy task references)
 * 2. `origin/HEAD`, then any `<remote>/HEAD` symbolic ref
 * 3. `origin/main`, `origin/master`, then any `<remote>/(main|master)` tracking ref
 */
export function resolveDefaultRemoteCandidate(
  remotes: readonly string[],
  refs: ReadonlyMap<string, string>,
  defaults: ReadonlyMap<string, string>,
  configuredDefaultBranch?: string | null,
  taskBranchPrefix?: string,
): DefaultRemoteCandidate | undefined {
  return nativeResolveDefaultRemoteCandidate(
    remotes,
    refs,
    defaults,
    configuredDefaultBranch,
    taskBranchPrefix,
  );
}

/**
 * When the main checkout sits on a task branch and no conventional default remote exists,
 * select the sole non-task remote-tracking branch if unique via Blood (`yuki_worktree_base`).
 */
export function selectFallbackNonTaskRemote(
  remotes: readonly string[],
  refs: ReadonlyMap<string, string>,
  taskBranchPrefix?: string,
): DefaultRemoteCandidate | undefined {
  return nativeSelectFallbackNonTaskRemote(remotes, refs, taskBranchPrefix);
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
