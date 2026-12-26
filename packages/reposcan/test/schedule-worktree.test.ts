import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { createScheduleWorktree, gitEnv } from "../src";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "yuki-schedule-checkout-"));
  onTestFinished(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const cwd = join(root, "repo");
  const worktreeRoot = join(root, "schedule-worktrees");
  const runId = "a1b2c3d4-5678-4000-9000-aaaaaaaaaaaa";
  const target = join(worktreeRoot, "sched-a1b2c3d4-567");
  mkdirSync(cwd);
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      env: gitEnv(process.env),
      encoding: "utf8",
    });
  git("init", "-q");
  const commit = () =>
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "initial",
    );
  return {
    input: {
      cwd,
      worktreeRoot,
      runId,
      env: { ...process.env, GIT_DIR: join(root, "wrong") },
    },
    commit,
    target,
  };
}

it("cleans a temporary checkout once, even with an inherited repository override", async () => {
  const { input, target, commit } = fixture();
  commit();
  const tree = await createScheduleWorktree(input);
  expect(tree.cwd).toBe(target);
  expect(existsSync(join(tree.cwd, ".git"))).toBe(true);
  writeFileSync(join(tree.cwd, "temporary"), "output");
  await tree.cleanup();
  expect(existsSync(target)).toBe(false);
  mkdirSync(target);
  await tree.cleanup();
  expect(existsSync(target)).toBe(true);
});

it("leaves a replacement directory intact when the original checkout was moved", async () => {
  const { input, target, commit } = fixture();
  commit();
  const tree = await createScheduleWorktree(input);
  renameSync(tree.cwd, `${target}-moved`);
  mkdirSync(target);
  const draft = join(target, "draft.txt");
  writeFileSync(draft, "keep me");
  await tree.cleanup();
  expect(readFileSync(draft, "utf8")).toBe("keep me");
});

it.each([false, true])(
  "releases its reservation on unborn HEAD (remote %s)",
  async (remote) => {
    const { input, target } = fixture();
    await expect(createScheduleWorktree({ ...input, remote })).rejects.toThrow(
      /failed to create isolated git worktree/iu,
    );
    expect(existsSync(target)).toBe(false);
  },
);
