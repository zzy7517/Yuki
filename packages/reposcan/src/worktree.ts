/*
 * A task's worktree, made: the rules both programs apply — the host on its own machine
 * (`apps/host/src/tasks/workspace.ts`) and the remote program on a machine reached over ssh
 * (`apps/remote/src/daemon/services.ts`) — where each had a copy, line for line, and the two had
 * drifted.
 *
 * What is here is the knowledge: the branch a worktree is made on (`branches.ts`), the git
 * command each step runs, how its answer is read and which way a refusal went (a branch another
 * worktree has, a base that is not there, anything else), and the sentence a page reads a
 * failure by, with git's own words apart for the log. What is not here is how a git process is
 * started on a machine: that is the runner handed in (`GitRunner`), the host's `execFile` and the
 * remote program's process group each staying where it is. The worktree lives outside the
 * project, under the root given (`<root>/task-<number>`, or `task-<number>-<mark>` for
 * another project of the same task): the project's `git status`
 * stays clean, the path is a function of the task (so a rerun finds its way back to the same
 * files), and it stays while the task is open, since it holds the work that is being reviewed; a
 * finished, archived or deleted task's clean worktree is removed, the branch always staying, for
 * it holds the commits and a task brought back makes its worktree again from it — which is
 * `cleanup.ts` now, with what else is read of a worktree and asked of its taking away. A task in
 * `local` mode works in the project's directory itself, and is not here.
 *
 * Git runs in a child process. A failure is a sentence for the task timeline: the project's path and
 * git's own words are for the log, since a page shows a failure only when it is a sentence (the
 * client's `services/problem-text.ts`). A git that is not there is said to be that.
 *
 * The two programs did not say quite the same of a failure, nor read git's answer of whether a
 * directory is in a work tree the same way, and both are one now. Of the build is where a page
 * reads git's own words (`WORDS`) alone.
 */
import {
  hasLayer,
  layerDependency,
  layerPaths,
  LayerRecoveryError,
  parseLayerCliError,
  prepareLayer,
} from "./layerfs";
import { mkdir, readdir, rmdir, stat } from "node:fs/promises";
import { dirname, join, normalize } from "node:path";
import {
  branchNames,
  branchOf,
  isValidTaskBranchName,
  taskBranchCandidates,
  taskNumberIn,
  worktreeDirName,
} from "./branches";
import { isWorktreeCheckout } from "./markers";
import { isValidBranchRef } from "./remote-git";

import {
  failed,
  WorktreeFailure,
  WORDS,
  taskBranchExists,
} from "./worktree-git";
import type {
  Build,
  GitReply,
  GitRunner,
  WorktreeInput,
  Worktree,
} from "./worktree-types";
import { resolveBaseSync } from "./worktree-base";

export {
  failed,
  WorktreeFailure,
  taskBranchExists,
} from "./worktree-git";
export type {
  Build,
  GitReply,
  GitRunner,
  Worktree,
  WorktreeInput,
  WorktreeBaseSync,
  WorktreeBaseSyncStatus,
} from "./worktree-types";
/**
 * What a failure says, the same on any machine: what it means for the task, and what is to be
 * done. (The remote program said less of each — that the directory is not there, that the project
 * is no repository, that git is not installed — and the host's git, stopped for its time running
 * out, was said to be one that refused.)
 */
const DIRECTORY_MISSING =
  "The project's directory is not there, so the task's worktree could not be made.";
const NO_REPOSITORY =
  "The project is not a git repository, so its tasks can only run in local mode.";
const NOT_A_CHECKOUT =
  "The task's worktree directory is already there and is not a checkout, and it holds files, so it was left in place.";
/** Every name the task's branch could take is another worktree's: the first of them is named, with where git's words are. */
const namesTaken = (build: Build, names: readonly string[]): string =>
  `Every name this task's branch could take is taken by other worktrees of the repository, ${names[0]} with them. ${WORDS[build]}`;

/** What git says of a directory that is in no work tree (it refuses, saying so). */
const NOT_A_REPOSITORY = /not a git repository/iu;
/** What git says of a branch that is checked out in another worktree. */
const TAKEN = /is already used by worktree at/u;
/** What git says of a base that is not in the repository. */
const NO_BASE =
  /not a valid object name|unknown revision|invalid reference|not a tree|bad revision|unknown commit/u;
