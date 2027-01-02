/*
 * What a task's worktree holds, and taking it away as a cleanup asks (`cleanup.ts`), with real
 * git: what is read of a worktree — its changes by kind, whether its work has landed, the ignored
 * files its removal would lose — and what becomes of taking one away with each thing asked for;
 * and the worktrees left under the root that no task claims, one whose repository is gone with
 * them. How git is run is the test's own (`execFile`), as each program's is its own.
 */
import { execFile, execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  type Build,
  countChanges,
  type GitReply,
  type GitRunner,
  inspectWorktree,
  keptForIgnoredFiles,
  leftoverWorktrees,
  prepareWorktree,
  removeDeadWorktree,
  removeWorktree,
  takeAwayWorktree,
  WorktreeFailure,
} from "../src";

const run = promisify(execFile);
const WHO = ["-c", "user.name=Tests", "-c", "user.email=tests@example.invalid"];
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A scratch directory, gone after the test. */
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "reposcan-cleanup-"));
  dirs.push(dir);
  return dir;
}

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-C", cwd, ...WHO, ...args], {
    encoding: "utf8",
  }).trim();

/**
 * A project with one commit on `main`, `.env` ignored in it with a copy of its own, and the
 * worktree of task 1 made from it: the two a cleanup reads side by side.
 */
function projectWithWorktree(dir: string): { project: string; work: string } {
  const project = join(dir, "project");
  mkdirSync(project, { recursive: true });
  git(project, "init", "--quiet", "-b", "main");
  writeFileSync(join(project, ".gitignore"), "node_modules/\n.env\n.env.*\n");
  writeFileSync(join(project, "README.md"), "# Repo\n");
  writeFileSync(join(project, ".env"), "TOKEN=of-the-checkout\n");
  git(project, "add", ".");
  git(project, "commit", "--quiet", "-m", "First");
  const work = join(dir, "worktrees", "task-1");
  git(project, "worktree", "add", "--quiet", "-b", "yuki/task-1", work);
  return { project, work };
}

/** Git asked with `execFile`; a program that is not there is the test's to give. */
function runnerOf(build: Build, program = "git"): GitRunner {
  return {
    build,
    async ask(args, cwd, what): Promise<GitReply> {
      try {
        const out = await run(program, ["-C", cwd, ...args], {
          timeout: 60_000,
        });
        return { ok: true, stdout: out.stdout };
      } catch (error) {
        const failure = error as NodeJS.ErrnoException & { stderr?: string };
        return {
          ok: false,
          ...(error instanceof Error &&
          "code" in error &&
          typeof error.code === "number"
            ? { exitCode: error.code }
            : {}),
          why: failure.code === "ENOENT" ? "missing" : "refused",
          said:
            failure.code === "ENOENT"
              ? "git could not be run"
              : (failure.stderr ?? "").trim() ||
                `${what} (${String(failure.code)})`,
        };
      }
    },
  };
}

const branchesOf = (project: string): string[] =>
  git(project, "branch", "--list", "yuki/*")
    .split("\n")
    .map((line) => line.replace(/^[*+]?\s*/u, "").trim())
    .filter((line) => line !== "");

