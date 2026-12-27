/*
 * What the panel's questions make of git's answers: the porcelain status with its counts, one
 * file's unified diff, one file's words read to be read (this machine's disk, and a machine
 * reached over SSH by its grep), and a commit made of what there is. There is no git and no
 * disk here: the answers a machine would have given are handed in, since what this decides is
 * what those answers mean.
 */
import { expectPresent } from "../../../test/expect-present";
import type { GitReply } from "@yuki/reposcan";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Machine, MachineOf } from "../src/machine-work";
import { TaskWorkspace } from "../src/tasks/task-workspace";
import type { Checkout } from "../src/tasks/workspace-git";
import { readWorkspaceFile } from "../src/tasks/workspace-files";

/** A task that works in a worktree, as every case starts from. */
const WORKTREE = "worktree" as const;

/** The workspace every case works in: task t1, project p1, on this host's machine m1. */
const TASKS = [
  {
    id: "t1",
    projectId: "p1",
    workspaceMode: WORKTREE,
    workspaces: [{ directoryId: "p1", path: "/ws" }],
  },
];
const DIRECTORY = {
  id: "p1",
  machineId: "m1",
  path: "/proj",
  git: true,
  position: 0,
  createdAt: 0,
  updatedAt: 0,
};
const PROJECTS = [
  {
    id: "p1",
    machineId: "m1",
    name: "P1",
    kind: "project",
    archived: false,
    directories: [DIRECTORY],
    primary: DIRECTORY,
  },
];

/** A machine whose git answers as the case hands in, and whose files walk as it says. */
function machineOf(
  git: (
    args: readonly string[],
    cwd: string,
    what: string,
  ) => Promise<GitReply>,
  files?: () => Promise<{ files: string[]; truncated: boolean }>,
): MachineOf {
  const machine = {
    git,
    files: files ?? (async () => ({ files: [], truncated: false })),
  } as unknown as Machine;
  return () => machine;
}

/** The said of a git that answered the question but took its answer for a "no". */
const noMatch = (what: string): string => `${what} (exit 1)`;

/** The panel every case asks of. */
function panel(over: {
  git?: (
    args: readonly string[],
    cwd: string,
    what: string,
  ) => Promise<GitReply>;
  files?: () => Promise<{ files: string[]; truncated: boolean }>;
  read?: (path: string) => Promise<Buffer | null>;
  warn?: (line: string) => void;
}): TaskWorkspace {
  return new TaskWorkspace({
    tasks: () => TASKS,
    projects: () => PROJECTS,
    machineOf: machineOf(
      over.git ?? (async () => ({ ok: false, why: "refused", said: "" })),
      over.files,
    ),
    primaryId: "m1",
    warn: over.warn ?? (() => undefined),
    ...(over.read === undefined ? {} : { read: over.read }),
  });
}

/** The arguments of a question, without the `-c` settings and the `--` separator's tail. */
function asked(args: readonly string[]): string {
  return args
    .filter(
      (one) =>
        one !== "--literal-pathspecs" &&
        one !== "-c" &&
        one !== "core.quotePath=false",
    )
    .join(" ");
}

const said = (stdout: string): GitReply => ({ ok: true, stdout });
const refused = (said: string): GitReply => ({
  ok: false,
  why: "refused",
  said,
});

