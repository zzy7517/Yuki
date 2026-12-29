import {
  formatComparisonSnapshot,
  type WorkspaceComparison,
} from "@yuki/client-contracts";
import {
  parseRemoteRefs as nativeParseRemoteRefs,
  selectAutomaticComparisonTarget as nativeSelectAutomaticComparisonTarget,
} from "@yuki/native";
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
 * into remote tracking ref OIDs and symbolic remote HEAD defaults via Blood (`yuki_remote_refs`).
 */
export function parseRemoteRefs(out: string): RemoteRefs {
  return nativeParseRemoteRefs(out);
}

export function automaticTarget(
  available: RemoteRefs,
  base: string | null | undefined,
): string | null {
  return selectAutomaticComparisonTarget(available, { base });
}

/**
 * Shared automatic comparison branch selector used by both host and remote daemon via Blood
 * (`yuki_compare_target`). Aligns with the project's default remote branch ahead of non-explicit
 * recorded base hints, and never lets a task branch hijack the automatic baseline.
 */
export function selectAutomaticComparisonTarget(
  available: {
    readonly refs: ReadonlyMap<string, string>;
    readonly defaults: ReadonlyMap<string, string>;
  },
  options?: AutomaticComparisonOptions,
): string | null {
  return nativeSelectAutomaticComparisonTarget(available, options);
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
