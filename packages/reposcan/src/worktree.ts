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
 * Ported from eta (`apps/eta/src/tasks/workspace.ts`, 0xfe-project/eta at the commit in `scripts/vendor/ETA_COMMIT`, MIT; see `scripts/vendor/eta-LICENSE`). Changed: not one shell script over a machine's transport
 * but git in a child process; the branch is `yuki/task-<number>`, where eta's is
 * `eta/task-<number>`, or the next of the task's names; and what a failure says is a sentence for
 * a task's timeline, where eta's is a line for its shell: the project's path and git's own words
 * are for the log, since a page shows a failure only when it is a sentence (the client's
 * `services/problem-text.ts`). A git that is not there is said to be that; eta's one sentence
 * takes it for a project that is no repository.
 *
 * The two programs did not say quite the same of a failure, nor read git's answer of whether a
 * directory is in a work tree the same way, and both are one now. Of the build is where a page
 * reads git's own words (`WORDS`) alone.
 */
import { layerPaths, prepareLayer } from "./layerfs";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { branchNames, branchOf, projectMark, taskNumberIn } from "./branches";

/** Which program is asking: the two differ by where a page reads git's own words. */
export type Build = "host" | "remote";

/** Where a page reads git's words of a worktree that was not made: the host puts them there (`tasks/runner.ts`), or the SSH host's Details. */
const WORDS: Readonly<Record<Build, string>> = {
  host: "Git's own words are in the host's log.",
  remote: "Git's own words are in the SSH host's Details.",
};

/** A git that answered, and not with what was asked of it. */
const refused = (build: Build): string =>
  `Git did not do what the worktree needed. ${WORDS[build]}`;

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
const GIT_MISSING =
  "Git is not installed on this machine, so the worktree could not be made: install git, or let the task work in the project's directory.";
/** Told apart from any other refusal: the repository is not what did not answer. */
const GIT_TIMED_OUT = "Git did not answer in time.";

/** Every name the task's branch could take is another worktree's: the first of them is named, with where git's words are. */
const namesTaken = (build: Build, names: readonly string[]): string =>
  `Every name this task's branch could take is taken by other worktrees of the repository, ${names[0]} with them. ${WORDS[build]}`;

/** What git says of a directory that is in no work tree (it refuses, saying so). */
const NOT_A_REPOSITORY = /not a git repository/i;
/** What git says of a branch that is checked out in another worktree. */
const TAKEN = /is already used by worktree at/;
/** What git says of a base that is not in the repository. */
const NO_BASE =
  /not a valid object name|unknown revision|invalid reference|not a tree|bad revision|unknown commit/;

/**
 * Why the worktree could not be made or taken away. `message` is a sentence for a task's
 * timeline, written to the rule a page reads a failure by (the client's
 * `services/problem-text.ts`: it starts with a letter, and holds no path, no code and nothing git
 * said); `said` is what git said, or what was asked of it, for the host's log, and on an SSH
 * machine for that host's Details.
 */
export class WorktreeFailure extends Error {
  constructor(
    message: string,
    readonly said: string,
  ) {
    super(message);
    this.name = "WorktreeFailure";
  }
}

/**
 * Git's answer to a question: its stdout when it did as asked, else how it did not — there is
 * no git to run, it did not answer in time, or it answered and not as asked — with what it said,
 * or what was asked of it, for the log (`said`).
 */
export type GitReply =
  | { readonly ok: true; readonly stdout: string }
  | {
      readonly ok: false;
      readonly exitCode?: number;
      readonly why: "missing" | "timeout" | "refused";
      readonly said: string;
    };

/**
 * How git is asked on this machine: the one thing each program gives of its own. `what` is the
 * question, for what is said of it in the log when git itself said nothing. A question is asked
 * in `cwd`, as `git -C <cwd> <args>`, with no shell between.
 */
export interface GitRunner {
  readonly build: Build;
  ask(args: readonly string[], cwd: string, what: string): Promise<GitReply>;
}