describe("the status", () => {
  it("reads the branch, every change, and the counts of each", async () => {
    const git = async (args: readonly string[]): Promise<GitReply> => {
      const question = asked(args);
      if (question.startsWith("status --porcelain=v1 -z --branch")) {
        return said(
          "## main...origin/main [ahead 1]\0 M a.txt\0D  gone.ts\0?? new.ts\0R  moved.ts\0old.ts\0",
        );
      }
      if (question.startsWith("diff --numstat")) {
        return said(
          "2\t1\ta.txt\n0\t3\tgone.ts\n4\t0\tmoved.ts\n0\t5\told.ts\n",
        );
      }
      if (question.startsWith("grep")) {
        return said("new.ts\u00002\n");
      }
      return refused(`unexpected: ${question}`);
    };
    const status = await panel({ git }).status("t1");
    expect(status.branch).toBe("main");
    expect(status.path).toBe("/ws");
    expect(status.changes).toEqual([
      {
        path: "a.txt",
        from: null,
        change: "modified",
        staged: false,
        plus: 2,
        minus: 1,
      },
      {
        path: "gone.ts",
        from: null,
        change: "deleted",
        staged: true,
        plus: 0,
        minus: 3,
      },
      {
        path: "new.ts",
        from: null,
        change: "untracked",
        staged: false,
        plus: 2,
        minus: 0,
      },
      {
        path: "moved.ts",
        from: "old.ts",
        change: "renamed",
        staged: true,
        plus: 4,
        minus: 5,
      },
    ]);
    expect(status.plus).toBe(8);
    expect(status.minus).toBe(9);
    expect(status.truncated).toBe(false);
  });

  it("counts a new file of bytes as none, and reads a repository with no commits yet", async () => {
    const git = async (args: readonly string[]): Promise<GitReply> => {
      const question = asked(args);
      if (question.startsWith("status --porcelain=v1 -z --branch")) {
        return said("## No commits yet on main\0?? img.png\0?? f.txt\0");
      }
      if (question.startsWith("diff --numstat")) {
        return refused("fatal: ambiguous argument 'HEAD'");
      }
      // Asked of the failed count: a branch with nothing on it yet has no HEAD, which git says
      // its own quiet way.
      if (question === "rev-parse --verify --quiet HEAD") {
        return refused("checking what the counts are against (exit 1)");
      }
      if (question.startsWith("grep")) {
        return said(
          args.includes("--files-with-matches")
            ? "img.png\0"
            : "f.txt\u00001\n",
        );
      }
      return refused(`unexpected: ${question}`);
    };
    const status = await panel({ git }).status("t1");
    expect(status.branch).toBe("main");
    expect(status.changes).toEqual([
      {
        path: "img.png",
        from: null,
        change: "untracked",
        staged: false,
        plus: -1,
        minus: -1,
      },
      {
        path: "f.txt",
        from: null,
        change: "untracked",
        staged: false,
        plus: 1,
        minus: 0,
      },
    ]);
    expect(status.plus).toBe(1);
    expect(status.minus).toBe(0);
  });

  it("does not read a count git would not make as a repository with no commits", async () => {
    // The status answers and the checkout has a HEAD: only the count failed (a broken object
    // store, a question that went unanswered). That is not "every added file is new, and
    // nothing else moved by a line".
    const countRefused = (head: GitReply) => {
      const git = async (args: readonly string[]): Promise<GitReply> => {
        const question = asked(args);
        if (question.startsWith("status --porcelain=v1 -z --branch")) {
          return said("## main\0 M a.txt\0A  added.ts\0");
        }
        if (question.startsWith("diff --numstat")) {
          return refused("fatal: bad object HEAD");
        }
        if (question === "rev-parse --verify --quiet HEAD") {
          return head;
        }
        return refused(`unexpected: ${question}`);
      };
      return git;
    };
    // A HEAD is there: the count is a failure.
    await expect(
      panel({ git: countRefused(said("a1b2c3d4\n")) }).status("t1"),
    ).rejects.toMatchObject({ problem: { code: "git_failed" } });
    // Whether one is there could not be learned either: still a failure, never "no HEAD".
    const unanswered = countRefused({
      ok: false,
      why: "timeout",
      said: "checking what the counts are against (no answer in 60000 ms)",
    });
    await expect(panel({ git: unanswered }).status("t1")).rejects.toMatchObject(
      { problem: { code: "git_failed" } },
    );
  });

  it("reads a detached HEAD as no branch, and an empty grep as no lines", async () => {
    const git = async (
      args: readonly string[],
      what: string,
    ): Promise<GitReply> => {
      const question = asked(args);
      if (question.startsWith("status --porcelain=v1 -z --branch")) {
        return said("## HEAD (no branch)\0?? empty.ts\0");
      }
      // A detached HEAD is a HEAD: nothing tracked changed against it.
      if (question.startsWith("diff --numstat")) {
        return said("");
      }
      if (question.startsWith("grep")) {
        return refused(noMatch(what));
      }
      return refused(`unexpected: ${question}`);
    };
    const status = await panel({ git }).status("t1");
    expect(status.branch).toBeNull();
    expect(status.changes).toEqual([
      {
        path: "empty.ts",
        from: null,
        change: "untracked",
        staged: false,
        plus: 0,
        minus: 0,
      },
    ]);
  });

  it("lists at most a thousand changes and says there were more", async () => {
    const many = Array.from({ length: 1005 }, (_, at) => `?? f${at}.ts`).join(
      "\0",
    );
    const git = async (args: readonly string[]): Promise<GitReply> => {
      const question = asked(args);
      if (question.startsWith("status --porcelain=v1 -z --branch")) {
        return said(`## main\0${many}\0`);
      }
      if (question.startsWith("diff --numstat")) {
        return said("");
      }
      if (question.startsWith("grep")) {
        return said("");
      }
      return refused(`unexpected: ${question}`);
    };
    const status = await panel({ git }).status("t1");
    expect(status.changes).toHaveLength(1000);
    expect(status.truncated).toBe(true);
  });

  it("counts the lines of many new files a batch of paths at a time", async () => {
    // More than one command line should carry: asked in batches, counted as one.
    const files = Array.from({ length: 95 }, (_, at) => `new/f${at}.txt`);
    const batches: number[] = [];
    const git = async (args: readonly string[]): Promise<GitReply> => {
      const question = asked(args);
      if (question.startsWith("status --porcelain=v1 -z --branch")) {
        return said(`## main\0${files.map((one) => `?? ${one}`).join("\0")}\0`);
      }
      if (question.startsWith("diff --numstat")) {
        return said("");
      }
      if (question.startsWith("grep")) {
        const given = args.slice(args.indexOf("--") + 1);
        batches.push(given.length);
        expect(args).toContain("--count");
        return said(given.map((one) => `${one}\u00002\n`).join(""));
      }
      return refused(`unexpected: ${question}`);
    };
    const status = await panel({ git }).status("t1");
    expect(batches).toEqual([40, 40, 15]);
    expect(status.changes).toHaveLength(95);
    expect(status.changes.every((one) => one.plus === 2)).toBe(true);
    expect(status.plus).toBe(190);
  });

  it("counts the batches that came back when one of them is lost", async () => {
    // Two batches; the first does not come back, and the second is still counted.
    const files = Array.from({ length: 45 }, (_, at) => `f${at}.txt`);
    const git = async (args: readonly string[]): Promise<GitReply> => {
      const question = asked(args);
      if (question.startsWith("status --porcelain=v1 -z --branch")) {
        return said(`## main\0${files.map((one) => `?? ${one}`).join("\0")}\0`);
      }
      if (question.startsWith("diff --numstat")) {
        return said("");
      }
      if (question.startsWith("grep")) {
        const given = args.slice(args.indexOf("--") + 1);
        return given[0] === "f0.txt"
          ? refused("git could not be run: E2BIG")
          : said(given.map((one) => `${one}\u00001\n`).join(""));
      }
      return refused(`unexpected: ${question}`);
    };
    const status = await panel({ git }).status("t1");
    // The first forty read as uncounted, and are still listed.
    expect(status.changes.slice(0, 40).every((one) => one.plus === 0)).toBe(
      true,
    );
    expect(status.changes.slice(40).map((one) => one.plus)).toEqual(
      files.slice(40).map(() => 1),
    );
  });
});

