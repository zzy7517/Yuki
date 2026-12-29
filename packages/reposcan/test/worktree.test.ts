/*
 * A task's worktree by the package's rules, with real git: the branch it is made on, found again,
 * the next of its names, what a refusal says for each build, and taking it away. How git is run
 * is the test's own (`execFile`), as each program's is its own; what is read here is what the
 * rules make of git's answers, the two builds side by side.
 */
import { execFile, execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, normalize } from "node:path";
import process from "node:process";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  type WorktreeFailure,
  branchNames,
  branchOf,
  type Build,
  type GitReply,
  type GitRunner,
  isTaskBranchName,
  isValidTaskBranchName,
  isWorktreeCheckout,
  listWorktrees,
  matchesTaskBranchAllocation,
  parseWorktreeDir,
  prepareWorktree,
  projectMark,
  removeWorktree,
  taskNumberIn,
} from "../src";

const run = promisify(execFile);
const WHO = ["-c", "user.name=Tests", "-c", "user.email=tests@example.invalid"];
/** Keep test repos immune to system `core.autocrlf=true` on Windows without relying on OS config files. */
const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "core.autocrlf",
  GIT_CONFIG_VALUE_0: "false",
};
const gitSync = (args: readonly string[]): string =>
  execFileSync("git", args, { encoding: "utf8", env: GIT_ENV });
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A scratch directory, gone after the test. Canonicalized so macOS `/var` symlinks and Windows 8.3 temp paths match `git worktree list`. */
function scratch(): string {
  const raw = mkdtempSync(join(tmpdir(), "reposcan-worktree-"));
  const dir = realpathSync.native(raw);
  dirs.push(dir);
  return dir;
}

/** A repository with one commit, as a project is. */
function repository(path: string): string {
  gitSync(["init", "--quiet", "-b", "main", path]);
  writeFileSync(join(path, "README.md"), "Repo\n");
  gitSync(["-C", path, ...WHO, "add", "."]);
  gitSync(["-C", path, ...WHO, "commit", "--quiet", "-m", "First"]);
  return path;
}

/** Git asked with `execFile`; a program that is not there, and a time, are the test's to give. */
function runnerOf(
  build: Build,
  options: {
    program?: string;
    argsPrefix?: readonly string[];
    limitMs?: number;
  } = {},
): GitRunner {
  const program = options.program ?? "git";
  const argsPrefix = options.argsPrefix ?? [];
  const limitMs = options.limitMs ?? 60_000;
  return {
    build,
    async ask(args, cwd, what): Promise<GitReply> {
      try {
        const out = await run(program, [...argsPrefix, "-C", cwd, ...args], {
          timeout: limitMs,
          env: GIT_ENV,
        });
        return { ok: true, stdout: out.stdout };
      } catch (error) {
        const failure = error as NodeJS.ErrnoException & {
          stderr?: string;
          code?: number | string;
          killed?: boolean;
        };
        const words = (failure.stderr ?? "").trim();
        const refused = failure.killed === true ? "timeout" : "refused";
        return {
          ok: false,
          ...(error instanceof Error &&
          "code" in error &&
          typeof error.code === "number"
            ? { exitCode: error.code }
            : {}),
          why: failure.code === "ENOENT" ? "missing" : refused,
          said:
            failure.code === "ENOENT"
              ? "git could not be run"
              : words !== ""
                ? words
                : `${what} (${String(failure.code)})`,
        };
      }
    },
  };
}

/** A cross-platform child process that stalls so `execFile`'s timeout kills it on POSIX and Windows alike. */
function slowGitRunner(build: Build, dir: string, limitMs = 300): GitRunner {
  const script = join(dir, "slow-git.mjs");
  writeFileSync(script, "setTimeout(() => {}, 30_000);\n");
  return runnerOf(build, {
    program: process.execPath,
    argsPrefix: [script],
    limitMs,
  });
}

/** What the call failed with, as a `WorktreeFailure`; the call's answer is not one. */
async function failureOf(call: Promise<unknown>): Promise<WorktreeFailure> {
  return call.then(
    (answer) => {
      throw new Error(`it was answered: ${JSON.stringify(answer)}`);
    },
    (error: unknown) => error as WorktreeFailure,
  );
}

const sentenceOf = async (call: Promise<unknown>): Promise<string> =>
  (await failureOf(call)).message;

/** What a repository's worktrees are, by `listWorktrees`. */
const worktreesOf = (project: string): string[] =>
  gitSync(["-C", project, "worktree", "list", "--porcelain"])
    .split(/\r?\n/u)
    .filter((line) => line.startsWith("worktree "))
    .map((line) => normalize(line.slice("worktree ".length)));

describe("a task's branch", () => {
  it("keeps generated names separate from legacy task IDs and from ordinary branches", () => {
    for (const value of ["yuki/fix-pr-status", "team/dev/update-ssh-2"]) {
      expect(isValidTaskBranchName(value)).toBe(true);
      expect(taskNumberIn(value)).toBeUndefined();
      expect(isTaskBranchName(value, "team/dev")).toBe(true);
    }
    for (const value of [
      "main",
      "yuki/task-7",
      "yuki/task-7-login",
      "yuki/--force",
      "yuki//bug",
      "yuki/secret\n",
      "yuki/foo.lock",
      "yuki/../bad",
      "yuki/fix:bug",
      "yuki/fix--cache",
      `yuki/${"a".repeat(128)}`,
    ]) {
      expect(isValidTaskBranchName(value)).toBe(false);
    }
    expect(isTaskBranchName("yuki/task-7")).toBe(true);
    expect(isTaskBranchName("team/develop/login", "team/dev")).toBe(false);
    expect(isTaskBranchName("yuki-2/fix-ui")).toBe(true);
    expect(isTaskBranchName("team-3/dev/fix-ui", "team/dev")).toBe(true);
    const preferred = "yuki/fix-ui";
    for (const valid of [preferred, "yuki/fix-ui-2", "yuki-2/fix-ui"]) {
      expect(matchesTaskBranchAllocation(preferred, valid)).toBe(true);
    }
    for (const invalid of [
      "yuki/fix-ui-1",
      "yuki/fix-ui-02",
      "yuki/fix-ui-mine",
      "yuki-2/fix-ui-2",
      "yuki/fix-ui-1001",
      "main",
    ]) {
      expect(matchesTaskBranchAllocation(preferred, invalid)).toBe(false);
    }
  });

  it("retains the legacy task number and project mark for historical branches", () => {
    expect(branchOf(12)).toBe("yuki/task-12");
    expect(projectMark("0a1b2c3d-4e5f-6789-0000-000000000000")).toBe(
      "0a1b2c3d",
    );
    const names = branchNames(12, "0a1b2c3d-4e5f-6789-0000-000000000000");
    expect(names).toHaveLength(10);
    expect(names.slice(0, 3)).toEqual([
      "yuki/task-12",
      "yuki/task-12-0a1b2c3d",
      "yuki/task-12-0a1b2c3d-2",
    ]);
    expect(names.at(-1)).toBe("yuki/task-12-0a1b2c3d-9");
    // The reading of that name, as the board reads a base that is a task's number.
    expect(taskNumberIn("yuki/task-12")).toBe(12);
    expect(taskNumberIn(" yuki/task-12 ")).toBe(12);
    for (const other of ["yuki/task-12-x", "main", "#12", "yuki/task-"]) {
      expect(taskNumberIn(other)).toBeUndefined();
    }
  });
});

