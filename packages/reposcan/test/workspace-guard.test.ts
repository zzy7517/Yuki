import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { captureSnapshot, verifyAndRestoreIfMutated } from "../src";

it("restores HEAD, staged and raw worktree bytes, retaining untracked files and ignoring caches", async () => {
  const repo = mkdtempSync(join(tmpdir(), "bug-review-"));
  const path = join(repo, "linked");
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@example.invalid",
        ...args,
      ],
      { cwd: path, encoding: "utf8" },
    ).trim();
  try {
    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", [
      "-C",
      repo,
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "root",
      "--allow-empty",
    ]);
    execFileSync("git", ["-C", repo, "worktree", "add", "-qb", "worker", path]);
    const write = (name: string, body: string) => {
      writeFileSync(join(path, name), body);
    };
    write(".gitignore", "cache\n");
    write(".gitattributes", "*.txt text eol=lf\n");
    write("a.txt", "staged\n");
    git("add", "-A");
    write("a.txt", "unstaged\r\n");
    write("cache", "ignored");
    write("new", "untracked");
    const before = await captureSnapshot(path);
    expect(await verifyAndRestoreIfMutated(path, before)).toBe(false);
    // Siblings share the same Git object store. Even a valid tree and index
    // from another linked checkout must not be applied to this one.
    const other = join(repo, "sibling");
    git("worktree", "add", "-qb", "other", other);
    writeFileSync(join(other, "keep"), "independent");
    await expect(verifyAndRestoreIfMutated(other, before)).rejects.toThrow(
      /different worktree/u,
    );
    expect(readFileSync(join(other, "keep"), "utf8")).toBe("independent");
    expect(git("-C", other, "branch", "--show-current")).toBe("other");
    git("switch", "-qc", "elsewhere");
    write("a.txt", "changed");
    rmSync(join(path, "new"));
    git("add", "-A");
    git("commit", "-qm", "unexpected");
    write("trash", "left over");
    write(".gitignore", "hidden\n");
    write("hidden", "masked by changed rules");
    expect(await verifyAndRestoreIfMutated(path, before)).toBe(true);
    expect(git("branch", "--show-current")).toBe("worker");
    expect(git("show", ":a.txt")).toBe("staged");
    expect(readFileSync(join(path, "a.txt"), "utf8")).toBe("unstaged\r\n");
    expect(readFileSync(join(path, "new"), "utf8")).toBe("untracked");
    expect(existsSync(join(path, "trash"))).toBe(false);
    expect(existsSync(join(path, "hidden"))).toBe(false);
    expect(existsSync(join(path, "cache"))).toBe(true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
