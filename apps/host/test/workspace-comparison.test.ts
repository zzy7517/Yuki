import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, it, expect } from "vitest";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { Settings } from "../src/settings";
import { Store } from "../src/store";
import type { Machine } from "../src/machine-work";
import { TaskWorkspace } from "../src/tasks/task-workspace";
import {
  compareCheckout,
  isValidBranchRef,
} from "../src/tasks/workspace-comparison";
import { gitHere } from "../src/tasks/workspace";

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    "git",
    [
      "-C",
      cwd,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.org",
      ...args,
    ],
    { encoding: "utf8" },
  ).trim();
let root: string, web: string, work: string, api: string;
let db: ReturnType<typeof openDatabase>;
const chat = { conversationId: "portal" };
function start(base?: { baseBranch: string; baseTaskNumber?: number }) {
  db = openDatabase(join(root, "settings.sqlite"));
  applyMigrations(
    db,
    loadMigrations(join(import.meta.dirname, "../src/migrations")),
  );
  const directories = [
    { id: "web", machineId: "local", path: web },
    { id: "api", machineId: "ssh", path: api },
  ];
  return new TaskWorkspace({
    settings: new Settings(new Store(db)),
    tasks: () => [
      {
        id: "task",
        projectId: "portal",
        ...base,
        workspaceMode: "worktree",
        workspaces: [{ directoryId: "web", path: work }],
      },
    ],
    chat: (id) => ({
      projectId: id,
      kind: "group",
      members: ["ada"],
      directoryIds: ["web", "api"],
    }),
    projects: () =>
      ["portal", "other"].map((id) => ({
        id,
        machineId: "local",
        directories,
      })),
    primaryId: "local",
    warn: () => undefined,
    machineOf: () => ({ git: gitHere("git").ask }) as Machine,
  });
}
let panel: TaskWorkspace;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "setsuna-comparison-"));
  web = join(root, "web");
  api = join(root, "api");
  work = join(root, "task");
  for (const dir of [web, api]) {
    git(root, "init", "-q", "-b", "main", dir);
    git(dir, "config", "user.name", "Test");
    git(dir, "config", "user.email", "test@example.org");
    writeFileSync(join(dir, "a"), "first\n");
    writeFileSync(join(dir, "new"), "original\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "base");
    git(dir, "branch", "release");
    git(dir, "remote", "add", "origin", dir);
    git(dir, "fetch", "-q", "origin");
    git(dir, "remote", "set-head", "origin", "main");
  }
  git(web, "worktree", "add", "-qb", "topic", work);
  panel = start();
});
afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});
const status = async (refresh = false) =>
  (await panel.status("task", "web", refresh)).comparison!;
