/*
 * What git says of a directory a task works in, as the workspace's panel asks: whether it is a
 * repository at all, its branch and the files that changed with the lines of each, one file's
 * diff against HEAD, and a commit made of everything there is.
 *
 * Every question is asked of the machine the directory is on (`machine-work.ts`'s `Machine`,
 * whose `git` is the one rule for this host's own machine and one reached over SSH), so nothing
 * is read from the disk here, and nothing knows which task a directory is the workspace of
 * (`task-workspace.ts` does): a `Checkout` is a directory on a machine, and what is read of it
 * is parsed by the same functions as the aggregated operations in `@yuki/reposcan`.
 *
 * A directory that is no repository is not a failure. `readCheckoutStatus` says so (`isGit`:
 * false), and the panel then keeps to its files (`workspace-files.ts`, which needs no git); what
 * does need a repository — a diff, a commit — is refused before git is asked for it
 * (`not_a_repository`).
 *
 * Renames are not followed into their compressed spellings: counts and diffs are asked with
 * `--no-renames`, so a rename reads as a taking-away and an adding, which the panel shows as one
 * diff of both. A repository with no commits yet (a task on a fresh project) has no HEAD to diff
 * against; its files read as all-new, which is what they are.
 */
import type {
  WorkspaceDiffView,
  WorkspaceStatusView,
} from "@yuki/client-contracts";
import {
  COUNT_LINES_MAX,
  parseNumstat,
  readDiffOutput,
  readStatusOutput,
  statusChanges,
  type StatusEntry,
  workspaceStatusArgs,
} from "@yuki/reposcan/workspace-ops";
import { validWorkspacePath } from "@yuki/reposcan/workspace-file";
import { isMissingGitIdentity } from "@yuki/reposcan";
import type { Machine } from "../machine-work";
import { sanitizeSecretText } from "../redact";
import { Refusal } from "@yuki/host-core/wire";

/**
 * A directory on a machine, as everything here is asked of it: a task's workspace, wherever a
 * run made it or a project keeps it (`task-workspace.ts` says which it is).
 */
export interface Checkout {
  scope?: string;
  repository?: boolean;
  /** The directory, as its machine writes it. */
  path: string;
  /** The machine it is on. */
  machine: Machine;
  /** This host's own machine. */
  local: boolean;
  /** What went wrong without failing the question, for the log. */
  warn: (message: string) => void;
  /** This machine's own read of a file, as bytes; null where there is none. A test hands in its own. */
  read?: (path: string) => Promise<Buffer | null>;
}

/** How many paths one grep is given, so that no command line grows past what a machine takes. */
const GREP_BATCH = 40;

/* ---------------------------------------------------------------- asking git */

/** Log scrubbed raw git output to the host log and return a wire-safe `git_failed` refusal without leaking raw upstream stderr. */
export function gitFailed(
  checkout: Pick<Checkout, "warn">,
  what: string,
  rawSaid: string,
  sentence = "Git could not complete the workspace operation.",
): Refusal {
  if (rawSaid !== "") {
    checkout.warn(`[taskWorkspace] ${what}: ${sanitizeSecretText(rawSaid)}`);
  }
  return new Refusal("git_failed", sentence);
}

/** Git's stdout, or a wire-safe `git_failed` refusal with raw words logged only on the host. */
async function askGit(
  checkout: Checkout,
  args: readonly string[],
  what: string,
): Promise<string> {
  const reply = await checkout.machine.git(args, checkout.path, what);
  if (reply.ok) {
    return reply.stdout;
  }
  throw gitFailed(checkout, what, reply.said);
}

/**
 * Git's stdout where it answered 0; undefined where it did not, with its words for the log. A
 * question whose answer is allowed to be "no" (`diff` on a repository with no HEAD yet) reads
 * this, and decides for itself what the refusal means.
 */
async function askedGit(
  checkout: Checkout,
  args: readonly string[],
  what: string,
): Promise<string | undefined> {
  const reply = await checkout.machine.git(args, checkout.path, what);
  if (reply.ok) {
    return reply.stdout;
  }
  checkout.warn(`[taskWorkspace] ${what}: ${reply.said}`);
  return undefined;
}

/**
 * Whether the directory is inside a Git repository, as git itself says. Asked by git's exit and
 * not by its words, which come in the machine's own language; and a folder that is no repository
 * is one of git's answers here, not a failure, so nothing is logged.
 */
export async function isRepository(checkout: Checkout): Promise<boolean> {
  const reply = await checkout.machine.git(
    ["rev-parse", "--is-inside-work-tree"],
    checkout.path,
    "asking whether the workspace is a repository",
  );
  return reply.ok && reply.stdout.trim() === "true";
}

/**
 * What needs a repository — a diff, a commit — is refused where the directory is none
 * (`not_a_repository`), before git is asked for anything it could not answer.
 */
export async function requireRepository(checkout: Checkout): Promise<void> {
  if (!(await isRepository(checkout))) {
    throw new Refusal(
      "not_a_repository",
      "the workspace is not a Git repository",
      {
        path: checkout.path,
      },
    );
  }
}