/**
 * Why git would not add the worktree, in a sentence for the timeline that says which of the
 * ways it went: the branch is another worktree's; what the worktree starts at is not there; or
 * anything else. Git's own words stay for the log and the Details.
 */
function refusedBy(
  runner: GitRunner,
  answer: Extract<GitReply, { ok: false }>,
  made: { branch: string; base: string | undefined },
): WorktreeFailure {
  const words = WORDS[runner.build];
  if (TAKEN.test(answer.said)) {
    return new WorktreeFailure(
      `The branch ${made.branch} is checked out in another worktree of the repository, so this task's could not be made on it. ${words}`,
      answer.said,
    );
  }
  if (made.base !== undefined && NO_BASE.test(answer.said)) {
    return new WorktreeFailure(
      `The worktree could not be made: what it starts at, ${made.base}, is not in the repository. ${words}`,
      answer.said,
    );
  }
  return failed(runner, answer);
}

export const isDirectory = async (path: string): Promise<boolean> =>
  (await stat(path).catch(() => undefined))?.isDirectory() === true;

const directoryIsEmpty = async (path: string): Promise<boolean> =>
  (await readdir(path)).length === 0;

/** A checkout of its own: validated `.git` directory or linked `.git` file (never an empty `.git`). */
const isCheckout = (path: string): boolean => isWorktreeCheckout(path);

/** `task-<N>` for the task's first project; `task-<N>-<mark>` for another project of that number. */
function worktreePath(
  root: string,
  number: number,
  projectId: string,
  primary: boolean,
): string {
  return join(root, worktreeDirName(number, projectId, primary));
}

/** Resolve the project's location within its repository before allocating any checkout. */
async function projectPrefix(
  runner: GitRunner,
  directory: string,
): Promise<string> {
  if (!(await isDirectory(directory))) {
    throw new WorktreeFailure(
      DIRECTORY_MISSING,
      `no such directory: ${directory}`,
    );
  }
  // Git also exits successfully inside .git, with "false" on stdout.
  const inside = await runner.ask(
    ["rev-parse", "--is-inside-work-tree"],
    directory,
    "could not make the worktree (rev-parse --is-inside-work-tree)",
  );
  if (!inside.ok && !NOT_A_REPOSITORY.test(inside.said)) {
    throw failed(runner, inside);
  }
  if (!inside.ok || inside.stdout.trim() !== "true") {
    throw new WorktreeFailure(
      NO_REPOSITORY,
      `${directory} is not a git repository`,
    );
  }
  const prefix = await runner.ask(
    ["rev-parse", "--show-prefix"],
    directory,
    "could not make the worktree (rev-parse --show-prefix)",
  );
  if (!prefix.ok) {
    throw failed(runner, prefix);
  }
  return prefix.stdout.trim().replace(/\/$/u, "");
}

/**
 * Make the worktree of a task, or find the one an earlier run made (`WorktreeInput`). The
 * worktree is on an unused branch and starts at the commit the project's checkout is on unless
 * the task names another. A worktree still there from an earlier run is used as it is, on
 * whatever branch it was made on. A project that is no repository is said to be that, as a task
 * in `local` mode works in its directory; so is a git that is not there.
 */