describe("one file's diff", () => {
  /** As git writes it: ended by a newline, and with its own note under the last line. */
  const MODIFIED = `${[
    "diff --git a/a.txt b/a.txt",
    "index c0d0fb4..8792505 100644",
    "--- a/a.txt",
    "+++ b/a.txt",
    "@@ -1,2 +1,3 @@ the first lines",
    " line1",
    "-line2",
    "+line2 changed",
    "+line3",
    String.raw`\ No newline at end of file`,
  ].join("\n")}\n`;

  it("reads the hunks of a modified file, with their heading and their counts", async () => {
    const git = async (args: readonly string[]): Promise<GitReply> => {
      const question = asked(args);
      if (question.startsWith("diff --no-renames")) {
        return said(MODIFIED);
      }
      return refused(`unexpected: ${question}`);
    };
    const diff = await panel({ git }).diff("t1", "a.txt");
    expect(diff.change).toBe("modified");
    expect(diff.from).toBeNull();
    expect(diff.binary).toBe(false);
    expect(diff.truncated).toBe(false);
    expect(diff.plus).toBe(2);
    expect(diff.minus).toBe(1);
    expect(diff.hunks).toEqual([
      {
        oldStart: 1,
        oldLines: 2,
        newStart: 1,
        newLines: 3,
        heading: "the first lines",
        lines: [
          { kind: "context", text: "line1" },
          { kind: "del", text: "line2" },
          { kind: "add", text: "line2 changed" },
          { kind: "add", text: "line3" },
        ],
      },
    ]);
  });

  it("reads a rename as the taking-away of where it came from with the adding of where it is", async () => {
    const git = async (args: readonly string[]): Promise<GitReply> => {
      const question = asked(args);
      if (!question.startsWith("diff --no-renames")) {
        return refused(`unexpected: ${question}`);
      }
      expect(question.endsWith("-- old.ts moved.ts")).toBe(true);
      return said(
        [
          "diff --git a/old.ts b/old.ts",
          "index 1..2 100644",
          "--- a/old.ts",
          "+++ /dev/null",
          "@@ -1,1 +0,0 @@",
          "-was here",
          "diff --git a/moved.ts b/moved.ts",
          "index 3..4 100644",
          "--- /dev/null",
          "+++ b/moved.ts",
          "@@ -0,0 +1,1 @@",
          "+is here",
        ].join("\n"),
      );
    };
    const diff = await panel({ git }).diff("t1", "moved.ts", "old.ts");
    expect(diff.change).toBe("renamed");
    expect(diff.from).toBe("old.ts");
    expect(diff.plus).toBe(1);
    expect(diff.minus).toBe(1);
    expect(diff.hunks).toHaveLength(2);
  });

  it("reads a file new to git as all-added, from its own words", async () => {
    const git = async (args: readonly string[]): Promise<GitReply> => {
      const question = asked(args);
      if (question.startsWith("diff --no-renames")) {
        return said("");
      }
      if (question.startsWith("status --porcelain=v1 -z --")) {
        return said("?? new.ts\0");
      }
      return refused(`unexpected: ${question}`);
    };
    const diff = await panel({
      git,
      read: async (path) =>
        path === "/ws/new.ts" ? Buffer.from("one\ntwo\n") : null,
    }).diff("t1", "new.ts");
    expect(diff.change).toBe("untracked");
    expect(diff.hunks).toEqual([
      {
        oldStart: 0,
        oldLines: 0,
        newStart: 1,
        newLines: 2,
        heading: "",
        lines: [
          { kind: "add", text: "one" },
          { kind: "add", text: "two" },
        ],
      },
    ]);
  });

  it("says a file of bytes is one", async () => {
    const git = async (args: readonly string[]): Promise<GitReply> => {
      const question = asked(args);
      if (question.startsWith("diff --no-renames")) {
        return said(
          [
            "diff --git a/bin.dat b/bin.dat",
            "index 1..2 100644",
            "Binary files a/bin.dat and b/bin.dat differ",
          ].join("\n"),
        );
      }
      return refused(`unexpected: ${question}`);
    };
    const diff = await panel({ git }).diff("t1", "bin.dat");
    expect(diff.binary).toBe(true);
    expect(diff.hunks).toEqual([]);
    expect(diff.plus).toBe(-1);
  });

  it("refuses a path that is not inside the workspace", async () => {
    await expect(panel({}).diff("t1", "/etc/passwd")).rejects.toMatchObject({
      problem: { code: "bad_path" },
    });
    await expect(panel({}).diff("t1", "../out")).rejects.toMatchObject({
      problem: { code: "bad_path" },
    });
    await expect(panel({}).file("t1", "a/../b")).rejects.toMatchObject({
      problem: { code: "bad_path" },
    });
  });
});

