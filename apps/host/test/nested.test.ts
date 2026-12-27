/*
 * The repositories inside a directory (`nested.ts`, after orca's scan before an import): where
 * the walk goes and where it does not, and what it says when it stopped; and `projects.scanNested`
 * on the wire for this machine. The repositories are real git where git's own doing matters (a
 * checkout, a linked worktree, a bare one), and elsewhere what git leaves in a checkout, made by
 * hand: the walk reads the markers and never asks git. An SSH host's folders are `ssh.test.ts`'s.
 */
import type { NestedScan, ProjectResults } from "@yuki/client-contracts";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_REPOSITORIES, scanNested } from "@yuki/reposcan";
import { CLAUDE, refused, registryOf, World } from "./world";

const WHO = ["-c", "user.name=Tests", "-c", "user.email=tests@example.invalid"];
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-C", cwd, ...WHO, ...args], { encoding: "utf8" });

/** A repository with one commit on `main`: git's own doing, markers and all. */
function repository(dir: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "--quiet", "-b", "main");
  writeFileSync(join(dir, "README.md"), "# Repo\n");
  git(dir, "add", ".");
  git(dir, "commit", "--quiet", "-m", "First");
}

/** What git leaves in a checkout, made by hand: a repository as the markers read one, for the many a test needs. */
function marked(dir: string): void {
  mkdirSync(join(dir, ".git", "objects"), { recursive: true });
  mkdirSync(join(dir, ".git", "refs"));
  writeFileSync(join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
}

/** Directories under `root`. */
const make = (root: string, paths: string[]): void => {
  for (const path of paths) {
    mkdirSync(join(root, path), { recursive: true });
  }
};

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A directory of the test's own, as the machine spells it (a temporary directory may be reached through a link). */
function yard(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "yuki-nested-")));
  made.push(dir);
  return dir;
}

/** The repositories a scan names, by where they are under `root`. */
const under = (root: string, found: NestedScan): string[] =>
  found.repositories.map((one) => one.path.slice(root.length + 1));

