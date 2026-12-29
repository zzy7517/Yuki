import {
  formatComparisonSnapshot,
  type WorkspaceComparison,
  type WorkspaceChangeView,
} from "@yuki/client-contracts";
import { parseRemoteRefs, selectAutomaticComparisonTarget } from "@yuki/native";
import { isValidBranchRef } from "./remote-git";

import type {
  ComparisonOptions,
  WorkspaceGitResult,
  WorkspaceStatusRequest,
  WorkspaceOpsDeps,
} from "./workspace-types";
import {
  CHANGES_MAX,
  parseAheadBehind,
  parseRawAndNumstat,
  rowsOf,
} from "./workspace-output";

export const REMOTE_PREFIX = "refs/remotes/";

export interface RemoteRefs {
  readonly refs: Map<string, string>;
  readonly defaults: Map<string, string>;
}

export interface ComparisonRange {
  readonly head: string;
  readonly base: string;
  readonly oid: string;
  readonly snapshot: string;
}

export interface FetchRemoteSelection {
  readonly remote: string;
  readonly safeBranch: string | null;
}

export interface ResolvedComparisonTarget {
  readonly branches: string[];
  readonly target: string | null;
  readonly oid: string | undefined;
}

export type ComparisonHeadClassification =
  | { readonly ok: true; readonly head: string }
  | { readonly ok: false; readonly state: "unborn" | "error" };

export type MergeBaseClassification =
  | { readonly ok: true; readonly range: ComparisonRange }
  | {
      readonly ok: false;
      readonly state: "unrelated" | "error";
      readonly cause?: "crossed";
    };

export interface ComparisonStateInput {
  readonly freshness: WorkspaceComparison["freshness"];
  readonly branch: string | null;
  readonly target: string;
  readonly base: string;
  readonly head: string;
  readonly oid: string;
  readonly hasCommittedChanges: boolean;
  readonly treesEqual: boolean;
}

export function automaticTarget(
  available: RemoteRefs,
  base: string | null | undefined,
): string | null {
  return selectAutomaticComparisonTarget(available, { base });
}

/** Prefer an explicit saved comparison selection ahead of automatic target selection. */
export function chooseComparisonTarget(
  available: RemoteRefs,
  req: ComparisonOptions,
): string | null {
  return req.savedComparison ?? selectAutomaticComparisonTarget(available, req);
}

/** Select the remote and validated branch name to fetch before re-reading comparison status. */
export function selectFetchRemote(
  remotesStdout: string,
  target: string | null,
  remoteName?: string,
): FetchRemoteSelection | undefined {
  const remotes = rowsOf(remotesStdout).filter((name) =>
    /^[\w.][\w.-]*$/u.test(name),
  );
  let remote = remotes.includes("origin") ? "origin" : remotes[0];
  if (target !== null && target !== "") {
    remote = remotes.find((name) => target.startsWith(`${name}/`));
  } else if (remoteName !== undefined && remoteName !== "") {
    remote = remotes.find((name) => name === remoteName);
  }
  if (remote === undefined || remote === "") {
    return undefined;
  }
  const targetBranch =
    target !== null && target !== "" ? target.slice(remote.length + 1) : null;
  const safeBranch =
    targetBranch !== null && isValidBranchRef(targetBranch)
      ? targetBranch
      : null;
  return { remote, safeBranch };
}

/** Resolve the branch list, active comparison target, and target commit OID from parsed remote refs. */
export function resolveComparisonTarget(
  available: RemoteRefs,
  req: ComparisonOptions,
): ResolvedComparisonTarget {
  const target = chooseComparisonTarget(available, req);
  const branches = [...available.refs.keys()];
  const oid =
    target !== null && target !== "" ? available.refs.get(target) : undefined;
  return { branches, target, oid };
}

/** Interpret `git rev-parse --verify --quiet HEAD^{commit}` without confusing unborn HEAD with generic errors. */
export function classifyComparisonHead(
  headReply: WorkspaceGitResult,
): ComparisonHeadClassification {
  if (!headReply.ok) {
    return {
      ok: false,
      state: headReply.said === "reading HEAD (exit 1)" ? "unborn" : "error",
    };
  }
  return { ok: true, head: headReply.stdout.trim() };
}