describe("one file's words", () => {
  it("reads this machine's own file as it is, and cuts what cannot be read whole", async () => {
    const long = "x".repeat(2500);
    const read = panel({
      read: async (path) =>
        path === "/ws/a.ts" ? Buffer.from(`one\n${long}\nthree\n`) : null,
    });
    const file = await read.file("t1", "a.ts");
    expect(file.kind).toBe("text");
    expect(file.truncated).toBe(true);
    expect(file.lines).toEqual(["one", "x".repeat(2000), "three"]);
  });

  it("reads a file of bytes as binary, and none at the path as missing", async () => {
    const read = panel({
      read: async (path) =>
        path === "/ws/b.dat" ? Buffer.from([0, 1, 2, 0]) : null,
    });
    expect(await read.file("t1", "b.dat")).toMatchObject({ kind: "binary" });
    expect(await read.file("t1", "nope.ts")).toMatchObject({
      kind: "missing",
    });
  });

  it("says of a file that is there and cannot be read that it could not be, and not that nothing is there", async () => {
    const said: string[] = [];
    const denied = Object.assign(
      new Error("EACCES: permission denied, open '/ws/locked.ts'"),
      { code: "EACCES" },
    );
    const read = panel({
      warn: (line) => {
        said.push(line);
      },
      read: async (path) => {
        if (path === "/ws/locked.ts") {
          throw denied;
        }
        return null;
      },
    });
    // The same word the machines that read whole snapshots give (`workspace-file.ts`): the page
    // says the file could not be read, where `missing` would say it was deleted.
    await expect(read.file("t1", "locked.ts")).rejects.toMatchObject({
      problem: { code: "file_io" },
    });
    expect(said).toEqual([
      "[taskWorkspace] reading locked.ts: EACCES: permission denied, open '/ws/locked.ts'",
    ]);
    expect(await read.file("t1", "gone.ts")).toMatchObject({ kind: "missing" });
  });

  it("reads the disk itself: a file, none, and a place that cannot be read as one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-words-"));
    const said: string[] = [];
    try {
      writeFileSync(join(dir, "a.ts"), "one\n");
      // Where a file is asked for, a folder: there, and not a file to read.
      mkdirSync(join(dir, "folder"));
      const where = {
        path: dir,
        local: true,
        warn: (line: string) => said.push(line),
      } as unknown as Checkout;
      expect(await readWorkspaceFile(where, "a.ts")).toEqual({
        kind: "text",
        lines: ["one"],
        truncated: false,
      });
      expect(await readWorkspaceFile(where, "gone.ts")).toEqual({
        kind: "missing",
      });
      await expect(readWorkspaceFile(where, "folder")).rejects.toMatchObject({
        problem: { code: "file_io" },
      });
      expect(said).toHaveLength(1);
      expect(said[0]).toContain("folder");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads a machine reached over SSH by its grep, and settles its silences", async () => {
    // The same panel, on a project that is not this host's machine.
    const ssh = new TaskWorkspace({
      tasks: () => TASKS,
      projects: () => [
        {
          id: "p1",
          machineId: "m2",
          name: "P1",
          kind: "project",
          archived: false,
          directories: [{ ...DIRECTORY, machineId: "m2", path: "/ws" }],
          primary: { ...DIRECTORY, machineId: "m2", path: "/ws" },
        },
      ],
      machineOf: machineOf(async (args, cwd, what) => {
        expect(cwd).toBe("/ws");
        const question = asked(args);
        if (question.startsWith("grep")) {
          return refused(noMatch(what));
        }
        if (question === "rev-parse --is-inside-work-tree") {
          return said("true\n");
        }
        if (question.startsWith("status --porcelain=v1 -z --")) {
          return said("?? empty.ts\0");
        }
        if (question.startsWith("ls-files")) {
          return said("");
        }
        return refused(`unexpected: ${question}`);
      }),
      primaryId: "m1",
      warn: () => undefined,
    });
    expect(await ssh.file("t1", "empty.ts")).toMatchObject({
      kind: "text",
      lines: [],
    });
    expect(await ssh.file("t1", "gone.ts")).toMatchObject({
      kind: "missing",
    });
  });
});

