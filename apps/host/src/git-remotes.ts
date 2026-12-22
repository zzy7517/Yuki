/*
 * Read-only Git remote inspection and fetch helpers that run on any `Machine`
 * (primary host or SSH remote) through `machine.git`. Never touches the working tree
 * or index of a machine's main checkout.
 */
import {
  sanitizeGitRemote,
  type SanitizedGitRemote,
} from "@yuki/client-contracts";
import type { AskGit } from "./git";
import type { Machine } from "./machine-work";

export interface InspectedRemote {
  name: string;
  rawUrl: string;
  sanitized: SanitizedGitRemote | null;
  problem?: string;
}

export interface InspectedCheckout {
  path: string;
  repository: boolean;
  remotes: InspectedRemote[];
  branch: string | null;
  defaultBranch: string | null;
  clean: boolean | null;
}

/** Parse `git remote -v` fetch entries, putting `origin` first. */
export function parseGitRemotes(stdout: string): InspectedRemote[] {
  const seen = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    // Format: `<name>\t<url> (fetch|push)`
    const match = /^(\S+)\s+(\S+)\s+\((fetch|push)\)$/.exec(trimmed);
    if (match === null) continue;
    const name = match[1]!;
    const url = match[2]!;
    const kind = match[3]!;
    if (kind === "fetch" || !seen.has(name)) {
      seen.set(name, url);
    }
  }
  const entries = [...seen.entries()].sort(([a], [b]) => {
    if (a === "origin" && b !== "origin") return -1;
    if (b === "origin" && a !== "origin") return 1;
    return a.localeCompare(b);
  });
  return entries.map(([name, rawUrl]) => {
    const result = sanitizeGitRemote(rawUrl);
    return result.ok
      ? { name, rawUrl, sanitized: result }
      : { name, rawUrl, sanitized: null, problem: result.code };
  });
}

/** Inspect a directory on any machine for Git repository root, remotes, branch, and cleanliness. */
export async function inspectCheckout(
  machine: Pick<Machine, "directoryAt" | "git">,
  rawPath: string,
  options: { checkClean?: boolean } = {},
): Promise<InspectedCheckout> {
  const found = await machine.directoryAt(rawPath);
  if (!found.repository) {
    return {
      path: found.path,
      repository: false,
      remotes: [],
      branch: null,
      defaultBranch: null,
      clean: null,
    };
  }
  // If this is a linked worktree, resolve its main checkout root so we never bind a temporary worktree.
  let root = found.path;
  const dirs = await machine.git(
    ["rev-parse", "--show-toplevel", "--git-dir", "--git-common-dir"],
    found.path,
    "read git repository root",
  );
  if (dirs.ok) {
    const parts = dirs.stdout
      .replace(/\r?\n$/, "")
      .split(/\r?\n/)
      .map((one) => one.trim());
    if (
      parts.length === 3 &&
      parts[0] !== "" &&
      parts[1] !== "" &&
      parts[2] !== ""
    ) {
      const [toplevel, gitDir, commonDir] = parts as [string, string, string];
      root = toplevel;
      // Linked worktree has gitDir != commonDir and commonDir ending with `/.git`.
      if (gitDir !== commonDir && commonDir.endsWith("/.git")) {
        const mainRoot = commonDir.slice(0, -5);
        if (mainRoot !== "") root = mainRoot;
      }
    }
  }

  const remoteReply = await machine.git(
    ["remote", "-v"],
    root,
    "read git remotes",
  );
  const remotes = remoteReply.ok ? parseGitRemotes(remoteReply.stdout) : [];
  const primaryRemote = remotes[0]?.name ?? "origin";

  const [headRef, symRef, cleanReply] = await Promise.all([
    machine.git(
      ["rev-parse", "--abbrev-ref", "HEAD"],
      root,
      "read current branch",
    ),
    machine.git(
      [
        "symbolic-ref",
        "--quiet",
        "--short",
        `refs/remotes/${primaryRemote}/HEAD`,
      ],
      root,
      "read remote default branch",
    ),
    options.checkClean === true
      ? machine.git(
          ["status", "--porcelain", "--untracked-files=no"],
          root,
          "check working tree status",
        )
      : Promise.resolve(undefined),
  ]);

  const branchRaw = headRef.ok ? headRef.stdout.trim() : "";
  const branch = branchRaw === "" || branchRaw === "HEAD" ? null : branchRaw;
  const symRaw = symRef.ok ? symRef.stdout.trim() : "";
  const prefix = `${primaryRemote}/`;
  const defaultBranch = symRaw.startsWith(prefix)
    ? symRaw.slice(prefix.length)
    : branch;
  const clean =
    cleanReply === undefined
      ? null
      : cleanReply.ok
        ? cleanReply.stdout.trim() === ""
        : null;

  return {
    path: root,
    repository: true,
    remotes,
    branch,
    defaultBranch,
    clean,
  };
}

