import {
  formatComparisonSnapshot,
  type WorkspaceComparison,
  type WorkspaceChangeView,
} from "@yuki/client-contracts";
import { isTaskBranchName, taskNumberFromBranch } from "./branches";
import { isValidBranchRef } from "./remote-git";

import type {
  WorkspaceGitResult,
  ComparisonOptions,
  WorkspaceStatusRequest,
  WorkspaceOpsDeps,
} from "./workspace-types";
import {
  CHANGES_MAX,
  rowsOf,
  parseAheadBehind,
  parseRawAndNumstat,
} from "./workspace-output";

const REMOTE_PREFIX = "refs/remotes/";
export const COMPARE_DIFF_ARGS = [
  "diff",
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "--find-renames",
] as const;

export function parseRemoteRefs(out: string): {
  refs: Map<string, string>;
  defaults: Map<string, string>;
} {
  const refs = new Map<string, string>();
  const defaults = new Map<string, string>();
  for (const row of rowsOf(out)) {
    const [ref, oid, link] = row.split("\t");
    if (ref === undefined || ref === "") {
      continue;
    }
    const name = ref.slice(REMOTE_PREFIX.length);
    if (link !== undefined && link !== "") {
      defaults.set(name, link.slice(REMOTE_PREFIX.length));
    } else if (oid !== undefined && oid !== "" && !name.endsWith("/HEAD")) {
      refs.set(name, oid);
    }
  }
  return { refs, defaults };
}

export function automaticTarget(
  available: ReturnType<typeof parseRemoteRefs>,
  base: string | null | undefined,
): string | null {
  return selectAutomaticComparisonTarget(available, { base });
}

/**
 * Shared automatic comparison branch selector used by both host and remote daemon.
 * Aligns with the project's default remote branch (`defaultBranch` / `origin/HEAD` / `<remote>/HEAD`
 * / `origin/main` / `origin/master`) ahead of non-explicit recorded base hints, and never lets a
 * task branch hijack the automatic baseline.
 */
