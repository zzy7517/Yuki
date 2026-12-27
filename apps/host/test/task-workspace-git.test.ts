/*
 * The panel's questions asked of git itself (`tasks/task-workspace.ts`): the machine's own git
 * over a real worktree in a temporary directory, run as the host runs it (`gitHere`). What is
 * read here is git's own words, for the flags the questions are asked with: what a status
 * really lists and how it spells a path, a diff as it is written, a file read from the disk and
 * the same file read by git's grep (the way a machine reached over SSH is read), and a commit.
 * What those answers mean once handed in is `task-workspace.test.ts`.
 */
import {
  nodeProjectFilesFs,
  walkProjectFiles,
} from "@yuki/reposcan/project-files";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Machine } from "../src/machine-work";
import { TaskWorkspace } from "../src/tasks/task-workspace";
import { gitHere } from "../src/tasks/workspace";

const WHO = ["-c", "user.name=Tests", "-c", "user.email=tests@example.invalid"];
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-C", cwd, ...WHO, ...args], {
    encoding: "utf8",
  }).trim();
const write = (path: string, content: string): void => {
  writeFileSync(path, content);
};

let root = "";
/** The project's own checkout. */
let project = "";
/** The task's worktree of it, on the branch a run gives it. */
let worktree = "";
/** A folder that is no repository at all, as a `local` task may work in. */
let plain = "";

/** Every file the task's run left in the worktree, by path. */
const CHANGED = [
  "-dash.txt",
  "a.txt",
  "crlf.txt",
  "empty.txt",
  "img.bin",
  "moved.ts",
  "new.txt",
  "src/c.ts",
  "staged.txt",
  "中文.txt",
];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "yuki-task-workspace-"));
  project = join(root, "project");
  mkdirSync(project);
  git(project, "init", "--quiet", "-b", "main");
  // The panel's commit asks git for an author, as a person's git is configured to have one.
  git(project, "config", "user.name", "Tests");
  git(project, "config", "user.email", "tests@example.invalid");
  write(join(project, "a.txt"), "line1\nline2\n");
  write(join(project, "staged.txt"), "was staged\n");
  mkdirSync(join(project, "src"));
  write(join(project, "src", "c.ts"), "export const c = 1;\n");
  write(join(project, "old.ts"), "export const moved = true;\n");
  write(join(project, "img.bin"), "old\0bytes\n");
  git(project, "add", ".");
  git(project, "commit", "--quiet", "-m", "First");
  worktree = join(root, "worktrees", "task-2");
  git(
    project,
    "worktree",
    "add",
    "--quiet",
    "-b",
    "yuki/task-2",
    worktree,
    "main",
  );
  // What the run did there: a file changed, one changed and staged, one taken away, one
  // moved, one of bytes changed, and files new to git, among them a name outside ASCII, one
  // that starts with a dash, an empty one and one with Windows' line endings.
  write(join(worktree, "a.txt"), "line1\nline2 changed\nline3\n");
  write(join(worktree, "staged.txt"), "is staged\n");
  git(worktree, "add", "staged.txt");
  rmSync(join(worktree, "src", "c.ts"));
  write(join(worktree, "new.txt"), "new file\nsecond line\n");
  write(join(worktree, "中文.txt"), "hanzi\n");
  write(join(worktree, "-dash.txt"), "dash\n");
  write(join(worktree, "empty.txt"), "");
  write(join(worktree, "crlf.txt"), "one\r\ntwo\r\n");
  write(join(worktree, "img.bin"), "new\0bytes\n");
  git(worktree, "mv", "old.ts", "moved.ts");
  // A folder of notes, with no `.git` anywhere above it.
  plain = join(root, "plain");
  mkdirSync(join(plain, "notes"), { recursive: true });
  write(join(plain, "a.txt"), "line1\nline2\n");
  write(join(plain, "empty.txt"), "");
  write(join(plain, "notes", "todo.md"), "- [ ] start\n");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** The panel over the worktree, its git run as the host runs it. */
function panel(onThisHost = true): TaskWorkspace {
  const machine = {
    git: gitHere("git").ask,
    files: (path: string, limit?: number) =>
      walkProjectFiles(nodeProjectFilesFs, path, limit),
  } as unknown as Machine;
  return new TaskWorkspace({
    tasks: () => [
      {
        id: "t2",
        projectId: "p1",
        workspaceMode: "worktree",
        workspaces: [{ directoryId: "p1", path: worktree }],
      },
    ],
    // The same directory, said to be on another machine: its files are then read by git's
    // grep, as a machine reached over SSH has them read.
    projects: () => [
      {
        id: "p1",
        machineId: onThisHost ? "m1" : "m2",
        directories: [
          {
            id: "p1",
            machineId: onThisHost ? "m1" : "m2",
            path: project,
          },
        ],
      },
    ],
    machineOf: () => machine,
    primaryId: "m1",
    warn: () => undefined,
  });
}

