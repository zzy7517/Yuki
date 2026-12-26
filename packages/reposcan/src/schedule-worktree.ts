import { execFile } from "node:child_process";
import { lstat, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { gitEnv } from "./git";

const run = promisify(execFile);

function gitError(error: unknown, remote: boolean): string {
  if (
    remote &&
    error instanceof Error &&
    "stderr" in error &&
    typeof error.stderr === "string" &&
    error.stderr.trim()
  ) {
    return error.stderr.trim();
  }
  return error instanceof Error ? error.message : String(error);
}

/** A scheduled run owns a disposable detached checkout. Only the run that
 * reserved this directory can remove it, including after a failed Git add. */
export async function createScheduleWorktree({
  cwd,
  worktreeRoot,
  runId,
  env,
  remote = false,
}: {
  cwd: string;
  worktreeRoot: string;
  runId: string;
  env: NodeJS.ProcessEnv;
  /** Preserve the daemon's Git diagnostics in remote receipts. */
  remote?: boolean;
}): Promise<{ cwd: string; cleanup: () => Promise<void> }> {
  const options = { env: gitEnv(env), timeout: 60_000 };
  let repoRoot = "";
  try {
    const top = await run(
      "git",
      ["-C", cwd, "rev-parse", "--show-toplevel"],
      options,
    );
    repoRoot = top.stdout.trim();
  } catch (error) {
    const detail = gitError(error, remote);
    throw new Error(
      remote
        ? `Cannot run worktree-isolated schedule in ${cwd}: ${detail}`
        : `Worktree isolation requested, but '${cwd}' is not a valid git repository (${detail})`,
      { cause: error },
    );
  }
  if (!repoRoot) {
    throw new Error(
      remote
        ? `Cannot run worktree-isolated schedule in ${cwd}: directory is not inside a Git worktree`
        : `Worktree isolation requested, but '${cwd}' has no git worktree root`,
    );
  }

  const prefix = runId.slice(0, 12);
  if (!prefix || /[/\\]/u.test(prefix)) {
    throw new Error("Invalid schedule run ID");
  }
  const target = join(worktreeRoot, `sched-${prefix}`);
  await mkdir(worktreeRoot, { recursive: true });
  // A collision must fail before entering any cleanup path.
  await mkdir(target);
  const reserved = await lstat(target, { bigint: true });
  async function stillOwned(): Promise<boolean> {
    const current = await lstat(target, { bigint: true }).catch(() => null);
    return (
      current !== null &&
      current.isDirectory() &&
      current.dev === reserved.dev &&
      current.ino === reserved.ino
    );
  }

  async function removeDirectory(): Promise<void> {
    if (await stillOwned()) {
      await rm(target, { recursive: true, force: true }).catch(() => null);
    }
  }

  try {
    await run(
      "git",
      ["-C", repoRoot, "worktree", "add", "--detach", target, "HEAD"],
      options,
    );
  } catch (error) {
    await removeDirectory();
    const detail = gitError(error, remote);
    throw new Error(
      remote
        ? `Failed to create isolated Git worktree from ${repoRoot}: ${detail}`
        : `Failed to create isolated git worktree at '${target}': ${detail}`,
      { cause: error },
    );
  }

  async function remove(): Promise<void> {
    if (!(await stillOwned())) {
      return;
    }
    try {
      await run(
        "git",
        ["-C", cwd, "worktree", "remove", "--force", target],
        options,
      );
    } catch {
      await removeDirectory();
    }
  }
  let removal: Promise<void> | null = null;
  return {
    cwd: target,
    async cleanup() {
      removal ??= remove();
      await removal;
    },
  };
}