/** The git of a folder that is no repository: every question of a repository it refuses. */
const noRepository = async (
  _args: readonly string[],
  _cwd: string,
  what: string,
): Promise<GitReply> => refused(`fatal: not a git repository (${what})`);

describe("a folder that is no repository", () => {
  it("is said so by the status, as a place with no branch and nothing changed", async () => {
    const askedFor: string[] = [];
    const git = async (
      args: readonly string[],
      cwd: string,
      what: string,
    ): Promise<GitReply> => {
      askedFor.push(asked(args));
      return noRepository(args, cwd, what);
    };
    expect(await panel({ git }).status("t1")).toEqual({
      isGit: false,
      branch: null,
      path: "/ws",
      changes: [],
      plus: 0,
      minus: 0,
      truncated: false,
    });
    // The status could not be read, and git was asked once whether there is a repository to
    // read: that it is not one is an answer, not a failure.
    expect(askedFor).toEqual([
      "status --porcelain=v1 -z --branch --untracked-files=all -- .",
      "rev-parse --is-inside-work-tree",
    ]);
  });

  it("is not the reason where a repository's status could not be read", async () => {
    const broken = async (
      args: readonly string[],
      _cwd: string,
    ): Promise<GitReply> =>
      asked(args) === "rev-parse --is-inside-work-tree"
        ? said("true\n")
        : refused("fatal: index file corrupt");
    await expect(panel({ git: broken }).status("t1")).rejects.toMatchObject({
      problem: { code: "git_failed" },
    });
  });

  it("has its files walked and read all the same, and no diff and no commit", async () => {
    const askedFor: string[] = [];
    const git = async (
      args: readonly string[],
      cwd: string,
      what: string,
    ): Promise<GitReply> => {
      askedFor.push(asked(args));
      return noRepository(args, cwd, what);
    };
    const here = panel({
      git,
      files: async () => ({ files: ["notes.md"], truncated: false }),
      read: async () => Buffer.from("words\n"),
    });
    expect(await here.tree("t1")).toEqual({
      files: ["notes.md"],
      truncated: false,
    });
    expect(await here.file("t1", "notes.md")).toEqual({
      path: "notes.md",
      kind: "text",
      lines: ["words"],
      truncated: false,
    });
    // Nothing was asked of git for either.
    expect(askedFor).toEqual([]);
    await expect(here.diff("t1", "notes.md")).rejects.toMatchObject({
      problem: { code: "not_a_repository" },
    });
    // Nothing is staged for a commit: git is asked whether there is a repository, once.
    askedFor.length = 0;
    await expect(here.commit("t1", "words")).rejects.toMatchObject({
      problem: { code: "not_a_repository" },
    });
    expect(askedFor).toEqual(["rev-parse --is-inside-work-tree"]);
  });

  it("over SSH reads grep's silence as an empty file, as git knows nothing of any path there", async () => {
    const askedFor: string[] = [];
    const ssh = new TaskWorkspace({
      tasks: () => TASKS,
      projects: () => [
        {
          id: "p1",
          machineId: "m2",
          name: "P1",
          kind: "project",
          archived: false,
          directories: [{ ...DIRECTORY, machineId: "m2", path: "/ws" }],
          primary: { ...DIRECTORY, machineId: "m2", path: "/ws" },
        },
      ],
      machineOf: machineOf(async (args, cwd, what) => {
        askedFor.push(asked(args));
        // Grep is git's own and no repository's: it reads the file, and says nothing of an
        // empty one.
        if (asked(args).startsWith("grep")) {
          return refused(noMatch(what));
        }
        return noRepository(args, cwd, what);
      }),
      primaryId: "m1",
      warn: () => undefined,
    });
    expect(await ssh.file("t1", "empty.ts")).toMatchObject({
      kind: "text",
      lines: [],
    });
    // The file, and then the one question of whether there is a repository to ask of the path.
    expect(askedFor).toHaveLength(2);
    expect(askedFor[0]).toMatch(/^grep /u);
    expect(askedFor[1]).toBe("rev-parse --is-inside-work-tree");
  });
});

