import { runBoundedProcess } from "@yuki/runtimes/process";
import { gitEnv } from "@yuki/reposcan";

/** How long git has to answer a question about a directory. */
export const ASK_MS = 15_000;

/* ---------------------------------------------------------------- running git */

/** Git's environment: `@yuki/reposcan`'s `gitEnv` of the host's own, so every git here is given the same. */
const gitEnvironment = (): NodeJS.ProcessEnv => gitEnv(process.env);

/** Git failed: by its own exit code (a number), or before it could answer (`ENOENT`, `ETIMEDOUT`). */
export interface GitError extends Error {
  code: number | string;
  stderr: string;
}

/** Maximum stdout captured for one `runGit` invocation (16 MiB). */
const MAX_GIT_STDOUT = 16 * 1024 * 1024;

/**
 * Run git in `cwd`; its stdout when it answers 0, else a `GitError` with what it said. It has
 * `limit` milliseconds: what a question gets, unless a test gives less. It runs in the host's
 * own git environment, unless the caller brings one: a fetch of an address a user typed brings
 * one that cannot ask a person (`skills/git-source.ts`).
 */
export async function runGit(
  git: string,
  args: string[],
  cwd: string,
  limit = ASK_MS,
  env: NodeJS.ProcessEnv = gitEnvironment(),
): Promise<string> {
  const fail = (
    code: number | string,
    message: string,
    stderr: string,
  ): never => {
    const error = new Error(message) as GitError;
    error.code = code;
    error.stderr = stderr;
    throw error;
  };
  const result = await runBoundedProcess(git, args, {
    cwd,
    env,
    limitMs: limit,
    maxStdout: MAX_GIT_STDOUT,
  });
  if (result.timedOut) {
    fail(
      "ETIMEDOUT",
      `git ${args[0] ?? ""} did not answer in ${limit} ms`,
      result.stderr,
    );
  }
  if (result.missing) {
    fail(
      result.errorCode ?? "ENOENT",
      result.errorMessage ?? `there is no ${git} to run`,
      result.stderr,
    );
  }
  if (result.tooMuch) {
    fail(
      "EMSGSIZE",
      `git ${args[0] ?? ""} exceeded output limit`,
      result.stderr,
    );
  }
  if (result.code !== 0) {
    fail(
      result.code ?? -1,
      `git ${args.join(" ")} in ${cwd} answered ${result.code ?? "nothing"}`,
      result.stderr,
    );
  }
  return result.stdout;
}
