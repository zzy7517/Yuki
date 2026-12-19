import type {
  WorkspaceChangeView,
  WorkspaceComparison,
} from "@eta/client-contracts";
import { Refusal } from "../wire";
import { CHANGES_MAX, readDiff, rowsOf, type Checkout } from "./workspace-git";

type Repository = Checkout & { base: string | null };
const prefix = "refs/remotes/";
const diffArgs = [
  "diff",
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "--find-renames",
];

async function git(where: Checkout, ...args: string[]): Promise<string> {
  const reply = await where.machine.git(
    ["--no-replace-objects", ...args],
    where.path,
    "comparing branches",
  );
  if (!reply.ok) {
    throw new Refusal("git_failed", "Could not compare branches");
  }
  return reply.stdout;
}

export async function remoteRefs(
  where: Checkout,
): Promise<{ refs: Map<string, string>; defaults: Map<string, string> }> {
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
    if (link) {
      defaults.set(name, link.slice(prefix.length));
    } else if (oid && !name.endsWith("/HEAD")) {
      refs.set(name, oid);
    }
  }
  return { refs, defaults };
}

function automatic(
  { refs, defaults }: Awaited<ReturnType<typeof remoteRefs>>,
  base: string | null,
): string | null {
  const hint = base?.replace(/^refs\/(heads|remotes)\//, "");
  const candidates = [
    ...(hint ? [hint, "origin/" + hint] : []),
    defaults.get("origin/HEAD"),
    ...defaults.values(),
    "origin/main",
    "origin/master",
    ...[...refs.keys()].filter((name) => /^[^/]+\/(main|master)$/.test(name)),
  ];
  return (
    candidates.find((name) => name && refs.has(name)) ??
    (refs.size === 1 ? [...refs.keys()][0]! : null)
  );
}

// Network access only on a deliberate refresh. Never honor configured fetch
// destinations (which can point at local heads), prune or write FETCH_HEAD.
async function fetchRemote(
  where: Checkout,
  target: string | null,
): Promise<boolean> {
  const remotes = rowsOf(await git(where, "remote")).filter((name) =>
    /^[\w.][\w.-]*$/.test(name),
  );
  const remote = target
    ? remotes.find((name) => target.startsWith(name + "/"))
    : remotes.includes("origin")
      ? "origin"
      : remotes[0];
  if (!remote) {
    return false;
  }
  const refspec = (branch: string): string =>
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
    ...(target ? [refspec(target.slice(remote.length + 1))] : []),
    // Discover new options on the same remote as well.
    refspec("*"),
  );
  return true;
}

// --raw and --numstat describe the same diff in the same order. -z keeps
// tabs, newlines and both names of a rename out of the metadata.
async function changesBetween(
  where: Checkout,
  base: string,
  head: string,
): Promise<WorkspaceChangeView[]> {
  if (base === head) {
    return [];
  }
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
    if (change.from !== null) {
      i += 2;
    }
    change.plus = plus === "-" ? -1 : Number(plus);
    change.minus = minus === "-" ? -1 : Number(minus);
  }
  return changes;
}

async function resolve(
  where: Repository,
  saved: unknown,
  refresh: boolean,
  view: WorkspaceComparison,
): Promise<
  { head: string; base: string; oid: string; snapshot: string } | undefined
> {
  let available = await remoteRefs(where);
  const target = (): string | null =>
    typeof saved === "string" ? saved : automatic(available, where.base);
  view.target = target();
  if (refresh) {
    try {
      const fetched = await fetchRemote(where, view.target);
      available = await remoteRefs(where);
      view.target = target();
      view.freshness = fetched ? "fetched" : "failed";
    } catch {
      view.freshness = "failed";
    }
  }
  view.branches = [...available.refs.keys()];
  const oid = view.target && available.refs.get(view.target);
  if (!oid) {
    view.state = "missing";
    return;
  }
  view.targetOid = oid;
  const tip = await where.machine.git(
    ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
    where.path,
    "reading HEAD",
  );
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
  if (bases.length !== 1) {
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
  refresh: boolean,
): Promise<WorkspaceComparison> {
  const view = initial(saved);
  try {
    const range = await resolve(where, saved, refresh, view);
    if (!range) {
      return view;
    }
    const { head, base, oid, snapshot } = range;
    const changes = await changesBetween(where, base, head);
    view.committed = {
      snapshot,
      changes: changes.slice(0, CHANGES_MAX),
      truncated: changes.length > CHANGES_MAX,
    };
    // Only ancestry proves integration. Identical trees after a non-empty
    // change can suggest a squash or rebase, never prove one.
    if (view.freshness === "failed") {
      view.state = "error";
    } else if (!branch) {
      view.state = "detached";
    } else if (branch === view.target?.slice(view.target.indexOf("/") + 1)) {
      view.state = "same";
    } else if (base === head) {
      view.state = "merged";
    } else if (base === oid) {
      view.state = "ahead";
    } else {
      view.state = "diverged";
      if (changes.length) {
        const trees = rowsOf(
          await git(where, "rev-parse", head + "^{tree}", oid + "^{tree}"),
        );
        if (trees.length === 2 && trees[0] === trees[1]) {
          view.state = "equivalent";
        }
      }
    }
  } catch {
    view.state = "error";
  }
  return view;
}

export async function committedDiff(
  where: Repository,
  saved: unknown,
  snapshot: string,
  path: string,
) {
  // The client token only detects stale rows. Never pass it to Git as a revision.
  const range = await resolve(where, saved, false, initial(saved));
  const gone = (): Refusal =>
    new Refusal("no_such_change", "No committed change for this path");
  if (!range || range.snapshot !== snapshot) {
    throw new Refusal("stale_comparison", "Refresh the comparison");
  }
  const { base, head } = range;
  const changes = await changesBetween(where, base, head);
  const entry = changes.find((one) => one.path === path);
  if (!entry) {
    throw gone();
  }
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
  if (!diff) {
    throw gone();
  }
  return { ...diff, change: entry.change, from: entry.from };
}