/**
 * The panel over a folder of it, as a task that works in `local` does: `folder` is the project's
 * own directory.
 */
function inFolder(folder: string, onThisHost = true): TaskWorkspace {
  const machine = {
    git: gitHere("git").ask,
    files: (path: string, limit?: number) =>
      walkProjectFiles(nodeProjectFilesFs, path, limit),
  } as unknown as Machine;
  return new TaskWorkspace({
    tasks: () => [
      { id: "t3", projectId: "p2", workspaceMode: "local", workspaces: [] },
    ],
    projects: () => [
      {
        id: "p2",
        machineId: onThisHost ? "m1" : "m2",
        directories: [
          { id: "p2", machineId: onThisHost ? "m1" : "m2", path: folder },
        ],
      },
    ],
    machineOf: () => machine,
    primaryId: "m1",
    warn: () => undefined,
  });
}

describe("a task's workspace, asked of git itself", () => {
  it("lists what the status lists, each with the lines git counts", async () => {
    const status = await panel().status("t2");
    expect(status.branch).toBe("yuki/task-2");
    expect(status.path).toBe(worktree);
    expect(status.truncated).toBe(false);
    const byPath = new Map(status.changes.map((one) => [one.path, one]));
    expect([...byPath.keys()].sort()).toEqual(CHANGED);
    // A path is as it is written, whatever is in its name.
    expect(byPath.get("a.txt")).toEqual({
      path: "a.txt",
      from: null,
      change: "modified",
      staged: false,
      plus: 2,
      minus: 1,
    });
    expect(byPath.get("staged.txt")).toEqual({
      path: "staged.txt",
      from: null,
      change: "modified",
      staged: true,
      plus: 1,
      minus: 1,
    });
    expect(byPath.get("src/c.ts")).toEqual({
      path: "src/c.ts",
      from: null,
      change: "deleted",
      staged: false,
      plus: 0,
      minus: 1,
    });
    // A move is one file that left and one that arrived, as git counts it without rename
    // detection: a line taken away, a line added.
    expect(byPath.get("moved.ts")).toEqual({
      path: "moved.ts",
      from: "old.ts",
      change: "renamed",
      staged: true,
      plus: 1,
      minus: 1,
    });
    // The lines of a file new to git are counted by grep, which writes a path outside ASCII
    // quoted unless it is told not to.
    expect(byPath.get("new.txt")).toEqual({
      path: "new.txt",
      from: null,
      change: "untracked",
      staged: false,
      plus: 2,
      minus: 0,
    });
    expect(byPath.get("中文.txt")?.plus).toBe(1);
    expect(byPath.get("-dash.txt")?.plus).toBe(1);
    expect(byPath.get("crlf.txt")?.plus).toBe(2);
    expect(byPath.get("empty.txt")?.plus).toBe(0);
    expect(byPath.get("img.bin")).toMatchObject({ plus: -1, minus: -1 });
    // A file of bytes counts as none, on either side.
    expect(status.plus).toBe(10);
    expect(status.minus).toBe(4);
  });

  it("reads a diff as git writes it", async () => {
    const diff = await panel().diff("t2", "a.txt");
    expect(diff).toMatchObject({
      path: "a.txt",
      from: null,
      change: "modified",
      binary: false,
      truncated: false,
      plus: 2,
      minus: 1,
    });
    expect(diff.hunks).toEqual([
      {
        oldStart: 1,
        oldLines: 2,
        newStart: 1,
        newLines: 3,
        heading: "",
        lines: [
          { kind: "context", text: "line1" },
          { kind: "del", text: "line2" },
          { kind: "add", text: "line2 changed" },
          { kind: "add", text: "line3" },
        ],
      },
    ]);
  });

  it("reads the diff of a file that left, of one that moved, and of one of bytes", async () => {
    const gone = await panel().diff("t2", "src/c.ts");
    expect(gone).toMatchObject({ change: "deleted", plus: 0, minus: 1 });
    expect(gone.hunks[0]?.lines).toEqual([
      { kind: "del", text: "export const c = 1;" },
    ]);
    // A move is asked for by both its names, and holds both files.
    const moved = await panel().diff("t2", "moved.ts", "old.ts");
    expect(moved).toMatchObject({
      path: "moved.ts",
      from: "old.ts",
      change: "renamed",
      plus: 1,
      minus: 1,
    });
    expect(moved.hunks).toHaveLength(2);
    expect(await panel().diff("t2", "img.bin")).toMatchObject({
      binary: true,
      hunks: [],
      plus: -1,
    });
    // A file that did not change has no change to read.
    await expect(panel().diff("t2", "nope.txt")).rejects.toMatchObject({
      problem: { code: "no_such_change" },
    });
  });

  it("reads a file new to git as all of it, added", async () => {
    const fresh = await panel().diff("t2", "new.txt");
    expect(fresh).toMatchObject({ change: "untracked", plus: 2, minus: 0 });
    expect(fresh.hunks).toHaveLength(1);
    expect(fresh.hunks[0]?.lines).toEqual([
      { kind: "add", text: "new file" },
      { kind: "add", text: "second line" },
    ]);
    expect(await panel().diff("t2", "中文.txt")).toMatchObject({
      change: "untracked",
      plus: 1,
    });
    expect(await panel().diff("t2", "img.bin")).toMatchObject({ binary: true });
  });

  it("reads a file from the disk: its lines, or that it is bytes, or that it is not there", async () => {
    const here = panel();
    expect(await here.file("t2", "staged.txt")).toEqual({
      path: "staged.txt",
      kind: "text",
      lines: ["is staged"],
      truncated: false,
    });
    expect(await here.file("t2", "-dash.txt")).toMatchObject({
      kind: "text",
      lines: ["dash"],
    });
    expect(await here.file("t2", "中文.txt")).toMatchObject({
      kind: "text",
      lines: ["hanzi"],
    });
    // Windows' endings are read as lines, as they are anywhere else.
    expect(await here.file("t2", "crlf.txt")).toMatchObject({
      kind: "text",
      lines: ["one", "two"],
    });
    expect(await here.file("t2", "empty.txt")).toMatchObject({
      kind: "text",
      lines: [],
    });
    expect(await here.file("t2", "img.bin")).toMatchObject({ kind: "binary" });
    expect(await here.file("t2", "nope.txt")).toMatchObject({
      kind: "missing",
    });
  });

  it("reads the same file by git's grep, as a machine reached over SSH has it", async () => {
    const there = panel(false);
    expect(await there.file("t2", "staged.txt")).toEqual({
      path: "staged.txt",
      kind: "text",
      lines: ["is staged"],
      truncated: false,
    });
    expect(await there.file("t2", "a.txt")).toMatchObject({
      kind: "text",
      lines: ["line1", "line2 changed", "line3"],
    });
    expect(await there.file("t2", "-dash.txt")).toMatchObject({
      kind: "text",
      lines: ["dash"],
    });
    expect(await there.file("t2", "中文.txt")).toMatchObject({
      kind: "text",
      lines: ["hanzi"],
    });
    expect(await there.file("t2", "crlf.txt")).toMatchObject({
      kind: "text",
      lines: ["one", "two"],
    });
    // A file git ignores is on the disk all the same.
    write(join(worktree, ".env"), "SECRET=1\n");
    write(join(worktree, ".gitignore"), ".env\n");
    expect(await there.file("t2", ".env")).toMatchObject({
      kind: "text",
      lines: ["SECRET=1"],
    });
    // An empty file and a missing one both make grep say nothing: the status and the index
    // tell them apart.
    expect(await there.file("t2", "empty.txt")).toMatchObject({
      kind: "text",
      lines: [],
    });
    expect(await there.file("t2", "img.bin")).toMatchObject({ kind: "binary" });
    expect(await there.file("t2", "nope.txt")).toMatchObject({
      kind: "missing",
    });
  });

  it("distinguishes an empty untracked file from a missing one over SSH when git status hides new files", async () => {
    git(worktree, "config", "status.showUntrackedFiles", "no");
    const there = panel(false);
    expect(await there.file("t2", "empty.txt")).toMatchObject({
      kind: "text",
      lines: [],
    });
    expect(await there.file("t2", "nope.txt")).toMatchObject({
      kind: "missing",
    });
  });

  it("walks the files of the workspace as a project's are walked", async () => {
    const tree = await panel().tree("t2");
    // What is on the disk: the file that was taken away is not, and the one that moved is
    // where it moved to.
    expect([...tree.files].sort()).toEqual(
      CHANGED.filter((one) => one !== "src/c.ts"),
    );
    expect(tree.truncated).toBe(false);
  });

  it("commits everything there is on the task's branch, and then has nothing to", async () => {
    const here = panel();
    const made = await here.commit("t2", "Add the login check");
    expect(made.commit).toMatch(/^[0-9a-f]{7,40}$/u);
    expect(git(worktree, "log", "-1", "--format=%s")).toBe(
      "Add the login check",
    );
    expect(git(worktree, "rev-parse", "--abbrev-ref", "HEAD")).toBe(
      "yuki/task-2",
    );
    // Nothing is left over: the files new to git went in with the rest.
    expect(git(worktree, "status", "--porcelain")).toBe("");
    expect((await here.status("t2")).changes).toEqual([]);
    await expect(here.commit("t2", "Once more")).rejects.toMatchObject({
      problem: { code: "nothing_to_commit" },
    });
  });

  it("refuses a path that would leave the workspace, and one git would read as an option", async () => {
    const here = panel();
    for (const path of [
      "../project/a.txt",
      project,
      "/etc/passwd",
      "",
      "a/../../b",
    ]) {
      await expect(here.file("t2", path)).rejects.toMatchObject({
        problem: { code: "bad_path" },
      });
    }
    // A name that starts with a dash is a file, never an option.
    expect(await here.diff("t2", "-dash.txt")).toMatchObject({
      change: "untracked",
    });
  });

  it("says a folder that is no repository is none, and keeps to its files", async () => {
    const here = inFolder(plain);
    expect(await here.status("t3")).toEqual({
      isGit: false,
      branch: null,
      path: plain,
      changes: [],
      plus: 0,
      minus: 0,
      truncated: false,
    });
    expect([...(await here.tree("t3")).files].sort()).toEqual([
      "a.txt",
      "empty.txt",
      "notes/todo.md",
    ]);
    expect(await here.file("t3", "a.txt")).toMatchObject({
      kind: "text",
      lines: ["line1", "line2"],
    });
    await expect(here.commit("t3", "Words")).rejects.toMatchObject({
      problem: { code: "not_a_repository" },
    });
    await expect(here.diff("t3", "a.txt")).rejects.toMatchObject({
      problem: { code: "not_a_repository" },
    });
    // Nothing was made of the folder: there was no repository to commit in.
    expect(existsSync(join(plain, ".git"))).toBe(false);
    // The same folder read by git's grep, as a machine reached over SSH has it: an empty file
    // is read as one, since the listing named it and git knows nothing of any path there.
    const there = inFolder(plain, false);
    expect(await there.status("t3")).toMatchObject({ isGit: false });
    expect(await there.file("t3", "a.txt")).toMatchObject({
      kind: "text",
      lines: ["line1", "line2"],
    });
    expect(await there.file("t3", "empty.txt")).toMatchObject({
      kind: "text",
      lines: [],
    });
  });

  it("takes a folder inside a repository for the repository it is in", async () => {
    // A project that is a directory of a checkout, not its root.
    const within = inFolder(join(project, "src"));
    expect(await within.status("t3")).toMatchObject({
      isGit: true,
      branch: "main",
    });
  });

  it("reads a repository with no commits yet as one, its files all-new with their lines", async () => {
    // A project started and never committed: there is no HEAD to count against. Git says so of
    // the count, and of the question asked after it quietly (exit 1, nothing said), which is the
    // one answer that means "no HEAD" and not a failure.
    const fresh = join(root, "fresh");
    mkdirSync(fresh);
    git(fresh, "init", "--quiet", "-b", "main");
    write(join(fresh, "a.txt"), "one\ntwo\n");
    write(join(fresh, "b.txt"), "three\n");
    const here = inFolder(fresh);
    const allNew = {
      isGit: true,
      branch: "main",
      path: fresh,
      changes: [
        {
          path: "a.txt",
          from: null,
          change: "untracked",
          staged: false,
          plus: 2,
          minus: 0,
        },
        {
          path: "b.txt",
          from: null,
          change: "untracked",
          staged: false,
          plus: 1,
          minus: 0,
        },
      ],
      plus: 3,
      minus: 0,
      truncated: false,
    };
    expect(await here.status("t3")).toMatchObject(allNew);
    // Staged, and still nothing to count against: read the same, as added.
    git(fresh, "add", ".");
    expect(await here.status("t3")).toMatchObject({
      isGit: true,
      branch: "main",
      changes: [
        { path: "a.txt", change: "added", staged: true, plus: 2, minus: 0 },
        { path: "b.txt", change: "added", staged: true, plus: 1, minus: 0 },
      ],
      plus: 3,
      minus: 0,
    });
  });
});