describe("the repositories inside a directory", () => {
  it("finds them breadth-first and by name, and says when it saw everything", async () => {
    const root = yard();
    make(root, ["apps", "docs", "libs", "aaa"]);
    repository(join(root, "apps", "web"));
    repository(join(root, "apps", "api"));
    marked(join(root, "libs", "util"));
    marked(join(root, "libs", "core"));
    marked(join(root, "aaa", "deep"));
    marked(join(root, "zzz"));
    // Files are nothing to the walk.
    writeFileSync(join(root, "README.md"), "");
    writeFileSync(join(root, "libs", "README.md"), "");
    const found = await scanNested(root);
    // What lies directly under the directory asked of comes before what is deeper, whatever
    // its name; one depth is read folder by folder, by name, and within a folder by name.
    expect(found).toEqual({
      itself: false,
      truncated: false,
      repositories: [
        { path: join(root, "zzz"), name: "zzz" },
        { path: join(root, "aaa", "deep"), name: "deep" },
        { path: join(root, "apps", "api"), name: "api" },
        { path: join(root, "apps", "web"), name: "web" },
        { path: join(root, "libs", "core"), name: "core" },
        { path: join(root, "libs", "util"), name: "util" },
      ],
    });
  });

  it("says so when the directory itself is in a repository, and looks at nothing below it", async () => {
    const root = yard();
    repository(root);
    marked(join(root, "tools", "devkit"));
    marked(join(root, "vendor", "dep"));
    expect(await scanNested(root)).toEqual({
      itself: true,
      repositories: [],
      truncated: false,
    });
    // A directory inside the work tree, with a marker of its own below it: the work tree is the
    // project, whichever of its directories was chosen.
    make(root, ["packages/ui"]);
    marked(join(root, "packages", "ui", "sub"));
    expect(await scanNested(join(root, "packages", "ui"))).toMatchObject({
      itself: true,
      repositories: [],
    });
    // A bare repository is one too, as its own root.
    mkdirSync(join(root, "bare.git"), { recursive: true });
    git(join(root, "bare.git"), "init", "--quiet", "--bare");
    expect(await scanNested(join(root, "bare.git"))).toMatchObject({
      itself: true,
    });
  });

  it("does not look inside a repository for others, and knows a linked worktree and a bare one", async () => {
    const root = yard();
    repository(join(root, "app"));
    // What a repository holds is its own to manage: not projects by way of this scan.
    marked(join(root, "app", "vendor", "dep"));
    repository(join(root, "app", "tools", "devkit"));
    // A linked worktree's `.git` is a file naming the git directory: a repository by its markers.
    git(
      join(root, "app"),
      "worktree",
      "add",
      "--quiet",
      "-b",
      "side",
      join(root, "wt"),
    );
    mkdirSync(join(root, "bare.git"), { recursive: true });
    git(join(root, "bare.git"), "init", "--quiet", "--bare");
    // A `.git` that is not a repository's: an empty directory somebody left, and a file naming
    // a git directory that is not there. Neither is a repository, and both are looked into.
    make(root, ["hollow/.git", "hollow/src"]);
    mkdirSync(join(root, "dangling"), { recursive: true });
    writeFileSync(
      join(root, "dangling", ".git"),
      "gitdir: ../nowhere/modules/thing\n",
    );
    const found = await scanNested(root);
    expect(under(root, found)).toEqual(["app", "bare.git", "wt"]);
    // Nothing of the rest stopped the walk: `hollow/src` was read and is empty, and that is all.
    expect(found.truncated).toBe(false);
  });

  it("follows no link, and passes over what a project holds without being one", async () => {
    const root = yard();
    const beside = yard();
    // A link to a repository is not one, and a link to a folder is not looked into: the folder
    // itself is, and what is in it is found once, there.
    repository(join(beside, "real"));
    marked(join(root, "actual", "inner"));
    symlinkSync(join(beside, "real"), join(root, "link-to-real"));
    symlinkSync(join(root, "actual"), join(root, "link-to-actual"));
    // A hidden directory is looked into directly under the one asked of, and nowhere deeper.
    marked(join(root, ".dotfiles"));
    marked(join(root, "tools", ".hidden-repo"));
    make(root, ["tools/.h"]);
    marked(join(root, "tools", ".h", "inner"));
    // Never looked into: what a project holds without being it, and a version control's own.
    make(root, ["site"]);
    for (const name of ["node_modules/thing", "dist/x", "build/b", ".next/n"]) {
      marked(join(root, "site", name));
    }
    make(root, ["site/src/lib"]);
    marked(join(root, "site", "src", "lib"));
    make(root, ["site/src/vendor"]);
    marked(join(root, "site", "src", "vendor", "dep"));
    make(root, ["elsewhere/.svn"]);
    marked(join(root, "elsewhere", ".svn"));
    make(root, ["elsewhere/CVS"]);
    marked(join(root, "elsewhere", "CVS"));
    const found = await scanNested(root);
    expect(under(root, found)).toEqual([
      ".dotfiles",
      "actual/inner",
      "site/src/lib",
    ]);
    // What was passed over was not left for the depth either: the walk read all that it reads.
    expect(found.truncated).toBe(false);
    // The directory asked of, reached through a link, is that directory, spelled as it was chosen.
    expect(under(root, await scanNested(join(root, "link-to-actual")))).toEqual(
      ["link-to-actual/inner"],
    );
  });

  it("passes over the macOS Library on a Mac, as the search does, and not on another system", async () => {
    const root = yard();
    make(root, ["Library/Application Support"]);
    marked(join(root, "Library", "Application Support", "thing"));
    marked(join(root, "code", "library-systems"));
    expect(under(root, await scanNested(root, "darwin"))).toEqual([
      "code/library-systems",
    ]);
    expect(under(root, await scanNested(root, "linux"))).toEqual([
      "code/library-systems",
      "Library/Application Support/thing",
    ]);
  });

  it("reads to the third directory below, and says when its depth stopped it", async () => {
    const root = yard();
    // Four below: in the third directory, which is read.
    make(root, ["a/b/c/d"]);
    marked(join(root, "a/b/c/d"));
    // Five below: in a directory the walk does not open, which was left so.
    make(root, ["a/b/c/e/f"]);
    marked(join(root, "a/b/c/e/f"));
    expect(await scanNested(root)).toEqual({
      itself: false,
      truncated: true,
      repositories: [{ path: join(root, "a/b/c/d"), name: "d" }],
    });
    // Nothing left below the deepest it reads: it saw everything, whatever the depth.
    const shallow = yard();
    make(shallow, ["a/b/c/d", "x/y"]);
    marked(join(shallow, "a/b/c/d"));
    marked(join(shallow, "x/y"));
    expect(await scanNested(shallow)).toMatchObject({
      truncated: false,
      repositories: [
        { path: join(shallow, "x/y"), name: "y" },
        { path: join(shallow, "a/b/c/d"), name: "d" },
      ],
    });
    // A plain directory at the deepest it reads is left unopened, and said so, though nothing
    // is in it: the walk cannot know that without opening it.
    const plain = yard();
    make(plain, ["p/q/r/s"]);
    expect(await scanNested(plain)).toEqual({
      itself: false,
      repositories: [],
      truncated: true,
    });
  });

  it("stops at the hundredth repository, and says so when something was left", async () => {
    const names = (dir: string, count: number): void => {
      for (let at = 0; at < count; at += 1) {
        marked(join(dir, `r${String(at).padStart(3, "0")}`));
      }
    };
    // One more than the walk names.
    const many = yard();
    names(many, MAX_REPOSITORIES + 1);
    const found = await scanNested(many);
    expect(found.repositories).toHaveLength(MAX_REPOSITORIES);
    expect(found.repositories.at(-1)?.name).toBe("r099");
    expect(found.truncated).toBe(true);
    // Exactly a hundred, and nothing else to open: everything was seen.
    const exact = yard();
    names(exact, MAX_REPOSITORIES);
    expect(await scanNested(exact)).toMatchObject({
      truncated: false,
      repositories: expect.arrayContaining([
        expect.objectContaining({ name: "r099" }),
      ]),
    });
    expect((await scanNested(exact)).repositories).toHaveLength(
      MAX_REPOSITORIES,
    );
    // A hundred and then a folder: the folder was left unopened, and what is in it is not named.
    const then = yard();
    names(then, MAX_REPOSITORIES);
    make(then, ["zzz"]);
    marked(join(then, "zzz", "one-more"));
    const stopped = await scanNested(then);
    expect(stopped.repositories).toHaveLength(MAX_REPOSITORIES);
    expect(stopped.repositories.map((one) => one.name)).not.toContain(
      "one-more",
    );
    expect(stopped.truncated).toBe(true);
    // The count is the walk's, not a folder's: what is found first is kept, at whatever depth.
    const deep = yard();
    make(deep, ["aaa"]);
    names(deep, MAX_REPOSITORIES - 1);
    marked(join(deep, "aaa/x"));
    marked(join(deep, "aaa/y"));
    const breadth = await scanNested(deep);
    expect(breadth.repositories).toHaveLength(MAX_REPOSITORIES);
    expect(under(deep, breadth).slice(-2)).toEqual(["r098", "aaa/x"]);
    expect(breadth.truncated).toBe(true);
  });
});