function commit(dir: string, file: string, body: string) {
  writeFileSync(join(dir, file), body + "\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", body);
}
it("persists independent project and directory choices across a SQLite reopen and linked worktrees", async () => {
  expect((await panel.status(chat, "web")).comparison?.state).toBe("same");
  await panel.setComparison(chat, "web", "origin/release");
  await panel.setComparison(chat, "api", "origin/main");
  expect(
    (await panel.status({ conversationId: "other" }, "web")).comparison,
  ).toMatchObject({ custom: false, target: "origin/main" });
  db.close();
  panel = start();
  expect(await status()).toMatchObject({
    custom: true,
    target: "origin/release",
  });
  expect((await panel.status(chat, "api")).comparison).toMatchObject({
    custom: true,
    target: "origin/main",
  });
  await expect(
    panel.setComparison(chat, "web", "--upload-pack=bad"),
  ).rejects.toThrow();
  git(web, "update-ref", "-d", "refs/remotes/origin/release");
  expect(await status()).toMatchObject({
    state: "missing",
    target: "origin/release",
  });
  expect(await status(true)).toMatchObject({
    freshness: "fetched",
    target: "origin/release",
  });
  await panel.setComparison("task", "web");
  expect((await panel.status(chat, "web")).comparison).toMatchObject({
    custom: false,
    target: "origin/main",
  });
  expect(git(work, "branch", "--show-current")).toBe("topic");
  expect(
    git(work, "for-each-ref", "--format=%(upstream)", "refs/heads/topic"),
  ).toBe("");
});
it("separates both diffs of one file, excludes target-only files and verifies a merge even with dirty files", async () => {
  writeFileSync(join(work, "a"), "draft\n");
  expect((await status()).committed?.changes).toEqual([]);
  commit(work, "a", "committed");
  expect((await panel.status("task")).changes).toEqual([]);
  git(work, "mv", "new", "renamed");
  git(work, "commit", "-qm", "rename");
  commit(web, "other", "only on target");
  expect((await status()).state).toBe("ahead");
  const before = await status(true);
  expect(before).toMatchObject({ state: "diverged", freshness: "fetched" });
  expect(before.committed?.changes).toMatchObject([
    { path: "a", plus: 1, minus: 1 },
    { path: "renamed", from: "new", change: "renamed", plus: 0, minus: 0 },
  ]);
  writeFileSync(join(work, "a"), "staged\n");
  git(work, "add", "a");
  writeFileSync(join(work, "a"), "disk\n");
  expect((await panel.status("task")).changes[0]).toMatchObject({
    staged: true,
    unstaged: true,
  });
  const token = before.committed!.snapshot;
  expect(
    (await panel.diff("task", "renamed", undefined, "web", token)).change,
  ).toBe("renamed");
  const read = async (committed?: string) =>
    (
      await panel.diff("task", "a", undefined, "web", committed)
    ).hunks[0]?.lines.map((line) => line.text);
  expect(await read()).toEqual(["committed", "disk"]);
  expect(await read(token)).toEqual(["first", "committed"]);
  git(web, "merge", "-q", "--no-edit", "topic");
  expect(await status(true)).toMatchObject({
    state: "merged",
    committed: { changes: [] },
  });
  await expect(read(token)).rejects.toThrow();
  git(web, "remote", "set-url", "origin", join(root, "offline"));
  expect(await status(true)).toMatchObject({
    freshness: "failed",
    state: "error",
  });
});
it("handles fast forward, empty commits, detached HEAD and disjoint histories", async () => {
  git(work, "commit", "--allow-empty", "-qm", "empty");
  expect(await status()).toMatchObject({
    state: "ahead",
    committed: { changes: [] },
  });
  git(web, "merge", "-q", "--ff-only", "topic");
  expect((await status(true)).state).toBe("merged");
  git(work, "switch", "-q", "--detach");
  expect((await status()).state).toBe("detached");
  git(work, "switch", "-q", "--orphan", "other");
  expect((await status()).state).toBe("unborn");
  commit(work, "file", "unrelated");
  expect((await status()).state).toBe("unrelated");
});
it("treats a squash with an identical tree as a hint only", async () => {
  commit(work, "a", "step one");
  commit(work, "a", "step two");
  git(web, "merge", "--squash", "topic");
  git(web, "commit", "-qm", "squash");
  expect(await status(true)).toMatchObject({
    state: "equivalent",
    committed: { changes: [{ path: "a" }] },
  });
});

it("discovers new choices and refuses to certify a deleted remote tip from stale refs", async () => {
  git(web, "branch", "candidate");
  expect((await status()).branches).not.toContain("origin/candidate");
  expect((await status(true)).branches).toContain("origin/candidate");
  await panel.setComparison("task", "web", "origin/candidate");
  git(web, "branch", "-d", "candidate");
  expect(await status(true)).toMatchObject({
    freshness: "failed",
    state: "error",
    target: "origin/candidate",
  });
});

it("keeps a rebased copy on a diverged target unverified", async () => {
  commit(work, "a", "change");
  git(web, "branch", "copy", "topic");
  commit(web, "other", "target only");
  git(web, "switch", "-q", "copy");
  git(web, "rebase", "-q", "main");
  git(web, "switch", "-q", "main");
  git(web, "merge", "--ff-only", "-q", "copy");
  expect(await status(true)).toMatchObject({
    state: "diverged",
    committed: { changes: [{ path: "a" }] },
  });
});

