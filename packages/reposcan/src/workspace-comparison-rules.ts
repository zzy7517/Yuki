import {
  formatComparisonSnapshot,
  type WorkspaceComparison,
} from "@yuki/client-contracts";
import { isTaskBranchName, taskNumberFromBranch } from "./branches";
import { isValidBranchRef } from "./remote-git";
import type { ComparisonOptions, WorkspaceGitResult } from "./workspace-types";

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

export interface AutomaticComparisonOptions {
  readonly remoteName?: string | undefined;
  readonly defaultBranch?: string | null | undefined;
  readonly base?: string | null | undefined;
  readonly explicitBase?: boolean | undefined;
  readonly taskBranchPrefix?: string | undefined;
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

export function rowsOf(out: string): string[] {
  const rows = out.split("\n");
  if (rows.at(-1) === "") {
    rows.pop();
  }
  return rows;
}

/**
 * Parse `git for-each-ref --format=%(refname)%09%(objectname)%09%(symref) refs/remotes/` output
 * into remote tracking ref OIDs and symbolic remote HEAD defaults.
 */
export function parseRemoteRefs(out: string): RemoteRefs {
  const refs = new Map<string, string>();
  const defaults = new Map<string, string>();
  for (const row of rowsOf(out)) {
    const [ref, oid, link] = row.split("\t");
    if (ref === undefined || !ref.startsWith(REMOTE_PREFIX)) {
      continue;
    }
    const name = ref.slice(REMOTE_PREFIX.length);
    if (link !== undefined && link.startsWith(REMOTE_PREFIX)) {
      defaults.set(name, link.slice(REMOTE_PREFIX.length));
    } else if (oid !== undefined && oid !== "" && !name.endsWith("/HEAD")) {
      refs.set(name, oid);
    }
  }
  return { refs, defaults };
}

export function automaticTarget(
  available: RemoteRefs,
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
  options?: AutomaticComparisonOptions,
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