describe("projects.scanNested", () => {
  it("is asked of a path by this machine's rules, and of no machine that is not one", async () => {
    const world = await World.start({ runtimes: registryOf(CLAUDE) });
    const root = yard();
    try {
      make(root, ["apps", "docs"]);
      repository(join(root, "apps", "web"));
      marked(join(root, "apps", "api"));
      const scan = (args: Record<string, unknown>) =>
        world.call<ProjectResults["scanNested"]>(
          "projects",
          "scanNested",
          args,
        );
      expect(await scan({ path: join(root, "apps") })).toEqual({
        itself: false,
        truncated: false,
        repositories: [
          { path: join(root, "apps", "api"), name: "api" },
          { path: join(root, "apps", "web"), name: "web" },
        ],
      });
      // Dots and a trailing slash are read by the rules, as every path is.
      expect(
        await scan({ path: `${join(root, "apps", "..", "docs")}/` }),
      ).toEqual({ itself: false, truncated: false, repositories: [] });
      // The directory has to be one.
      await refused(scan({ path: "relative/thing" }), "not_absolute");
      await refused(scan({ path: join(root, "nope") }), "not_found");
      writeFileSync(join(root, "file.txt"), "");
      await refused(scan({ path: join(root, "file.txt") }), "not_directory");
      await refused(
        scan({ path: root, machineId: "no-such-machine" }),
        "unknown_machine",
      );
    } finally {
      await world.stop();
    }
  });
});
