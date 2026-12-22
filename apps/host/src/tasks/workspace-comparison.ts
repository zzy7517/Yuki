import type {
  WorkspaceChangeView,
  WorkspaceComparison,
} from "@yuki/client-contracts";
import {
  parseAheadBehind,
  selectAutomaticComparisonTarget,
} from "@yuki/remote/workspace-ops";
import { messageOf } from "../store";
import { Refusal } from "../wire";
import { CHANGES_MAX, readDiff, rowsOf, type Checkout } from "./workspace-git";

type Repository = Checkout & {
  base: string | null;
  defaultBranch?: string | null;
  explicitBase?: boolean;
};
type RefreshMode = boolean | "fetched" | "failed";
const prefix = "refs/remotes/";
const inFlightFetches = new Map<string, Promise<"fetched" | "failed">>();
const diffArgs = [
  "diff",
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "--find-renames",
];

async function git(where: Checkout, ...args: string[]) {
  const reply = await where.machine.git(
    ["--no-replace-objects", ...args],
    where.path,
    "comparing branches",
  );
  // Git's own words, and which question it did not answer, go with the refusal: the page is told
  // no more than that the branches could not be compared, and whoever catches it says them
  // (`saidOf`).
  if (!reply.ok)
    throw new Refusal("git_failed", "Could not compare branches", {
      detail: `${args[0]}: ${reply.said}`.slice(0, 300),
    });
  return reply.stdout;
}

/** What a comparison that failed said: git's own words when it answered, the error's otherwise. */
function saidOf(error: unknown): string {
  return error instanceof Refusal
    ? String(error.problem.params?.detail ?? error.message)
    : messageOf(error);
}

export async function remoteRefs(where: Checkout) {
  const refs = new Map<string, string>();
  const defaults = new Map<string, string>();
  const out = await git(
    where,
    "for-each-ref",
    "--format=%(refname)%09%(objectname)%09%(symref)",
    prefix,
  );
  for (const row of rowsOf(out)) {
    const [ref, oid, link] = row.split("\t");
    const name = ref!.slice(prefix.length);
    if (link) defaults.set(name, link.slice(prefix.length));
    else if (oid && !name.endsWith("/HEAD")) refs.set(name, oid);
  }
  return { refs, defaults };
}

function automatic(
  available: Awaited<ReturnType<typeof remoteRefs>>,
  where: Pick<Repository, "base" | "defaultBranch" | "explicitBase">,
) {
  return selectAutomaticComparisonTarget(available, {
    defaultBranch: where.defaultBranch,
    base: where.base,
    explicitBase: where.explicitBase,
  });
}

// Network access only on a deliberate refresh. Never honor configured fetch
/**
 * Reject client-supplied branch names that cannot safely be placed inside a git refspec
 * (`git check-ref-format` rules plus no leading `-`, no `:`, no glob/whitespace/control chars).
 */