describe("what a worktree holds", () => {
  it("is missing when there is no directory, and read when there is", async () => {
    const dir = scratch();
    const { project, work } = projectWithWorktree(dir);
    const runner = runnerOf("host");
    expect(await inspectWorktree(runner, { path: join(dir, "no") })).toEqual({
      state: "missing",
      branch: null,
      head: null,
      changed: null,
      ahead: null,
      atRisk: null,
      sizeBytes: null,
      said: null,
    });
    expect(
      await inspectWorktree(runner, { path: work, projectPath: project }),
    ).toMatchObject({
      state: "present",
      branch: "yuki/task-1",
      changed: { staged: 0, unstaged: 0, untracked: 0 },
      ahead: 0,
      atRisk: { count: 0, complete: true },
    });
    // A directory that is no work tree: said so, and nothing else.
    mkdirSync(join(dir, "plain"));
    expect(
      await inspectWorktree(runner, { path: join(dir, "plain") }),
    ).toMatchObject({
      state: "unreadable",
      changed: null,
    });
    // A git that is not there is too.
    expect(
      await inspectWorktree(runnerOf("remote", "no-such-git-yuki"), {
        path: work,
      }),
    ).toMatchObject({ state: "unreadable", said: "git could not be run" });
  });

  it("says how large the worktree is on disk", async () => {
    const dir = scratch();
    const { work } = projectWithWorktree(dir);
    // A known payload so the size is more than git's empty tree alone.
    writeFileSync(join(work, "blob.bin"), Buffer.alloc(50_000, 7));
    const facts = await inspectWorktree(runnerOf("host"), { path: work });
    expect(facts.sizeBytes).toBeGreaterThanOrEqual(50_000);
    expect(
      (await inspectWorktree(runnerOf("host"), { path: join(dir, "gone") }))
        .sizeBytes,
    ).toBeNull();
  });

  it("counts what is not committed by kind", async () => {
    const dir = scratch();
    const { work } = projectWithWorktree(dir);
    writeFileSync(join(work, "README.md"), "# Changed\n");
    writeFileSync(join(work, "staged.txt"), "staged\n");
    git(work, "add", "staged.txt");
    mkdirSync(join(work, "untracked"));
    writeFileSync(join(work, "untracked", "new.txt"), "new\n");
    const facts = await inspectWorktree(runnerOf("host"), { path: work });
    expect(facts.changed).toEqual({ staged: 1, unstaged: 1, untracked: 1 });
    // Staged: c, d, e, the rename g → h and the unmerged i; unstaged: b, d, f and i.
    expect(
      countChanges("?? a\n M b\nM  c\nMM d\nA  e\n D f\nR  g -> h\nUU i\n"),
    ).toEqual({
      staged: 5,
      unstaged: 4,
      untracked: 1,
    });
  });

  it("says how far the work is from the project's checkout, and of no base when there is none", async () => {
    const dir = scratch();
    const { project, work } = projectWithWorktree(dir);
    const runner = runnerOf("host");
    writeFileSync(join(work, "work.txt"), "work\n");
    git(work, "add", ".");
    git(work, "commit", "--quiet", "-m", "The work");
    // One commit of its own, not in the checkout.
    expect(
      await inspectWorktree(runner, { path: work, projectPath: project }),
    ).toMatchObject({
      ahead: 1,
    });
    // The checkout moves on: still one of its own, and not behind-counted.
    writeFileSync(join(project, "README.md"), "# Repo, moved on\n");
    git(project, "commit", "--quiet", "-am", "Moved on");
    expect(
      await inspectWorktree(runner, { path: work, projectPath: project }),
    ).toMatchObject({
      ahead: 1,
    });
    // Measured against a base the task named, which has that commit.
    git(project, "branch", "landing", "yuki/task-1");
    expect(
      await inspectWorktree(runner, {
        path: work,
        projectPath: project,
        base: "landing",
      }),
    ).toMatchObject({ ahead: 0 });
    // The checkout takes the work in: nothing left that it has not.
    git(project, "merge", "--quiet", "--no-edit", "yuki/task-1");
    expect(
      await inspectWorktree(runner, { path: work, projectPath: project }),
    ).toMatchObject({
      ahead: 0,
    });
    // A base that is not in the repository, and one git would take for an option: nothing is measured.
    expect(
      await inspectWorktree(runner, {
        path: work,
        projectPath: project,
        base: "no-such-branch",
      }),
    ).toMatchObject({ ahead: null });
    expect(
      await inspectWorktree(runner, {
        path: work,
        projectPath: project,
        base: "--all",
      }),
    ).toMatchObject({ ahead: null });
    // A base that names a task's branch which is gone (taken with its worktree once it landed):
    // the checkout is where that work is, so it is measured against the checkout's HEAD.
    expect(
      await inspectWorktree(runner, {
        path: work,
        projectPath: project,
        base: "yuki/task-2",
      }),
    ).toMatchObject({ ahead: 0 });
    writeFileSync(join(work, "more.txt"), "more\n");
    git(work, "add", ".");
    git(work, "commit", "--quiet", "-m", "More");
    expect(
      await inspectWorktree(runner, {
        path: work,
        projectPath: project,
        base: "yuki/task-2",
      }),
    ).toMatchObject({ ahead: 1 });
    // No checkout to measure against: none, where every ignored file is at risk.
    writeFileSync(join(work, ".env"), "TOKEN=of-the-worktree\n");
    expect(
      await inspectWorktree(runnerOf("host"), { path: work }),
    ).toMatchObject({
      ahead: null,
      atRisk: { count: 1, samplePaths: [".env"] },
    });
  });

  it("does not compare a task to its own HEAD when the project checkout is missing", async () => {
    const { project, work } = projectWithWorktree(scratch());
    const runner = runnerOf("host");
    writeFileSync(join(work, "README.md"), "unmerged");
    git(work, "commit", "-qam", "Private");
    const input = { path: work, base: "HEAD" };
    const checked = await inspectWorktree(runner, {
      ...input,
      projectPath: project,
    });
    const missing = await inspectWorktree(runner, input);
    const alias = await inspectWorktree(runner, { path: work, base: "@" });
    const named = await inspectWorktree(runner, { path: work, base: "main" });
    expect(checked.ahead).toBe(1);
    expect(missing.ahead).toBeNull();
    expect(alias.ahead).toBeNull();
    expect(named.ahead).toBe(1);
  });

  it("recognizes squash-merged and rebased branches as landed, even after main moves on", async () => {
    const dir = scratch();
    const { project, work } = projectWithWorktree(dir);
    const runner = runnerOf("host");

    // Two commits on the task branch.
    writeFileSync(join(work, "feature.txt"), "part 1\n");
    git(work, "add", ".");
    git(work, "commit", "--quiet", "-m", "Part 1");
    writeFileSync(join(work, "feature.txt"), "part 1\npart 2\n");
    git(work, "commit", "--quiet", "-am", "Part 2");

    expect(
      await inspectWorktree(runner, { path: work, projectPath: project }),
    ).toMatchObject({ ahead: 2 });

    // Squash-merge the two commits into main (new commit SHA, not an ancestor of main).
    git(project, "merge", "--quiet", "--squash", "yuki/task-1");
    git(project, "commit", "--quiet", "-m", "Squash task 1");
    expect(
      await inspectWorktree(runner, { path: work, projectPath: project }),
    ).toMatchObject({ ahead: 0 });

    // A later commit on main edits the exact same file: still proved landed via its exact tree.
    writeFileSync(join(project, "feature.txt"), "part 1\npart 2\npolish\n");
    git(project, "commit", "--quiet", "-am", "Polish on main");
    expect(
      await inspectWorktree(runner, { path: work, projectPath: project }),
    ).toMatchObject({ ahead: 0 });

    // New unmerged work on the task branch immediately reads as ahead again.
    writeFileSync(join(work, "extra.txt"), "unmerged\n");
    git(work, "add", ".");
    git(work, "commit", "--quiet", "-m", "Unmerged follow-up");
    expect(
      await inspectWorktree(runner, { path: work, projectPath: project }),
    ).toMatchObject({ ahead: 3 });

    // A second branch with one commit that is rebased/cherry-picked onto main also reads as landed.
    const work2 = join(dir, "worktrees", "p1", "task-2");
    git(project, "worktree", "add", "--quiet", "-b", "yuki/task-2", work2);
    writeFileSync(join(work2, "rebased.txt"), "hello\n");
    git(work2, "add", ".");
    git(work2, "commit", "--quiet", "-m", "Single commit");
    git(project, "cherry-pick", "--quiet", "yuki/task-2");
    writeFileSync(join(project, "rebased.txt"), "hello\nupdated later\n");
    git(project, "commit", "--quiet", "-am", "Update rebased file");
    expect(
      await inspectWorktree(runner, { path: work2, projectPath: project }),
    ).toMatchObject({ ahead: 0 });
  });
});

