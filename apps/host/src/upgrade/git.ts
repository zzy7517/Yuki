/*
 * Asking git about the checkout the host runs from, and the three things an update does to it:
 * fetch, fast-forward, and go back to a commit.
 *
 * git is asked with nothing it could wait on for a person: no prompt of its own
 * (`GIT_TERMINAL_PROMPT=0`), no askpass, no terminal, and ssh in batch mode unless the user
 * gave a command of their own. So a fetch that needs a password fails, within its time.
 *
 * A command of the user's own (`GIT_SSH_COMMAND` in the environment, or git's `core.sshCommand`)
 * is kept: it names the key, the agent or the jump host their remote needs. Where it is ssh
 * itself, batch mode is given to it as one more option; where it is a program of another name,
 * it is left as it is, and the fetch's time is what stands between a question and a wait.
 *
 * A checkout here is any working tree: a clone, or a `git worktree` of one (its branch and the
 * branch's upstream are read as git keeps them). The path of every answer is relative to the
 * checkout's root.
 */
import { execFile } from "node:child_process";

/**
 * How a command ended: its exit code, and what it said. One that had its time is killed and ends
 * with `timedOut`; one stopped because the host is going away ends with `stopped`.
 */
export interface GitEnd {
  code: number;
  out: string;
  err: string;
  timedOut?: true;
  stopped?: true;
}

/** Runs git in the checkout's root with the arguments given; it ends within `ms` (a fetch's own, else a few seconds) or is killed, and at once when `signal` is aborted. */
export interface GitRun {
  (
    args: readonly string[],
    options?: { ms?: number; signal?: AbortSignal },
  ): Promise<GitEnd>;
  /** Where it runs git: the checkout's root. */
  readonly cwd: string;
}

export interface GitOptions {
  root: string;
  /** The git program; the machine's by default, a script of a test's by choice. */
  git?: string | undefined;
}

/** What git is given beside what it is asked: see the file's head. */
const GIT_ENV: NodeJS.ProcessEnv = {
  GIT_TERMINAL_PROMPT: "0",
  // `git status` would else take the index's lock to refresh it, and fail or wait when the
  // person's own git holds it.
  GIT_OPTIONAL_LOCKS: "0",
  // Its messages are read as they are written in English.
  LC_ALL: "C",
  SSH_ASKPASS: "",
  SSH_ASKPASS_REQUIRE: "never",
};

/** ssh in batch mode, which fails where it would else ask: what git runs when the user gave no command of their own. */
const SSH_BATCH = "ssh -oBatchMode=yes";

/** Whether a command of the user's is ssh itself, with options: it takes batch mode as one more. */
const isSsh = (command: string): boolean =>
  /^(?:\S*\/)?ssh(?:\s|$)/.test(command);

/**
 * What a fetch is given for ssh. A command in the environment (`GIT_SSH_COMMAND`, `GIT_SSH`) is
 * git's to read, and is left alone. One git keeps (`core.sshCommand`; `kept` is what `git config
 * --get` said of it) is kept — it names the key, the agent or the jump host the remote needs —
 * with batch mode as one more option where it is ssh itself; a program of another name is given
 * nothing, as it may not take ssh's options. Where the user gave none, it is ssh in batch mode.
 */
export function sshOfFetch(
  env: NodeJS.ProcessEnv,
  kept?: string | undefined,
): NodeJS.ProcessEnv {
  if (env.GIT_SSH_COMMAND !== undefined || env.GIT_SSH !== undefined) {
    return {};
  }
  const command = kept?.trim() ?? "";
  if (command === "") {
    return { GIT_SSH_COMMAND: SSH_BATCH };
  }
  return isSsh(command)
    ? { GIT_SSH_COMMAND: `${command} -oBatchMode=yes` }
    : {};
}

/** How long git has for anything but a fetch. */
const GIT_MS = 15_000;