/* ---------------------------------------------------------------- the status */

/**
 * What git says of the directory: whether it is a repository, its branch, and every file that
 * changed with the lines of each. A directory that is no repository is said so (`isGit: false`),
 * with no branch and nothing changed.
 */
export async function readCheckoutStatus(
  checkout: Checkout,
): Promise<WorkspaceStatusView> {
  const statusPromise = checkout.machine.git(
    workspaceStatusArgs(),
    checkout.path,
    "reading what changed",
  );
  // Only pipeline `diff --numstat` in parallel once the directory is known to be a Git repo so
  // plain folders never invoke an extra git command.
  const numstatPromise =
    checkout.repository === true
      ? checkout.machine.git(
          [
            "-c",
            "core.quotePath=false",
            "diff",
            "--numstat",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
            "--no-color",
            "HEAD",
          ],
          checkout.path,
          "counting what changed",
        )
      : undefined;
  numstatPromise?.catch(() => undefined);
  const statusReply = await statusPromise;
  if (!statusReply.ok) {
    // Git would not say. That the directory is no repository is one of its answers, and not a
    // failure; anything else is.
    if (!(await isRepository(checkout))) {
      return {
        isGit: false,
        branch: null,
        path: checkout.path,
        changes: [],
        plus: 0,
        minus: 0,
        truncated: false,
      };
    }
    throw gitFailed(
      checkout,
      "reading workspace status",
      statusReply.said,
      "Could not read git status.",
    );
  }
  const { branch, entries } = readStatusOutput(statusReply.stdout);
  const counted = await countedChanges(
    checkout,
    numstatPromise ? await numstatPromise : undefined,
  );
  return {
    isGit: true,
    branch,
    path: checkout.path,
    ...(await statusChanges(entries, counted, (paths) =>
      newLinesOf(checkout, paths),
    )),
  };
}

/** One path's entry in the status, as the whole status reads it; undefined where it has none. */
export async function readCheckoutEntry(
  checkout: Checkout,
  path: string,
): Promise<StatusEntry | undefined> {
  const asked = await askedGit(
    checkout,
    workspaceStatusArgs([path]),
    "reading the file's status",
  );
  if (asked === undefined) {
    return undefined;
  }
  return readStatusOutput(asked).entries.find((one) => one.path === path);
}

/** Whether git's index knows a path; where git would not say, it does not. */
export async function knownToGit(
  checkout: Checkout,
  path: string,
): Promise<boolean> {
  const known = await askedGit(
    checkout,
    ["ls-files", "--", path],
    "asking git for the file",
  );
  return known !== undefined && known !== "";
}

/** The lines added and taken away of every tracked change, by path; binary files read as -1. */
async function countedChanges(
  checkout: Checkout,
  prefetched?: Awaited<ReturnType<Checkout["machine"]["git"]>>,
): Promise<Map<string, { plus: number; minus: number }>> {
  let out: string | undefined;
  if (prefetched !== undefined) {
    if (prefetched.ok) {
      out = prefetched.stdout;
    } else {
      checkout.warn(
        `[taskWorkspace] counting what changed: ${prefetched.said}`,
      );
    }
  } else {
    out = await askedGit(
      checkout,
      [
        "-c",
        "core.quotePath=false",
        "diff",
        "--numstat",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "--no-color",
        "HEAD",
      ],
      "counting what changed",
    );
  }
  if (out === undefined) {
    // Only a branch with nothing on it yet has no HEAD to count against, and then the files read
    // as all-new. Git says that its own quiet way (`--quiet`: exit 1, nothing said), as a grep
    // says "no match". Anything else, a HEAD there or a question that went unanswered, is a
    // failure, never "nothing moved by a line": the same rule as a file's diff (`readCheckoutDiff`).
    const what = "checking what the counts are against";
    const head = await checkout.machine.git(
      ["rev-parse", "--verify", "--quiet", "HEAD"],
      checkout.path,
      what,
    );
    if (head.ok || head.said !== `${what} (exit 1)`) {
      throw gitFailed(
        checkout,
        what,
        head.ok ? "" : head.said,
        "Could not count what changed.",
      );
    }
    return new Map();
  }
  return parseNumstat(out);
}

/** Bound both command-line length and concurrent SSH requests. */
const GREP_CONCURRENCY = 4;

async function newLinesOf(
  checkout: Checkout,
  paths: string[],
): Promise<Map<string, { plus: number; minus: number }>> {
  const counts = new Map<string, { plus: number; minus: number }>();
  const eligible = paths.filter((path) => validWorkspacePath(path));
  const batches: string[][] = [];
  for (let at = 0; at < eligible.length; at += GREP_BATCH) {
    batches.push(eligible.slice(at, at + GREP_BATCH));
  }
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < batches.length) {
      const batch = batches[cursor++];
      if (batch !== undefined) {
        await countLines(checkout, batch, counts);
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(GREP_CONCURRENCY, batches.length) }, worker),
  );
  return counts;
}