export async function prepareWorktree(
  runner: GitRunner,
  input: WorktreeInput,
): Promise<Worktree> {
  const build = runner.build;
  const base = input.base?.trim();
  const known = (input.known?.trim() ?? "") || undefined;
  if (!Number.isInteger(input.number) || input.number < 1) {
    throw new WorktreeFailure(
      "The task has no number a worktree can be made for.",
      `number is ${String(input.number)}`,
    );
  }
  /** Git's stdout, or the failure thrown. */
  const ask = async (
    args: readonly string[],
    cwd: string,
    what: string,
  ): Promise<string> => {
    const answer = await runner.ask(args, cwd, what);
    if (answer.ok) {
      return answer.stdout;
    }
    throw failed(runner, answer);
  };
  const prefix = await projectPrefix(runner, input.projectPath);
  const allocated = worktreePath(
    input.root,
    input.number,
    input.projectId,
    input.primary !== false,
  );
  // An earlier run's directory stays the worktree while it is still a checkout, so a task
  // made under the longer path is not given a second one.
  const remembered = input.place?.trim() ?? "";
  const path =
    remembered !== "" &&
    remembered !== allocated &&
    (await isDirectory(remembered)) &&
    (await isCheckout(remembered))
      ? remembered
      : allocated;
  const cwd = prefix === "" ? path : join(path, prefix);
  const layer = async (
    branch?: string,
    start?: string,
    gone?: true,
    resolvedStart?: string,
  ): Promise<Worktree | "occupied" | undefined> => {
    try {
      return await prepareLayer(runner, input, {
        path,
        cwd,
        branch,
        base: start,
        baseGone: gone,
        resolvedStart,
      });
    } catch (error) {
      const cliError = parseLayerCliError(error);
      let message = `The task workspace could not be opened. ${WORDS[build]}`;
      if (error instanceof LayerRecoveryError) {
        message = `LayerFS needs recovery. Keep the workspace and its unsaved changes. Check ${
          build === "host" ? "the host log" : "the SSH host's Details"
        } before retrying.`;
      } else if (cliError?.error === "Capacity") {
        message = `LayerFS mount slots are full on this machine. Unmount finished workspaces or raise the LayerFS mount limit before retrying. ${WORDS[build]}`;
      }
      throw new WorktreeFailure(
        message,
        cliError !== undefined ? JSON.stringify(cliError) : String(error),
      );
    }
  };
  const alternate = async (): Promise<Worktree> => {
    if (input.primary !== false) {
      const secondary = await prepareWorktree(runner, {
        ...input,
        primary: false,
      });
      return secondary;
    }
    throw new WorktreeFailure(
      "This task's worktree directory is occupied by another checkout.",
      path,
    );
  };
  const saved = await layer();
  if (saved === "occupied") {
    return alternate();
  }
  if (saved) {
    return saved;
  }
  // After unmount the alternate path can be absent even though its snapshot remains.
  if (
    known !== undefined &&
    input.primary !== false &&
    !remembered &&
    (await hasLayer(
      worktreePath(input.root, input.number, input.projectId, false),
    ))
  ) {
    return alternate();
  }
  // Reuse an earlier checkout on its actual branch, including a manual rename.
  // A directory with no `.git` of its own is not that worktree (`rev-parse` would answer for a
  // repository above it). An empty one, left when `worktree add` stopped after making the
  // directory, is cleared and made again. One that holds files is left, so they are not thrown
  // away, and the task is told.
  if (await isDirectory(path)) {
    if (await isCheckout(path)) {
      // Host-local task numbers can coincide on a shared machine. A known branch survives
      // cleanup, but only the recorded path identifies a checkout we can reuse.
      if (input.branchName !== undefined && remembered !== path) {
        return alternate();
      }
      const on = await ask(
        ["branch", "--show-current"],
        path,
        "could not read the current worktree branch",
      )
        .then((out) => out.trim())
        .catch(() => "");
      return {
        path,
        cwd,
        branch:
          on === "" || on === "HEAD" ? (known ?? branchOf(input.number)) : on,
        created: false,
      };
    }
    if (!(await directoryIsEmpty(path))) {
      throw new WorktreeFailure(
        NOT_A_CHECKOUT,
        `not a checkout and not empty: ${path}`,
      );
    }
    // A concurrent checkout may have populated this directory since the empty check.
    await rmdir(path);
  }
  await mkdir(dirname(path), { recursive: true });
  // Only a recorded branch can be reused. A new task must allocate an unused ref.
  const preferred = known === undefined ? input.branchName : undefined;
  const name = known ?? preferred;
  const names =
    name === undefined ? branchNames(input.number, input.projectId) : [name];
  let candidates: Iterable<string> = names;
  const tags = new Set<string>();
  if (preferred !== undefined) {
    if (!isValidTaskBranchName(preferred)) {
      throw new WorktreeFailure(
        "Invalid task branch name.",
        "invalid branchName",
      );
    }
    const namespace = preferred.split("/")[0];
    const refs = await ask(
      [
        "for-each-ref",
        "--format=%(refname)",
        `refs/heads/${namespace}*`,
        `refs/heads/${namespace}*/**`,
        `refs/remotes/*/${namespace}*`,
        `refs/remotes/*/${namespace}*/**`,
        `refs/tags/${namespace}*/**`,
      ],
      input.projectPath,
      "could not list existing task branches",
    );
    const occupied = [...(input.reservedBranches ?? [])];
    for (const ref of refs.split(/\r?\n/u)) {
      if (ref.startsWith("refs/tags/")) {
        tags.add(ref.slice("refs/tags/".length));
      } else {
        occupied.push(ref.replace(/^refs\/(?:heads|remotes\/[^/]+)\//u, ""));
      }
    }
    candidates = taskBranchCandidates(preferred, occupied);
  }
  if (
    known !== undefined &&
    (!isValidBranchRef(known) ||
      input.reservedBranches?.includes(known) === true)
  ) {
    throw new WorktreeFailure(
      "The previous task branch is invalid or reserved by another task.",
      known,
    );
  }
  for (const branch of candidates) {
    if (tags.has(branch)) {
      continue;
    }
    const exists = await taskBranchExists(runner, input.projectPath, branch);
    if (exists && branch !== known) {
      continue;
    }
    // The path comes before the base only once the branch is new (`worktree add -b <branch>
    // <path> <base>`), so a base is asked of only here. One that names a task's branch may be
    // gone, and is then no base: the worktree starts where that task's work is, the checkout's
    // HEAD. A run refused on a name that is gone says nothing useful, and a dependency's work
    // being in the checkout is exactly why its branch went. Asked of the machine's own git, so
    // it is one rule on a machine reached over ssh as well.
    let from = base;
    let baseGone: true | undefined;
    if (
      !exists &&
      base !== undefined &&
      (input.baseTaskNumber ?? taskNumberIn(base)) !== undefined &&
      !(await taskBranchExists(runner, input.projectPath, base))
    ) {
      from = undefined;
      baseGone = true;
    }
    // Only on first-time creation (never on reuse, rerun of a known branch, or LayerFS task
    // dependency): sync the selected base branch with its upstream using pull --ff-only semantics.
    const resolved =
      !exists &&
      known === undefined &&
      !(
        baseGone === true &&
        base !== undefined &&
        (await layerDependency(input, base))
      )
        ? await resolveBaseSync(runner, input.projectPath, from, input)
        : undefined;
    const startRef =
      resolved?.start ??
      (from !== undefined && from !== "" && input.baseTaskNumber !== undefined
        ? `refs/heads/${from}`
        : from);
    const mounted = await layer(
      branch,
      exists ? `refs/heads/${branch}` : base,
      baseGone,
      exists ? undefined : startRef,
    );
    if (mounted === "occupied") {
      return alternate();
    }
    if (mounted) {
      return {
        ...mounted,
        ...(resolved === undefined ? {} : { baseSync: resolved.sync }),
      };
    }
    const made = await runner.ask(
      exists
        ? ["worktree", "add", path, branch]
        : [
            "worktree",
            "add",
            "--no-track",
            "-b",
            branch,
            path,
            ...(startRef === undefined || startRef === "" ? [] : [startRef]),
          ],
      input.projectPath,
      `could not make the worktree (worktree add ${branch})`,
    );
    if (!made.ok) {
      // A competing writer can create the ref after our probe. A failed hook can leave a checkout.
      if (
        preferred !== undefined &&
        made.why === "refused" &&
        !(await isDirectory(path)) &&
        (await taskBranchExists(runner, input.projectPath, branch))
      ) {
        continue;
      }
      throw refusedBy(runner, made, { branch, base });
    }
    return {
      path,
      cwd,
      branch,
      created: true,
      ...(baseGone === undefined ? {} : { baseGone }),
      ...(resolved === undefined ? {} : { baseSync: resolved.sync }),
    };
  }
  throw new WorktreeFailure(
    namesTaken(build, names),
    `every name of the task's branch is taken: ${names.join(", ")}`,
  );
}

/** The worktrees git knows of a repository, one path each. */
export async function listWorktrees(
  runner: GitRunner,
  projectPath: string,
  root?: string,
): Promise<string[]> {
  const answer = await runner.ask(
    ["worktree", "list", "--porcelain"],
    projectPath,
    "could not list the worktrees",
  );
  if (!answer.ok) {
    throw failed(runner, answer);
  }
  const paths = answer.stdout
    .split(/\r?\n/u)
    .filter((line) => line.startsWith("worktree "))
    .map((line) => normalize(line.slice("worktree ".length)));
  return root !== undefined && root !== ""
    ? [...paths, ...(await layerPaths(root, projectPath))]
    : paths;
}