export interface WorktreeInput {
  readonly projectPath: string;
  readonly projectId: string;
  readonly number: number;
  /** Where worktrees live: `<root>/task-<N>`, and `task-<N>-<mark>` for a later project. */
  readonly root: string;
  /**
   * The task's first project. Another project of the same number takes
   * `task-<N>-<the project's mark>`. Absent is the first.
   */
  readonly primary?: boolean | undefined;
  /**
   * A worktree an earlier run left at this path. Used while it is still a checkout,
   * including one made under `<root>/<project id>/task-<N>`. Absent allocates a new directory.
   */
  readonly place?: string | null | undefined;
  /**
   * The branch or commit the worktree starts at, as the task named it (`#N` already resolved to
   * that task's branch). Absent is the project checkout's HEAD, which is where a worktree has
   * always started.
   */
  readonly base?: string | null | undefined;
  /**
   * The branch an earlier run of this task made its worktree on, when its worktree is gone
   * (finished work, and the task brought back): it is made again on it. Absent, the task's
   * first run: the branch is the first of its names that no other task has.
   */
  readonly known?: string | null | undefined;
}

export interface Worktree {
  /** The worktree's root: the path the task shows and the next run finds. */
  readonly path: string;
  /** Where the session works: the worktree's root, or the same subdirectory the project is in. */
  readonly cwd: string;
  readonly branch: string;
  /** Made by this call, and not found from an earlier run. */
  readonly created: boolean;
  readonly layerfs?: true;
  /**
   * Made from the project's checkout though the task named a base: the base was a task's branch
   * (`taskNumberIn`) that is no longer in the repository — taken with its worktree once its work
   * landed (`cleanup.ts`, `deleteMergedBranch`), or by hand — and the checkout is where that work
   * is now. Said so the task's timeline can say it; any other base that is not there is refused.
   */
  readonly baseGone?: true | undefined;
}

/** Only show-ref's explicit negative answer means a task branch is gone. */
export async function taskBranchExists(
  runner: GitRunner,
  cwd: string,
  branch: string,
): Promise<boolean> {
  const ref = `refs/heads/${branch}`;
  const result = await runner.ask(
    ["show-ref", "--verify", "--quiet", ref],
    cwd,
    `could not read ${ref} (show-ref --verify --quiet)`,
  );
  if (result.ok) return true;
  if (result.why === "refused" && result.exitCode === 1) return false;
  throw failed(runner, result);
}

/** The failure of a question git did not answer as asked, in the sentence of its kind. */
export function failed(
  runner: GitRunner,
  answer: Extract<GitReply, { ok: false }>,
): WorktreeFailure {
  return new WorktreeFailure(
    answer.why === "missing"
      ? GIT_MISSING
      : answer.why === "timeout"
        ? GIT_TIMED_OUT
        : refused(runner.build),
    answer.said,
  );
}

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
  if (TAKEN.test(answer.said))
    return new WorktreeFailure(
      `The branch ${made.branch} is checked out in another worktree of the repository, so this task's could not be made on it. ${words}`,
      answer.said,
    );
  if (made.base !== undefined && NO_BASE.test(answer.said))
    return new WorktreeFailure(
      `The worktree could not be made: what it starts at, ${made.base}, is not in the repository. ${words}`,
      answer.said,
    );
  return failed(runner, answer);
}

export const isDirectory = async (path: string): Promise<boolean> =>
  (await stat(path).catch(() => undefined))?.isDirectory() === true;

const directoryIsEmpty = async (path: string): Promise<boolean> =>
  (await readdir(path)).length === 0;

/** A checkout of its own: a worktree has a `.git` file, a repository a `.git` directory. */
const isCheckout = async (path: string): Promise<boolean> => {
  const marker = await stat(join(path, ".git")).catch(() => undefined);
  return marker?.isFile() === true || marker?.isDirectory() === true;
};

/** `task-<N>` for the task's first project; `task-<N>-<mark>` for another project of that number. */
function worktreePath(
  root: string,
  number: number,
  projectId: string,
  primary: boolean,
): string {
  const name = primary
    ? `task-${number}`
    : `task-${number}-${projectMark(projectId)}`;
  return join(root, name);
}

