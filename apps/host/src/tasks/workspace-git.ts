/*
 * What git says of a directory a task works in, as the workspace's panel asks: whether it is a
 * repository at all, its branch and the files that changed with the lines of each, one file's
 * diff against HEAD, and a commit made of everything there is.
 *
 * Every question is asked of the machine the directory is on (`machine-work.ts`'s `Machine`,
 * whose `git` is the one rule for this host's own machine and one reached over SSH), so nothing
 * is read from the disk here, and nothing knows which task a directory is the workspace of
 * (`task-workspace.ts` does): a `Checkout` is a directory on a machine, and what is read of it
 * is git's own answer, made sense of below (`readStatus`, `readDiff`).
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
  WorkspaceChangeKind,
  WorkspaceChangeView,
  WorkspaceDiffHunk,
  WorkspaceDiffView,
  WorkspaceStatusView,
} from "@yuki/client-contracts";
import { NO_AUTHOR } from "../git";
import type { Machine } from "../machine-work";
import { sanitizeSecretText } from "../redact";
import { Refusal } from "../wire";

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

/** One entry of a status, as the panel reads it. */
export interface StatusEntry {
  path: string;
  from: string | null;
  change: WorkspaceChangeKind;
  staged: boolean;
  unstaged?: boolean;
}

/** The most changes one status answers with; past it the rest are not listed. */
export const CHANGES_MAX = 1000;

/** The most files whose new lines are counted in one look; past it the rest read as uncounted. */
const UNCOUNTED_MAX = 200;

/** How many paths one grep is given, so that no command line grows past what a machine takes. */
const GREP_BATCH = 40;

/** The most lines counted in one file, for the status's numbers. */
const COUNT_LINES_MAX = 2000;

/** The most characters of one line shown; a longer one is cut where it cannot be read. */
export const LINE_CHARS_MAX = 2000;

/** The most diff lines of one file's diff; past it the diff is cut and says so. */
const DIFF_LINES_MAX = 2500;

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
  if (reply.ok) return reply.stdout;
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
  if (reply.ok) return reply.stdout;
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
  if (!(await isRepository(checkout)))
    throw new Refusal(
      "not_a_repository",
      "the workspace is not a Git repository",
      {
        path: checkout.path,
      },
    );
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
    [
      "status",
      "--porcelain=v1",
      "-z",
      "--branch",
      "--untracked-files=all",
      "--",
      ".",
    ],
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
    if (!(await isRepository(checkout)))
      return {
        isGit: false,
        branch: null,
        path: checkout.path,
        changes: [],
        plus: 0,
        minus: 0,
        truncated: false,
      };
    throw gitFailed(
      checkout,
      "reading workspace status",
      statusReply.said,
      "Could not read git status.",
    );
  }
  const { branch, entries } = readStatus(statusReply.stdout);
  const counted = await countedChanges(
    checkout,
    numstatPromise ? await numstatPromise : undefined,
  );
  // Before the first commit even a staged addition has no HEAD to count against.
  const newFile = (one: StatusEntry) =>
    one.change === "untracked" ||
    (one.change === "added" && !counted.has(one.path));
  const untracked = entries.filter(newFile);
  const newLines = await newLinesOf(
    checkout,
    untracked.slice(0, UNCOUNTED_MAX).map((one) => one.path),
  );
  const changes: WorkspaceChangeView[] = entries.slice(0, CHANGES_MAX).map(
    (one): WorkspaceChangeView => ({
      path: one.path,
      from: one.from,
      change: one.change,
      staged: one.staged,
      ...(one.unstaged ? { unstaged: true } : {}),
      ...(newFile(one)
        ? (newLines.counts.get(one.path) ?? { plus: 0, minus: 0 })
        : one.change === "renamed"
          ? {
              plus: counted.get(one.path)?.plus ?? 0,
              minus:
                one.from === null ? 0 : (counted.get(one.from)?.minus ?? 0),
            }
          : (counted.get(one.path) ?? { plus: 0, minus: 0 })),
    }),
  );
  const sum = (take: (one: WorkspaceChangeView) => number): number =>
    changes.reduce((total, one) => total + Math.max(0, take(one)), 0);
  return {
    isGit: true,
    branch,
    path: checkout.path,
    changes,
    plus: sum((one) => one.plus),
    minus: sum((one) => one.minus),
    truncated: entries.length > CHANGES_MAX,
  };
}

