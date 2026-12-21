/*
 * A task's worktree by the package's rules, with real git: the branch it is made on, found again,
 * the next of its names, what a refusal says for each build, and taking it away. How git is run
 * is the test's own (`execFile`), as each program's is its own; what is read here is what the
 * rules make of git's answers, the two builds side by side.
 */
import { execFile, execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  branchNames,
  branchOf,
  type Build,
  type GitReply,
  type GitRunner,
  isWorktreeCheckout,
  listWorktrees,
  parseWorktreeDir,
  prepareWorktree,
  projectMark,
  removeWorktree,
  taskNumberIn,
  WorktreeFailure,
} from "../src";

const run = promisify(execFile);
const WHO = ["-c", "user.name=Tests", "-c", "user.email=tests@example.invalid"];
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

/** A scratch directory, gone after the test. */
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "reposcan-worktree-"));
  dirs.push(dir);
  return dir;
}

/** A repository with one commit, as a project is. */
function repository(path: string): string {
  execFileSync("git", ["init", "--quiet", "-b", "main", path]);
  writeFileSync(join(path, "README.md"), "Repo\n");
  execFileSync("git", ["-C", path, ...WHO, "add", "."]);
  execFileSync("git", ["-C", path, ...WHO, "commit", "--quiet", "-m", "First"]);
  return path;
}

/** Git asked with `execFile`; a program that is not there, and a time, are the test's to give. */
function runnerOf(
  build: Build,
  options: { program?: string; limitMs?: number } = {},
): GitRunner {
  const program = options.program ?? "git";
  const limitMs = options.limitMs ?? 60_000;
  return {
    build,
    async ask(args, cwd, what): Promise<GitReply> {
      try {
        const out = await run(program, ["-C", cwd, ...args], {
          timeout: limitMs,
        });
        return { ok: true, stdout: out.stdout };
      } catch (error) {
        const failure = error as NodeJS.ErrnoException & {
          stderr?: string;
          code?: number | string;
          killed?: boolean;
        };
        const words = (failure.stderr ?? "").trim();
        return {
          ok: false,
          ...(error instanceof Error &&
          "code" in error &&
          typeof error.code === "number"
            ? { exitCode: error.code }
            : {}),
          why:
            failure.code === "ENOENT"
              ? "missing"
              : failure.killed
                ? "timeout"
                : "refused",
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

/** What the call failed with, as a `WorktreeFailure`; the call's answer is not one. */
async function failureOf(call: Promise<unknown>): Promise<WorktreeFailure> {
  return await call.then(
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
  execFileSync("git", ["-C", project, "worktree", "list", "--porcelain"], {
    encoding: "utf8",
  })
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length));

describe("a task's branch", () => {
  it("is named by its number, then with the project's mark, then with a count", () => {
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
    for (const other of ["yuki/task-12-x", "main", "#12", "yuki/task-"])
      expect(taskNumberIn(other)).toBeUndefined();
  });
});

describe("a task's worktree", () => {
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
    expect(made).toEqual({
      path: join(dir, "worktrees", "task-7"),
      cwd: join(dir, "worktrees", "task-7"),
      branch: "yuki/task-7",
      created: true,
    });
    expect(readFileSync(join(made.path, "README.md"), "utf8")).toBe("Repo\n");
    // Still there: used as it is, on whatever branch it was made on.
    expect(
      await prepareWorktree(runner, { ...input, projectId: "p1", number: 7 }),
    ).toEqual({ ...made, created: false });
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
    });
    // A project that is a directory of the repository: the worktree has the same one.
    mkdirSync(join(project, "sub"));
    writeFileSync(join(project, "sub", "main.ts"), "export {};\n");
    execFileSync("git", ["-C", project, ...WHO, "add", "."]);
    execFileSync("git", [
      "-C",
      project,
      ...WHO,
      "commit",
      "--quiet",
      "-m",
      "Sub",
    ]);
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
    execFileSync("git", ["-C", made.path, "clean", "-fdq"]);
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
    expect(taken.said).toMatch(/is already used by worktree at/);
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
    expect(noBase.said).toMatch(/invalid reference: no-such/);
    // Every name the branch could take is another's: the first of them is named.
    for (const name of branchNames(9, "p1"))
      execFileSync("git", ["-C", project, "branch", name]);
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
    const slow = join(dir, "slow-git");
    writeFileSync(slow, "#!/bin/sh\nsleep 30\n");
    chmodSync(slow, 0o755);
    expect(
      await sentenceOf(
        prepareWorktree(runnerOf("remote", { program: slow, limitMs: 300 }), {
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
    execFileSync("git", ["-C", project, ...WHO, "add", "."]);
    execFileSync("git", [
      "-C",
      project,
      ...WHO,
      "commit",
      "--quiet",
      "-m",
      "Later",
    ]);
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
    expect(made).toEqual({
      path: join(dir, "worktrees", "task-3"),
      cwd: join(dir, "worktrees", "task-3"),
      branch: "yuki/task-3",
      created: true,
      baseGone: true,
    });
    // At the checkout's HEAD, which is the later commit.
    expect(existsSync(join(made.path, "later.txt"))).toBe(true);
    expect(
      execFileSync("git", ["-C", made.path, "rev-parse", "HEAD"], {
        encoding: "utf8",
      }).trim(),
    ).toBe(
      execFileSync("git", ["-C", project, "rev-parse", "HEAD"], {
        encoding: "utf8",
      }).trim(),
    );
    // A base that names no task and is not there is refused, naming it, as it always was.
    expect(
      await sentenceOf(
        prepareWorktree(runner, {
          ...input,
          number: 4,
          base: "feature/gone",
        }),
      ),
    ).toMatch(/what it starts at, feature\/gone, is not in the repository/);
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
    ).toEqual({ ...made, baseGone: undefined });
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
    const slow = join(dir, "slow-git");
    writeFileSync(slow, "#!/bin/sh\nsleep 30\n");
    chmodSync(slow, 0o755);
    expect(
      await sentenceOf(
        prepareWorktree(runnerOf("host", { program: slow, limitMs: 300 }), {
          ...input,
          projectId: "p1",
          number: 1,
        }),
      ),
    ).toBe("Git did not answer in time.");
    // Every name taken: the first of them is named.
    for (const name of branchNames(9, "p1"))
      execFileSync("git", ["-C", project, "branch", name]);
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
    for (const build of ["host", "remote"] as const)
      expect(await sentenceOf(prepareWorktree(runnerOf(build), inside))).toBe(
        "The project is not a git repository, so its tasks can only run in local mode.",
      );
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
});
