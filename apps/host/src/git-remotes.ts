/*
 * Read-only Git remote inspection and fetch helpers that run on any `Machine`
 * (primary host or SSH remote) through `machine.git`. Never touches the working tree
 * or index of a machine's main checkout.
 */
import {
  remoteUrlForProtocol,
  sanitizeGitRemote,
  type SanitizedGitRemote,
} from "@yuki/client-contracts";
import {
  classifyRemoteGitFailure,
  isValidBranchRef,
  nonInteractiveRemoteGitArgs,
  sanitizeGitErrorDetail,
  isTaskBranchName,
  type GitReply,
} from "@yuki/reposcan";
import type { AskGit } from "./git";
import type { Machine } from "./machine-work";

/** Worktrees, comparisons and pull requests must read the same project setting.
 * An explicit null follows Git again, even if the shared directory cached a branch at bind time. */
export function projectDefaultBranch(
  repo: { defaultBranch?: string | null } | undefined,
  directory: { defaultBranch?: string | null },
): string | null {
  return (repo ?? directory).defaultBranch ?? null;
}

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
  for (const line of stdout.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed === "") {
      continue;
    }
    // Format: `<name>\t<url> (fetch|push)`
    const match = /^(\S+)\s+(\S+)\s+\((fetch|push)\)$/u.exec(trimmed);
    if (match === null) {
      continue;
    }
    const name = match[1]!;
    const url = match[2]!;
    const kind = match[3]!;
    if (kind === "fetch" || !seen.has(name)) {
      seen.set(name, url);
    }
  }
  const entries = [...seen.entries()].sort(([a], [b]) => {
    if (a === "origin" && b !== "origin") {
      return -1;
    }
    if (b === "origin" && a !== "origin") {
      return 1;
    }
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
      .replace(/\r?\n$/u, "")
      .split(/\r?\n/u)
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
        if (mainRoot !== "") {
          root = mainRoot;
        }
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
  const fallback = branch !== null && !isTaskBranchName(branch) ? branch : null;
  const defaultBranch = symRaw.startsWith(prefix)
    ? symRaw.slice(prefix.length)
    : fallback;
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
  const remote = (input.remoteName || "origin").trim();
  if (!isValidBranchRef(remote)) {
    throw new Error(`Invalid Git remote name: ${JSON.stringify(remote)}`);
  }

  const wantedTrimmed = input.wantedBranch?.trim() ?? "";
  const defaultTrimmed = input.defaultBranch?.trim() ?? "";
  if (wantedTrimmed !== "" && !isValidBranchRef(wantedTrimmed)) {
    throw new Error(
      `Invalid Git branch reference: ${JSON.stringify(wantedTrimmed)}`,
    );
  }
  if (
    wantedTrimmed === "" &&
    defaultTrimmed !== "" &&
    !isValidBranchRef(defaultTrimmed)
  ) {
    throw new Error(
      `Invalid Git branch reference: ${JSON.stringify(defaultTrimmed)}`,
    );
  }

  const targetBranch = wantedTrimmed || defaultTrimmed || null;

  const [shallowReply, sshConfigReply] = await Promise.all([
    askGit(
      ["rev-parse", "--is-shallow-repository"],
      input.checkoutPath,
      "check shallow repository state",
    ),
    askGit(
      ["config", "--get", "--", "core.sshCommand"],
      input.checkoutPath,
      "read git ssh command",
    ),
  ]);
  const isShallow = shallowReply.ok && shallowReply.stdout.trim() === "true";
  const configuredSsh = sshConfigReply.ok
    ? sshConfigReply.stdout.trim()
    : undefined;
  const sshGitArgs = nonInteractiveRemoteGitArgs(configuredSsh);

  const fetchArgs =
    targetBranch !== null
      ? [
          ...sshGitArgs,
          "fetch",
          "--quiet",
          "--no-tags",
          "--no-write-fetch-head",
          "--no-recurse-submodules",
          "--refmap=",
          ...(isShallow ? ["--depth=1"] : []),
          "--",
          remote,
          `+refs/heads/${targetBranch}:refs/remotes/${remote}/${targetBranch}`,
        ]
      : [
          ...sshGitArgs,
          "fetch",
          "--quiet",
          "--prune",
          "--no-tags",
          "--no-write-fetch-head",
          "--no-recurse-submodules",
          ...(isShallow ? ["--depth=1"] : []),
          "--",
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
      for (const fallback of ["main", "master"]) {
        const probe = await askGit(
          [
            "rev-parse",
            "--verify",
            "--quiet",
            `refs/remotes/${remote}/${fallback}^{commit}`,
          ],
          input.checkoutPath,
          `verify ${remote}/${fallback}`,
        );
        if (probe.ok) {
          branch = fallback;
          break;
        }
      }
      if (branch === null) {
        const head = await askGit(
          ["rev-parse", "--abbrev-ref", "HEAD"],
          input.checkoutPath,
          "read checkout HEAD branch",
        );
        const current = head.ok ? head.stdout.trim() : "";
        if (
          current !== "" &&
          current !== "HEAD" &&
          !isTaskBranchName(current)
        ) {
          branch = current;
        }
      }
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

/** Per-attempt timeout for read-only remote branch discovery (`git ls-remote`). */
export const REMOTE_BRANCHES_TIMEOUT_MS = 15_000;

export type RemoteBranchFailureCode =
  | "remote_branch_timeout"
  | "remote_branch_auth"
  | "remote_branch_not_found"
  | "remote_branch_unreachable"
  | "no_git"
  | "remote_branch_failed";

export interface ClassifiedRemoteBranchFailure {
  code: RemoteBranchFailureCode;
  message: string;
  detail: string;
}

const SYMREF_HEAD_RE = /^ref:\s+refs\/heads\/(\S+)\s+HEAD$/u;
const REF_HEAD_RE = /^[0-9a-fA-F]{40,64}\s+refs\/heads\/(\S+)$/u;
/** Parse `git ls-remote --symref -- <target> HEAD refs/heads/*` output into sorted branch names. */
export function parseLsRemoteHeads(stdout: string): {
  branches: string[];
  defaultBranch: string | null;
} {
  let defaultBranch: string | null = null;
  const seen = new Set<string>();
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line === "") {
      continue;
    }
    const symref = SYMREF_HEAD_RE.exec(line);
    if (symref !== null) {
      const name = symref[1]!;
      if (name !== "" && !name.endsWith("^{}")) {
        defaultBranch = name;
      }
      continue;
    }
    const ref = REF_HEAD_RE.exec(line);
    if (ref !== null) {
      const name = ref[1]!;
      if (name !== "" && !name.endsWith("^{}")) {
        seen.add(name);
      }
    }
  }
  const rest = [...seen]
    .filter((name) => name !== defaultBranch)
    .sort((a, b) => a.localeCompare(b));
  const branches =
    defaultBranch !== null && seen.has(defaultBranch)
      ? [defaultBranch, ...rest]
      : rest;
  return { branches, defaultBranch };
}

/** Classify a `git ls-remote` failure into a clear user-facing error code and sanitized detail. */
export function classifyRemoteBranchFailure(
  reply: Extract<GitReply, { ok: false }>,
): ClassifiedRemoteBranchFailure {
  const detail = sanitizeGitErrorDetail(reply.said, 400);
  const kind = classifyRemoteGitFailure(reply);
  switch (kind) {
    case "no_git":
      return {
        code: "no_git",
        message: "Git is not installed on the target machine.",
        detail,
      };
    case "timeout":
      return {
        code: "remote_branch_timeout",
        message: "Timed out while fetching remote branches.",
        detail,
      };
    case "auth":
      return {
        code: "remote_branch_auth",
        message: "Authentication failed while fetching remote branches.",
        detail,
      };
    case "not_found":
      return {
        code: "remote_branch_not_found",
        message: "Remote repository was not found or access was denied.",
        detail,
      };
    case "network":
      return {
        code: "remote_branch_unreachable",
        message: "Could not reach the Git remote repository.",
        detail,
      };
    case "other":
      return {
        code: "remote_branch_failed",
        message: "Could not fetch remote branches.",
        detail,
      };
  }
}

function isSafeRemoteTarget(target: string): boolean {
  if (target === "" || target.startsWith("-") || /\s/u.test(target)) {
    return false;
  }
  for (const char of target) {
    const code = char.codePointAt(0);
    if (code !== undefined && (code < 32 || code === 127)) {
      return false;
    }
  }
  return true;
}

/**
 * Run a single read-only `git ls-remote --symref -- <target> HEAD refs/heads/*` via `askGit`.
 * Enforces `protocol.ext.allow=never` and `--` argument separation with no shell execution.
 */
export async function queryRemoteBranches(
  askGit: AskGit,
  input: {
    cwd: string;
    target: string;
    limitMs?: number;
    nonInteractiveSsh?: boolean | string;
  },
): Promise<
  | { ok: true; branches: string[]; defaultBranch: string | null }
  | { ok: false; reply: Extract<GitReply, { ok: false }> }
> {
  const target = input.target.trim();
  if (!isSafeRemoteTarget(target)) {
    return {
      ok: false,
      reply: {
        ok: false,
        why: "refused",
        said: "Invalid Git remote target.",
      },
    };
  }
  const gitConfigArgs =
    input.nonInteractiveSsh !== undefined && input.nonInteractiveSsh !== false
      ? nonInteractiveRemoteGitArgs(
          typeof input.nonInteractiveSsh === "string"
            ? input.nonInteractiveSsh
            : undefined,
        )
      : ["-c", "protocol.ext.allow=never"];
  const reply = await askGit(
    [
      ...gitConfigArgs,
      "ls-remote",
      "--symref",
      "--",
      target,
      "HEAD",
      "refs/heads/*",
    ],
    input.cwd,
    "list remote branches",
    input.limitMs ?? REMOTE_BRANCHES_TIMEOUT_MS,
  );
  if (!reply.ok) {
    return { ok: false, reply };
  }
  return { ok: true, ...parseLsRemoteHeads(reply.stdout) };
}

const FAILURE_PRIORITY: Readonly<Record<RemoteBranchFailureCode, number>> = {
  remote_branch_auth: 5,
  remote_branch_not_found: 4,
  remote_branch_timeout: 3,
  remote_branch_unreachable: 2,
  remote_branch_failed: 1,
  no_git: 0,
};

export function pickPrimaryRemoteBranchFailure(
  current: ClassifiedRemoteBranchFailure | undefined,
  next: ClassifiedRemoteBranchFailure,
): ClassifiedRemoteBranchFailure {
  if (current === undefined) {
    return next;
  }
  return FAILURE_PRIORITY[next.code] > FAILURE_PRIORITY[current.code]
    ? next
    : current;
}

/**
 * Query remote branches on one machine: prefers the machine's bound checkout remote when available,
 * then falls back to the repository's sanitized URL and alternate HTTPS/SSH protocol on auth/not-found.
 * `limitMs` serves as the shared total time budget across all candidate attempts on this machine.
 */
export async function listMachineRemoteBranches(
  askGit: AskGit,
  input: {
    fallbackCwd: string;
    repoRemoteUrl: string;
    checkout?: {
      path: string;
      remoteName: string;
      preferredRemoteUrl?: string | null;
    };
    limitMs?: number;
    now?: () => number;
  },
): Promise<
  | { ok: true; branches: string[]; defaultBranch: string | null }
  | { ok: false; failure: ClassifiedRemoteBranchFailure }
> {
  const totalBudgetMs = Math.max(
    1,
    Math.floor(input.limitMs ?? REMOTE_BRANCHES_TIMEOUT_MS),
  );
  const minAttemptMs = totalBudgetMs >= 500 ? 100 : 1;
  const clock = input.now ?? ((): number => performance.now());
  const deadline = clock() + totalBudgetMs;
  let attemptsRun = 0;
  let bestFailure: ClassifiedRemoteBranchFailure | undefined;

  const remainingBudget = (): number | null => {
    const left = Math.floor(deadline - clock());
    if (attemptsRun === 0) {
      return left > 0 ? left : null;
    }
    return left >= minAttemptMs ? left : null;
  };

  const budgetExhaustedFailure = (): ClassifiedRemoteBranchFailure =>
    pickPrimaryRemoteBranchFailure(bestFailure, {
      code: "remote_branch_timeout",
      message: "Timed out while fetching remote branches.",
      detail: `Exceeded machine branch-discovery budget (${totalBudgetMs} ms).`,
    });

  if (
    input.checkout !== undefined &&
    isSafeRemoteTarget(input.checkout.remoteName)
  ) {
    const budget = remainingBudget();
    if (budget === null) {
      return { ok: false, failure: budgetExhaustedFailure() };
    }
    attemptsRun += 1;
    const attempt = await queryRemoteBranches(askGit, {
      cwd: input.checkout.path,
      target: input.checkout.remoteName,
      limitMs: budget,
      nonInteractiveSsh: true,
    });
    if (attempt.ok) {
      return attempt;
    }
    const classified = classifyRemoteBranchFailure(attempt.reply);
    bestFailure = pickPrimaryRemoteBranchFailure(bestFailure, classified);
    if (attempt.reply.why === "missing" || attempt.reply.why === "timeout") {
      return { ok: false, failure: bestFailure };
    }
  }

  const urls: string[] = [];
  const pushUrl = (raw: string | null | undefined): void => {
    if (raw === undefined || raw === null) {
      return;
    }
    const sanitized = sanitizeGitRemote(raw);
    if (!sanitized.ok) {
      return;
    }
    if (!urls.includes(sanitized.remoteUrl)) {
      urls.push(sanitized.remoteUrl);
    }
  };
  pushUrl(input.checkout?.preferredRemoteUrl);
  pushUrl(input.repoRemoteUrl);

  const primarySanitized = sanitizeGitRemote(input.repoRemoteUrl);
  const altUrl =
    primarySanitized.ok &&
    (primarySanitized.protocol === "https" ||
      primarySanitized.protocol === "ssh")
      ? remoteUrlForProtocol(
          primarySanitized.remoteUrl,
          primarySanitized.protocol === "ssh" ? "https" : "ssh",
        )
      : null;

  for (const url of urls) {
    const budget = remainingBudget();
    if (budget === null) {
      return { ok: false, failure: bestFailure ?? budgetExhaustedFailure() };
    }
    attemptsRun += 1;
    const attempt = await queryRemoteBranches(askGit, {
      cwd: input.fallbackCwd,
      target: url,
      limitMs: budget,
      nonInteractiveSsh: true,
    });
    if (attempt.ok) {
      return attempt;
    }
    const classified = classifyRemoteBranchFailure(attempt.reply);
    bestFailure = pickPrimaryRemoteBranchFailure(bestFailure, classified);
    if (attempt.reply.why === "missing" || attempt.reply.why === "timeout") {
      return { ok: false, failure: bestFailure };
    }
  }

  if (
    altUrl !== null &&
    !urls.includes(altUrl) &&
    bestFailure !== undefined &&
    (bestFailure.code === "remote_branch_auth" ||
      bestFailure.code === "remote_branch_not_found")
  ) {
    const sanitizedAlt = sanitizeGitRemote(altUrl);
    if (sanitizedAlt.ok) {
      const budget = remainingBudget();
      if (budget === null) {
        return { ok: false, failure: bestFailure };
      }
      attemptsRun += 1;
      const attempt = await queryRemoteBranches(askGit, {
        cwd: input.fallbackCwd,
        target: sanitizedAlt.remoteUrl,
        limitMs: budget,
        nonInteractiveSsh: true,
      });
      if (attempt.ok) {
        return attempt;
      }
      const classified = classifyRemoteBranchFailure(attempt.reply);
      bestFailure = pickPrimaryRemoteBranchFailure(bestFailure, classified);
    }
  }

  return {
    ok: false,
    failure: bestFailure ?? {
      code: "remote_branch_failed",
      message: "Could not fetch remote branches.",
      detail: "",
    },
  };
}