/**
 * Make the worktree of a task, or find the one an earlier run made (`WorktreeInput`). The
 * worktree is on the branch `yuki/task-<N>`, or the next of the task's names when another task
 * of the repository has that one, and starts at the commit the project's checkout is on unless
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
  const known = input.known?.trim() || undefined;
  if (!Number.isInteger(input.number) || input.number < 1)
    throw new WorktreeFailure(
      "The task has no number a worktree can be made for.",
      `number is ${String(input.number)}`,
    );
  /** Git's stdout, or the failure thrown. */
  const ask = async (
    args: readonly string[],
    cwd: string,
    what: string,
  ): Promise<string> => {
    const answer = await runner.ask(args, cwd, what);
    if (answer.ok) return answer.stdout;
    throw failed(runner, answer);
  };
  if (!(await isDirectory(input.projectPath)))
    throw new WorktreeFailure(
      DIRECTORY_MISSING,
      `no such directory: ${input.projectPath}`,
    );
  // Whether the project is in a work tree, by git's own word of it: a directory inside the `.git`
  // of a repository is answered `false`. git's own "no" is a directory that is not in one; any
  // other way the question fails is the failure it is (a git that is not there, that did not
  // answer in time, that refused the directory).
  const question = await runner.ask(
    ["rev-parse", "--is-inside-work-tree"],
    input.projectPath,
    "could not make the worktree (rev-parse --is-inside-work-tree)",
  );
  let inside: boolean;
  if (question.ok) inside = question.stdout.trim() === "true";
  else if (NOT_A_REPOSITORY.test(question.said)) inside = false;
  else throw failed(runner, question);
  if (!inside)
    throw new WorktreeFailure(
      NO_REPOSITORY,
      `${input.projectPath} is not a git repository`,
    );
  // The project may be a directory of the repository: the worktree has the same one.
  const prefix = (
    await ask(
      ["rev-parse", "--show-prefix"],
      input.projectPath,
      "could not make the worktree (rev-parse --show-prefix)",
    )
  )
    .trim()
    .replace(/\/$/, "");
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
  const layer = async (branch?: string, start?: string, gone?: true) => {
    try {
      return await prepareLayer(runner, input, path, cwd, branch, start, gone);
    } catch (error) {
      throw new WorktreeFailure(
        "The task workspace could not be opened. " + WORDS[build],
        String(error),
      );
    }
  };
  const saved = path === allocated ? await layer() : undefined;
  if (saved) return saved;
  // Made by an earlier run and still there: it is used as it is, on whatever branch it was made
  // (the first of the task's names, or one with the project's mark), which is read of it.
  // A directory with no `.git` of its own is not that worktree (`rev-parse` would answer for a
  // repository above it). An empty one, left when `worktree add` stopped after making the
  // directory, is cleared and made again. One that holds files is left, so they are not thrown
  // away, and the task is told.
  if (await isDirectory(path)) {
    if (await isCheckout(path)) {
      const on = await ask(
        ["rev-parse", "--abbrev-ref", "HEAD"],
        path,
        "could not make the worktree (rev-parse --abbrev-ref HEAD)",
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
    if (!(await directoryIsEmpty(path)))
      throw new WorktreeFailure(
        NOT_A_CHECKOUT,
        `not a checkout and not empty: ${path}`,
      );
    await rm(path, { recursive: true, force: true });
  }
  await mkdir(dirname(path), { recursive: true });
  // The task's own branch when it had one, else its names in order; a name another task has (the
  // branch is there, and not this task's) is left to it. The path comes before the base only
  // once the branch is new: `git worktree add -b <branch> <path> <base>`; for a branch that
  // exists, the path is the whole of it.
  const names =
    known === undefined ? branchNames(input.number, input.projectId) : [known];
  for (const branch of names) {
    const exists = await taskBranchExists(runner, input.projectPath, branch);
    if (exists && branch !== known) continue;
    // The path comes before the base only once the branch is new (`worktree add -b <branch>
    // <path> <base>`), so a base is asked of only here. One that names a task's branch may be
    // gone, and is then no base: the worktree starts where that task's work is, the checkout's
    // HEAD. A run refused on a name that is gone says nothing useful, and a dependency's work
    // being in the checkout is exactly why its branch went. Asked of the machine's own git, so
    // it is one rule on a machine reached over ssh as well.
    let from = base;
    let baseGone: true | undefined;
    if (!exists && base !== undefined && taskNumberIn(base) !== undefined) {
      if (!(await taskBranchExists(runner, input.projectPath, base))) {
        from = undefined;
        baseGone = true;
      }
    }
    const mounted = await layer(branch, exists ? branch : base, baseGone);
    if (mounted) return mounted;
    const made = await runner.ask(
      exists
        ? ["worktree", "add", path, branch]
        : [
            "worktree",
            "add",
            "-b",
            branch,
            path,
            ...(from === undefined || from === "" ? [] : [from]),
          ],
      input.projectPath,
      `could not make the worktree (worktree add ${branch})`,
    );
    if (!made.ok) throw refusedBy(runner, made, { branch, base });
    return {
      path,
      cwd,
      branch,
      created: true,
      ...(baseGone === undefined ? {} : { baseGone }),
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
  if (!answer.ok) throw failed(runner, answer);
  const paths = answer.stdout
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length));
  return root ? [...paths, ...(await layerPaths(root, projectPath))] : paths;
}
