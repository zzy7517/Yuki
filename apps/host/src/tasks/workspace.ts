/*
 * git run in a child process here (`execFile`), since this host has the one machine the task's
 * project is on; the branch is `yuki/task-<number>`, or the next of the task's names when
 * another task of the repository has that one; and what a failure says is a sentence for a
 * task's timeline (`WorktreeFailure`): the project's path and git's own words are for the host's
 * log, since a page shows a failure only when it is a sentence (the client's
 * `services/problem-text.ts`). A git that is not there is said to be that.
 *
 * Those rules are `@yuki/reposcan`'s now (`worktree.ts`, `branches.ts` there): the remote
 * program applies the same on a machine reached over ssh, where it had a copy of its own, and the
 * two machines are asked by one rule (`machine-work.ts`). What is left here is how git is asked on
 * this machine — `execFile`, with the git the host was given, a time for each question, and the
 * environment every git is given (`gitEnv`: nothing that names another repository, no prompt; the
 * host's own may name one, started as it may be from a repository with `GIT_DIR` set) — and the
 * place of a task's worktree on this machine
 * (`<data dir>/worktrees/task-<number>`, or `task-<number>-<mark>` for another project).
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { AskGit } from "../git";
import {
  type GitReply,
  type GitRunner,
  gitEnv,
  prepareWorktree as makeWorktree,
  removeWorktree as takeAway,
  type Worktree,
  type WorktreeInput,
  type WorktreeRemoval,
  WorktreeFailure,
} from "@yuki/reposcan";

export { type Worktree, WorktreeFailure } from "@yuki/reposcan";

const run = promisify(execFile);

const TIMEOUT_MS = 60_000;

/**
 * Git asked in a child process here. It has `limitMs` for a question (`TIMEOUT_MS`), and its
 * failure is read of `execFile`'s: a process that did not start is a git that is not there; one
 * stopped for its time running out, a git that did not answer in time (the host stops it for that
 * alone, and nothing else stops it), with nothing of git's to say, for git said nothing; one that
 * answered and not as asked, a git that refused, with what it said for the log — its own words, or
 * when it said nothing the question and its exit code, or that it could not be run.
 */
export const gitHere = (
  git: string,
  limitMs = TIMEOUT_MS,
): GitRunner & { ask: AskGit } => ({
  build: "host",
  async ask(args, cwd, what, callLimitMs?: number): Promise<GitReply> {
    const effectiveLimit = callLimitMs ?? limitMs;
    try {
      const out = await run(git, ["-C", cwd, ...args], {
        timeout: effectiveLimit,
        maxBuffer: 4 * 1024 * 1024,
        env: gitEnv(process.env),
      });
      return { ok: true, stdout: out.stdout };
    } catch (error) {
      const failure = error as NodeJS.ErrnoException & {
        stderr?: string;
        code?: number | string;
        killed?: boolean;
      };
      if (failure.code === "ENOENT")
        return {
          ok: false,
          why: "missing",
          said: `git could not be run: ${failure.message}`,
        };
      if (failure.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
        return {
          ok: false,
          why: "refused",
          said: `${what}: Git output exceeds the local buffer limit`,
        };
      if (failure.killed === true)
        return {
          ok: false,
          why: "timeout",
          said: `${what} (no answer in ${effectiveLimit} ms)`,
        };
      const words = (failure.stderr ?? "").trim();
      return {
        ok: false,
        why: "refused",
        ...(typeof failure.code === "number" ? { exitCode: failure.code } : {}),
        said:
          words !== ""
            ? words
            : typeof failure.code === "number"
              ? `${what} (exit ${failure.code})`
              : `git could not be run: ${failure.message}`,
      };
    }
  },
});

/**
 * Make the worktree of a task on this machine, or find the one an earlier run made. `root` is
 * where the worktrees go — `<data dir>/worktrees` unless the host was given another place, which is
 * also the disk the dependency clones have to share (`tasks/deps.ts`, `host.ts`).
 */
export function prepareWorktree(
  git: string,
  input: WorktreeInput,
): Promise<Worktree> {
  return makeWorktree(gitHere(git), input);
}

/**
 * Take a task's worktree away once the task is finished, archived or deleted. Only a clean one
 * goes: uncommitted work is left where it is, and the branch always stays (it holds the commits,
 * and a task brought back makes its worktree again from it). Says what it did; a question git
 * did not answer is thrown with git's own words alone, for the log: the files are only tidied.
 */
export async function removeWorktree(
  git: string,
  input: { projectPath: string; path: string },
): Promise<WorktreeRemoval> {
  try {
    return await takeAway(gitHere(git), input);
  } catch (error) {
    if (error instanceof WorktreeFailure) throw new Error(error.said);
    throw error;
  }
}