it("says of branches that merged each other's older tips that no one base is had, and compares nothing", async () => {
  // Each side merged the other before the other's merge existed: two common ancestors, neither
  // an ancestor of the other. A legal history, and not one anything went wrong in.
  commit(work, "a", "on topic");
  commit(web, "other", "on main");
  const onMain = git(web, "rev-parse", "HEAD");
  git(web, "merge", "-q", "--no-edit", "topic");
  git(work, "merge", "-q", "--no-edit", onMain);
  expect(
    git(web, "merge-base", "--all", "main", "topic").split("\n"),
  ).toHaveLength(2);
  const said: string[] = [];
  const crossed = await compareCheckout(
    {
      path: work,
      local: true,
      base: null,
      warn: (message: string) => said.push(message),
      machine: { git: gitHere("git").ask } as Machine,
    },
    "topic",
    undefined,
    true,
  );
  // Not compared, and said why apart from a failure: nothing failed, and a retry changes nothing.
  expect(crossed).toMatchObject({
    state: "error",
    cause: "crossed",
    freshness: "fetched",
    target: "origin/main",
  });
  expect(crossed.committed).toBeUndefined();
  expect(said).toEqual([]);
  // Once one branch has the other's merge, there is one base again, and it is compared.
  git(work, "merge", "-q", "--no-edit", "main");
  const after = await status(true);
  expect(after).toMatchObject({
    state: "ahead",
    committed: { changes: [] },
  });
  expect(after.cause).toBeUndefined();
});

it("says in the log why the branches could not be compared", async () => {
  const said: string[] = [];
  const where = {
    path: work,
    local: true,
    base: null,
    warn: (message: string) => said.push(message),
  };
  const withGit = (git: Machine["git"]) => ({
    ...where,
    machine: { git } as unknown as Machine,
  });
  // A git that answered, and not as asked: its own words, and which question.
  const refused = (saidByGit: string) => ({
    ok: false as const,
    why: "refused" as const,
    said: saidByGit,
  });
  expect(
    await compareCheckout(
      withGit(async () => refused("fatal: not a git repository")),
      null,
      undefined,
      false,
    ),
  ).toMatchObject({ state: "error" });
  expect(said).toEqual([
    "[taskWorkspace] comparing branches: for-each-ref: fatal: not a git repository",
  ]);

  // A machine that could not be asked at all, as one whose connection is gone: what that said.
  said.length = 0;
  expect(
    await compareCheckout(
      withGit(async () => {
        throw new Error("the connection to the machine was lost");
      }),
      null,
      undefined,
      false,
    ),
  ).toMatchObject({ state: "error" });
  expect(said).toEqual([
    "[taskWorkspace] comparing branches: the connection to the machine was lost",
  ]);

  // A refresh whose fetch failed keeps the comparison, and says why it is not fresh.
  said.length = 0;
  const tip = git(web, "rev-parse", "main");
  const refs = [
    `refs/remotes/origin/main\t${tip}\t`,
    `refs/remotes/origin/HEAD\t${tip}\trefs/remotes/origin/main`,
  ].join("\n");
  const asked = async (args: readonly string[]) =>
    args[1] === "fetch"
      ? refused("fatal: unable to access 'origin': Could not resolve host")
      : {
          ok: true as const,
          stdout: args[1] === "remote" ? "origin\n" : `${refs}\n`,
        };
  expect(
    await compareCheckout(withGit(asked), null, undefined, true),
  ).toMatchObject({ freshness: "failed" });
  expect(said).toEqual([
    "[taskWorkspace] comparing branches, fetching: fetch: fatal: unable to access 'origin': Could not resolve host",
  ]);
});