/** One path's entry in the status, as the whole status reads it; undefined where it has none. */
export async function readCheckoutEntry(
  checkout: Checkout,
  path: string,
): Promise<StatusEntry | undefined> {
  const asked = await askedGit(
    checkout,
    ["status", "--porcelain=v1", "-z", "--", path],
    "reading the file's status",
  );
  if (asked === undefined) return undefined;
  return readStatus(asked).entries.find((one) => one.path === path);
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
    if (prefetched.ok) out = prefetched.stdout;
    else
      checkout.warn(
        `[taskWorkspace] counting what changed: ${prefetched.said}`,
      );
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
  const counts = new Map<string, { plus: number; minus: number }>();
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
    if (head.ok || head.said !== `${what} (exit 1)`)
      throw gitFailed(
        checkout,
        what,
        head.ok ? "" : head.said,
        "Could not count what changed.",
      );
    return counts;
  }
  for (const line of out.split("\n")) {
    if (line === "") continue;
    const cut = line.split("\t");
    if (cut.length < 3) continue;
    const [plus, minus, ...named] = cut;
    const path = named.join("\t");
    counts.set(path, {
      plus: plus === "-" ? -1 : Number(plus),
      minus: minus === "-" ? -1 : Number(minus),
    });
  }
  return counts;
}

/**
 * The lines of the files new to git, counted a batch of paths at a time: a command line has a
 * length it cannot go past, and a path can be long. `git grep --no-index` prints every line of
 * each path numbered, at most `COUNT_LINES_MAX` a file. No paths is no question.
 */
const GREP_CONCURRENCY = 4;

async function newLinesOf(
  checkout: Checkout,
  paths: string[],
): Promise<{ counts: Map<string, { plus: number; minus: number }> }> {
  const counts = new Map<string, { plus: number; minus: number }>();
  const batches: string[][] = [];
  for (let at = 0; at < paths.length; at += GREP_BATCH)
    batches.push(paths.slice(at, at + GREP_BATCH));
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < batches.length) {
      const batch = batches[cursor++];
      if (batch !== undefined) await countLines(checkout, batch, counts);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(GREP_CONCURRENCY, batches.length) }, worker),
  );
  return { counts };
}

/**
 * One batch of new files, counted into `counts`. A grep that answered nothing (every file
 * empty) and one that failed read the same through the machine's `git`; the empty answer is
 * grep's own word for "no match", told by git having said nothing of its own, and anything
 * else is a warning and no counts for the batch.
 */
async function countLines(
  checkout: Checkout,
  paths: string[],
  counts: Map<string, { plus: number; minus: number }>,
): Promise<void> {
  const what = "counting the new files' lines";
  const reply = await checkout.machine.git(
    [
      // A path is written as it is: git would C-quote one with a character outside ASCII
      // (`"\344\270\255.txt"`), and the rows are matched by their path.
      "-c",
      "core.quotePath=false",
      "grep",
      "--no-index",
      "-n",
      "-m",
      String(COUNT_LINES_MAX),
      "-e",
      ".*",
      "--",
      ...paths,
    ],
    checkout.path,
    what,
  );
  if (!reply.ok) {
    if (reply.said !== `${what} (exit 1)`)
      checkout.warn(`[taskWorkspace] ${what}: ${reply.said}`);
    return;
  }
  const binary = new Set<string>();
  for (const line of rowsOf(reply.stdout)) {
    if (line.startsWith("Binary file ") && line.endsWith(" matches")) {
      binary.add(line.slice("Binary file ".length, -" matches".length));
      continue;
    }
    const of = paths.find((one) => line.startsWith(`${one}:`));
    if (of === undefined) continue;
    const known = counts.get(of);
    if (known === undefined) counts.set(of, { plus: 1, minus: 0 });
    else known.plus += 1;
  }
  for (const one of binary) counts.set(one, { plus: -1, minus: -1 });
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
  if (out !== undefined) return readDiff(path, out);
  // An unborn branch has no HEAD. On a populated checkout, a failed diff is
  // an error, never evidence that all lines are new.
  if (
    await askedGit(
      checkout,
      ["rev-parse", "--verify", "HEAD"],
      "checking the diff base",
    )
  )
    throw new Refusal("git_failed", "Could not read this diff");
  return undefined;
}

