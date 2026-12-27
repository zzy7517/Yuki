import type { Build, GitReply, GitRunner } from "./worktree-types";

/** Where a page reads git's words of a worktree that was not made: the host puts them there (`tasks/runner.ts`), or the SSH host's Details. */
export const WORDS: Readonly<Record<Build, string>> = {
  host: "Git's own words are in the host's log.",
  remote: "Git's own words are in the SSH host's Details.",
};

/** A git that answered, and not with what was asked of it. */
const refused = (build: Build): string =>
  `Git did not do what the worktree needed. ${WORDS[build]}`;

export const GIT_MISSING =
  "Git is not installed on this machine, so the worktree could not be made: install git, or let the task work in the project's directory.";
/** Told apart from any other refusal: the repository is not what did not answer. */
const GIT_TIMED_OUT = "Git did not answer in time.";

/**
 * Why the worktree could not be made or taken away. `message` is a sentence for a task's
 * timeline, written to the rule a page reads a failure by (the client's
 * `services/problem-text.ts`: it starts with a letter, and holds no path, no code and nothing git
 * said); `said` is what git said, or what was asked of it, for the host's log, and on an SSH
 * machine for that host's Details.
 */
class WorktreeError extends Error {
  constructor(
    message: string,
    readonly said: string,
  ) {
    super(message);
    this.name = "WorktreeError";
  }
}
export { WorktreeError as WorktreeFailure };

/** Only show-ref's explicit negative answer means a task branch is gone. */
export async function taskBranchExists(
  runner: GitRunner,
  cwd: string,
  branch: string,
): Promise<boolean> {
  const exists = await refExists(runner, cwd, `refs/heads/${branch}`);
  return exists;
}

/** The failure of a question git did not answer as asked, in the sentence of its kind. */
export function failed(
  runner: GitRunner,
  answer: Extract<GitReply, { ok: false }>,
): WorktreeError {
  const reasons = {
    missing: GIT_MISSING,
    timeout: GIT_TIMED_OUT,
    refused: refused(runner.build),
  };
  return new WorktreeError(reasons[answer.why], answer.said);
}

/** Check whether a full ref name exists in the repository; only exit 1 means absent. */
export async function refExists(
  runner: GitRunner,
  cwd: string,
  ref: string,
): Promise<boolean> {
  const result = await runner.ask(
    ["show-ref", "--verify", "--quiet", ref],
    cwd,
    `could not read ${ref} (show-ref --verify --quiet)`,
  );
  if (result.ok) {
    return true;
  }
  if (result.why === "refused" && result.exitCode === 1) {
    return false;
  }
  throw failed(runner, result);
}