it("fetches remote refs before reading working status and coalesces concurrent remote refreshes", async () => {
  const realGit = gitHere("git").ask;
  let fetches = 0;
  let mutated = false;
  const releases: (() => void)[] = [];
  const fetchStarted = new Promise<void>((resolve) => {
    const delayed = new TaskWorkspace({
      settings: new Settings(new Store(db)),
      tasks: () => [
        {
          id: "task",
          projectId: "portal",
          workspaceMode: "worktree",
          workspaces: [{ directoryId: "web", path: work }],
        },
      ],
      projects: () => [
        {
          id: "portal",
          machineId: "local",
          directories: [{ id: "web", machineId: "local", path: web }],
        },
      ],
      primaryId: "local",
      warn: () => undefined,
      machineOf: () =>
        ({
          git: async (args, cwd, what) => {
            if (args.includes("fetch")) {
              fetches += 1;
              resolve();
              await new Promise<void>((done) => {
                releases.push(done);
              });
              if (!mutated) {
                mutated = true;
                // Simulate a commit + merge landing while the network fetch is in flight.
                git(work, "add", "pending.txt");
                git(work, "commit", "-qm", "land during fetch");
                git(web, "merge", "-q", "--no-edit", "topic");
              }
            }
            return realGit(args, cwd, what);
          },
        }) as Machine,
    });
    panel = delayed;
  });

  writeFileSync(join(work, "pending.txt"), "draft\n");
  const first = panel.status("task", "web", true);
  const second = panel.status("task", "web", true);
  await fetchStarted;
  await new Promise((done) => setTimeout(done, 50));
  for (const done of releases) done();
  const [one, two] = await Promise.all([first, second]);

  expect(fetches).toBe(1);
  for (const answer of [one, two]) {
    expect(answer.changes).toEqual([]);
    expect(answer.comparison).toMatchObject({
      freshness: "fetched",
      state: "merged",
      committed: { changes: [] },
    });
  }
});

it("rejects unsafe branch names before refspec interpolation", () => {
  expect(isValidBranchRef("main")).toBe(true);
  expect(isValidBranchRef("feature/foo-1.2")).toBe(true);
  expect(isValidBranchRef("foo:refs/heads/bar")).toBe(false);
  expect(isValidBranchRef("--upload-pack=evil")).toBe(false);
  expect(isValidBranchRef("a..b")).toBe(false);
  expect(isValidBranchRef("a@{0}")).toBe(false);
  expect(isValidBranchRef("bad branch")).toBe(false);
  expect(isValidBranchRef("")).toBe(false);
});

it("compares a #N dependency against the project default even after the task prefix changes", async () => {
  git(web, "branch", "team/fix-login");
  git(work, "fetch", "-q", "origin");
  db.close();
  panel = start({ baseBranch: "team/fix-login", baseTaskNumber: 42 });
  expect(await status()).toMatchObject({ target: "origin/main" });
});

it("aligns automatic comparison to project default remote branch even if recorded baseRef is a task branch", async () => {
  git(web, "branch", "yuki/task-245");
  git(work, "fetch", "-q", "origin");
  const custom = new TaskWorkspace({
    settings: new Settings(new Store(db)),
    tasks: () => [
      {
        id: "task",
        projectId: "portal",
        workspaceMode: "worktree",
        workspaces: [
          {
            directoryId: "web",
            path: work,
            baseRef: "origin/yuki/task-245",
            baseSync: { upstream: "origin/yuki/task-245" },
          },
        ],
      },
    ],
    projects: () => [
      {
        id: "portal",
        machineId: "local",
        directories: [
          {
            id: "web",
            machineId: "local",
            path: web,
            gitDefaultBranch: "main",
          },
        ],
      },
    ],
    primaryId: "local",
    warn: () => undefined,
    machineOf: () => ({ git: gitHere("git").ask }) as Machine,
  });
  const answer = await custom.status("task", "web", false);
  expect(answer.comparison).toMatchObject({
    target: "origin/main",
    state: "merged",
    ahead: 0,
    behind: 0,
  });
});