/** Whether the status lists anything, as it does once all there is has been staged. */
async function anythingToCommit(checkout: Checkout): Promise<boolean> {
  const asked = await askGit(
    checkout,
    ["status", "--porcelain=v1", "-z"],
    "asking whether there is anything to commit",
  );
  return readStatus(asked).entries.length > 0;
}

/**
 * Commit everything the directory holds, with the message given, and name the commit by its
 * short hash. Nothing to commit is refused as that (`nothing_to_commit`), so is a git with no
 * author of its own (`git_identity_missing`).
 */
export async function commitAll(
  checkout: Checkout,
  message: string,
  beforeCommit?: () => Promise<void>,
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
  if (!(await anythingToCommit(checkout))) throw nothing();
  await beforeCommit?.();
  const made = await checkout.machine.git(
    ["commit", "-m", message],
    checkout.path,
    "making the commit",
  );
  if (!made.ok) {
    const wordless =
      made.why === "refused" && made.said === "making the commit (exit 1)";
    if (
      /nothing to commit/.test(made.said) ||
      (wordless && !(await anythingToCommit(checkout)))
    )
      throw nothing();
    if (NO_AUTHOR.test(made.said))
      throw new Refusal(
        "git_identity_missing",
        'Git has no author configured on that machine. Run `git config --global user.name "Your Name"` and `git config --global user.email "you@example.com"` there, then try again.',
      );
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

/* ---------------------------------------------------------------- git's words */

/** The NUL-separated records of a `--porcelain -z` answer, without the last empty one. */
function linesOf(out: string): string[] {
  return out.split("\0").filter((one) => one !== "");
}

/**
 * The rows of grep's answer, newline-separated as it writes them: every line it matched, each
 * one a line of a file (an empty line of the file's own is a row with nothing after its
 * number), and only the last empty one is the newline every answer ends with.
 */
export function rowsOf(out: string): string[] {
  const rows = out.split("\n");
  if (rows.at(-1) === "") rows.pop();
  return rows;
}

/** A `--porcelain=v1 -z` answer, with or without its `--branch` header first. */
function readStatus(out: string): {
  branch: string | null;
  entries: StatusEntry[];
} {
  const records = linesOf(out);
  let first = 0;
  let branch: string | null = null;
  if (records[0]?.startsWith("## ")) {
    const told = records[0]!.slice(3);
    if (told.startsWith("No commits yet on "))
      branch = told.slice("No commits yet on ".length).trim();
    else if (told === "HEAD" || told.startsWith("HEAD ")) branch = null;
    else branch = told.split("...")[0]!.split(" ")[0]!;
    first = 1;
  }
  const entries: StatusEntry[] = [];
  for (let at = first; at < records.length; at++) {
    const record = records[at]!;
    const letters = record.slice(0, 2);
    const path = record.slice(3);
    if (path === "") continue;
    let from: string | null = null;
    if (letters[0] === "R" || letters[0] === "C") {
      from = records[at + 1] ?? null;
      at += 1;
    }
    entries.push({
      path,
      from,
      change: changeOf(letters),
      staged: letters[0] !== " " && letters[0] !== "?",
      ...(letters[0] !== " " && letters[0] !== "?" && letters[1] !== " "
        ? { unstaged: true }
        : {}),
    });
  }
  return { branch, entries };
}

/** The two letters of a change, as the panel names what happened. */
function changeOf(letters: string): WorkspaceChangeKind {
  const [index, tree] = letters;
  if (index === "?") return "untracked";
  if (
    index === "U" ||
    tree === "U" ||
    (index === "A" && tree === "A") ||
    (index === "D" && tree === "D")
  )
    return "conflicted";
  const letter = index !== " " ? index : tree;
  if (letter === "A" || letter === "C") return "added";
  if (letter === "D") return "deleted";
  if (letter === "R") return "renamed";
  return "modified";
}

/**
 * One file's unified diff, as git wrote it: the `@@` hunks with their lines, cut at
 * `DIFF_LINES_MAX` lines over the whole file. `undefined` where the answer holds no diff for the
 * path — nothing changed, or the file is new to git. A file of bytes says so; the `\ No newline`
 * notes are not read. A rename's answer holds two files, the one that left and the one that
 * arrived: both are read as one.
 */
export function readDiff(
  path: string,
  out: string,
): WorkspaceDiffView | undefined {
  const hunks: WorkspaceDiffHunk[] = [];
  let plus = 0;
  let minus = 0;
  let binary = false;
  let truncated = false;
  let from: string | null = null;
  let gone = false;
  let fresh = false;
  let seen = false;
  let shown = 0;
  let hunk: WorkspaceDiffHunk | undefined;
  for (const line of out.split("\n")) {
    if (line.startsWith("diff --git ")) {
      seen = true;
      hunk = undefined;
      continue;
    }
    if (
      line.startsWith("Binary files ") ||
      line.startsWith("GIT binary patch")
    ) {
      binary = true;
      continue;
    }
    if (!hunk && line.startsWith("--- ")) {
      const named = line.slice(4);
      if (named === "/dev/null") fresh = true;
      else if (named.startsWith("a/") && named.slice(2) !== path)
        from = named.slice(2);
      continue;
    }
    if (!hunk && line.startsWith("+++ ")) {
      if (line.slice(4) === "/dev/null") gone = true;
      continue;
    }
    const headed = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/.exec(
      line,
    );
    if (headed !== null) {
      hunk = {
        oldStart: Number(headed[1]),
        oldLines: headed[2] === undefined ? 1 : Number(headed[2]),
        newStart: Number(headed[3]),
        newLines: headed[4] === undefined ? 1 : Number(headed[4]),
        heading: headed[5] ?? "",
        lines: [],
      };
      hunks.push(hunk);
      continue;
    }
    if (hunk === undefined || line === "") continue;
    const kind = line.startsWith("+")
      ? "add"
      : line.startsWith("-")
        ? "del"
        : "context";
    // A context line always starts with its space; what does not is git's own note (`\ No
    // newline at end of file`), which is not a line of either file.
    if (kind === "context" && !line.startsWith(" ")) continue;
    if (shown >= DIFF_LINES_MAX) {
      truncated = true;
      continue;
    }
    shown += 1;
    const text = line.slice(1).replace(/\r$/, "");
    if (text.length > LINE_CHARS_MAX) truncated = true;
    if (kind === "add") plus += 1;
    else if (kind === "del") minus += 1;
    hunk.lines.push({
      kind,
      text: text.length > LINE_CHARS_MAX ? text.slice(0, LINE_CHARS_MAX) : text,
    });
  }
  if (!seen) return undefined;
  return {
    path,
    from,
    change:
      from !== null
        ? "renamed"
        : gone
          ? "deleted"
          : fresh
            ? "added"
            : "modified",
    binary,
    truncated,
    hunks,
    plus: binary ? -1 : plus,
    minus: binary ? -1 : minus,
  };
}
