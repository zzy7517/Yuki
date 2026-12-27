/*
 * A task's worktree on this machine, made by `@yuki/reposcan`'s rules with git run from here
 * (`tasks/workspace.ts`): what is this file's own is how git is asked, and the one rule of it
 * that a page never sees until it is broken — the git of a worktree is given an environment that
 * names no other repository, whatever the host's own says. The host is a coding tool's process:
 * it may have been started from a repository with `GIT_DIR` set, as a hook or a wrapper does, and
 * a worktree made with that in the environment would be made of the wrong repository, or not at
 * all. The rules themselves are the package's, and are tested there (`packages/reposcan/test`).
 */
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type WorktreeFailure,
  gitHere,
  prepareWorktree,
  removeWorktree,
} from "../src/tasks/workspace";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A repository with one commit, as a project is. */
function repository(dir: string, text: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "--quiet", "-b", "main", dir]);
  writeFileSync(join(dir, "README.md"), text);
  execFileSync("git", ["-C", dir, "add", "."]);
  execFileSync("git", [
    "-C",
    dir,
    "-c",
    "user.name=Tests",
    "-c",
    "user.email=tests@example.invalid",
    "commit",
    "--quiet",
    "-m",
    "First",
  ]);
}

/** What git knows of a repository, with an environment of the test's own and not the host's. */
const gitSays = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
  }).trim();

describe("a task's worktree on this machine", () => {
  it("is made of the project's own repository, whatever repository the host's environment names", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-worktree-"));
    dirs.push(dir);
    const project = join(dir, "project");
    const other = join(dir, "other");
    repository(project, "Project\n");
    repository(other, "Other\n");
    const before = {
      GIT_DIR: process.env.GIT_DIR,
      GIT_WORK_TREE: process.env.GIT_WORK_TREE,
      GIT_INDEX_FILE: process.env.GIT_INDEX_FILE,
    };
    let made: Awaited<ReturnType<typeof prepareWorktree>>;
    try {
      // As a hook or a wrapper starts a tool: pointed at another repository.
      process.env.GIT_DIR = join(other, ".git");
      process.env.GIT_WORK_TREE = other;
      process.env.GIT_INDEX_FILE = join(other, ".git", "index");
      made = await prepareWorktree("git", {
        projectPath: project,
        projectId: "p1",
        number: 1,
        root: join(dir, "data", "worktrees"),
      });
    } finally {
      for (const [name, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
    expect(made).toMatchObject({
      path: join(dir, "data", "worktrees", "task-1"),
      cwd: join(dir, "data", "worktrees", "task-1"),
      branch: "yuki/task-1",
      created: true,
    });
    expect(readFileSync(join(made.path, "README.md"), "utf8")).toBe(
      "Project\n",
    );
    // The other repository has none of it: no worktree there, no such branch.
    expect(gitSays(other, "worktree", "list", "--porcelain")).not.toContain(
      made.path,
    );
    expect(gitSays(other, "branch", "--list", "yuki/task-1")).toBe("");
    // And it is taken away by the same git, of the same repository.
    expect(
      await removeWorktree("git", { projectPath: project, path: made.path }),
    ).toBe("removed");
  });

  it("says a git that is not there, and a question it did not answer, with git's words for the log", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-worktree-"));
    dirs.push(dir);
    const project = join(dir, "project");
    repository(project, "Project\n");
    // No git: the process could not be started, said as that.
    const none = await prepareWorktree("no-such-git-yuki", {
      projectPath: project,
      projectId: "p1",
      number: 1,
      root: join(dir, "data", "worktrees"),
    }).then(
      () => {
        throw new Error("it was made");
      },
      (error: unknown) => error as WorktreeFailure,
    );
    expect(none.message).toBe(
      "Git is not installed on this machine, so the worktree could not be made: install git, or let the task work in the project's directory.",
    );
    expect(none.said).toMatch(
      /^git could not be run: spawn no-such-git-yuki ENOENT/u,
    );
    // A git that answers and not as asked: its own words are for the log, apart from the sentence.
    mkdirSync(join(dir, "plain"));
    const plain = await prepareWorktree("git", {
      projectPath: join(dir, "plain"),
      projectId: "p1",
      number: 1,
      root: join(dir, "data", "worktrees"),
    }).then(
      () => {
        throw new Error("it was made");
      },
      (error: unknown) => error as WorktreeFailure,
    );
    expect(plain.message).toBe(
      "The project is not a git repository, so its tasks can only run in local mode.",
    );
    expect(plain.said).toMatch(/not a git repository/u);
  });

  it("tells a git that did not answer in time apart from one that refused, with nothing of git's for the time", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-worktree-"));
    dirs.push(dir);
    // A git that says nothing for longer than it has: stopped, and the time is what is said, for
    // git said nothing. (The time is the test's, far shorter than a question's.)
    const slow = join(dir, "slow-git");
    writeFileSync(slow, "#!/bin/sh\nsleep 30\n");
    chmodSync(slow, 0o755);
    const started = Date.now();
    expect(
      await gitHere(slow, 300).ask(
        ["rev-parse", "--is-inside-work-tree"],
        dir,
        "could not make the worktree (rev-parse --is-inside-work-tree)",
      ),
    ).toMatchObject({ ok: false, why: "timeout" });
    expect(Date.now() - started).toBeLessThan(10_000);
    // One that answers, and not as asked, is one that refused, with its own words.
    expect(
      await gitHere("git").ask(
        ["rev-parse", "--is-inside-work-tree"],
        join(dir, "plain"),
        "could not make the worktree (rev-parse --is-inside-work-tree)",
      ),
    ).toMatchObject({ ok: false, why: "refused" });
    // One that is not there is said to be that.
    expect(
      await gitHere("no-such-git-yuki").ask([], dir, "nothing"),
    ).toMatchObject({ ok: false, why: "missing" });
  });
});