describe("the ignored files a removal would lose", () => {
  it.each([
    ["src/.umi-production", "umi.ts", "src/index.ts"],
    [".husky/_", "h", ".husky/pre-commit"],
  ])("skips ignored %s beside tracked files", async (output, file, tracked) => {
    const { project, work } = projectWithWorktree(scratch());
    const front = join(work, "app", "front");
    mkdirSync(join(front, output), { recursive: true });
    writeFileSync(join(front, tracked), "tracked\n");
    writeFileSync(join(work, ".gitignore"), `app/front/${output}/\n`);
    git(work, "add", ".");
    git(
      work,
      "commit",
      "--quiet",
      "-m",
      "Track the source beside generated files",
    );
    writeFileSync(join(front, output, file), "generated\n");

    const facts = await inspectWorktree(runnerOf("remote"), {
      path: work,
      projectPath: project,
    });
    expect(facts.changed).toEqual({ staged: 0, unstaged: 0, untracked: 0 });
    expect(facts.atRisk).toEqual({ count: 0, samplePaths: [], complete: true });
  });

  it("protects custom hooks, unrelated underscores and files named like generated directories", async () => {
    const { project, work } = projectWithWorktree(scratch());
    writeFileSync(join(work, ".gitignore"), ".husky/\n_/\n.umi-production\n");
    git(work, "commit", "--quiet", "-am", "Ignore local files");
    mkdirSync(join(work, ".husky", "_"), { recursive: true });
    writeFileSync(join(work, ".husky", "_", "h"), "generated\n");
    writeFileSync(join(work, ".husky", "pre-commit"), "custom hook\n");
    mkdirSync(join(work, "_"));
    writeFileSync(join(work, "_", ".env"), "local\n");
    writeFileSync(join(work, ".umi-production"), "local file\n");

    const facts = await inspectWorktree(runnerOf("host"), {
      path: work,
      projectPath: project,
    });
    expect(facts.atRisk).toEqual({
      count: 3,
      samplePaths: expect.arrayContaining([".husky/", "_/", ".umi-production"]),
      complete: true,
    });
  });

  it("are the ones the checkout has no copy of: .env above all, never node_modules or build output", async () => {
    const dir = scratch();
    const { project, work } = projectWithWorktree(dir);
    // The checkout's own .env is copied by hand and changed; a local config is new; what a fresh
    // checkout makes again is all over.
    writeFileSync(
      join(project, ".gitignore"),
      "node_modules/\n.env\n.env.*\n.nsh/\n.tools/\n",
    );
    git(project, "commit", "--quiet", "-am", "Ignore tool caches");
    git(work, "merge", "--quiet", "--no-edit", "main");
    writeFileSync(join(work, ".env"), "TOKEN=changed-in-the-worktree\n");
    writeFileSync(join(work, ".env.local"), "TOKEN=local\n");
    mkdirSync(join(work, "node_modules", "left-pad"), { recursive: true });
    writeFileSync(join(work, "node_modules", "left-pad", "index.js"), "");
    mkdirSync(join(work, "packages", "app", "node_modules", "x"), {
      recursive: true,
    });
    mkdirSync(join(work, "dist", "assets"), { recursive: true });
    writeFileSync(join(work, "dist", "assets", "app.js"), "");
    mkdirSync(join(work, "apps", "client", ".nsh", "test"), {
      recursive: true,
    });
    writeFileSync(
      join(work, "apps", "client", ".nsh", "test", "a.test.tsx.run.js"),
      "bundle",
    );
    mkdirSync(join(work, ".tools", "nsh-home"), { recursive: true });
    writeFileSync(join(work, ".tools", "nsh-home", "cache"), "cache");
    writeFileSync(join(work, "npm-debug.log"), "");
    writeFileSync(join(work, ".DS_Store"), "");
    const atRisk = (
      await inspectWorktree(runnerOf("host"), {
        path: work,
        projectPath: project,
      })
    ).atRisk;
    expect(atRisk).toEqual({
      count: 2,
      samplePaths: [".env", ".env.local"],
      complete: true,
    });
    expect(keptForIgnoredFiles(atRisk)).toBe(true);

    // The same words in both is a copy: saved, and nothing is at risk any more.
    writeFileSync(join(work, ".env"), "TOKEN=of-the-checkout\n");
    writeFileSync(join(project, ".env.local"), "TOKEN=local\n");
    const saved = (
      await inspectWorktree(runnerOf("host"), {
        path: work,
        projectPath: project,
      })
    ).atRisk;
    expect(saved).toEqual({ count: 0, samplePaths: [], complete: true });
    expect(keptForIgnoredFiles(saved)).toBe(false);
  });

  it("are read from the root of the checkout's work tree when the project is a folder of the repository", async () => {
    const dir = scratch();
    const { project, work } = projectWithWorktree(dir);
    // The project is `app/` of the repository, with a file of its own in the worktree's `.env`.
    mkdirSync(join(project, "app"));
    writeFileSync(join(project, "app", "README.md"), "# App\n");
    git(project, "add", "-A");
    git(project, "commit", "--quiet", "-m", "The app");
    git(work, "merge", "--quiet", "--no-edit", "main");
    writeFileSync(join(work, ".env"), "TOKEN=another\n");
    expect(
      await inspectWorktree(runnerOf("host"), {
        path: work,
        projectPath: join(project, "app"),
      }),
    ).toMatchObject({ atRisk: { count: 1, samplePaths: [".env"] } });
  });

  it("count a link of the checkout's into the worktree as no copy, and a link in the worktree as nothing lost", async () => {
    const dir = scratch();
    const { project, work } = projectWithWorktree(dir);
    // The checkout's .env is a link into the worktree: removing the worktree deletes it.
    rmSync(join(project, ".env"));
    symlinkSync(join(work, ".env"), join(project, ".env"));
    writeFileSync(join(work, ".env"), "TOKEN=only-here\n");
    expect(
      await inspectWorktree(runnerOf("host"), {
        path: work,
        projectPath: project,
      }),
    ).toMatchObject({ atRisk: { count: 1 } });
    // A link in the worktree is unlinked, not followed: what it names stays.
    symlinkSync(join(project, "README.md"), join(work, ".env.production"));
    expect(
      await inspectWorktree(runnerOf("host"), {
        path: work,
        projectPath: project,
      }),
    ).toMatchObject({ atRisk: { count: 1, samplePaths: [".env"] } });
  });

  it("marks unreadable ignored file comparisons as unknown (complete: false) instead of falsely complete", async () => {
    if (process.platform === "win32" || process.getuid?.() === 0) {
      return;
    }
    const dir = scratch();
    const { project, work } = projectWithWorktree(dir);
    // Same byte length in checkout and worktree so fileVerdict attempts to read both.
    const body = "TOKEN=identical-bytes\n";
    writeFileSync(join(project, ".env"), body);
    const workEnv = join(work, ".env");
    writeFileSync(workEnv, body);
    chmodSync(workEnv, 0o000);
    try {
      const facts = await inspectWorktree(runnerOf("host"), {
        path: work,
        projectPath: project,
      });
      // Read failure must report unknown / incomplete (never falsely claim complete: true).
      expect(facts.atRisk).toEqual({
        count: 0,
        samplePaths: [],
        complete: false,
      });
      expect(keptForIgnoredFiles(facts.atRisk)).toBe(true);
    } finally {
      chmodSync(workEnv, 0o644);
    }
  });

  it("are not known when the listing did not end, and that keeps the worktree", async () => {
    const dir = scratch();
    const { work } = projectWithWorktree(dir);
    const runner = runnerOf("host");
    const asked: GitRunner = {
      build: "host",
      ask: (args, cwd, what) =>
        args[0] === "ls-files"
          ? Promise.resolve({
              ok: false,
              why: "timeout",
              said: `${what} (no answer)`,
            })
          : runner.ask(args, cwd, what),
    };
    const atRisk = (await inspectWorktree(asked, { path: work })).atRisk;
    expect(atRisk).toEqual({ count: 0, samplePaths: [], complete: false });
    expect(keptForIgnoredFiles(atRisk)).toBe(true);
    expect(keptForIgnoredFiles(null)).toBe(false);
  });
});

