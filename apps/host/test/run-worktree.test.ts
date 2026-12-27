import { join } from "node:path";
import { assert, describe, expect, it, vi } from "vitest";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { Store } from "@yuki/host-core/store";
import { BranchAllocations } from "../src/tasks/branch-name";
import type { AskGit } from "../src/git";
import { prepareRunWorktree } from "../src/tasks/run-worktree";
import { TaskStore } from "../src/tasks/store";
import { projectRows } from "./project-rows";

const directory = {
  id: "dir",
  machineId: "target",
  path: "/checkout",
  git: true,
  position: 0,
  createdAt: 0,
  updatedAt: 0,
  defaultBranch: "stale",
};
const repo = {
  id: "repo",
  projectId: "project",
  name: "app",
  position: 0,
  remoteUrl: "",
  canonicalKey: "",
  defaultBranch: null,
  createdAt: 0,
  updatedAt: 0,
};
const checkout = {
  projectId: "project",
  repoId: "repo",
  machineId: "target",
  directoryId: "dir",
  directory,
  remoteName: "team",
  preferredRemoteUrl: null,
  createdAt: 0,
  updatedAt: 0,
};
const request = {
  project: { mode: "git" as const, checkouts: [checkout], repos: [repo] },
  number: 123,
  primary: true,
  directory,
  base: "yuki/task-22-mark",
  upstreamMachine: () => "upstream",
  previous: undefined,
};

function machine() {
  return {
    git: vi.fn<AskGit>().mockResolvedValue({ ok: true, stdout: "" }),
    worktree: vi.fn(async () => ({
      path: "/tree",
      cwd: "/tree",
      branch: "yuki/task-123",
      created: true,
    })),
  };
}

it("serializes competing allocations across checkouts and releases on failure", async () => {
  const allocations = new BranchAllocations();
  const gate = Promise.withResolvers<void>();
  const order: string[] = [];
  const first = allocations.run("repo", "team/fix-cache", async () => {
    order.push("first");
    await gate.promise;
    throw new Error("Git failed");
  });
  const other = allocations.run("repo", "team/fix-cache-2", async () =>
    order.push("second"),
  );
  const child = allocations.run("repo", "team-2/fix-cache/detail", async () =>
    order.push("child"),
  );
  await allocations.run("elsewhere", "team/fix-cache", async () =>
    order.push("unrelated"),
  );
  expect(order).toEqual(["first", "unrelated"]);
  gate.resolve();
  await expect(first).rejects.toThrow("Git failed");
  await Promise.all([other, child]);
  expect(order).toEqual(["first", "unrelated", "second", "child"]);
});