/** Interpret `git merge-base --all <oid> <head>` and construct the comparison snapshot token when unique. */
export function classifyMergeBase(
  forkReply: WorkspaceGitResult,
  target: string,
  oid: string,
  head: string,
): MergeBaseClassification {
  if (!forkReply.ok) {
    return {
      ok: false,
      state:
        forkReply.said === "finding common ancestor (exit 1)"
          ? "unrelated"
          : "error",
    };
  }
  const bases = rowsOf(forkReply.stdout);
  const base = bases[0];
  if (bases.length !== 1 || base === undefined) {
    if (bases.length > 1) {
      return { ok: false, state: "error", cause: "crossed" };
    }
    return { ok: false, state: "error" };
  }
  return {
    ok: true,
    range: {
      base,
      head,
      oid,
      snapshot: formatComparisonSnapshot({ target, oid, base, head }),
    },
  };
}

/** Whether the diverged branch check needs a `HEAD^{tree}` vs `<oid>^{tree}` equality probe. */
export function needsTreeComparison(
  input: Omit<ComparisonStateInput, "hasCommittedChanges" | "treesEqual">,
): boolean {
  const targetBranch = input.target.slice(input.target.indexOf("/") + 1);
  return (
    input.freshness !== "failed" &&
    input.branch !== null &&
    input.branch !== "" &&
    input.branch !== targetBranch &&
    input.base !== input.head &&
    input.base !== input.oid
  );
}

/** Classify the comparison state from freshness, checkout branch, merge-base ancestry, and tree equality. */
export function classifyComparisonState(
  input: ComparisonStateInput,
): WorkspaceComparison["state"] {
  if (input.freshness === "failed") {
    return "error";
  }
  if (input.branch === null || input.branch === "") {
    return "detached";
  }
  if (input.branch === input.target.slice(input.target.indexOf("/") + 1)) {
    return "same";
  }
  if (input.base === input.head) {
    return "merged";
  }
  if (input.base === input.oid) {
    return "ahead";
  }
  return input.hasCommittedChanges && input.treesEqual
    ? "equivalent"
    : "diverged";
}

export const COMPARE_DIFF_ARGS = [
  "diff",
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "--find-renames",
] as const;

async function readRemoteRefs(
  req: WorkspaceStatusRequest,
  deps: WorkspaceOpsDeps,
): Promise<WorkspaceGitResult> {
  const refs = await deps.git(
    [
      "--literal-pathspecs",
      "--no-replace-objects",
      "for-each-ref",
      "--format=%(refname)%09%(objectname)%09%(symref)",
      REMOTE_PREFIX,
    ],
    req.root,
    "comparing branches",
  );
  return refs;
}

/** Read both refs concurrently so the committed paths describe this snapshot of the checkout. */
export async function comparisonInputs(
  req: WorkspaceStatusRequest,
  deps: WorkspaceOpsDeps,
): Promise<[WorkspaceGitResult, WorkspaceGitResult]> {
  const compared = await Promise.all([
    readRemoteRefs(req, deps),
    deps.git(
      [
        "--literal-pathspecs",
        "rev-parse",
        "--verify",
        "--quiet",
        "HEAD^{commit}",
      ],
      req.root,
      "reading HEAD",
    ),
  ]);
  return compared;
}

const FETCH_LIMIT_MS = 60_000;
const inFlightFetches = new Map<string, Promise<"fetched" | "failed">>();