describe("taking a worktree away", () => {
  it("counts and keeps untracked work even when git status hides it", async () => {
    const { project, work } = projectWithWorktree(scratch());
    const input = { projectPath: project, path: work };
    const runner = runnerOf("host");
    git(project, "config", "status.showUntrackedFiles", "no");
    mkdirSync(join(work, "drafts"));
    const draft = join(work, "drafts", "notes.txt");
    writeFileSync(draft, "draft\n");
    expect(git(work, "status", "--porcelain")).toBe("");

    const facts = await inspectWorktree(runner, input);
    expect
      .soft(facts.changed)
      .toEqual({ staged: 0, unstaged: 0, untracked: 1 });
    expect(await takeAwayWorktree(runner, input)).toEqual({
      result: "kept",
      why: "uncommitted",
    });
    expect(readFileSync(draft, "utf8")).toBe("draft\n");
    expect(git(work, "config", "status.showUntrackedFiles")).toBe("no");
    expect(
      await takeAwayWorktree(runner, { ...input, discardChanges: true }),
    ).toEqual({ result: "removed", branch: "none" });
  });

  it("keeps a hidden untracked file written after the last status check", async () => {
    const { project, work } = projectWithWorktree(scratch());
    git(project, "config", "status.showUntrackedFiles", "no");
    const draft = join(work, "late.txt");
    const runner = runnerOf("remote");
    const lateWrite: GitRunner = {
      ...runner,
      async ask(args, cwd, what) {
        const reply = await runner.ask(args, cwd, what);
        if (args.includes("status")) {
          writeFileSync(draft, "late\n");
        }
        return reply;
      },
    };
    await expect(
      takeAwayWorktree(lateWrite, { projectPath: project, path: work }),
    ).rejects.toBeInstanceOf(WorktreeFailure);
    expect(readFileSync(draft, "utf8")).toBe("late\n");
  });

  it("goes when there is nothing uncommitted, is kept when there is, and goes when the caller says to discard", async () => {
    const dir = scratch();
    const { project, work } = projectWithWorktree(dir);
    const runner = runnerOf("host");
    const input = { projectPath: project, path: work };
    expect(
      await takeAwayWorktree(runner, { ...input, path: join(dir, "no") }),
    ).toEqual({
      result: "absent",
    });
    writeFileSync(join(work, "wip.txt"), "wip\n");
    expect(await takeAwayWorktree(runner, input)).toEqual({
      result: "kept",
      why: "uncommitted",
    });
    // Only because the caller said so, and then git is asked with the force.
    expect(
      await takeAwayWorktree(runner, { ...input, discardChanges: true }),
    ).toEqual({
      result: "removed",
      branch: "none",
    });
    expect(existsSync(work)).toBe(false);
    // The branch is where it was: the worktree is made again on it.
    expect(
      await prepareWorktree(runner, {
        projectPath: project,
        projectId: "p1",
        number: 1,
        root: join(dir, "worktrees"),
        known: "yuki/task-1",
      }),
    ).toMatchObject({ path: work, created: true });
    expect(await removeWorktree(runner, input)).toBe("removed");
    expect(await removeWorktree(runner, input)).toBe("absent");
  });

  it("takes the branch too when asked and it has landed, and keeps it when it has not or git refuses", async () => {
    const dir = scratch();
    const { project, work } = projectWithWorktree(dir);
    const runner = runnerOf("host");
    const input = {
      projectPath: project,
      path: work,
      branch: "yuki/task-1",
    };
    writeFileSync(join(work, "work.txt"), "work\n");
    git(work, "add", ".");
    git(work, "commit", "--quiet", "-m", "The work");
    // Not landed: the worktree goes (it is clean), the branch stays with the work.
    expect(
      await takeAwayWorktree(runner, { ...input, deleteBranch: true }),
    ).toEqual({
      result: "removed",
      branch: "kept",
    });
    expect(branchesOf(project)).toEqual(["yuki/task-1"]);
    // Landed in the checkout: asked for, the branch goes with it.
    git(project, "merge", "--quiet", "--no-edit", "yuki/task-1");
    git(project, "worktree", "add", "--quiet", work, "yuki/task-1");
    expect(
      await takeAwayWorktree(runner, { ...input, deleteBranch: true }),
    ).toEqual({
      result: "removed",
      branch: "deleted",
    });
    expect(branchesOf(project)).toEqual([]);
    // Not asked for: a landed branch stays.
    git(project, "branch", "yuki/task-1", "main");
    git(project, "worktree", "add", "--quiet", work, "yuki/task-1");
    expect(await takeAwayWorktree(runner, input)).toEqual({
      result: "removed",
      branch: "none",
    });
    expect(branchesOf(project)).toEqual(["yuki/task-1"]);
    // A base that names a task's branch which is gone, the work being in the checkout: read
    // against the checkout, and the branch goes — asked of after the worktree is gone, so a name
    // that cannot be found is not a failure of a removal that already happened.
    git(project, "worktree", "add", "--quiet", work, "yuki/task-1");
    expect(
      await takeAwayWorktree(runner, {
        ...input,
        deleteBranch: true,
        base: "yuki/task-2",
      }),
    ).toEqual({ result: "removed", branch: "deleted" });
    expect(branchesOf(project)).toEqual([]);
  });

  it("keeps an unmerged branch even if its namesake tag has landed via squash", async () => {
    const { project, work } = projectWithWorktree(scratch());
    const runner = runnerOf("host");
    const branch = "yuki/add-cache";
    git(work, "branch", "-m", branch);
    writeFileSync(join(work, "README.md"), "landed");
    git(work, "commit", "-qam", "Upstream");
    git(project, "merge", "-q", "--squash", branch);
    git(project, "commit", "-qm", "Squash");
    git(work, "tag", branch);
    writeFileSync(join(work, "README.md"), "private follow-up");
    git(work, "commit", "-qam", "Private");
    const tip = git(work, "rev-parse", "HEAD");
    const input = { projectPath: project, path: work, branch };
    const facts = await inspectWorktree(runner, input);
    expect(
      await takeAwayWorktree(runner, { ...input, deleteBranch: true }),
    ).toEqual({
      result: "removed",
      branch: "kept",
    });
    expect(git(project, "rev-parse", `refs/heads/${branch}`)).toBe(tip);
    expect(facts.branch).toBe(branch);
  });

  it("does not infer a merge from a tag named like the base branch", async () => {
    const { project, work } = projectWithWorktree(scratch());
    const runner = runnerOf("remote");
    writeFileSync(join(work, "README.md"), "private");
    git(work, "commit", "-qam", "Private");
    git(work, "tag", "main");
    const input = { path: work, projectPath: project };
    const ambiguous = await inspectWorktree(runner, { ...input, base: "main" });
    expect(ambiguous.ahead).toBeNull();
    const explicit = await inspectWorktree(runner, {
      ...input,
      base: "refs/heads/main",
    });
    expect(explicit.ahead).toBe(1);
  });

  it("deletes a squash-merged branch when asked, and keeps it when unmerged", async () => {
    const dir = scratch();
    const { project, work } = projectWithWorktree(dir);
    const runner = runnerOf("host");
    writeFileSync(join(work, "s1.txt"), "one\n");
    git(work, "add", ".");
    git(work, "commit", "--quiet", "-m", "One");
    writeFileSync(join(work, "s2.txt"), "two\n");
    git(work, "add", ".");
    git(work, "commit", "--quiet", "-m", "Two");

    git(project, "merge", "--quiet", "--squash", "yuki/task-1");
    git(project, "commit", "--quiet", "-m", "Squash task 1");

    expect(
      await takeAwayWorktree(runner, {
        projectPath: project,
        path: work,
        branch: "yuki/task-1",
        deleteBranch: true,
      }),
    ).toEqual({ result: "removed", branch: "deleted" });
    expect(branchesOf(project)).toEqual([]);
  });

  it("is git's own refusal when it is locked, as a failure with git's words apart", async () => {
    const dir = scratch();
    const { project, work } = projectWithWorktree(dir);
    git(project, "worktree", "lock", work);
    const failure = await takeAwayWorktree(runnerOf("remote"), {
      projectPath: project,
      path: work,
      discardChanges: true,
    }).then(
      () => {
        throw new Error("it was taken away");
      },
      (error: unknown) => error as WorktreeFailure,
    );
    expect(failure.message).toBe(
      "Git did not do what the worktree needed. Git's own words are in the SSH host's Details.",
    );
    expect(failure.said).toMatch(/locked working tree/u);
    expect(existsSync(work)).toBe(true);
  });
});