export function gitRunner(options: GitOptions): GitRun {
  const spawn = (
    args: readonly string[],
    timing: { ms?: number; signal?: AbortSignal } | undefined,
    ssh: NodeJS.ProcessEnv,
  ) =>
    new Promise<GitEnd>((resolve) => {
      execFile(
        options.git ?? "git",
        args,
        {
          cwd: options.root,
          ...(timing?.signal === undefined ? {} : { signal: timing.signal }),
          env: { ...process.env, ...GIT_ENV, ...ssh },
          encoding: "utf8",
          maxBuffer: 16 * 1024 * 1024,
          timeout: timing?.ms ?? GIT_MS,
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          const failure = error as { name?: string; killed?: boolean } | null;
          const stopped = failure?.name === "AbortError";
          const timedOut = !stopped && failure?.killed === true;
          resolve({
            code:
              error === null
                ? 0
                : typeof error.code === "number"
                  ? error.code
                  : 1,
            out: stdout,
            err: stderr,
            ...(timedOut ? { timedOut: true } : {}),
            ...(stopped ? { stopped: true } : {}),
          });
        },
      );
    });
  // What git keeps for ssh (`core.sshCommand`) is asked of git once, and only when a fetch is
  // about to run: a command in the environment would have made the question needless.
  let asked: Promise<GitEnd> | undefined;
  const ask = async (
    args: readonly string[],
    timing?: { ms?: number; signal?: AbortSignal },
  ): Promise<GitEnd> => {
    let ssh: NodeJS.ProcessEnv = {};
    if (args[0] === "fetch") {
      asked ??= spawn(["config", "--get", "core.sshCommand"], undefined, {});
      const kept = await asked;
      ssh = sshOfFetch(process.env, kept.code === 0 ? kept.out : undefined);
    }
    return spawn(args, timing, ssh);
  };
  const run: GitRun = Object.assign(ask, { cwd: options.root });
  return run;
}

/** The last line of what a command said on its error stream, or that it said nothing. */
export function said(end: GitEnd): string {
  const last = end.err.trim().split("\n").at(-1)?.trim();
  if (end.stopped) {
    return "it was stopped";
  }
  if (end.timedOut) {
    return "it did not answer in time";
  }
  return last === "" || last === undefined
    ? `git ended with ${end.code}`
    : last;
}

/** The branch checked out, and its upstream: what an update follows. */
export interface Branch {
  commit: string;
  /** The branch checked out; null on a detached HEAD. */
  branch: string | null;
  /** When the commit was made, as git writes it; null where git did not say. */
  commitAt: string | null;
  /** `<remote>/<branch>`, or null where the branch has none. */
  upstream: string | null;
}

/** How a step ended: what it was for, or `error`: one sentence for the log and the page. */
export type GitStep<T> = { ok: true; value: T } | { ok: false; error: string };

const failed = (error: string): { ok: false; error: string } => ({
  ok: false,
  error,
});

/** Whether the directory is in a working tree at all (a clone or a worktree of one). */
export async function isCheckout(run: GitRun): Promise<boolean> {
  const top = await run(["rev-parse", "--show-toplevel"]);
  return top.code === 0;
}

/**
 * What is checked out. Not a working tree is `null`; so is a working tree with no commit, which
 * nothing can update from.
 */
export async function branchOf(run: GitRun): Promise<Branch | null> {
  const commit = await run(["rev-parse", "--verify", "HEAD"]);
  if (commit.code !== 0) {
    return null;
  }
  const symbolic = await run(["symbolic-ref", "--quiet", "HEAD"]);
  const branch = symbolic.code === 0 ? symbolic.out.trim() : null;
  let upstream: string | null = null;
  if (branch !== null) {
    const tracking = await run([
      "rev-parse",
      "--abbrev-ref",
      "--symbolic-full-name",
      "@{upstream}",
    ]);
    if (tracking.code === 0) {
      upstream = tracking.out.trim();
    }
  }
  const at = await run(["show", "-s", "--format=%cI", "HEAD"]);
  return {
    commit: commit.out.trim(),
    branch: branch === null ? null : branch.replace(/^refs\/heads\//, ""),
    commitAt: at.code === 0 ? at.out.trim() : null,
    upstream,
  };
}

/**
 * The files with changes not committed, tracked and untracked alike (ignored files are not
 * changes): the checkout cannot be fast-forwarded with the first, and is not left alone with the
 * second. At most `limit` are named.
 */
export async function changedFiles(run: GitRun, limit = 20): Promise<string[]> {
  const status = await run([
    "status",
    "--porcelain=v1",
    "--untracked-files=normal",
  ]);
  if (status.code !== 0) {
    return [];
  }
  return status.out
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => line.slice(3).replace(/^"|"$/g, ""))
    .slice(0, limit);
}