describe("per-directory worktree base", () => {
  it("does not silently start on the default branch for an unresolved task reference", async () => {
    const target = machine();
    const input = { ...request, base: null, baseTaskNumber: 42 };
    const result = await prepareRunWorktree(target, input);
    assert(result.kind === "fetch_failed");
    expect(result.message).toContain("#42");
    expect(target.worktree).not.toHaveBeenCalled();
  });

  it("keeps a semantic base tied to its upstream across machines", async () => {
    const target = machine();
    const input = {
      ...request,
      base: "yuki/add-login",
      baseTaskNumber: 42,
      branchName: "team/fix-timeout",
      reservedBranches: [
        "team/fix-timeout",
        "team/fix-timeout-2",
        "team",
        "team-2/fix-timeout",
        "team/unrelated",
        "private/other-project",
      ],
    };
    const result = await prepareRunWorktree(target, input);
    expect(result).toMatchObject({
      kind: "ready",
      base: "team/yuki/add-login",
    });
    expect(target.worktree).toHaveBeenCalledWith(
      expect.objectContaining({
        branchName: "team/fix-timeout",
        reservedBranches: [
          "team/fix-timeout",
          "team/fix-timeout-2",
          "team",
          "team-2/fix-timeout",
        ],
        base: "team/yuki/add-login",
      }),
    );
    expect(target.worktree.mock.calls[0]).not.toEqual([
      expect.objectContaining({ baseTaskNumber: 42 }),
    ]);
  });

  it("fetches the upstream task again after cleanup deleted the downstream branch", async () => {
    const db = openDatabase(":memory:");
    try {
      applyMigrations(
        db,
        loadMigrations(join(import.meta.dirname, "../src/migrations")),
      );
      db.exec(
        "INSERT INTO machine (id, kind, name, created_at) VALUES ('target', 'primary', 'Local', 0)",
      );
      projectRows(db, { ...directory, git: 1 });
      const tasks = new TaskStore(new Store(db));
      const task = tasks.create({
        title: "Verify login",
        workspaceMode: "worktree",
        projectId: directory.id,
        directoryIds: [directory.id],
        baseBranch: 42,
      });
      const first = { path: "/tree", branch: "yuki/verify-login" };
      tasks.setWorktree(
        task.id,
        directory.id,
        first.path,
        first.branch,
        undefined,
        true,
      );
      expect(tasks.clearWorktree(task.id, directory.id, first, null)).toBe(
        true,
      );

      const reloaded = tasks.get(task.id);
      assert.isDefined(reloaded);
      assert.isDefined(reloaded.baseTaskNumber);
      const previous = reloaded.workspaces[0];
      assert.isDefined(previous);
      assert.isDefined(previous.allocatedBranch);
      const target = machine();
      await prepareRunWorktree(target, {
        ...request,
        number: task.number,
        base: "yuki/add-login",
        baseTaskNumber: reloaded.baseTaskNumber,
        branchName: previous.allocatedBranch,
        previous,
      });
      expect(
        target.git.mock.calls.filter(([args]) => args.includes("fetch")),
      ).toHaveLength(1);
      expect(target.worktree).toHaveBeenCalledWith(
        expect.objectContaining({
          base: "team/yuki/add-login",
          branchName: first.branch,
          known: null,
          place: null,
        }),
      );
    } finally {
      db.close();
    }
  });

  it.each([
    { input: {}, branch: request.base },
    { input: { base: "team/fix" }, branch: "fix" },
  ])(
    "fetches $branch once through the configured remote",
    async ({ input, branch }) => {
      const target = machine();
      const result = await prepareRunWorktree(target, { ...request, ...input });
      expect(result).toMatchObject({ kind: "ready", base: `team/${branch}` });
      expect(
        target.git.mock.calls.filter(([args]) => args.includes("fetch")),
      ).toHaveLength(1);
      expect(target.worktree).toHaveBeenCalledWith(
        expect.objectContaining({
          base: `team/${branch}`,
          remoteName: "team",
          defaultBranch: null,
        }),
      );
    },
  );

  it.each([
    { base: null },
    { previous: { path: "/tree", branch: null } },
    { previous: { path: null, branch: "existing" } },
    { upstreamMachine: () => "target" },
  ])("leaves an existing or local base to the machine (%o)", async (input) => {
    const target = machine();
    const options = { ...request, ...input };
    const result = await prepareRunWorktree(target, options);
    expect(result).toMatchObject({ kind: "ready", base: options.base });
    expect(target.git).not.toHaveBeenCalled();
    expect(target.worktree).toHaveBeenCalledWith(
      expect.objectContaining({
        base: options.base,
        place: options.previous?.path ?? null,
        known: options.previous?.branch ?? null,
      }),
    );
  });

  it.each([
    ["couldn't find remote ref", "is not pushed to remote team"],
    ["authentication failed", "Could not fetch upstream task branch"],
  ])("preserves the upstream error for %s", async (detail, expected) => {
    const target = machine();
    target.git.mockRejectedValue(new Error(detail));
    const result = await prepareRunWorktree(target, request);
    expect(result).toMatchObject({
      kind: "fetch_failed",
      message: expect.stringContaining(expected),
    });
    expect(target.worktree).not.toHaveBeenCalled();
  });
});