describe("a task's worktree", () => {
  it("isolates the same task number from two hosts and reopens the second branch after cleanup", async () => {
    const dir = scratch();
    const runner = runnerOf("remote");
    const shared = {
      projectPath: repository(join(dir, "project")),
      root: join(dir, "worktrees"),
      number: 1,
      primary: true,
      branchName: "yuki/add-cache",
      known: null,
      place: null,
    };
    const first = await prepareWorktree(runner, {
      ...shared,
      projectId: "first",
    });
    const input = { ...shared, projectId: "12345678-aaaa" };
    writeFileSync(join(first.path, "private"), "other host");
    const second = await prepareWorktree(runner, input);
    expect(second).toMatchObject({
      path: join(shared.root, "task-1-12345678"),
      branch: "yuki/add-cache-2",
      created: true,
    });
    expect(existsSync(join(second.path, "private"))).toBe(false);
    await expect(prepareWorktree(runner, input)).rejects.toThrow(
      "another checkout",
    );
    expect(
      await prepareWorktree(runner, {
        ...input,
        known: second.branch,
        place: second.path,
      }),
    ).toMatchObject({
      path: second.path,
      branch: second.branch,
      created: false,
    });
    gitSync(["-C", shared.projectPath, "worktree", "remove", second.path]);
    expect(
      await prepareWorktree(runner, { ...input, known: second.branch }),
    ).toMatchObject({
      path: second.path,
      branch: second.branch,
      created: true,
    });
    expect(readFileSync(join(first.path, "private"), "utf8")).toBe(
      "other host",
    );
  });

  it("moves the namespace safely if a branch blocks it", async () => {
    const dir = scratch();
    const projectPath = repository(join(dir, "project"));
    for (const ref of ["yuki", "yuki-2/add-cache"]) {
      gitSync(["-C", projectPath, "branch", ref]);
    }
    const made = await prepareWorktree(runnerOf("host"), {
      projectPath,
      root: join(dir, "worktrees"),
      projectId: "p1",
      number: 3,
      branchName: "yuki/add-cache",
    });
    expect(made.branch).toBe("yuki-3/add-cache");
    expect(matchesTaskBranchAllocation("yuki/add-cache", made.branch)).toBe(
      true,
    );
  });

  it("retries a semantic name when another process creates it after the probe", async () => {
    const dir = scratch();
    const projectPath = repository(join(dir, "project"));
    const runner = runnerOf("host");
    const branchName = "team/add-search";
    const ask = runner.ask.bind(runner);
    runner.ask = async (args, cwd, what) => {
      if (args[0] === "worktree" && args.includes(branchName)) {
        gitSync(["-C", projectPath, "branch", branchName]);
      }
      return ask(args, cwd, what);
    };
    const made = await prepareWorktree(runner, {
      projectPath,
      root: join(dir, "worktrees"),
      projectId: "p1",
      number: 1,
      branchName,
    });
    expect(made.branch).toBe("team/add-search-2");
  });

  it("allocates a semantic branch without adopting local, tracked, or reserved names and keeps the actual branch on rerun", async () => {
    const dir = scratch();
    const projectPath = repository(join(dir, "project"));
    const branchName = "yuki/fix-pr-status";
    const git = (...args: string[]): string =>
      gitSync(["-C", projectPath, ...args]).trim();
    git("branch", branchName);
    git("update-ref", "refs/remotes/origin/yuki/fix-pr-status-2", "HEAD");
    git("branch", "yuki/fix-pr-status-3/child");
    const input = {
      projectPath,
      root: join(dir, "worktrees"),
      projectId: "p1",
      number: 19,
      branchName,
      reservedBranches: ["yuki/fix-pr-status-4"],
    };
    const runner = runnerOf("remote");
    const made = await prepareWorktree(runner, input);
    expect(made).toMatchObject({
      path: join(input.root, "task-19"),
      branch: "yuki/fix-pr-status-5",
      created: true,
    });
    expect(git("-C", made.path, "branch", "--show-current")).toBe(made.branch);
    expect(git("branch", "--list", branchName)).toContain(branchName);
    git("-C", made.path, "branch", "-m", "fix/manual");
    expect(
      await prepareWorktree(runner, {
        ...input,
        known: made.branch,
        place: made.path,
      }),
    ).toMatchObject({
      branch: "fix/manual",
      created: false,
    });
    git("worktree", "remove", made.path);
    await expect(
      prepareWorktree(runner, {
        ...input,
        known: "fix/manual",
        reservedBranches: ["fix/manual"],
      }),
    ).rejects.toThrow("reserved by another task");
    expect(
      await prepareWorktree(runner, { ...input, known: "fix/manual" }),
    ).toMatchObject({
      branch: "fix/manual",
      created: true,
    });
  });

  it("clears an empty directory that is not a checkout, and leaves one that holds files", async () => {
    const dir = scratch();
    const project = repository(join(dir, "project"));
    const runner = runnerOf("remote");
    const root = join(dir, "worktrees");
    mkdirSync(join(root, "task-7"), { recursive: true });
    const made = await prepareWorktree(runner, {
      projectPath: project,
      projectId: "p1",
      number: 7,
      root,
    });
    expect(made).toMatchObject({
      path: join(root, "task-7"),
      branch: "yuki/task-7",
      created: true,
    });
    expect(readFileSync(join(made.path, "README.md"), "utf8")).toBe("Repo\n");
    const blocked = join(root, "task-8");
    mkdirSync(blocked, { recursive: true });
    writeFileSync(join(blocked, "keep.txt"), "keep");
    expect(
      await sentenceOf(
        prepareWorktree(runner, {
          projectPath: project,
          projectId: "p1",
          number: 8,
          root,
        }),
      ),
    ).toBe(
      "The task's worktree directory is already there and is not a checkout, and it holds files, so it was left in place.",
    );
    expect(readFileSync(join(blocked, "keep.txt"), "utf8")).toBe("keep");
    expect(
      await sentenceOf(
        prepareWorktree(runner, {
          projectPath: project,
          projectId: "p1",
          number: Number.NaN,
          root,
        }),
      ),
    ).toBe("The task has no number a worktree can be made for.");
  });

  it("is made on the first of its names, found again, and on the next of them for another project", async () => {
    const dir = scratch();
    const project = repository(join(dir, "project"));
    const runner = runnerOf("remote");
    const input = { projectPath: project, root: join(dir, "worktrees") };
    const made = await prepareWorktree(runner, {
      ...input,
      projectId: "p1",
      number: 7,
    });
    const head = gitSync(["-C", project, "rev-parse", "HEAD"]).trim();
    const noUpstream = {
      status: "no_upstream" as const,
      baseRef: "main",
      localBranch: "main",
      startCommit: head,
      note: "Local branch main has no upstream tracking branch; started from local commit.",
    };
    expect(made).toEqual({
      path: join(dir, "worktrees", "task-7"),
      cwd: join(dir, "worktrees", "task-7"),
      branch: "yuki/task-7",
      created: true,
      baseSync: noUpstream,
    });
    expect(readFileSync(join(made.path, "README.md"), "utf8")).toBe("Repo\n");
    // Still there: used as it is, on whatever branch it was made on.
    expect(
      await prepareWorktree(runner, { ...input, projectId: "p1", number: 7 }),
    ).toEqual({ ...made, created: false, baseSync: undefined });
    expect(await listWorktrees(runner, project)).toEqual([project, made.path]);
    // The same number of another project: the first name is taken, so the next, with its mark.
    expect(
      await prepareWorktree(runner, {
        ...input,
        projectId: "p2",
        number: 7,
        primary: false,
      }),
    ).toEqual({
      path: join(dir, "worktrees", `task-7-${projectMark("p2")}`),
      cwd: join(dir, "worktrees", `task-7-${projectMark("p2")}`),
      branch: `yuki/task-7-${projectMark("p2")}`,
      created: true,
      baseSync: noUpstream,
    });
    // A project that is a directory of the repository: the worktree has the same one.
    mkdirSync(join(project, "sub"));
    writeFileSync(join(project, "sub", "main.ts"), "export {};\n");
    gitSync(["-C", project, ...WHO, "add", "."]);
    gitSync(["-C", project, ...WHO, "commit", "--quiet", "-m", "Sub"]);
    const within = await prepareWorktree(runner, {
      projectPath: join(project, "sub"),
      root: join(dir, "worktrees"),
      projectId: "p3",
      number: 1,
    });
    expect(within.cwd).toBe(join(within.path, "sub"));
  });

  it("is taken away when clean, kept when it is not, and said absent when there is none", async () => {
    const dir = scratch();
    const project = repository(join(dir, "project"));
    const runner = runnerOf("remote");
    const made = await prepareWorktree(runner, {
      projectPath: project,
      projectId: "p1",
      number: 7,
      root: join(dir, "worktrees"),
    });
    const input = { projectPath: project, path: made.path };
    expect(
      await removeWorktree(runner, { ...input, path: join(dir, "no") }),
    ).toBe("absent");
    writeFileSync(join(made.path, "scratch.txt"), "x");
    expect(await removeWorktree(runner, input)).toBe("kept");
    expect(existsSync(made.path)).toBe(true);
    gitSync(["-C", made.path, "clean", "-fdq"]);
    expect(await removeWorktree(runner, input)).toBe("removed");
    expect(existsSync(made.path)).toBe(false);
    // The branch stays: the worktree is made again on it when asked for with `known`.
    expect(await removeWorktree(runner, input)).toBe("absent");
    expect(
      await prepareWorktree(runner, {
        projectPath: project,
        projectId: "p1",
        number: 7,
        root: join(dir, "worktrees"),
        known: "yuki/task-7",
      }),
    ).toMatchObject({
      path: made.path,
      branch: "yuki/task-7",
      created: true,
    });
    expect(await listWorktrees(runner, project)).toEqual([project, made.path]);
  });

  it("says which way a refusal went, naming the branch or the base, with git's words apart", async () => {
    const dir = scratch();
    const project = repository(join(dir, "project"));
    const runner = runnerOf("remote");
    const input = { projectPath: project, root: join(dir, "worktrees") };
    // The branch an earlier run made is another worktree's now (the worktree was taken from
    // under git, and git still has it): said so, naming it.
    const first = await prepareWorktree(runner, {
      ...input,
      projectId: "p1",
      number: 7,
    });
    rmSync(first.path, { recursive: true });
    const taken = await failureOf(
      prepareWorktree(runner, {
        ...input,
        projectId: "p1",
        number: 8,
        known: "yuki/task-7",
      }),
    );
    expect(taken.message).toBe(
      "The branch yuki/task-7 is checked out in another worktree of the repository, so this task's could not be made on it. Git's own words are in the SSH host's Details.",
    );
    expect(taken.said).toMatch(/is already used by worktree at/u);
    // A base the repository has not: said so, naming it.
    const noBase = await failureOf(
      prepareWorktree(runner, {
        ...input,
        projectId: "p1",
        number: 8,
        base: "no-such",
      }),
    );
    expect(noBase.message).toBe(
      "The worktree could not be made: what it starts at, no-such, is not in the repository. Git's own words are in the SSH host's Details.",
    );
    expect(noBase.said).toMatch(/invalid reference: no-such/u);
    // Every name the branch could take is another's: the first of them is named.
    for (const name of branchNames(9, "p1")) {
      gitSync(["-C", project, "branch", name]);
    }
    expect(
      await sentenceOf(
        prepareWorktree(runner, { ...input, projectId: "p1", number: 9 }),
      ),
    ).toBe(
      "Every name this task's branch could take is taken by other worktrees of the repository, yuki/task-9 with them. Git's own words are in the SSH host's Details.",
    );
    // The project's directory is not there, and the project is no repository: said as the host
    // says them, for what they mean for the task; only where git's own words are read is of the
    // build.
    expect(
      await sentenceOf(
        prepareWorktree(runner, {
          ...input,
          projectId: "p1",
          number: 1,
          projectPath: join(dir, "nowhere"),
        }),
      ),
    ).toBe(
      "The project's directory is not there, so the task's worktree could not be made.",
    );
    mkdirSync(join(dir, "plain"));
    expect(
      await sentenceOf(
        prepareWorktree(runner, {
          ...input,
          projectId: "p1",
          number: 1,
          projectPath: join(dir, "plain"),
        }),
      ),
    ).toBe(
      "The project is not a git repository, so its tasks can only run in local mode.",
    );
    // There is no git, and one that does not answer in time: the time is told apart from a
    // refusal, for the repository is not what did not answer.
    expect(
      await sentenceOf(
        prepareWorktree(runnerOf("remote", { program: "no-such-git-yuki" }), {
          ...input,
          projectId: "p1",
          number: 1,
        }),
      ),
    ).toBe(
      "Git is not installed on this machine, so the worktree could not be made: install git, or let the task work in the project's directory.",
    );
    const slow = slowGitRunner("remote", dir, 300);
    expect(
      await sentenceOf(
        prepareWorktree(slow, {
          ...input,
          projectId: "p1",
          number: 1,
        }),
      ),
    ).toBe("Git did not answer in time.");
    // Nothing was made of any of them.
    expect(worktreesOf(project)).toEqual([project, first.path]);
  });

  it("starts from the project's checkout when the base it names is a task's branch that is gone, and says so; any other missing base is refused as before", async () => {
    // A task's base is often another task's branch (`#N`), and a branch goes with its worktree
    // once its work has landed (`cleanup.ts`, `deleteMergedBranch`) or by hand. The checkout is
    // where that work is now, so the worktree starts there — the same rule on a machine reached
    // over ssh, since it is asked of the machine's own git here.
    const dir = scratch();
    const project = repository(join(dir, "project"));
    writeFileSync(join(project, "later.txt"), "later\n");
    gitSync(["-C", project, ...WHO, "add", "."]);
    gitSync(["-C", project, ...WHO, "commit", "--quiet", "-m", "Later"]);
    const runner = runnerOf("host");
    const input = {
      projectPath: project,
      root: join(dir, "worktrees"),
      projectId: "p1",
    };
    const made = await prepareWorktree(runner, {
      ...input,
      number: 3,
      base: "yuki/task-2",
    });
    const head = gitSync(["-C", project, "rev-parse", "HEAD"]).trim();
    expect(made).toEqual({
      path: join(dir, "worktrees", "task-3"),
      cwd: join(dir, "worktrees", "task-3"),
      branch: "yuki/task-3",
      created: true,
      baseGone: true,
      baseSync: {
        status: "no_upstream",
        baseRef: "main",
        localBranch: "main",
        startCommit: head,
        note: "Local branch main has no upstream tracking branch; started from local commit.",
      },
    });
    // At the checkout's HEAD, which is the later commit.
    expect(existsSync(join(made.path, "later.txt"))).toBe(true);
    expect(gitSync(["-C", made.path, "rev-parse", "HEAD"]).trim()).toBe(head);
    // A base that names no task and is not there is refused, naming it, as it always was.
    expect(
      await sentenceOf(
        prepareWorktree(runner, {
          ...input,
          number: 4,
          base: "feature/gone",
        }),
      ),
    ).toMatch(/what it starts at, feature\/gone, is not in the repository/u);
    // The task's own branch there (its worktree made again on it): no base is asked of, and
    // nothing is said of one.
    expect(
      await removeWorktree(runner, { projectPath: project, path: made.path }),
    ).toBe("removed");
    expect(
      await prepareWorktree(runner, {
        ...input,
        number: 3,
        base: "yuki/task-2",
        known: "yuki/task-3",
      }),
    ).toEqual({ ...made, baseGone: undefined, baseSync: undefined });
  });

  it("is said by the host as the remote program says it, and read the same way", async () => {
    const dir = scratch();
    const project = repository(join(dir, "project"));
    const input = { projectPath: project, root: join(dir, "worktrees") };
    const host = runnerOf("host");
    // The same refusals, as the host says them: git's words are in its log.
    expect(
      await sentenceOf(
        prepareWorktree(host, {
          ...input,
          projectId: "p1",
          number: 8,
          base: "no-such",
        }),
      ),
    ).toBe(
      "The worktree could not be made: what it starts at, no-such, is not in the repository. Git's own words are in the host's log.",
    );
    expect(
      await sentenceOf(
        prepareWorktree(host, {
          ...input,
          projectId: "p1",
          number: 1,
          projectPath: join(dir, "nowhere"),
        }),
      ),
    ).toBe(
      "The project's directory is not there, so the task's worktree could not be made.",
    );
    mkdirSync(join(dir, "plain"));
    expect(
      await sentenceOf(
        prepareWorktree(host, {
          ...input,
          projectId: "p1",
          number: 1,
          projectPath: join(dir, "plain"),
        }),
      ),
    ).toBe(
      "The project is not a git repository, so its tasks can only run in local mode.",
    );
    expect(
      await sentenceOf(
        prepareWorktree(runnerOf("host", { program: "no-such-git-yuki" }), {
          ...input,
          projectId: "p1",
          number: 1,
        }),
      ),
    ).toBe(
      "Git is not installed on this machine, so the worktree could not be made: install git, or let the task work in the project's directory.",
    );
    // One that does not answer in time is told apart from any other refusal, as the remote
    // program's tells it.
    const slow = slowGitRunner("host", dir, 300);
    expect(
      await sentenceOf(
        prepareWorktree(slow, {
          ...input,
          projectId: "p1",
          number: 1,
        }),
      ),
    ).toBe("Git did not answer in time.");
    // Every name taken: the first of them is named.
    for (const name of branchNames(9, "p1")) {
      gitSync(["-C", project, "branch", name]);
    }
    expect(
      await sentenceOf(
        prepareWorktree(host, { ...input, projectId: "p1", number: 9 }),
      ),
    ).toBe(
      "Every name this task's branch could take is taken by other worktrees of the repository, yuki/task-9 with them. Git's own words are in the host's log.",
    );
    // A directory inside the `.git` of a repository: git answers 0 and says `false`. Both take
    // git's word: no repository, and nothing is made there. (The host once took the exit code
    // alone, and made a worktree there.)
    const inside = {
      ...input,
      projectId: "p1",
      number: 3,
      projectPath: join(project, ".git"),
    };
    for (const build of ["host", "remote"] as const) {
      expect(await sentenceOf(prepareWorktree(runnerOf(build), inside))).toBe(
        "The project is not a git repository, so its tasks can only run in local mode.",
      );
    }
    expect(worktreesOf(project)).toEqual([project]);
  });

  it("rejects an empty .git directory as a checkout and parses non-hex worktree marks", () => {
    const dir = scratch();
    const fake = join(dir, "empty-git");
    mkdirSync(join(fake, ".git"), { recursive: true });
    expect(isWorktreeCheckout(fake)).toBe(false);
    expect(parseWorktreeDir("task-7-p2")).toEqual({ number: 7 });
    expect(parseWorktreeDir("task-12-0a1b2c3d")).toEqual({ number: 12 });
    expect(parseWorktreeDir("not-a-task")).toBeUndefined();
  });

  it("normalizes CRLF and path separators in git worktree list --porcelain output", async () => {
    const fakeRunner: GitRunner = {
      build: "host",
      async ask() {
        return {
          ok: true,
          stdout:
            "worktree C:/Users/runneradmin/repo\r\nHEAD abcdef\r\nbranch refs/heads/main\r\n\r\nworktree /tmp//worktrees/task-1\r\nHEAD 123456\r\n",
        };
      },
    };
    expect(await listWorktrees(fakeRunner, "ignored")).toEqual([
      normalize("C:/Users/runneradmin/repo"),
      normalize("/tmp//worktrees/task-1"),
    ]);
  });
});