async function fetchRemoteLocal(
  root: string,
  target: string | null,
  remoteName: string | undefined,
  deps: WorkspaceOpsDeps,
): Promise<boolean> {
  const remotesReply = await deps.git(
    ["--literal-pathspecs", "--no-replace-objects", "remote"],
    root,
    "comparing branches",
  );
  if (!remotesReply.ok) {
    throw new Error(`remote: ${remotesReply.said}`);
  }
  const selected = selectFetchRemote(remotesReply.stdout, target, remoteName);
  if (selected === undefined) {
    return false;
  }
  const { remote, safeBranch } = selected;
  const refspec = (branch: string): string =>
    `+refs/heads/${branch}:${REMOTE_PREFIX}${remote}/${branch}`;
  const fetched = await deps.git(
    [
      "--literal-pathspecs",
      "--no-replace-objects",
      "fetch",
      "--no-tags",
      "--no-prune",
      "--no-write-fetch-head",
      "--no-recurse-submodules",
      "--refmap=",
      "--",
      remote,
      ...(safeBranch !== null && safeBranch !== ""
        ? [refspec(safeBranch)]
        : []),
      refspec("*"),
    ],
    root,
    "comparing branches",
    { limitMs: FETCH_LIMIT_MS },
  );
  if (!fetched.ok) {
    throw new Error(`fetch: ${fetched.said}`);
  }
  return true;
}

/** Fetch remote tracking refs ahead of reading status so working and committed views stay consistent. */
export async function refreshRemoteLocal(
  req: WorkspaceStatusRequest,
  deps: WorkspaceOpsDeps,
): Promise<"fetched" | "failed"> {
  const key = JSON.stringify([
    req.root,
    req.scope,
    req.remoteName,
    req.defaultBranch,
    req.taskBranchPrefix,
    req.base,
    req.explicitBase,
    req.savedComparison,
  ]);
  const existing = inFlightFetches.get(key);
  if (existing !== undefined) {
    return existing;
  }
  const running = (async (): Promise<"fetched" | "failed"> => {
    try {
      const refsReply = await readRemoteRefs(req, deps);
      if (!refsReply.ok) {
        throw new Error(`for-each-ref: ${refsReply.said}`);
      }
      const available = parseRemoteRefs(refsReply.stdout);
      const target = chooseComparisonTarget(available, req);
      const fetched = await fetchRemoteLocal(
        req.root,
        target,
        req.remoteName,
        deps,
      );
      return fetched ? "fetched" : "failed";
    } catch (error) {
      deps.warn?.(
        `[taskWorkspace] comparing branches, fetching: ${error instanceof Error ? error.message : String(error)}`,
      );
      return "failed";
    }
  })();
  inFlightFetches.set(key, running);
  try {
    return await running;
  } finally {
    if (inFlightFetches.get(key) === running) {
      inFlightFetches.delete(key);
    }
  }
}

interface ComparisonInputs {
  req: WorkspaceStatusRequest;
  deps: WorkspaceOpsDeps;
  refsReply: WorkspaceGitResult;
  headReply: WorkspaceGitResult;
}

function initialComparison(
  req: WorkspaceStatusRequest,
  freshness: WorkspaceComparison["freshness"],
): WorkspaceComparison {
  return {
    branches: [],
    target: req.savedComparison ?? null,
    custom: typeof req.savedComparison === "string",
    state: "error",
    freshness,
  };
}

/** The status page and expansion must agree on target, merge base, and snapshot identity. */
async function comparisonRange(
  { req, deps, refsReply, headReply }: ComparisonInputs,
  view: WorkspaceComparison,
): Promise<ComparisonRange | undefined> {
  if (!refsReply.ok) {
    throw new Error(`for-each-ref: ${refsReply.said}`);
  }
  const available = parseRemoteRefs(refsReply.stdout);
  const { branches, target, oid } = resolveComparisonTarget(available, req);
  view.target = target;
  view.branches = branches;
  if (oid === undefined || oid === "" || target === null || target === "") {
    view.state = "missing";
    return undefined;
  }
  view.targetOid = oid;
  const headResult = classifyComparisonHead(headReply);
  if (!headResult.ok) {
    view.state = headResult.state;
    return undefined;
  }
  const fork = await deps.git(
    [
      "--literal-pathspecs",
      "--no-replace-objects",
      "merge-base",
      "--all",
      oid,
      headResult.head,
    ],
    req.root,
    "finding common ancestor",
  );
  const mergeBase = classifyMergeBase(fork, target, oid, headResult.head);
  if (!mergeBase.ok) {
    view.state = mergeBase.state;
    if (mergeBase.cause !== undefined) {
      view.cause = mergeBase.cause;
    }
    return undefined;
  }
  return mergeBase.range;
}