describe("the worktrees no task claims", () => {
  it("are found under the root by name, less the ones a task's path names", async () => {
    const dir = scratch();
    const root = join(dir, "worktrees");
    mkdirSync(join(root, "p1", "task-1"), { recursive: true });
    mkdirSync(join(root, "p1", "task-7"), { recursive: true });
    mkdirSync(join(root, "p2", "task-1"), { recursive: true });
    mkdirSync(join(root, "p2", "notes"), { recursive: true });
    mkdirSync(join(root, "task-4"), { recursive: true });
    mkdirSync(join(root, "stray.txt"), { recursive: true });
    // A link is not followed: it could lead out of the root.
    symlinkSync(join(dir, "elsewhere"), join(root, "p3"));
    expect(
      await leftoverWorktrees(root, [
        join(root, "p1", "task-1"),
        join(dir, "other"),
      ]),
    ).toEqual([
      { path: join(root, "p1", "task-7"), projectId: "p1", number: 7 },
      { path: join(root, "p2", "task-1"), projectId: "p2", number: 1 },
      { path: join(root, "task-4"), projectId: "", number: 4 },
    ]);
    // A root that is not there has none.
    expect(await leftoverWorktrees(join(dir, "no"), [])).toEqual([]);
  });

  it("are read and taken away from within, while their repository is there", async () => {
    const dir = scratch();
    const { project, work } = projectWithWorktree(dir);
    writeFileSync(join(work, "wip.txt"), "wip\n");
    const runner = runnerOf("host");
    expect(await inspectWorktree(runner, { path: work })).toMatchObject({
      state: "present",
      branch: "yuki/task-1",
      changed: { staged: 0, unstaged: 0, untracked: 1 },
    });
    expect(await takeAwayWorktree(runner, { path: work })).toEqual({
      result: "kept",
      why: "uncommitted",
    });
    expect(
      await takeAwayWorktree(runner, { path: work, discardChanges: true }),
    ).toEqual({
      result: "removed",
      branch: "none",
    });
    expect(existsSync(work)).toBe(false);
    // The branch stays: a leftover's is nobody's to delete here.
    expect(branchesOf(project)).toEqual(["yuki/task-1"]);
  });

  it("are not read once their repository is gone, and go as plain files only under the root", async () => {
    const dir = scratch();
    const root = join(dir, "worktrees");
    const { work } = projectWithWorktree(dir);
    rmSync(join(dir, "project"), { recursive: true, force: true });
    const runner = runnerOf("host");
    expect(await inspectWorktree(runner, { path: work })).toMatchObject({
      state: "unreadable",
      changed: null,
    });
    const failure = await takeAwayWorktree(runner, {
      path: work,
      discardChanges: true,
    }).then(
      () => {
        throw new Error("it was taken away");
      },
      (error: unknown) => error as WorktreeFailure,
    );
    expect(failure).toBeInstanceOf(WorktreeFailure);
    expect(existsSync(work)).toBe(true);
    // Anywhere but a worktree's place under the root is refused, before anything is removed.
    mkdirSync(join(dir, "elsewhere", "task-1"), { recursive: true });
    await expect(
      removeDeadWorktree(root, join(dir, "elsewhere", "task-1")),
    ).rejects.toThrow(/not a worktree of/u);
    await expect(
      removeDeadWorktree(root, join(root, "p1", "notes")),
    ).rejects.toThrow(/not a worktree of/u);
    expect(existsSync(join(dir, "elsewhere", "task-1"))).toBe(true);
    await removeDeadWorktree(root, work);
    expect(existsSync(work)).toBe(false);
    expect(readdirSync(root)).not.toContain("task-1");
    // The older place, under a project's directory, still goes and leaves that directory.
    const nested = join(root, "p1", "task-2");
    mkdirSync(nested, { recursive: true });
    await removeDeadWorktree(root, nested);
    expect(readdirSync(join(root, "p1"))).toEqual([]);
  });
});