it("safely syncs behind, diverged, and squash-merged branches via fast-forward, rebase, and merge while guarding dirty trees and aborting conflicts cleanly", async () => {
  // 1. Strictly behind: fast-forward sync moves HEAD cleanly to origin/main.
  commit(web, "main-only.txt", "from main");
  const beforeFf = await status(true);
  expect(beforeFf).toMatchObject({ state: "merged", ahead: 0, behind: 1 });
  const ffRes = await panel.syncBranch("task", "rebase", {
    directoryId: "web",
  });
  expect(ffRes.outcome).toBe("synced");
  expect(ffRes.strategy).toBe("fast_forward");
  expect(ffRes.status.comparison).toMatchObject({
    state: "merged",
    freshness: "fetched",
    ahead: 0,
    behind: 0,
  });

  // 2. Already up to date -> no-op.
  const noop = await panel.syncBranch("task", "rebase", { directoryId: "web" });
  expect(noop.outcome).toBe("up_to_date");

  // 3. Clean rebase on non-conflicting divergence.
  commit(work, "topic-file.txt", "topic v1");
  commit(web, "main-only-2.txt", "main v2");
  const rebased = await panel.syncBranch("task", "rebase", {
    directoryId: "web",
  });
  expect(rebased.outcome).toBe("synced");
  expect(rebased.strategy).toBe("rebase");
  expect(rebased.status.comparison).toMatchObject({
    state: "ahead",
    ahead: 1,
    behind: 0,
    committed: {
      changes: [expect.objectContaining({ path: "topic-file.txt" })],
    },
  });

  // 4. After PR squash merge onto main: rebasing clears the already-landed commit from Committed.
  git(web, "merge", "--squash", "topic");
  git(web, "commit", "-qm", "squash topic");
  const afterSquash = await panel.syncBranch("task", "rebase", {
    directoryId: "web",
  });
  expect(afterSquash.outcome).toBe("synced");
  expect(afterSquash.status.comparison).toMatchObject({
    state: "merged",
    ahead: 0,
    behind: 0,
    committed: { changes: [] },
  });

  // 5. Clean merge strategy on non-conflicting divergence.
  commit(work, "topic-merge.txt", "topic merge");
  commit(web, "main-merge.txt", "main merge");
  const merged = await panel.syncBranch("task", "merge", {
    directoryId: "web",
  });
  expect(merged.outcome).toBe("synced");
  expect(merged.strategy).toBe("merge");
  expect(merged.status.comparison).toMatchObject({
    state: "ahead",
    behind: 0,
  });

  // 6. Dirty working tree refusal: never discards or stashes user edits or untracked files.
  writeFileSync(join(work, "untracked-user-work.txt"), "keep-this\n");
  await expect(
    panel.syncBranch("task", "rebase", { directoryId: "web" }),
  ).rejects.toMatchObject({ problem: { code: "dirty_workspace" } });
  expect(git(work, "status", "--porcelain")).toContain(
    "untracked-user-work.txt",
  );
  rmSync(join(work, "untracked-user-work.txt"));

  // 7. Conflicting rebase AND conflicting merge abort atomically and restore exact HEAD.
  commit(work, "a", "topic conflicting edit");
  commit(web, "a", "main conflicting edit");
  const headBeforeConflict = git(work, "rev-parse", "HEAD");
  const rebaseConflict = await panel.syncBranch("task", "rebase", {
    directoryId: "web",
  });
  expect(rebaseConflict).toMatchObject({
    outcome: "conflict",
    strategy: "rebase",
    beforeHead: headBeforeConflict,
    afterHead: headBeforeConflict,
    conflicts: ["a"],
  });
  expect(git(work, "rev-parse", "HEAD")).toBe(headBeforeConflict);
  expect(git(work, "status", "--porcelain")).toBe("");

  const mergeConflict = await panel.syncBranch("task", "merge", {
    directoryId: "web",
  });
  expect(mergeConflict).toMatchObject({
    outcome: "conflict",
    strategy: "merge",
    beforeHead: headBeforeConflict,
    afterHead: headBeforeConflict,
    conflicts: ["a"],
  });
  expect(git(work, "rev-parse", "HEAD")).toBe(headBeforeConflict);
  expect(git(work, "status", "--porcelain")).toBe("");

  // 8. Detached HEAD refusal.
  git(work, "switch", "-q", "--detach");
  await expect(
    panel.syncBranch("task", "rebase", { directoryId: "web" }),
  ).rejects.toMatchObject({ problem: { code: "detached_head" } });
});