/** Find a remote matching `canonicalKey`, preferring `origin`. */
export function matchRemote(
  remotes: readonly InspectedRemote[],
  canonicalKey: string,
): InspectedRemote | undefined {
  return remotes.find(
    (one) =>
      one.sanitized !== null && one.sanitized.canonicalKey === canonicalKey,
  );
}

export interface RemoteBaseResult {
  /** Resolved ref (e.g. `origin/main`) to pass to `worktree.create`. */
  baseRef: string;
  /** True if `git fetch` failed and we fell back to an already-cached remote-tracking ref. */
  fetchFailed?: true;
  fetchError?: string;
}

/**
 * Read-only fetch on a Git project's machine checkout before creating a task worktree.
 * Never modifies the checkout's working tree or index.
 *
 * - If `wantedBranch` is given (e.g. `main` or `yuki/task-12`), fetches that branch shallowly when
 *   the repo is shallow, and resolves `<remote>/<wantedBranch>`.
 * - Otherwise fetches `<remote>` and resolves `<remote>/<defaultBranch>` or `<remote>/HEAD`.
 */
export async function prepareGitRemoteBase(
  askGit: AskGit,
  input: {
    checkoutPath: string;
    remoteName: string;
    defaultBranch: string | null;
    wantedBranch?: string | null;
  },
): Promise<RemoteBaseResult> {
  const remote = input.remoteName || "origin";
  const shallowReply = await askGit(
    ["rev-parse", "--is-shallow-repository"],
    input.checkoutPath,
    "check shallow repository state",
  );
  const isShallow = shallowReply.ok && shallowReply.stdout.trim() === "true";

  const targetBranch =
    input.wantedBranch?.trim() || input.defaultBranch?.trim() || null;

  const fetchArgs =
    targetBranch !== null && !targetBranch.startsWith("-")
      ? [
          "fetch",
          "--no-tags",
          ...(isShallow ? ["--depth=1"] : []),
          remote,
          `+refs/heads/${targetBranch}:refs/remotes/${remote}/${targetBranch}`,
        ]
      : [
          "fetch",
          "--prune",
          "--no-tags",
          ...(isShallow ? ["--depth=1"] : []),
          remote,
        ];

  const fetched = await askGit(
    fetchArgs,
    input.checkoutPath,
    `fetch from ${remote}`,
  );

  // Resolve target ref.
  let branch = targetBranch;
  if (branch === null) {
    const sym = await askGit(
      ["symbolic-ref", "--quiet", "--short", `refs/remotes/${remote}/HEAD`],
      input.checkoutPath,
      `resolve ${remote}/HEAD`,
    );
    const prefix = `${remote}/`;
    if (sym.ok && sym.stdout.trim().startsWith(prefix)) {
      branch = sym.stdout.trim().slice(prefix.length);
    } else {
      const head = await askGit(
        ["rev-parse", "--abbrev-ref", "HEAD"],
        input.checkoutPath,
        "read checkout HEAD branch",
      );
      const current = head.ok ? head.stdout.trim() : "";
      if (current !== "" && current !== "HEAD") branch = current;
    }
  }

  const candidateRef =
    branch !== null ? `${remote}/${branch}` : `${remote}/HEAD`;
  const verified = await askGit(
    ["rev-parse", "--verify", "--quiet", `${candidateRef}^{commit}`],
    input.checkoutPath,
    `verify ${candidateRef}`,
  );
  if (verified.ok) {
    return {
      baseRef: candidateRef,
      ...(fetched.ok
        ? {}
        : { fetchFailed: true as const, fetchError: fetched.said }),
    };
  }

  // If fetch failed and we have no remote-tracking ref yet, fall back to HEAD only when
  // no specific remote branch was requested.
  if (input.wantedBranch == null && !fetched.ok) {
    const headCommit = await askGit(
      ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
      input.checkoutPath,
      "verify checkout HEAD",
    );
    if (headCommit.ok) {
      return {
        baseRef: "HEAD",
        fetchFailed: true,
        fetchError: fetched.said,
      };
    }
  }

  throw new Error(
    fetched.ok
      ? `The branch ${candidateRef} does not exist on remote ${remote}.`
      : `Could not reach remote ${remote} to resolve ${candidateRef}: ${fetched.said}`,
  );
}