it("preserves a branch with distinct whitespace inside a string", async () => {
  const { project, work } = projectWithWorktree(scratch());
  for (const [where, value] of [
    [project, "ab"],
    [work, "a b"],
  ] as const) {
    writeFileSync(join(where, "data.json"), `${JSON.stringify({ value })}\n`);
    git(where, "add", "data.json");
    git(where, "commit", "-qm", `use ${value}`);
  }
  const input = {
    path: work,
    projectPath: project,
    branch: "yuki/task-1",
    deleteBranch: true,
  };
  const facts = await inspectWorktree(runnerOf("host"), input);
  const result = await takeAwayWorktree(runnerOf("host"), input);
  expect({ ahead: facts.ahead, result, branches: branchesOf(project) }).toEqual(
    {
      ahead: 1,
      result: { result: "removed", branch: "kept" },
      branches: ["yuki/task-1"],
    },
  );
});
it("does not replace the dependency with HEAD after a lookup timeout", async () => {
  const dir = scratch();
  const { project, work } = projectWithWorktree(dir);
  writeFileSync(join(work, "dep"), "not in main");
  git(work, "add", "dep");
  git(work, "commit", "-qm", "add dep");
  const runner = runnerOf("host");
  const delayed: GitRunner = {
    build: runner.build,
    ask: async (args, cwd, what) =>
      args[0] === "show-ref" && args.includes("refs/heads/yuki/task-1")
        ? { ok: false, why: "timeout", said: "test timeout" }
        : runner.ask(args, cwd, what),
  };
  expect(
    (
      await inspectWorktree(delayed, {
        path: work,
        projectPath: project,
        base: "yuki/task-1",
      })
    ).ahead,
  ).toBeNull();
  await expect(
    prepareWorktree(delayed, {
      projectPath: project,
      projectId: "alpha",
      root: join(dir, "worktrees"),
      number: 2,
      base: "yuki/task-1",
    }),
  ).rejects.toThrow();
});