it("refuses subdirectory sync when dirty files exist outside the subdirectory and fails loudly if rebase --abort fails", async () => {
  // 1. Subdirectory project with dirty file at repository root must be rejected as dirty_workspace.
  const sub = join(work, "packages", "app");
  mkdirSync(sub, { recursive: true });
  writeFileSync(join(sub, "index.ts"), "export const ok = 1;\n");
  git(work, "add", ".");
  git(work, "commit", "-qm", "add sub");
  commit(web, "remote-only.txt", "ahead");
  writeFileSync(join(work, "root-dirty.txt"), "outside sub\n");
  const subPanel = new TaskWorkspace({
    settings: new Settings(new Store(db)),
    tasks: () => [
      {
        id: "sub-task",
        projectId: "portal",
        workspaceMode: "worktree",
        workspaces: [{ directoryId: "sub", path: sub }],
      },
    ],
    projects: () => [
      {
        id: "portal",
        machineId: "local",
        directories: [{ id: "sub", machineId: "local", path: sub }],
      },
    ],
    primaryId: "local",
    warn: () => undefined,
    machineOf: () => ({ git: gitHere("git").ask }) as Machine,
  });
  await expect(
    subPanel.syncBranch("sub-task", "rebase", { directoryId: "sub" }),
  ).rejects.toMatchObject({ problem: { code: "dirty_workspace" } });
  rmSync(join(work, "root-dirty.txt"));

  // 2. If `rebase --abort` fails during conflict recovery, must throw `git_failed` (never claim clean conflict abort).
  commit(work, "a", "topic conflict for abort failure");
  commit(web, "a", "main conflict for abort failure");
  const realGit = gitHere("git").ask;
  const brokenAbortPanel = new TaskWorkspace({
    settings: new Settings(new Store(db)),
    tasks: () => [
      {
        id: "task",
        projectId: "portal",
        workspaceMode: "worktree",
        workspaces: [{ directoryId: "web", path: work }],
      },
    ],
    projects: () => [
      {
        id: "portal",
        machineId: "local",
        directories: [{ id: "web", machineId: "local", path: web }],
      },
    ],
    primaryId: "local",
    warn: () => undefined,
    machineOf: () =>
      ({
        git: async (args, cwd, what, limitMs) => {
          if (args[0] === "rebase" && args[1] === "--abort") {
            return {
              ok: false,
              why: "refused",
              exitCode: 128,
              said: "fatal: simulated abort failure",
            };
          }
          return realGit(args, cwd, what, limitMs);
        },
      }) as Machine,
  });
  await expect(
    brokenAbortPanel.syncBranch("task", "rebase", { directoryId: "web" }),
  ).rejects.toMatchObject({ problem: { code: "git_failed" } });
  // Clean up the intentionally aborted-skipped rebase in the temp repo.
  git(work, "rebase", "--abort");

  // 3. Concurrent syncBranch calls for the same workspace must serialize/refuse the second call with git_in_progress.
  let releaseFirstFetch!: () => void;
  const firstFetchBlocked = new Promise<void>((resolve) => {
    releaseFirstFetch = resolve;
  });
  let notifyFetchStarted!: () => void;
  const fetchStarted = new Promise<void>((resolve) => {
    notifyFetchStarted = resolve;
  });
  const concurrentPanel = new TaskWorkspace({
    settings: new Settings(new Store(db)),
    tasks: () => [
      {
        id: "task",
        projectId: "portal",
        workspaceMode: "worktree",
        workspaces: [{ directoryId: "web", path: work }],
      },
    ],
    projects: () => [
      {
        id: "portal",
        machineId: "local",
        directories: [{ id: "web", machineId: "local", path: web }],
      },
    ],
    primaryId: "local",
    warn: () => undefined,
    machineOf: () =>
      ({
        git: async (args, cwd, what, limitMs) => {
          if (args.includes("fetch")) {
            notifyFetchStarted();
            await firstFetchBlocked;
          }
          return realGit(args, cwd, what, limitMs);
        },
      }) as Machine,
  });
  const firstSync = concurrentPanel.syncBranch("task", "rebase", {
    directoryId: "web",
  });
  await fetchStarted;
  await expect(
    concurrentPanel.syncBranch("task", "rebase", { directoryId: "web" }),
  ).rejects.toMatchObject({ problem: { code: "git_in_progress" } });
  releaseFirstFetch();
  const firstRes = await firstSync;
  expect(firstRes.outcome).toBe("conflict");
});