export async function resolveComparisonRange(
  req: WorkspaceStatusRequest,
  deps: WorkspaceOpsDeps,
): Promise<ComparisonRange | undefined> {
  const [refsReply, headReply] = await comparisonInputs(req, deps);
  if (!refsReply.ok || !headReply.ok) {
    return undefined;
  }
  return comparisonRange(
    { req, deps, refsReply, headReply },
    initialComparison(req, "cached"),
  );
}

export async function comparisonDiff(
  deps: WorkspaceOpsDeps,
  root: string,
  base: string,
  head?: string,
): Promise<WorkspaceChangeView[]> {
  const diff = await deps.git(
    [
      "--literal-pathspecs",
      "--no-replace-objects",
      ...COMPARE_DIFF_ARGS,
      "--raw",
      "--numstat",
      "-z",
      base,
      ...(head === undefined ? [] : [head]),
      "--",
    ],
    root,
    "comparing branches",
  );
  if (!diff.ok) {
    throw new Error(`diff: ${diff.said}`);
  }
  return parseRawAndNumstat(diff.stdout);
}

/** Keep the full range for net counts without expanding the wire response. */
export interface ComparedWorkspace {
  comparison: WorkspaceComparison;
  committed?: { base: string; changes: WorkspaceChangeView[] };
}

export async function compareWorkspace(
  inputs: ComparisonInputs,
  branch: string | null,
  freshness: WorkspaceComparison["freshness"],
): Promise<ComparedWorkspace> {
  const { req, deps } = inputs;
  const view = initialComparison(req, freshness);
  try {
    const range = await comparisonRange(inputs, view);
    if (!range || view.target === null) {
      return { comparison: view };
    }
    const { head, base, oid, snapshot } = range;
    const mightBeDiverged = needsTreeComparison({
      freshness: view.freshness,
      branch,
      target: view.target,
      base,
      head,
      oid,
    });

    // Wave 3: compute committed changes, ahead/behind counts, and tree comparison in parallel.
    const [committedChanges, treesReply, countsReply] = await Promise.all([
      base === head ? [] : comparisonDiff(deps, req.root, base, head),
      mightBeDiverged
        ? deps.git(
            [
              "--literal-pathspecs",
              "--no-replace-objects",
              "rev-parse",
              `${head}^{tree}`,
              `${oid}^{tree}`,
            ],
            req.root,
            "comparing branches",
          )
        : Promise.resolve(),
      oid === head
        ? Promise.resolve({ ok: true, stdout: "0\t0", said: "" })
        : deps.git(
            [
              "--literal-pathspecs",
              "--no-replace-objects",
              "rev-list",
              "--left-right",
              "--count",
              `${oid}...${head}`,
            ],
            req.root,
            "counting commits",
          ),
    ]);
    const counts = countsReply.ok
      ? parseAheadBehind(countsReply.stdout)
      : undefined;
    if (counts !== undefined) {
      view.ahead = counts.ahead;
      view.behind = counts.behind;
    }
    view.committed = {
      snapshot,
      changes: committedChanges.slice(0, CHANGES_MAX),
      truncated: committedChanges.length > CHANGES_MAX,
    };
    let treesEqual = false;
    if (committedChanges.length > 0 && treesReply) {
      if (!treesReply.ok) {
        throw new Error(`rev-parse: ${treesReply.said}`);
      }
      const trees = rowsOf(treesReply.stdout);
      treesEqual = trees.length === 2 && trees[0] === trees[1];
    }
    view.state = classifyComparisonState({
      freshness: view.freshness,
      branch,
      target: view.target,
      base,
      head,
      oid,
      hasCommittedChanges: committedChanges.length > 0,
      treesEqual,
    });
    if (view.state !== "error") {
      return {
        comparison: view,
        committed: { base, changes: committedChanges },
      };
    }
  } catch (error) {
    deps.warn?.(
      `[taskWorkspace] comparing branches: ${error instanceof Error ? error.message : String(error)}`,
    );
    view.state = "error";
  }
  return { comparison: view };
}