export function isValidBranchRef(branch: string): boolean {
  if (branch === "" || branch.startsWith("-") || branch.startsWith("/"))
    return false;
  if (branch.endsWith("/") || branch.endsWith(".") || branch.endsWith(".lock"))
    return false;
  if (
    branch.includes("..") ||
    branch.includes("//") ||
    branch.includes("@{") ||
    branch.includes("/.")
  )
    return false;
  return !/[\u0000-\u0020\u007f~^:?*[\\]/.test(branch);
}

// destinations (which can point at local heads), prune or write FETCH_HEAD.
async function fetchRemote(where: Checkout, target: string | null) {
  const remotes = rowsOf(await git(where, "remote")).filter((name) =>
    /^[\w.][\w.-]*$/.test(name),
  );
  const remote = target
    ? remotes.find((name) => target.startsWith(name + "/"))
    : remotes.includes("origin")
      ? "origin"
      : remotes[0];
  if (!remote) return false;
  const targetBranch = target ? target.slice(remote.length + 1) : null;
  const safeBranch =
    targetBranch !== null && isValidBranchRef(targetBranch)
      ? targetBranch
      : null;
  const refspec = (branch: string) =>
    "+refs/heads/" + branch + ":" + prefix + remote + "/" + branch;
  // A tracked branch may have disappeared on the server. An explicit
  // refspec makes that a failure even when the local snapshot still exists.
  await git(
    where,
    "fetch",
    "--no-tags",
    "--no-prune",
    "--no-write-fetch-head",
    "--no-recurse-submodules",
    "--refmap=",
    "--",
    remote,
    ...(safeBranch ? [refspec(safeBranch)] : []),
    // Discover new options on the same remote as well.
    refspec("*"),
  );
  return true;
}

// --raw and --numstat describe the same diff in the same order. -z keeps
// tabs, newlines and both names of a rename out of the metadata.
async function changesBetween(where: Checkout, base: string, head: string) {
  if (base === head) return [];
  const out = (
    await git(where, ...diffArgs, "--raw", "--numstat", "-z", base, head, "--")
  ).split("\0");
  let i = 0;
  const changes: WorkspaceChangeView[] = [];
  while (out[i]?.startsWith(":")) {
    const code = out[i++]!.split(" ").at(-1)![0];
    const from = code === "R" ? out[i++]! : null;
    const path = out[i++]!;
    changes.push({
      path,
      from,
      staged: false,
      plus: 0,
      minus: 0,
      change:
        code === "R"
          ? "renamed"
          : code === "A"
            ? "added"
            : code === "D"
              ? "deleted"
              : "modified",
    });
  }
  for (const change of changes) {
    const [plus, minus] = out[i++]!.split("\t");
    if (change.from !== null) i += 2;
    change.plus = plus === "-" ? -1 : Number(plus);
    change.minus = minus === "-" ? -1 : Number(minus);
  }
  return changes;
}

async function rawEntriesBetween(
  where: Checkout,
  base: string,
  head: string,
  paths?: readonly string[],
) {
  if (base === head) return [];
  const out = (
    await git(
      where,
      ...diffArgs,
      "--raw",
      "-z",
      base,
      head,
      "--",
      ...(paths ?? []),
    )
  ).split("\0");
  let i = 0;
  const entries: {
    path: string;
    from: string | null;
    change: WorkspaceChangeView["change"];
  }[] = [];
  while (out[i]?.startsWith(":")) {
    const code = out[i++]!.split(" ").at(-1)![0];
    const from = code === "R" ? out[i++]! : null;
    const path = out[i++]!;
    entries.push({
      path,
      from,
      change:
        code === "R"
          ? "renamed"
          : code === "A"
            ? "added"
            : code === "D"
              ? "deleted"
              : "modified",
    });
  }
  return entries;
}

/** Fetch remote tracking refs ahead of reading status so working and committed views stay consistent. */
export async function refreshComparisonRemote(
  where: Repository,
  saved: unknown,
): Promise<"fetched" | "failed"> {
  const key = JSON.stringify([
    where.path,
    where.scope ?? "",
    typeof saved === "string" ? saved : null,
  ]);
  const existing = inFlightFetches.get(key);
  if (existing !== undefined) return existing;
  const running = (async (): Promise<"fetched" | "failed"> => {
    try {
      const available = await remoteRefs(where);
      const target =
        typeof saved === "string" ? saved : automatic(available, where);
      const fetched = await fetchRemote(where, target);
      return fetched ? "fetched" : "failed";
    } catch (error) {
      where.warn(
        `[taskWorkspace] comparing branches, fetching: ${saidOf(error)}`,
      );
      return "failed";
    }
  })().finally(() => {
    if (inFlightFetches.get(key) === running) inFlightFetches.delete(key);
  });
  inFlightFetches.set(key, running);
  return running;
}

async function resolve(
  where: Repository,
  saved: unknown,
  refresh: RefreshMode,
  view: WorkspaceComparison,
) {
  // Fetch remote refs and HEAD commit OID concurrently when no remote fetch is needed.
  const tipPromise = where.machine.git(
    ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
    where.path,
    "reading HEAD",
  );
  // Ensure unhandled rejections never escape if `remoteRefs` throws before `tipPromise` is awaited.
  tipPromise.catch(() => undefined);
  let available = await remoteRefs(where);
  const target = () =>
    typeof saved === "string" ? saved : automatic(available, where);
  view.target = target();
  if (refresh === true) {
    try {
      const fetched = await fetchRemote(where, view.target);
      available = await remoteRefs(where);
      view.target = target();
      view.freshness = fetched ? "fetched" : "failed";
    } catch (error) {
      where.warn(
        `[taskWorkspace] comparing branches, fetching: ${saidOf(error)}`,
      );
      view.freshness = "failed";
    }
  } else if (refresh === "fetched" || refresh === "failed") {
    view.freshness = refresh;
  }
  view.branches = [...available.refs.keys()];
  const oid = view.target && available.refs.get(view.target);
  if (!oid) {
    view.state = "missing";
    return;
  }
  view.targetOid = oid;
  const tip = await tipPromise;
  if (!tip.ok) {
    view.state = tip.said === "reading HEAD (exit 1)" ? "unborn" : "error";
    return;
  }
  const head = tip.stdout.trim();
  const fork = await where.machine.git(
    ["--no-replace-objects", "merge-base", "--all", oid, head],
    where.path,
    "finding common ancestor",
  );
  if (!fork.ok) {
    view.state =
      fork.said === "finding common ancestor (exit 1)" ? "unrelated" : "error";
    return;
  }
  const bases = rowsOf(fork.stdout);
  // More than one common ancestor (each branch merged the other's older tips): which of them to
  // compare from is not git's to say, so nothing is compared. Said apart from a failure, for
  // nothing failed, and comparing again would change nothing.
  if (bases.length !== 1) {
    if (bases.length > 1) view.cause = "crossed";
    return;
  }
  const base = bases[0]!;
  return {
    head,
    base,
    oid,
    snapshot: [view.target, oid, base, head].join(":"),
  };
}

function initial(saved: unknown): WorkspaceComparison {
  return {
    branches: [],
    target: typeof saved === "string" ? saved : null,
    custom: typeof saved === "string",
    state: "error",
    freshness: "cached",
  };
}

export async function compareCheckout(
  where: Repository,
  branch: string | null,
  saved: unknown,
  refresh: RefreshMode,
) {
  const view = initial(saved);
  try {
    const range = await resolve(where, saved, refresh, view);
    if (!range) return view;
    const { head, base, oid, snapshot } = range;
    const mightBeDiverged =
      view.freshness !== "failed" &&
      Boolean(branch) &&
      branch !== view.target?.slice(view.target.indexOf("/") + 1) &&
      base !== head &&
      base !== oid;
    const [changes, treesOut, countsOut] = await Promise.all([
      changesBetween(where, base, head),
      mightBeDiverged
        ? git(where, "rev-parse", head + "^{tree}", oid + "^{tree}")
        : Promise.resolve(undefined),
      oid === head
        ? Promise.resolve("0\t0")
        : where.machine
            .git(
              [
                "--no-replace-objects",
                "rev-list",
                "--left-right",
                "--count",
                `${oid}...${head}`,
              ],
              where.path,
              "counting commits",
            )
            .then((reply) => (reply.ok ? reply.stdout : undefined)),
    ]);
    const counts =
      countsOut !== undefined ? parseAheadBehind(countsOut) : undefined;
    if (counts !== undefined) {
      view.ahead = counts.ahead;
      view.behind = counts.behind;
    }
    view.committed = {
      snapshot,
      changes: changes.slice(0, CHANGES_MAX),
      truncated: changes.length > CHANGES_MAX,
    };
    // Only ancestry proves integration. Identical trees after a non-empty
    // change can suggest a squash or rebase, never prove one.
    if (view.freshness === "failed") view.state = "error";
    else if (!branch) view.state = "detached";
    else if (branch === view.target?.slice(view.target.indexOf("/") + 1))
      view.state = "same";
    else if (base === head) view.state = "merged";
    else if (base === oid) view.state = "ahead";
    else {
      view.state = "diverged";
      if (changes.length && treesOut !== undefined) {
        const trees = rowsOf(treesOut);
        if (trees.length === 2 && trees[0] === trees[1])
          view.state = "equivalent";
      }
    }
  } catch (error) {
    // The page is told no more than that the branches could not be compared. What went wrong is
    // for the log: git's own words, or what the machine's connection said.
    where.warn(`[taskWorkspace] comparing branches: ${saidOf(error)}`);
    view.state = "error";
  }
  return view;
}

export async function committedDiff(
  where: Repository,
  saved: unknown,
  snapshot: string,
  path: string,
  from?: string,
) {
  // The client token only detects stale rows. Never pass it to Git as a revision.
  const range = await resolve(where, saved, false, initial(saved));
  const gone = () =>
    new Refusal("no_such_change", "No committed change for this path");
  if (!range || range.snapshot !== snapshot)
    throw new Refusal("stale_comparison", "Refresh the comparison");
  const { base, head } = range;
  const entries = await rawEntriesBetween(
    where,
    base,
    head,
    from ? [from, path] : undefined,
  );
  const entry = entries.find((one) => one.path === path);
  if (!entry) throw gone();
  const out = await git(
    where,
    "--literal-pathspecs",
    ...diffArgs,
    "--unified=3",
    base,
    head,
    "--",
    ...(entry.from ? [entry.from] : []),
    path,
  );
  const diff = readDiff(path, out);
  if (!diff) throw gone();
  return { ...diff, change: entry.change, from: entry.from };
}