/** A quiet exit 1 means no matches. A failed batch has no usable counts. */
async function grepNewFiles(
  checkout: Checkout,
  options: string[],
  paths: string[],
): Promise<string | undefined> {
  const what = "counting the new files' lines";
  const reply = await checkout.machine.git(
    [
      "--literal-pathspecs",
      "grep",
      "--no-index",
      "--no-color",
      "-z",
      ...options,
      "-e",
      ".*",
      "--",
      ...paths,
    ],
    checkout.path,
    what,
  );
  if (reply.ok) {
    return reply.stdout;
  }
  if (reply.said === `${what} (exit 1)`) {
    return "";
  }
  checkout.warn(`[taskWorkspace] ${what}: ${sanitizeSecretText(reply.said)}`);
  return undefined;
}

async function countLines(
  checkout: Checkout,
  paths: string[],
  counts: Map<string, { plus: number; minus: number }>,
): Promise<void> {
  // -z separates the literal path from its count even for names containing ':' or LF.
  // Only counts travel over SSH, regardless of the length of each line.
  const text = await grepNewFiles(
    checkout,
    ["-I", "--count", "-m", String(COUNT_LINES_MAX)],
    paths,
  );
  if (text === undefined) {
    return;
  }
  const missing = new Set(paths);
  for (const [, path, count] of text.matchAll(/([^\0]+)\0(\d+)\n/gu)) {
    if (path !== undefined && missing.delete(path)) {
      counts.set(path, { plus: Number(count), minus: 0 });
    }
  }
  if (missing.size === 0) {
    return;
  }

  // -I skipped binary files. Among the remaining paths only nonempty files match.
  const binary = await grepNewFiles(
    checkout,
    ["--files-with-matches"],
    [...missing],
  );
  for (const path of binary?.split("\0") ?? []) {
    if (missing.has(path)) {
      counts.set(path, { plus: -1, minus: -1 });
    }
  }
}

/* ---------------------------------------------------------------- a diff and a commit */

/**
 * One file's diff against HEAD as git wrote it. `undefined` where git had none to show: nothing
 * changed, the file is new to git, or the repository has no HEAD yet — which of them is the
 * status's to say.
 */
export async function readCheckoutDiff(
  checkout: Checkout,
  path: string,
  from?: string,
): Promise<WorkspaceDiffView | undefined> {
  const out = await askedGit(
    checkout,
    [
      "-c",
      "core.quotePath=false",
      "diff",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--unified=3",
      "HEAD",
      "--",
      ...(from !== undefined && from !== "" && from !== path ? [from] : []),
      path,
    ],
    "reading the file's diff",
  );
  if (out !== undefined) {
    return readDiffOutput(path, out);
  }
  // An unborn branch has no HEAD. On a populated checkout, a failed diff is
  // an error, never evidence that all lines are new.
  if (
    ((await askedGit(
      checkout,
      ["rev-parse", "--verify", "HEAD"],
      "checking the diff base",
    )) ?? "") !== ""
  ) {
    throw new Refusal("git_failed", "Could not read this diff");
  }
  return undefined;
}

/** Whether the status lists anything, as it does once all there is has been staged. */
async function anythingToCommit(checkout: Checkout): Promise<boolean> {
  const asked = await askGit(
    checkout,
    ["status", "--porcelain=v1", "-z"],
    "asking whether there is anything to commit",
  );
  return readStatusOutput(asked).entries.length > 0;
}

/**
 * Commit everything the directory holds, with the message given, and name the commit by its
 * short hash. Nothing to commit is refused as that (`nothing_to_commit`), so is a git with no
 * author of its own (`git_identity_missing`).
 */
export async function commitAll(
  checkout: Checkout,
  message: string,
): Promise<string> {
  await requireRepository(checkout);
  await askGit(checkout, ["add", "-A"], "staging what changed");
  const nothing = (): Refusal =>
    new Refusal(
      "nothing_to_commit",
      "there is nothing to commit in the task's workspace",
    );
  // Git says "nothing to commit" on its standard output, which a question that failed does
  // not carry back — least of all from a machine reached over SSH. So it is asked of the
  // status first, and of the status again where the commit failed without a word of its own.
  if (!(await anythingToCommit(checkout))) {
    throw nothing();
  }
  const made = await checkout.machine.git(
    ["commit", "-m", message],
    checkout.path,
    "making the commit",
  );
  if (!made.ok) {
    const wordless =
      made.why === "refused" && made.said === "making the commit (exit 1)";
    if (wordless && !(await anythingToCommit(checkout))) {
      throw nothing();
    }
    if (made.why === "refused" && isMissingGitIdentity(made.said)) {
      throw new Refusal(
        "git_identity_missing",
        'Git has no author configured on that machine. Run `git config --global user.name "Your Name"` and `git config --global user.email "you@example.com"` there, then try again.',
      );
    }
    throw gitFailed(
      checkout,
      "making the commit",
      made.said,
      "The commit could not be made.",
    );
  }
  const named = await askedGit(
    checkout,
    ["rev-parse", "--short", "HEAD"],
    "naming the commit",
  );
  if (named === undefined) {
    checkout.warn(
      "[taskWorkspace] commit succeeded, but `git rev-parse --short HEAD` failed to name it",
    );
    return "";
  }
  return named.trim();
}