export function selectAutomaticComparisonTarget(
  available: {
    readonly refs: ReadonlyMap<string, string>;
    readonly defaults: ReadonlyMap<string, string>;
  },
  options?: {
    readonly remoteName?: string | undefined;
    readonly defaultBranch?: string | null | undefined;
    readonly base?: string | null | undefined;
    readonly explicitBase?: boolean | undefined;
    readonly taskBranchPrefix?: string | undefined;
  },
): string | null {
  const { defaults } = available;
  const remote = options?.remoteName;
  const refs =
    remote !== undefined && remote !== ""
      ? new Map(
          [...available.refs].filter(([name]) => name.startsWith(`${remote}/`)),
        )
      : available.refs;
  const branchOfRef = (name: string): string =>
    available.refs.has(name) ? name.slice(name.indexOf("/") + 1) : name;
  // An explicit or configured branch may share the task prefix. Legacy task references
  // still encode a dependency in the branch name.
  const baseline = (raw: string | null | undefined): string | undefined => {
    const name = raw?.trim().replace(/^refs\/(heads|remotes)\//u, "") ?? "";
    return name !== "" && taskNumberFromBranch(branchOfRef(name)) === undefined
      ? name
      : undefined;
  };
  const expand = (name: string | undefined): string[] => {
    if (name === undefined || name === "") {
      return [];
    }
    const list = [name];
    if (refs.has(name)) {
      return list;
    }
    const originCandidate = `origin/${name}`;
    list.push(originCandidate);
    for (const ref of refs.keys()) {
      if (ref === originCandidate) {
        continue;
      }
      const slash = ref.indexOf("/");
      if (slash > 0 && ref.slice(slash + 1) === name) {
        list.push(ref);
      }
    }
    return list;
  };
  const hint = baseline(options?.base);
  if (options?.explicitBase === true && hint !== undefined) {
    const explicit = available.refs.has(hint)
      ? hint
      : expand(hint).find((name) => refs.has(name));
    if (explicit !== undefined && explicit !== "") {
      return explicit;
    }
  }
  const configured = baseline(options?.defaultBranch);
  if (configured !== undefined && configured !== "") {
    return expand(configured).find((name) => refs.has(name)) ?? null;
  }
  const isTaskBranchRefName = (name: string): boolean =>
    isTaskBranchName(branchOfRef(name), options?.taskBranchPrefix);
  const safeHint =
    hint !== undefined && !isTaskBranchRefName(hint) ? hint : undefined;
  const candidates = [
    defaults.get(`${remote ?? "origin"}/HEAD`),
    ...defaults.values(),
    "origin/main",
    "origin/master",
    ...[...refs.keys()].filter((name) => /^[^/]+\/(main|master)$/u.test(name)),
    ...(safeHint !== undefined && safeHint !== "" ? expand(safeHint) : []),
  ];
  const chosen = candidates.find(
    (name): name is string =>
      name !== undefined &&
      name !== "" &&
      refs.has(name) &&
      !isTaskBranchRefName(name),
  );
  if (chosen !== undefined && chosen !== "") {
    return chosen;
  }
  const nonTask = [...refs.keys()].filter((name) => !isTaskBranchRefName(name));
  return nonTask.length === 1 ? (nonTask[0] ?? null) : null;
}

function chooseTarget(
  available: ReturnType<typeof parseRemoteRefs>,
  req: ComparisonOptions,
): string | null {
  return req.savedComparison ?? selectAutomaticComparisonTarget(available, req);
}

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
  const remotes = rowsOf(remotesReply.stdout).filter((name) =>
    /^[\w.][\w.-]*$/u.test(name),
  );
  let remote = remotes.includes("origin") ? "origin" : remotes[0];
  if (target !== null && target !== "") {
    remote = remotes.find((name) => target.startsWith(`${name}/`));
  } else if (remoteName !== undefined && remoteName !== "") {
    remote = remotes.find((name) => name === remoteName);
  }
  if (remote === undefined || remote === "") {
    return false;
  }
  const targetBranch =
    target !== null && target !== "" ? target.slice(remote.length + 1) : null;
  const safeBranch =
    targetBranch !== null && isValidBranchRef(targetBranch)
      ? targetBranch
      : null;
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
      const target = chooseTarget(available, req);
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

export interface ComparisonRange {
  readonly head: string;
  readonly base: string;
  readonly oid: string;
  readonly snapshot: string;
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
  const target = chooseTarget(available, req);
  view.target = target;
  view.branches = [...available.refs.keys()];
  const oid =
    target !== null && target !== "" ? available.refs.get(target) : undefined;
  if (oid === undefined || oid === "" || target === null || target === "") {
    view.state = "missing";
    return undefined;
  }
  view.targetOid = oid;
  if (!headReply.ok) {
    view.state =
      headReply.said === "reading HEAD (exit 1)" ? "unborn" : "error";
    return undefined;
  }
  const head = headReply.stdout.trim();
  const fork = await deps.git(
    [
      "--literal-pathspecs",
      "--no-replace-objects",
      "merge-base",
      "--all",
      oid,
      head,
    ],
    req.root,
    "finding common ancestor",
  );
  if (!fork.ok) {
    view.state =
      fork.said === "finding common ancestor (exit 1)" ? "unrelated" : "error";
    return undefined;
  }

  const bases = rowsOf(fork.stdout);
  const base = bases[0];
  if (bases.length !== 1 || base === undefined) {
    if (bases.length > 1) {
      view.cause = "crossed";
    }
    return undefined;
  }
  return {
    base,
    head,
    oid,
    snapshot: formatComparisonSnapshot({ target, oid, base, head }),
  };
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
    if (!range) {
      return { comparison: view };
    }
    const { head, base, oid, snapshot } = range;
    const mightBeDiverged =
      view.freshness !== "failed" &&
      Boolean(branch) &&
      branch !== view.target?.slice(view.target.indexOf("/") + 1) &&
      base !== head &&
      base !== oid;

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
    if (view.freshness === "failed") {
      view.state = "error";
    } else if (branch === null || branch === "") {
      view.state = "detached";
    } else if (branch === view.target?.slice(view.target.indexOf("/") + 1)) {
      view.state = "same";
    } else if (base === head) {
      view.state = "merged";
    } else if (base === oid) {
      view.state = "ahead";
    } else {
      view.state = "diverged";
      if (committedChanges.length > 0 && treesReply) {
        if (!treesReply.ok) {
          throw new Error(`rev-parse: ${treesReply.said}`);
        }
        const trees = rowsOf(treesReply.stdout);
        if (trees.length === 2 && trees[0] === trees[1]) {
          view.state = "equivalent";
        }
      }
    }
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