describe("the tree and the commit", () => {
  it("walks the workspace's files on its machine", async () => {
    const walk = panel({
      files: async () => ({ files: ["a.ts", "src/b.ts"], truncated: true }),
    });
    expect(await walk.tree("t1")).toEqual({
      files: ["a.ts", "src/b.ts"],
      truncated: true,
    });
  });

  it("commits everything with the message, and names the commit it made", async () => {
    const askedFor: string[] = [];
    const git = async (args: readonly string[]): Promise<GitReply> => {
      askedFor.push(asked(args));
      const question = asked(args);
      if (question === "rev-parse --is-inside-work-tree") {
        return said("true\n");
      }
      if (question === "add -A") {
        return said("");
      }
      if (question === "status --porcelain=v1 -z") {
        return said("M  a.txt\0A  new.ts\0");
      }
      if (question.startsWith("commit -m")) {
        return said("[main abc1234] the words\n");
      }
      if (question === "rev-parse --short HEAD") {
        return said("abc1234\n");
      }
      return refused(`unexpected: ${question}`);
    };
    const made = await panel({ git }).commit("t1", " the words ");
    expect(made).toEqual({ commit: "abc1234" });
    // Asked that it is a repository, then staged, then asked of the status, then committed,
    // then named.
    expect(askedFor).toEqual([
      "rev-parse --is-inside-work-tree",
      "add -A",
      "status --porcelain=v1 -z",
      "commit -m the words",
      "rev-parse --short HEAD",
    ]);
  });

  it("says when there is nothing to commit, before asking git for one", async () => {
    const askedFor: string[] = [];
    const git = async (args: readonly string[]): Promise<GitReply> => {
      askedFor.push(asked(args));
      const question = asked(args);
      if (question === "rev-parse --is-inside-work-tree") {
        return said("true\n");
      }
      return question === "add -A"
        ? said("")
        : said("## main\nnothing to commit, working tree clean\n");
    };
    await expect(panel({ git }).commit("t1", "x")).rejects.toMatchObject({
      problem: { code: "nothing_to_commit" },
    });
    // Git says so on its standard output, which a failed question does not carry back: the
    // status is what is read, and no commit is asked for.
    expect(askedFor).toEqual([
      "rev-parse --is-inside-work-tree",
      "add -A",
      "status --porcelain=v1 -z",
    ]);
  });

  it("reads a commit that failed without a word as nothing to commit where the status is empty", async () => {
    // What changed left the workspace between the first look and the commit.
    const statuses = ["M  a.txt\0", "## main\0"];
    const git = async (args: readonly string[]): Promise<GitReply> => {
      const question = asked(args);
      if (question === "rev-parse --is-inside-work-tree") {
        return said("true\n");
      }
      if (question === "add -A") {
        return said("");
      }
      if (question === "status --porcelain=v1 -z") {
        return said(statuses.shift() ?? "## main\0");
      }
      if (question.startsWith("commit -m")) {
        return refused("making the commit (exit 1)");
      }
      return refused(`unexpected: ${question}`);
    };
    await expect(panel({ git }).commit("t1", "x")).rejects.toMatchObject({
      problem: { code: "nothing_to_commit" },
    });
    // Where there still is something, the failure is git's.
    const still = async (args: readonly string[]): Promise<GitReply> => {
      const question = asked(args);
      if (question === "rev-parse --is-inside-work-tree") {
        return said("true\n");
      }
      if (question === "add -A") {
        return said("");
      }
      if (question === "status --porcelain=v1 -z") {
        return said("M  a.txt\0");
      }
      if (question.startsWith("commit -m")) {
        return refused("making the commit (exit 1)");
      }
      return refused(`unexpected: ${question}`);
    };
    await expect(panel({ git: still }).commit("t1", "x")).rejects.toMatchObject(
      {
        problem: { code: "git_failed" },
      },
    );
  });

  it("does not treat a hook message as proof that the index is empty", async () => {
    const git = async (args: readonly string[]): Promise<GitReply> => {
      const question = asked(args);
      if (question === "rev-parse --is-inside-work-tree") {
        return said("true\n");
      }
      if (question === "add -A") {
        return said("");
      }
      if (question === "status --porcelain=v1 -z") {
        return said("M  a.txt\0");
      }
      return refused("hook: nothing to commit in the docs directory");
    };
    await expect(panel({ git }).commit("t1", "x")).rejects.toMatchObject({
      problem: { code: "git_failed" },
    });
  });

  it("says when git has no author", async () => {
    const noAuthor = async (args: readonly string[]): Promise<GitReply> => {
      const question = asked(args);
      if (question === "rev-parse --is-inside-work-tree") {
        return said("true\n");
      }
      if (question === "add -A") {
        return said("");
      }
      if (question === "status --porcelain=v1 -z") {
        return said("M  a.txt\0");
      }
      return refused(
        "Author identity unknown\n*** Please tell me who you are.",
      );
    };
    await expect(
      panel({ git: noAuthor }).commit("t1", "x"),
    ).rejects.toMatchObject({ problem: { code: "git_identity_missing" } });
    await expect(panel({}).commit("t1", "  ")).rejects.toMatchObject({
      problem: { code: "empty_message" },
    });
  });
});

