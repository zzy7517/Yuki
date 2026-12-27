/*
 * What a directory is to git (`git.ts`), asked of the machine's own git over real repositories in
 * temporary directories: a directory in no work tree, one inside a work tree, a bare repository, a
 * linked worktree, paths with spaces and other alphabets in them. What the markers say when git
 * cannot be asked. How a path is spelled for a comparison. And how git is run: with an
 * environment of its own, and stopped with what it started.
 */
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { compareKey, inspect, pathKeys, runGit } from "../src/git";

const WHO = ["-c", "user.name=Tests", "-c", "user.email=tests@example.invalid"];
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-C", cwd, ...WHO, ...args], {
    encoding: "utf8",
  }).trim();
/** A directory for the test, with a repository in it that has one commit. */
function repository(dir: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "--quiet", "-b", "main");
  writeFileSync(join(dir, "README.md"), "# Repo\n");
  git(dir, "add", ".");
  git(dir, "commit", "--quiet", "-m", "First");
}
/** A program that stands in for git, doing what its lines say. */
function standingGit(dir: string, name: string, script: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o755);
  return path;
}
const NO_GIT = join(tmpdir(), "no-such-git", "git");
/** Whether a process is still there. */
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const saved = { ...process.env };
afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in saved)) delete process.env[key];
  }
  Object.assign(process.env, saved);
});