describe("base branch upstream sync on first-time worktree creation", () => {
  const gitOut = (cwd: string, ...args: string[]): string =>
    gitSync(["-C", cwd, ...WHO, ...args]).trim();

  function commitFile(
    cwd: string,
    file: string,
    content: string,
    message: string,
  ): string {
    writeFileSync(join(cwd, file), content);
    gitOut(cwd, "add", file);
    gitOut(cwd, "commit", "--quiet", "-m", message);
    return gitOut(cwd, "rev-parse", "HEAD");
  }

  it("avoids tags at allocation and follows the actual upstream branch when a tag appears later", async () => {
    const dir = scratch();
    const projectPath = repository(join(dir, "project"));
    const runner = runnerOf("remote");
    const shared = {
      projectPath,
      root: join(dir, "worktrees"),
      projectId: "x",
    };
    const branchName = "yuki/add-cache";
    gitOut(projectPath, "tag", branchName);
    const first = await prepareWorktree(runner, {
      ...shared,
      number: 1,
      branchName,
    });
    expect(first.branch).toBe("yuki/add-cache-2");

    gitOut(projectPath, "tag", first.branch);
    const tip = commitFile(first.path, "feature", "added", "Upstream");
    const resumed = await prepareWorktree(runner, {
      ...shared,
      number: 1,
      branchName,
      place: first.path,
      known: first.branch,
    });
    expect(resumed.branch).toBe(first.branch);
    gitOut(projectPath, "worktree", "remove", first.path);
    const restored = await prepareWorktree(runner, {
      ...shared,
      number: 1,
      branchName,
      known: first.branch,
    });
    expect(gitOut(restored.path, "branch", "--show-current")).toBe(
      first.branch,
    );
    expect(gitOut(restored.path, "rev-parse", "HEAD")).toBe(tip);
    const next = await prepareWorktree(runner, {
      ...shared,
      number: 2,
      branchName: "yuki/test-cache",
      base: first.branch,
      baseTaskNumber: 1,
    });
    expect(next.baseSync).toMatchObject({
      status: "fixed",
      baseRef: first.branch,
      startCommit: tip,
    });
    expect(gitOut(next.path, "rev-parse", "HEAD")).toBe(tip);
  });

  it("uses task identity for a renamed dependency, but refuses a missing explicit branch", async () => {
    const dir = scratch();
    const projectPath = repository(join(dir, "project"));
    const runner = runnerOf("host");
    const common = {
      projectPath,
      root: join(dir, "worktrees"),
      projectId: "x",
    };
    const base = "custom/fix-login";
    gitOut(projectPath, "branch", base);
    const made = await prepareWorktree(runner, {
      ...common,
      number: 2,
      base,
      baseTaskNumber: 1,
      branchName: "yuki/add-tests",
    });
    expect(made.baseSync).toMatchObject({ status: "fixed", baseRef: base });
    gitOut(projectPath, "branch", "-D", base);
    await expect(
      prepareWorktree(runner, { ...common, number: 3, base }),
    ).rejects.toThrow();
    expect(
      await prepareWorktree(runner, {
        ...common,
        number: 4,
        base,
        baseTaskNumber: 1,
      }),
    ).toMatchObject({
      baseGone: true,
      baseSync: { baseRef: "main" },
    });
  });

  it("skips a local task checkout for a new automatic baseline, even under a custom prefix", async () => {
    const dir = scratch();
    const projectPath = repository(join(dir, "project"));
    const initial = gitOut(projectPath, "rev-parse", "HEAD");
    gitOut(projectPath, "switch", "-qc", "team/yuki/add-search");
    commitFile(projectPath, "feature", "unmerged", "Feature");
    const made = await prepareWorktree(runnerOf("host"), {
      projectPath,
      root: join(dir, "worktrees"),
      projectId: "x",
      number: 2,
      branchName: "team/yuki/other-feature",
    });
    expect(made.baseSync).toMatchObject({
      baseRef: "main",
      startCommit: initial,
    });
  });

  it.each(["host", "remote"] as const)(
    "honors a configured branch without a remote on %s and leaves the original checkout alone",
    async (build) => {
      const dir = scratch();
      const project = repository(join(dir, "project"));
      gitOut(project, "checkout", "-q", "-b", "release/v1");
      const tip = commitFile(project, "release.txt", "v1", "Release");
      gitOut(project, "checkout", "-q", "main");
      const input = {
        projectPath: project,
        projectId: "p",
        root: join(dir, "worktrees"),
        number: 9,
        branchName: "release/fix-cache",
        defaultBranch: "release/v1",
      };
      const made = await prepareWorktree(runnerOf(build), input);
      expect(gitOut(made.path, "rev-parse", "HEAD")).toBe(tip);
      expect(gitOut(project, "branch", "--show-current")).toBe("main");
      await expect(
        prepareWorktree(runnerOf(build), {
          ...input,
          number: 10,
          defaultBranch: "absent",
        }),
      ).rejects.toThrow("default branch is missing");
    },
  );

  /** Create a bare remote, a local checkout tracking a custom remote/branch, and a peer clone to push remote updates. */
  function trackedPair(branch = "develop", remoteName = "upstream") {
    const dir = scratch();
    const bare = join(dir, "remote.git");
    const project = join(dir, "project");
    const peer = join(dir, "peer");
    const root = join(dir, "worktrees");
    gitSync(["init", "--bare", "--quiet", "-b", branch, bare]);
    gitSync(["init", "--quiet", "-b", branch, project]);
    const initial = commitFile(project, "app.txt", "v1\n", "Initial");
    gitOut(project, "remote", "add", remoteName, bare);
    gitOut(project, "push", "--quiet", "-u", remoteName, branch);
    gitSync(["clone", "--quiet", "--branch", branch, bare, peer]);
    return { dir, bare, project, peer, root, initial };
  }

  it.each(["host", "remote"] as const)(
    "uses only the bound checkout remote for a new task on %s",
    async (build) => {
      const { project, root, initial } = trackedPair("develop", "upstream");
      const other = trackedPair("main", "origin");
      commitFile(other.project, "other.txt", "unrelated", "Other project");
      gitOut(other.project, "push", "--quiet", "origin", "main");
      gitOut(project, "remote", "add", "origin", other.bare);
      gitOut(project, "fetch", "--quiet", "origin");
      gitOut(project, "remote", "set-head", "origin", "main");
      gitOut(project, "remote", "set-head", "upstream", "develop");
      const options = {
        projectPath: project,
        projectId: "p",
        number: 1,
        root,
        remoteName: "upstream",
      };
      const made = await prepareWorktree(runnerOf(build), options);
      expect(made.baseSync?.upstream).toBe("upstream/develop");
      expect(made.baseSync?.startCommit).toBe(initial);
      gitOut(project, "remote", "remove", "upstream");
      await expect(
        prepareWorktree(runnerOf(build), { ...options, number: 2 }),
      ).rejects.toThrow("remote is missing");
    },
  );

  it("fast-forwards the worktree start on a non-main branch and custom remote without touching the project checkout, dirty files, or tracking config", async () => {
    const { project, peer, root, initial } = trackedPair("develop", "upstream");
    // Advance remote via peer clone.
    const remoteTip = commitFile(
      peer,
      "app.txt",
      "v2-from-remote\n",
      "Remote v2",
    );
    gitOut(peer, "push", "--quiet", "origin", "develop");
    // Leave dirty tracked, staged, and untracked changes in the user's checkout.
    writeFileSync(join(project, "app.txt"), "local-dirty\n");
    writeFileSync(join(project, "staged.txt"), "staged\n");
    gitOut(project, "add", "staged.txt");
    writeFileSync(join(project, "untracked.txt"), "untracked\n");

    const made = await prepareWorktree(runnerOf("host"), {
      projectPath: project,
      projectId: "p1",
      number: 1,
      root,
    });
    expect(made.created).toBe(true);
    expect(made.branch).toBe("yuki/task-1");
    expect(made.baseSync).toEqual({
      status: "fast_forwarded",
      baseRef: "upstream/develop",
      localBranch: "develop",
      upstream: "upstream/develop",
      startCommit: remoteTip,
      previousCommit: initial,
      note: "Fast-forwarded worktree start from develop to upstream/develop.",
    });
    // New worktree starts at remote tip and reads the latest file.
    expect(gitOut(made.path, "rev-parse", "HEAD")).toBe(remoteTip);
    expect(readFileSync(join(made.path, "app.txt"), "utf8")).toBe(
      "v2-from-remote\n",
    );
    // Remote-tracking ref is updated for diff comparisons.
    expect(gitOut(project, "rev-parse", "refs/remotes/upstream/develop")).toBe(
      remoteTip,
    );
    // Original checkout HEAD, dirty files, and tracking config are untouched.
    expect(gitOut(project, "symbolic-ref", "--short", "HEAD")).toBe("develop");
    expect(gitOut(project, "rev-parse", "HEAD")).toBe(initial);
    expect(readFileSync(join(project, "app.txt"), "utf8")).toBe(
      "local-dirty\n",
    );
    expect(readFileSync(join(project, "staged.txt"), "utf8")).toBe("staged\n");
    expect(readFileSync(join(project, "untracked.txt"), "utf8")).toBe(
      "untracked\n",
    );
    expect(gitOut(project, "config", "--get", "branch.develop.remote")).toBe(
      "upstream",
    );
    expect(gitOut(project, "config", "--get", "branch.develop.merge")).toBe(
      "refs/heads/develop",
    );
    // Task branch has no upstream tracking configured.
    expect(() =>
      gitOut(made.path, "config", "--get", "branch.yuki/task-1.remote"),
    ).toThrow();
  });

  it("handles up-to-date, local-ahead, detached HEAD, and no-upstream branches without losing local commits", async () => {
    const { project, root, initial } = trackedPair("release/v2", "corp");
    // 1. Already up to date.
    const upToDate = await prepareWorktree(runnerOf("host"), {
      projectPath: project,
      projectId: "p1",
      number: 1,
      root,
    });
    expect(upToDate.baseSync).toEqual({
      status: "up_to_date",
      baseRef: "corp/release/v2",
      localBranch: "release/v2",
      upstream: "corp/release/v2",
      startCommit: initial,
      note: "Base branch release/v2 is already up to date with corp/release/v2.",
    });
    expect(gitOut(upToDate.path, "rev-parse", "HEAD")).toBe(initial);

    // 2. Local ahead: keeps local commit without resetting or merging.
    const localAheadTip = commitFile(
      project,
      "local-only.txt",
      "ahead\n",
      "Local ahead",
    );
    const ahead = await prepareWorktree(runnerOf("host"), {
      projectPath: project,
      projectId: "p1",
      number: 2,
      root,
    });
    expect(ahead.baseSync).toEqual({
      status: "local_ahead",
      baseRef: "release/v2",
      localBranch: "release/v2",
      upstream: "corp/release/v2",
      startCommit: localAheadTip,
      note: "Local branch release/v2 is ahead of corp/release/v2; kept local commit.",
    });
    expect(gitOut(ahead.path, "rev-parse", "HEAD")).toBe(localAheadTip);
    expect(readFileSync(join(ahead.path, "local-only.txt"), "utf8")).toBe(
      "ahead\n",
    );
    expect(gitOut(project, "rev-parse", "HEAD")).toBe(localAheadTip);

    // 3. Detached HEAD: keeps local start point with explicit no-upstream explanation.
    gitOut(project, "checkout", "--quiet", "--detach", initial);
    const detached = await prepareWorktree(runnerOf("host"), {
      projectPath: project,
      projectId: "p1",
      number: 3,
      root,
    });
    expect(detached.baseSync).toEqual({
      status: "no_upstream",
      baseRef: null,
      startCommit: initial,
      note: "Project checkout is on a detached HEAD with no upstream; started from local commit.",
    });
    expect(gitOut(detached.path, "rev-parse", "HEAD")).toBe(initial);
  });

  it("refuses diverged local and remote branches with a clear recoverable failure and creates nothing", async () => {
    const { project, peer, root } = trackedPair("develop", "upstream");
    const localTip = commitFile(project, "local.txt", "local\n", "Local work");
    const remoteTip = commitFile(peer, "remote.txt", "remote\n", "Remote work");
    gitOut(peer, "push", "--quiet", "origin", "develop");

    const failed = await failureOf(
      prepareWorktree(runnerOf("host"), {
        projectPath: project,
        projectId: "p1",
        number: 1,
        root,
      }),
    );
    expect(failed.message).toBe(
      "Cannot fast-forward develop from upstream/develop because local and remote commits diverged. Reconcile the branch or pick an explicit base, then retry.",
    );
    expect(failed.said).toContain(localTip);
    expect(failed.said).toContain(remoteTip);
    // No worktree, no task branch, no merge commit, local HEAD untouched.
    expect(existsSync(join(root, "task-1"))).toBe(false);
    expect(worktreesOf(project)).toEqual([project]);
    expect(gitOut(project, "branch", "--list", "yuki/task-1")).toBe("");
    expect(gitOut(project, "rev-parse", "HEAD")).toBe(localTip);
  });

  it("preserves fixed baselines (commit, tag, #task branch) and skips fetching on reuse or known branch", async () => {
    const { project, peer, root, initial } = trackedPair("develop", "upstream");
    gitOut(project, "tag", "v1.0", initial);
    const remoteTip = commitFile(peer, "app.txt", "v2\n", "Remote v2");
    gitOut(peer, "push", "--quiet", "origin", "develop");
    // Create a prior task branch at initial.
    gitOut(project, "branch", "yuki/task-1", initial);
    // Point remote at an unreachable path: any unexpected fetch would fail.
    gitOut(
      project,
      "remote",
      "set-url",
      "upstream",
      join(root, "unreachable.git"),
    );

    // 1. Explicit commit SHA.
    const bySha = await prepareWorktree(runnerOf("host"), {
      projectPath: project,
      projectId: "p1",
      number: 2,
      root,
      base: initial.slice(0, 12),
    });
    expect(bySha.baseSync?.status).toBe("fixed");
    expect(gitOut(bySha.path, "rev-parse", "HEAD")).toBe(initial);

    // 2. Explicit tag (short and full ref).
    const byTag = await prepareWorktree(runnerOf("host"), {
      projectPath: project,
      projectId: "p1",
      number: 3,
      root,
      base: "v1.0",
    });
    expect(byTag.baseSync?.status).toBe("fixed");
    expect(gitOut(byTag.path, "rev-parse", "HEAD")).toBe(initial);

    const byFullTag = await prepareWorktree(runnerOf("host"), {
      projectPath: project,
      projectId: "p1",
      number: 4,
      root,
      base: "refs/tags/v1.0",
    });
    expect(byFullTag.baseSync?.status).toBe("fixed");
    expect(gitOut(byFullTag.path, "rev-parse", "HEAD")).toBe(initial);

    // 3. Explicit #task dependency branch.
    const byTask = await prepareWorktree(runnerOf("host"), {
      projectPath: project,
      projectId: "p1",
      number: 5,
      root,
      base: "yuki/task-1",
    });
    expect(byTask.baseSync?.status).toBe("fixed");
    expect(gitOut(byTask.path, "rev-parse", "HEAD")).toBe(initial);

    // 4. Reusing existing checkout does not fetch.
    const reused = await prepareWorktree(runnerOf("host"), {
      projectPath: project,
      projectId: "p1",
      number: 2,
      root,
    });
    expect(reused.created).toBe(false);
    expect(reused.baseSync).toBeUndefined();

    // 5. Recreating a removed worktree on a known task branch does not fetch.
    expect(
      await removeWorktree(runnerOf("host"), {
        projectPath: project,
        path: bySha.path,
      }),
    ).toBe("removed");
    const recreated = await prepareWorktree(runnerOf("host"), {
      projectPath: project,
      projectId: "p1",
      number: 2,
      root,
      known: "yuki/task-2",
    });
    expect(recreated.created).toBe(true);
    expect(recreated.baseSync).toBeUndefined();
    expect(gitOut(recreated.path, "rev-parse", "HEAD")).toBe(initial);
    expect(remoteTip).not.toBe(initial);
  });

  it("syncs an explicit local branch or remote-tracking branch when specified as base", async () => {
    const { project, peer, root, initial } = trackedPair("develop", "upstream");
    // Switch project checkout to an unrelated local branch so develop is not HEAD.
    gitOut(project, "checkout", "--quiet", "-b", "other");
    const remoteTip = commitFile(peer, "app.txt", "v2-explicit\n", "Remote v2");
    gitOut(peer, "push", "--quiet", "origin", "develop");

    // Explicit local branch `develop` tracks `upstream/develop`.
    const fromLocal = await prepareWorktree(runnerOf("host"), {
      projectPath: project,
      projectId: "p1",
      number: 1,
      root,
      base: "develop",
    });
    expect(fromLocal.baseSync?.status).toBe("fast_forwarded");
    expect(fromLocal.baseSync?.baseRef).toBe("upstream/develop");
    expect(gitOut(fromLocal.path, "rev-parse", "HEAD")).toBe(remoteTip);
    expect(gitOut(project, "rev-parse", "refs/heads/develop")).toBe(initial);
    expect(gitOut(project, "symbolic-ref", "--short", "HEAD")).toBe("other");

    // Advance remote again and target explicit remote-tracking branch `upstream/develop`.
    const remoteTip3 = commitFile(
      peer,
      "app.txt",
      "v3-explicit\n",
      "Remote v3",
    );
    gitOut(peer, "push", "--quiet", "origin", "develop");
    const fromRemote = await prepareWorktree(runnerOf("host"), {
      projectPath: project,
      projectId: "p1",
      number: 2,
      root,
      base: "upstream/develop",
    });
    expect(fromRemote.baseSync?.status).toBe("fast_forwarded");
    expect(fromRemote.baseSync?.baseRef).toBe("upstream/develop");
    expect(gitOut(fromRemote.path, "rev-parse", "HEAD")).toBe(remoteTip3);
  });

  it("reports clear recoverable errors on authentication failure and timeout for both host and remote builds", async () => {
    const { dir, project, root } = trackedPair("develop", "upstream");
    // Scripted Node helpers simulate fetch auth failure and fetch timeout identically on POSIX and Windows.
    const authScript = join(dir, "auth-fetch.mjs");
    writeFileSync(
      authScript,
      "process.stderr.write(\"fatal: could not read Username for 'https://example.invalid': terminal prompts disabled\\n\");\nprocess.exit(128);\n",
    );
    const fetchInterceptingRunner = (
      build: Build,
      onFetch: GitRunner,
    ): GitRunner => {
      const real = runnerOf(build);
      return {
        build,
        async ask(args, cwd, what) {
          return args.includes("fetch")
            ? onFetch.ask(args, cwd, what)
            : real.ask(args, cwd, what);
        },
      };
    };

    for (const build of ["host", "remote"] as const) {
      const authFetch = runnerOf(build, {
        program: process.execPath,
        argsPrefix: [authScript],
      });
      const authRunner = fetchInterceptingRunner(build, authFetch);
      const authErr = await failureOf(
        prepareWorktree(authRunner, {
          projectPath: project,
          projectId: "p1",
          number: 1,
          root,
        }),
      );
      expect(authErr.message).toBe(
        `Authentication failed while syncing develop from upstream/develop. Refresh your Git credentials or SSH agent and retry. Git's own words are in the ${build === "host" ? "host's log" : "SSH host's Details"}.`,
      );
      expect(authErr.said).toContain("terminal prompts disabled");
    }

    for (const build of ["host", "remote"] as const) {
      const slowFetch = slowGitRunner(build, dir, 400);
      const timeoutRunner = fetchInterceptingRunner(build, slowFetch);
      const timeoutErr = await failureOf(
        prepareWorktree(timeoutRunner, {
          projectPath: project,
          projectId: "p1",
          number: 2,
          root,
        }),
      );
      expect(timeoutErr.message).toBe(
        `Syncing develop from upstream/develop did not finish in time. Check remote access and retry. Git's own words are in the ${build === "host" ? "host's log" : "SSH host's Details"}.`,
      );
    }
    expect(existsSync(join(root, "task-1"))).toBe(false);
    expect(existsSync(join(root, "task-2"))).toBe(false);
  });

  it("cuts new tasks from project default remote branch even when checkout is on an old task branch, detached HEAD, or diverged local main, and falls back to cached remote when offline", async () => {
    const { dir, project, peer, root, initial } = trackedPair("main", "origin");
    gitOut(project, "remote", "set-head", "origin", "main");
    const remoteTip = commitFile(
      peer,
      "app.txt",
      "v2-origin-main\n",
      "Advance origin/main",
    );
    gitOut(peer, "push", "--quiet", "origin", "main");

    // 1. Main checkout is on an old task branch (`yuki/task-245`) with extra commits and dirty files.
    gitOut(project, "checkout", "--quiet", "-b", "yuki/task-245");
    const staleTaskTip = commitFile(
      project,
      "old-task.txt",
      "stale\n",
      "Task 245 work",
    );
    writeFileSync(join(project, "dirty.txt"), "keep-me\n");

    const fromOldBranch = await prepareWorktree(runnerOf("host"), {
      projectPath: project,
      projectId: "p1",
      number: 250,
      root,
    });
    expect(fromOldBranch.baseSync).toMatchObject({
      status: "fast_forwarded",
      baseRef: "origin/main",
      upstream: "origin/main",
      startCommit: remoteTip,
      previousCommit: initial,
    });
    expect(gitOut(fromOldBranch.path, "rev-parse", "HEAD")).toBe(remoteTip);
    expect(existsSync(join(fromOldBranch.path, "old-task.txt"))).toBe(false);
    // Main checkout HEAD and dirty files are completely untouched.
    expect(gitOut(project, "symbolic-ref", "--short", "HEAD")).toBe(
      "yuki/task-245",
    );
    expect(gitOut(project, "rev-parse", "HEAD")).toBe(staleTaskTip);
    expect(readFileSync(join(project, "dirty.txt"), "utf8")).toBe("keep-me\n");

    // 2. Main checkout is on detached HEAD: still starts from origin/main.
    gitOut(project, "checkout", "--quiet", "--detach", staleTaskTip);
    const fromDetached = await prepareWorktree(runnerOf("host"), {
      projectPath: project,
      projectId: "p1",
      number: 251,
      root,
    });
    expect(fromDetached.baseSync).toMatchObject({
      status: "up_to_date",
      baseRef: "origin/main",
      upstream: "origin/main",
      startCommit: remoteTip,
    });
    expect(gitOut(fromDetached.path, "rev-parse", "HEAD")).toBe(remoteTip);

    // 3. Configured project `defaultBranch` takes priority over `origin/HEAD` (`origin/main`).
    gitOut(peer, "checkout", "--quiet", "-b", "release/v3", remoteTip);
    const releaseTip = commitFile(
      peer,
      "release.txt",
      "v3\n",
      "Release v3 tip",
    );
    gitOut(peer, "push", "--quiet", "origin", "release/v3");
    const fromConfigured = await prepareWorktree(runnerOf("host"), {
      projectPath: project,
      projectId: "p1",
      number: 252,
      branchName: "release/fix-cache",
      root,
      defaultBranch: "release/v3",
    });
    expect(fromConfigured.baseSync).toMatchObject({
      baseRef: "origin/release/v3",
      upstream: "origin/release/v3",
      startCommit: releaseTip,
    });
    expect(gitOut(fromConfigured.path, "rev-parse", "HEAD")).toBe(releaseTip);

    // 4. Ignore a task branch in legacy metadata. Never change a selected release branch to main.
    const ignoreTaskDefault = await prepareWorktree(runnerOf("host"), {
      projectPath: project,
      projectId: "p1",
      number: 254,
      root,
      defaultBranch: "yuki/task-245",
    });
    expect(ignoreTaskDefault.baseSync).toMatchObject({
      baseRef: "origin/main",
      startCommit: remoteTip,
    });
    gitOut(peer, "push", "--quiet", "origin", "--delete", "release/v3");
    for (const defaultBranch of ["deleted-stale-branch", "release/v3"]) {
      await expect(
        prepareWorktree(runnerOf("host"), {
          projectPath: project,
          projectId: "p1",
          number: 255,
          root,
          defaultBranch,
        }),
      ).rejects.toThrow(`Could not sync origin/${defaultBranch}`);
      expect(gitOut(project, "branch", "--list", "yuki/task-255")).toBe("");
    }

    // 5. Offline / unreachable remote: safely falls back to cached `origin/main` without failing.
    gitOut(
      project,
      "remote",
      "set-url",
      "origin",
      join(dir, "unreachable-origin.git"),
    );
    const offline = await prepareWorktree(runnerOf("host"), {
      projectPath: project,
      projectId: "p1",
      number: 253,
      root,
    });
    expect(offline.baseSync).toMatchObject({
      status: "cached_remote",
      baseRef: "origin/main",
      upstream: "origin/main",
      startCommit: remoteTip,
    });
    expect(gitOut(offline.path, "rev-parse", "HEAD")).toBe(remoteTip);
  });
});