describe("shallow history, hidden untracked files, and missing-ownership retention (P4)", () => {
  it("retains a squash-merged branch in a shallow clone where full history is missing", async () => {
    const dir = scratch();
    const origin = join(dir, "origin");
    const shallow = join(dir, "shallow");
    const work = join(dir, "worktrees", "task-shallow");
    mkdirSync(origin, { recursive: true });
    git(origin, "init", "--quiet", "-b", "main");
    writeFileSync(join(origin, "README.md"), "# v1\n");
    git(origin, "add", ".");
    git(origin, "commit", "--quiet", "-m", "c1");
    writeFileSync(join(origin, "README.md"), "# v2\n");
    git(origin, "commit", "--quiet", "-am", "c2");
    git(dir, "clone", "--quiet", "--depth=1", `file://${origin}`, shallow);
    expect(git(shallow, "rev-parse", "--is-shallow-repository")).toBe("true");

    git(shallow, "worktree", "add", "--quiet", "-b", "yuki/task-99", work);
    writeFileSync(join(work, "feature.ts"), "export const x = 1;\n");
    git(work, "add", ".");
    git(work, "commit", "--quiet", "-m", "shallow work");
    git(shallow, "merge", "--quiet", "--squash", "yuki/task-99");
    git(shallow, "commit", "--quiet", "-m", "squash shallow work");

    const runner = runnerOf("host");
    const facts = await inspectWorktree(runner, {
      path: work,
      projectPath: shallow,
    });
    expect(facts.ahead).toBe(1);
    const taken = await takeAwayWorktree(runner, {
      path: work,
      projectPath: shallow,
      branch: "yuki/task-99",
      deleteBranch: true,
    });
    expect(taken).toEqual({ result: "removed", branch: "kept" });
    expect(branchesOf(shallow)).toEqual(["yuki/task-99"]);
  });

  it("retains hidden untracked dotfiles under status.showUntrackedFiles=no and preserves worktrees without project ownership", async () => {
    const { project, work } = projectWithWorktree(scratch());
    git(project, "config", "status.showUntrackedFiles", "no");
    const hiddenDraft = join(work, ".hidden-draft");
    writeFileSync(hiddenDraft, "secret draft\n");
    writeFileSync(join(work, ".env"), "LOCAL_ONLY=1\n");
    const runner = runnerOf("remote");

    const factsWithoutOwner = await inspectWorktree(runner, { path: work });
    expect(factsWithoutOwner.changed).toEqual({
      staged: 0,
      unstaged: 0,
      untracked: 1,
    });
    expect(factsWithoutOwner.ahead).toBeNull();
    expect(factsWithoutOwner.atRisk).toEqual({
      count: 1,
      samplePaths: [".env"],
      complete: true,
    });
    expect(keptForIgnoredFiles(factsWithoutOwner.atRisk)).toBe(true);
    expect(await takeAwayWorktree(runner, { path: work })).toEqual({
      result: "kept",
      why: "uncommitted",
    });
    expect(readFileSync(hiddenDraft, "utf8")).toBe("secret draft\n");
  });

  it("keeps a protected ignored file created after inspectWorktree and after status check when keepIgnoredFiles is true", async () => {
    const { project, work } = projectWithWorktree(scratch());
    const runner = runnerOf("host");
    const input = { projectPath: project, path: work };

    // Initial safety inspection passes with no at-risk ignored files.
    const initial = await inspectWorktree(runner, input);
    expect(initial.changed).toEqual({ staged: 0, unstaged: 0, untracked: 0 });
    expect(initial.atRisk).toEqual({
      count: 0,
      samplePaths: [],
      complete: true,
    });
    expect(keptForIgnoredFiles(initial.atRisk)).toBe(false);

    // An ignored .env.local is created right before deletion.
    const envLocal = join(work, ".env.local");
    writeFileSync(envLocal, "API_SECRET=keep-me\n");

    expect(
      await takeAwayWorktree(runner, { ...input, keepIgnoredFiles: true }),
    ).toEqual({
      result: "kept",
      why: "ignored-files",
    });
    expect(existsSync(work)).toBe(true);
    expect(readFileSync(envLocal, "utf8")).toBe("API_SECRET=keep-me\n");

    // discardChanges does not bypass keepIgnoredFiles protection.
    expect(
      await takeAwayWorktree(runner, {
        ...input,
        discardChanges: true,
        keepIgnoredFiles: true,
      }),
    ).toEqual({
      result: "kept",
      why: "ignored-files",
    });
    expect(existsSync(work)).toBe(true);
    expect(readFileSync(envLocal, "utf8")).toBe("API_SECRET=keep-me\n");

    // Also catches an ignored file created right after the pre-delete status check.
    rmSync(envLocal);
    const lateEnvRunner: GitRunner = {
      ...runner,
      async ask(args, cwd, what) {
        const reply = await runner.ask(args, cwd, what);
        if (args.includes("status")) {
          writeFileSync(envLocal, "LATE_SECRET=keep-me-too\n");
        }
        return reply;
      },
    };
    expect(
      await takeAwayWorktree(lateEnvRunner, {
        ...input,
        keepIgnoredFiles: true,
      }),
    ).toEqual({
      result: "kept",
      why: "ignored-files",
    });
    expect(existsSync(work)).toBe(true);
    expect(readFileSync(envLocal, "utf8")).toBe("LATE_SECRET=keep-me-too\n");

    // Once the project checkout holds an identical copy, removal is safe even with keepIgnoredFiles.
    writeFileSync(join(project, ".env.local"), "LATE_SECRET=keep-me-too\n");
    expect(
      await takeAwayWorktree(runner, { ...input, keepIgnoredFiles: true }),
    ).toEqual({
      result: "removed",
      branch: "none",
    });
    expect(existsSync(work)).toBe(false);
  });

  it("keeps the worktree when keepIgnoredFiles is true and ignored-file inspection is incomplete or fails", async () => {
    const { project, work } = projectWithWorktree(scratch());
    const runner = runnerOf("host");
    const input = { projectPath: project, path: work, keepIgnoredFiles: true };

    // Case 1: git ls-files for ignored entries fails/times out -> complete: false -> kept.
    const failingLsFiles: GitRunner = {
      ...runner,
      async ask(args, cwd, what) {
        if (args.includes("ls-files") && args.includes("--ignored")) {
          return {
            ok: false,
            why: "timeout",
            said: "ls-files timed out",
          };
        }
        return runner.ask(args, cwd, what);
      },
    };
    expect(await takeAwayWorktree(failingLsFiles, input)).toEqual({
      result: "kept",
      why: "ignored-files",
    });
    expect(existsSync(work)).toBe(true);

    // Case 2: unexpected error thrown while scanning ignored files -> conservatively kept.
    const throwingLsFiles: GitRunner = {
      ...runner,
      async ask(args, cwd, what) {
        if (args.includes("ls-files") && args.includes("--ignored")) {
          throw new Error("synthetic ls-files failure");
        }
        return runner.ask(args, cwd, what);
      },
    };
    expect(await takeAwayWorktree(throwingLsFiles, input)).toEqual({
      result: "kept",
      why: "ignored-files",
    });
    expect(existsSync(work)).toBe(true);

    // Case 3: real filesystem scan exceeds MAX_FILE (4 MiB) -> count: 0, complete: false -> kept.
    const huge = Buffer.alloc(4 * 1024 * 1024 + 1, 0x41);
    writeFileSync(join(project, ".env.huge"), huge);
    writeFileSync(join(work, ".env.huge"), huge);
    const facts = await inspectWorktree(runner, {
      projectPath: project,
      path: work,
    });
    expect(facts.atRisk).toEqual({
      count: 0,
      samplePaths: [],
      complete: false,
    });
    expect(await takeAwayWorktree(runner, input)).toEqual({
      result: "kept",
      why: "ignored-files",
    });
    expect(existsSync(work)).toBe(true);

    // Default keepIgnoredFiles (omitted / false) preserves backward-compatible removal.
    expect(
      await takeAwayWorktree(runner, { projectPath: project, path: work }),
    ).toEqual({
      result: "removed",
      branch: "none",
    });
    expect(existsSync(work)).toBe(false);
  });
});