describe("where a question is asked", () => {
  it("refuses a task there is not, and one whose workspace is not made yet", async () => {
    const none = new TaskWorkspace({
      tasks: () => TASKS,
      projects: () => [],
      machineOf: machineOf(async () => refused("never asked")),
      primaryId: "m1",
      warn: () => undefined,
    });
    await expect(none.status("nope")).rejects.toMatchObject({
      problem: { code: "no_task" },
    });
    const unmade = new TaskWorkspace({
      tasks: () => [
        {
          id: "t2",
          projectId: "p1",
          workspaceMode: WORKTREE,
          workspaces: [{ directoryId: "p1", path: null }],
        },
      ],
      projects: () => PROJECTS,
      machineOf: machineOf(async () => refused("never asked")),
      primaryId: "m1",
      warn: () => undefined,
    });
    await expect(unmade.status("t2")).rejects.toMatchObject({
      problem: { code: "no_workspace" },
    });
  });

  it("reads a task that works in `local` in the project's own directory", async () => {
    const local = new TaskWorkspace({
      tasks: () => [
        {
          id: "t4",
          projectId: "p1",
          workspaceMode: "local",
          // No run wrote a path down: there is no worktree to write down.
          workspaces: [{ directoryId: "p1", path: null }],
        },
      ],
      projects: () => PROJECTS,
      machineOf: machineOf(async (args, cwd) => {
        expect(cwd).toBe("/proj");
        const question = asked(args);
        if (question.startsWith("status --porcelain=v1 -z --branch")) {
          return said("## main\0");
        }
        if (question.startsWith("diff --numstat")) {
          return said("");
        }
        return refused(`unexpected: ${question}`);
      }),
      primaryId: "m1",
      warn: () => undefined,
    });
    expect(await local.status("t4")).toMatchObject({
      branch: "main",
      path: "/proj",
    });
  });

  it("refuses a task of `local` whose project is gone", async () => {
    const local = new TaskWorkspace({
      tasks: () => [
        {
          id: "t5",
          projectId: null,
          workspaceMode: "local",
          workspaces: [],
        },
      ],
      projects: () => PROJECTS,
      machineOf: machineOf(async () => refused("never asked")),
      primaryId: "m1",
      warn: () => undefined,
    });
    await expect(local.status("t5")).rejects.toMatchObject({
      problem: { code: "no_workspace" },
    });
  });

  it("names the project's workspace that was asked for", async () => {
    const both = new TaskWorkspace({
      tasks: () => [
        {
          id: "t3",
          projectId: "p1",
          workspaceMode: WORKTREE,
          workspaces: [
            { directoryId: "p1", path: null },
            { directoryId: "p2", path: "/ws-p2" },
          ],
        },
      ],
      // Both directories are the task's own project's: a task works in directories of one.
      projects: () => [
        {
          ...expectPresent(PROJECTS[0]),
          directories: [
            DIRECTORY,
            { ...DIRECTORY, id: "p2", path: "/proj-p2" },
          ],
        },
      ],
      machineOf: machineOf(async (args) => {
        const question = asked(args);
        if (question.startsWith("status --porcelain=v1 -z --branch")) {
          return said("## other\0");
        }
        if (question.startsWith("diff --numstat")) {
          return said("");
        }
        return refused(`unexpected: ${question}`);
      }),
      primaryId: "m1",
      warn: () => undefined,
    });
    expect(await both.status("t3", "p2")).toMatchObject({
      branch: "other",
      path: "/ws-p2",
    });
    await expect(both.status("t3", "p1")).rejects.toMatchObject({
      problem: { code: "no_workspace" },
    });
  });
});