describe("what a directory is to git", () => {
  it("a directory in no work tree is no repository, and a missing one is none either", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-git-"));
    try {
      const plain = join(dir, "plain");
      mkdirSync(plain);
      expect(await inspect(plain)).toEqual({
        repository: false,
        root: null,
        mainCheckout: null,
        asked: true,
      });
      expect(await inspect(join(dir, "not-there"))).toMatchObject({
        repository: false,
        asked: true,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a directory inside a work tree is its root's, as git names the root", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-git-"));
    try {
      const code = join(dir, "code");
      repository(code);
      const inside = join(code, "packages", "ui");
      mkdirSync(inside, { recursive: true });
      const expected = {
        repository: true,
        root: realpathSync(code),
        mainCheckout: null,
        asked: true,
      };
      expect(await inspect(inside)).toEqual(expected);
      expect(await inspect(code)).toEqual(expected);
      // Inside the `.git` is not inside the work tree.
      expect(await inspect(join(code, ".git", "objects"))).toMatchObject({
        repository: false,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a bare repository is its own root, with no work tree above it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-git-"));
    try {
      const bare = join(dir, "toolkit.git");
      mkdirSync(bare);
      git(bare, "init", "--quiet", "--bare");
      expect(await inspect(bare)).toEqual({
        repository: true,
        root: realpathSync(bare),
        mainCheckout: null,
        asked: true,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a linked worktree is its own root, and names the checkout it is of", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-git-"));
    try {
      const code = join(dir, "code");
      repository(code);
      const linked = join(dir, "linked");
      git(code, "worktree", "add", "--quiet", "-b", "side", linked);
      expect(await inspect(linked)).toEqual({
        repository: true,
        root: realpathSync(linked),
        mainCheckout: realpathSync(code),
        asked: true,
      });
      // The checkout itself is no worktree of anything.
      expect(await inspect(code)).toMatchObject({ mainCheckout: null });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a path with spaces and other alphabets in it is answered exactly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-git-"));
    try {
      const notes = join(dir, "my notes 笔记 📗");
      repository(notes);
      const page = join(notes, "第 一 页");
      mkdirSync(page);
      expect(await inspect(page)).toMatchObject({ root: realpathSync(notes) });
      // And git's word for it is a path that opens.
      const { root } = await inspect(page);
      expect(
        root !== null && readFileSync(join(root, "README.md"), "utf8"),
      ).toBe("# Repo\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("what the markers say when git cannot be asked", () => {
  it("a repository is known by its markers, a worktree by its `.git` file, and that nobody answered", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-git-"));
    try {
      const code = join(dir, "code");
      repository(code);
      const linked = join(dir, "linked");
      git(code, "worktree", "add", "--quiet", "-b", "side", linked);
      const plain = join(dir, "plain");
      mkdirSync(plain);
      const inside = join(code, "packages");
      mkdirSync(inside);

      expect(await inspect(inside, NO_GIT)).toEqual({
        repository: true,
        root: code,
        mainCheckout: null,
        asked: false,
      });
      // A linked worktree's root is where its `.git` file is; which checkout it is of, the
      // markers do not say.
      expect(await inspect(linked, NO_GIT)).toEqual({
        repository: true,
        root: linked,
        mainCheckout: null,
        asked: false,
      });
      expect(await inspect(plain, NO_GIT)).toEqual({
        repository: false,
        root: null,
        mainCheckout: null,
        asked: false,
      });
      // A bare repository is known by what it holds.
      const bare = join(dir, "toolkit.git");
      mkdirSync(bare);
      git(bare, "init", "--quiet", "--bare");
      expect(await inspect(bare, NO_GIT)).toMatchObject({
        repository: true,
        root: bare,
        asked: false,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a repository's config is read as git reads it, quotes and comments included", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-git-"));
    try {
      const bare = join(dir, "toolkit.git");
      mkdirSync(bare);
      git(bare, "init", "--quiet", "--bare");
      const config = join(bare, "config");
      // It says, quoted and with a comment after it, that it is a work tree's `.git`: not bare.
      writeFileSync(
        config,
        '[core]\n\tbare = "false" # a work tree\'s, not a repository of its own\n',
      );
      expect(await inspect(bare, NO_GIT)).toMatchObject({
        repository: false,
        asked: false,
      });
      // A `#` within quotes is part of the value, and a value that is not false leaves it bare.
      writeFileSync(config, '[core]\n\tbare = "#yes"\n');
      expect(await inspect(bare, NO_GIT)).toMatchObject({
        repository: true,
        root: bare,
        asked: false,
      });
      // Only the `[core]` section's word counts.
      writeFileSync(config, "[other]\n\tbare = false\n");
      expect(await inspect(bare, NO_GIT)).toMatchObject({
        repository: true,
        asked: false,
      });
      // A quote the config escapes is put back before the value is read (orca's rule):
      // `\"false\"` is `false` between quotes, not a word of its own.
      writeFileSync(config, '[core]\n\tbare = \\"false\\"\n');
      expect(await inspect(bare, NO_GIT)).toMatchObject({
        repository: false,
        asked: false,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("how a path is spelled for a comparison", () => {
  it("as given, and as its links resolve; for one not there yet, by its parent's links", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-git-"));
    try {
      const real = join(dir, "real projects");
      mkdirSync(real);
      const link = join(dir, "link");
      symlinkSync(real, link);
      expect(await pathKeys(link)).toEqual([
        compareKey(link),
        compareKey(real),
      ]);
      expect(await pathKeys(join(link, "Ideas"))).toEqual([
        compareKey(join(link, "Ideas")),
        compareKey(join(real, "Ideas")),
      ]);
      expect(await pathKeys(join(dir, "nowhere", "Ideas"))).toEqual([
        compareKey(join(dir, "nowhere", "Ideas")),
      ]);
      expect(compareKey(`${real}/`)).toBe(compareKey(real));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("how git is run", () => {
  it("with an environment of its own: nothing of another repository, its words in English", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-git-"));
    try {
      const log = join(dir, "env");
      const noted = standingGit(
        dir,
        "git-that-notes",
        `printf '%s|%s|%s|%s|%s|%s|%s|%s\\n' "$LC_ALL" "$LANG" "$GIT_DIR" "$GIT_WORK_TREE" "$GIT_INDEX_FILE" "$GIT_TERMINAL_PROMPT" "$GIT_ASKPASS" "$HOME" > "${log}"\nexit 0`,
      );
      process.env.GIT_DIR = join(dir, "elsewhere", ".git");
      process.env.GIT_WORK_TREE = join(dir, "elsewhere");
      process.env.GIT_INDEX_FILE = join(dir, "elsewhere", "index");
      process.env.LANG = "zh_CN.UTF-8";
      process.env.LC_MESSAGES = "zh_CN.UTF-8";
      process.env.LANGUAGE = "zh";
      process.env.GIT_ASKPASS = join(dir, "asked.sh");
      await runGit(noted, ["rev-parse"], dir);
      const [locale, lang, gitDir, workTree, index, prompt, askpass, home] =
        readFileSync(log, "utf8").trim().split("|");
      expect([locale, lang, gitDir, workTree, index]).toEqual([
        "C",
        "",
        "",
        "",
        "",
      ]);
      // No prompt, and no program to ask with.
      expect([prompt, askpass]).toEqual(["0", ""]);
      // What is not git's business is kept.
      expect(home).toBe(process.env.HOME);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a git that does not answer is stopped with what it started", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-git-"));
    try {
      const pidFile = join(dir, "sleep.pid");
      const hanging = standingGit(
        dir,
        "git-that-hangs",
        `sleep 20 &\necho $! > "${pidFile}"\nsleep 20`,
      );
      const started = Date.now();
      await expect(runGit(hanging, [], dir, 400)).rejects.toMatchObject({
        code: "ETIMEDOUT",
      });
      // Well before the 20 seconds the sleep was given.
      expect(Date.now() - started).toBeLessThan(10_000);
      await new Promise((resolve) => {
        setTimeout(resolve, 300);
      });
      expect(alive(Number(readFileSync(pidFile, "utf8")))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  it("git's own refusal keeps its exit code and what it said, and no git says so", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-git-"));
    try {
      const code = join(dir, "code");
      repository(code);
      await expect(
        runGit("git", ["rev-parse", "--verify", "no-such-ref"], code),
      ).rejects.toMatchObject({
        code: 128,
        // What git said, kept whole for whoever words it.
        stderr: expect.stringContaining("fatal"),
      });
      await expect(
        runGit("git", ["rev-parse", "--is-inside-work-tree"], code),
      ).resolves.toBe("true\n");
      await expect(runGit(NO_GIT, ["rev-parse"], code)).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