/**
 * Brings the branch's upstream up to date (`git fetch`): the only thing an update takes from
 * the network. The upstream is asked for by name, so that its remote-tracking branch is moved
 * too. Fails in a sentence when it could not be reached.
 */
export async function fetchUpstream(
  run: GitRun,
  branch: Branch,
  ms: number,
  signal?: AbortSignal,
): Promise<GitStep<void>> {
  if (branch.upstream === null || branch.branch === null) {
    return failed("the branch has no upstream");
  }
  const at = branch.upstream.indexOf("/");
  const remote = branch.upstream.slice(0, at);
  const theirs = branch.upstream.slice(at + 1);
  const fetched = await run(
    ["fetch", "--no-tags", "--no-recurse-submodules", remote, theirs],
    { ms, ...(signal === undefined ? {} : { signal }) },
  );
  if (fetched.code === 0) {
    return { ok: true, value: undefined };
  }
  return failed(`the upstream could not be reached: ${said(fetched)}`);
}

/** A commit as the page lists it: its hash, its subject, and when it was made. */
export interface CommitInfo {
  sha: string;
  subject: string;
  at: string;
}

/** How many commits `to` is ahead of `from`, and the other way: `[behind, ahead]`. */
export async function counts(
  run: GitRun,
  from: string,
  to: string,
): Promise<{ behind: number; ahead: number }> {
  const list = await run([
    "rev-list",
    "--left-right",
    "--count",
    `${from}...${to}`,
  ]);
  if (list.code !== 0) {
    return { behind: 0, ahead: 0 };
  }
  const [ahead, behind] = list.out.trim().split(/\s+/).map(Number);
  return { behind: behind ?? 0, ahead: ahead ?? 0 };
}

/** The commits `to` has that `from` has not, the oldest first, at most `limit`. */
export async function commitsBetween(
  run: GitRun,
  from: string,
  to: string,
  limit: number,
): Promise<CommitInfo[]> {
  const log = await run([
    "log",
    "--max-count",
    String(limit),
    "--reverse",
    "--format=%H%x1f%s%x1f%cI",
    `${from}..${to}`,
  ]);
  if (log.code !== 0) {
    return [];
  }
  return log.out
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const [sha, subject, at] = line.split("\x1f");
      return { sha: sha ?? "", subject: subject ?? "", at: at ?? "" };
    });
}

/** The commit an upstream (or any name) is at now; null where git knows no such thing. */
export async function commitAt(
  run: GitRun,
  name: string,
): Promise<string | null> {
  const resolved = await run([
    "rev-parse",
    "--verify",
    "--quiet",
    `${name}^{commit}`,
  ]);
  return resolved.code === 0 ? resolved.out.trim() : null;
}

/**
 * Moves the checkout forward to `to`, and only forward: a commit that is not a descendant of
 * what is checked out is refused by git, and so are changes the move would overwrite. Nothing is
 * merged and nothing is rewritten.
 */
export async function fastForward(
  run: GitRun,
  to: string,
  signal?: AbortSignal,
): Promise<GitStep<void>> {
  const merged = await run(
    ["merge", "--ff-only", "--no-edit", "--quiet", to],
    signal === undefined ? undefined : { signal },
  );
  if (merged.code === 0) {
    return { ok: true, value: undefined };
  }
  return failed(`the checkout could not be moved forward: ${said(merged)}`);
}

/**
 * Goes back to `commit` keeping what is not touched between the two (`git reset --keep`): what
 * an update that failed after moving the checkout does, and the supervisor after a roll-back.
 * Refused where the two differ in a file with changes of its own, and said so.
 */
export async function goBack(
  run: GitRun,
  commit: string,
): Promise<GitStep<void>> {
  const reset = await run(["reset", "--keep", commit]);
  if (reset.code === 0) {
    return { ok: true, value: undefined };
  }
  return failed(
    `the checkout could not be put back on ${commit.slice(0, 7)}: ${said(reset)}`,
  );
}

/** The commit checked out now; null with no commit. */
export async function head(run: GitRun): Promise<string | null> {
  const current = await run(["rev-parse", "--verify", "HEAD"]);
  return current.code === 0 ? current.out.trim() : null;
}
