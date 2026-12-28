import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  captureSnapshot,
  verifyAndRestoreIfMutated,
  checkpointWorkspace,
  depsRoot,
  gitEnv,
  inspectWorktree,
  layerfsSessionEnv,
  prepareDeps,
  prepareWorktree,
  pruneLayerProjects,
  removeDeadWorktree,
  takeAwayWorktree,
  type GitRunner,
} from "../src";
import { BUILT_FROM } from "../src/deps";

let dir = "";
let native = false;
const project = () => join(dir, "project");
const bareOrigin = () => join(dir, "origin.git");
const root = () => join(dir, "workspaces");
const home = () => join(root(), ".layerfs", "runtime");
const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    "git",
    [
      "-C",
      cwd,
      "-c",
      "user.name=Tests",
      "-c",
      "user.email=test@example.invalid",
      ...args,
    ],
    { encoding: "utf8", env: gitEnv(process.env), stdio: "pipe" },
  ).trim();
const runner: GitRunner = {
  build: "host",
  async ask(args, cwd) {
    try {
      return { ok: true, stdout: git(cwd, ...args) };
    } catch (error) {
      return {
        ok: false,
        ...(error instanceof Error &&
        "status" in error &&
        typeof error.status === "number"
          ? { exitCode: error.status }
          : {}),
        why: "refused",
        said: String(error),
      };
    }
  },
};
const make = (number: number, base?: string) =>
  prepareWorktree(runner, {
    projectPath: project(),
    root: root(),
    projectId: "alpha",
    number,
    base,
  });
const take = (path: string) =>
  takeAwayWorktree(runner, { projectPath: project(), path });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "yuki-layer-test-"));
  const cli = join(dir, "layerfs");
  copyFileSync(join(import.meta.dirname, "fixtures/layerfs.cjs"), cli);
  chmodSync(cli, 0o700);
  vi.stubEnv("YUKI_LAYERFS_BIN", cli);
  git(dir, "init", "-q", "-b", "main", project());
  writeFileSync(join(project(), "f"), "base");
  writeFileSync(join(project(), ".gitignore"), ".env\n");
  git(project(), "add", ".");
  git(project(), "commit", "-qm", "base");
  git(dir, "init", "--bare", "-q", "-b", "main", bareOrigin());
  git(project(), "remote", "add", "origin", bareOrigin());
  git(project(), "push", "-q", "origin", "main");
  git(project(), "remote", "set-head", "origin", "main");
  writeFileSync(join(project(), ".env"), "private");
  writeFileSync(join(project(), "f"), "dirty");
});
afterEach(() => {
  vi.unstubAllEnvs();
  if (native) {
    // A failed mount may still be serving files. Never recurse into a native test root.
    native = false;
    console.info("Retained native LayerFS test directory", dir);
  } else {
    rmSync(dir, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === "win32")(
  "isolates same-number LayerFS tasks and reopens a saved alternate after the primary is gone",
  async () => {
    const shared = {
      projectPath: project(),
      root: root(),
      number: 1,
      branchName: "yuki/fix-cache",
    };
    const first = await prepareWorktree(runner, {
      ...shared,
      projectId: "alpha",
    });
    const another = { ...shared, projectId: "bravo" };
    const second = await prepareWorktree(runner, another);
    expect(second.path).toBe(join(root(), "task-1-bravo"));
    expect(second.layerfs).toBe(true);
    expect(
      await prepareWorktree(runner, {
        ...another,
        place: second.path,
        known: second.branch,
      }),
    ).toMatchObject({
      path: second.path,
      layerfs: true,
      created: false,
    });
    await expect(prepareWorktree(runner, another)).rejects.toThrow(
      "another checkout",
    );
    writeFileSync(join(second.path, "f"), "bravo");
    git(second.path, "commit", "-qam", "Only on bravo");
    expect(await take(second.path)).toMatchObject({ result: "removed" });
    expect(
      await takeAwayWorktree(runner, {
        path: first.path,
        projectPath: project(),
        branch: first.branch,
        deleteBranch: true,
      }),
    ).toMatchObject({ result: "removed", branch: "deleted" });
    const reopened = await prepareWorktree(runner, {
      ...another,
      known: second.branch,
    });
    expect(reopened.path).toBe(second.path);
    expect(readFileSync(join(reopened.path, "f"), "utf8")).toBe("bravo");
  },
  30_000,
);

it.skipIf(process.platform === "win32")(
  "keeps reserved semantic branches unique and seeds from an unmounted upstream by task identity",
  async () => {
    const shared = {
      projectPath: project(),
      root: root(),
      projectId: "alpha",
      branchName: "yuki/add-cache",
    };
    const first = await prepareWorktree(runner, { ...shared, number: 1 });
    git(first.path, "tag", first.branch);
    writeFileSync(join(first.path, "f"), "changed");
    git(first.path, "commit", "-qam", "upstream");
    const tip = git(first.path, "rev-parse", "HEAD");
    expect(await take(first.path)).toMatchObject({ result: "removed" });
    const child = await prepareWorktree(runner, {
      ...shared,
      number: 2,
      reservedBranches: [first.branch],
      base: first.branch,
      baseTaskNumber: 1,
    });
    expect(child.branch).toBe("yuki/add-cache-2");
    expect(child.baseGone).toBeUndefined();
    expect(git(child.path, "rev-parse", "HEAD")).toBe(tip);
    const reopened = await prepareWorktree(runner, {
      ...shared,
      number: 1,
      known: first.branch,
      place: null,
    });
    expect(reopened.path).toBe(first.path);
    expect(git(reopened.path, "rev-parse", "HEAD")).toBe(tip);
  },
  30_000,
);

it.skipIf(process.platform === "win32")(
  "forks independent repositories from a clean SHA and resumes a saved branch",
  async () => {
    const [a, b] = await Promise.all([make(1), make(2)]);
    expect(git(a.path, "rev-parse", "--git-common-dir")).toBe(".git");
    expect(git(a.path, "remote", "get-url", "origin")).toBe(bareOrigin());
    expect(git(a.path, "rev-parse", "origin/main")).toBe(
      git(project(), "rev-parse", "HEAD"),
    );
    expect(existsSync(join(a.path, ".env"))).toBe(false);
    expect(readFileSync(join(a.path, "f"), "utf8")).toBe("base");
    expect(git(project(), "worktree", "list", "--porcelain")).not.toContain(
      a.path,
    );
    for (const task of [a, b]) {
      writeFileSync(join(task.path, "f"), task.branch);
      git(task.path, "add", "f");
    }
    expect(git(a.path, "show", ":f")).toBe(a.branch);
    expect(git(b.path, "show", ":f")).toBe(b.branch);
    expect((await take(a.path)).result).toBe("kept");
    git(a.path, "commit", "-qm", "work");
    const tip = git(a.path, "rev-parse", "HEAD");
    const child = await make(3, a.branch);
    expect(git(child.path, "rev-parse", "HEAD")).toBe(tip);
    expect(readFileSync(join(project(), "f"), "utf8")).toBe("dirty");
    expect((await take(a.path)).result).toBe("removed");
    expect(existsSync(a.path)).toBe(false);
    const next = await make(4, a.branch);
    expect(git(next.path, "rev-parse", "HEAD")).toBe(tip);
    const again = await make(1);
    expect(git(again.path, "rev-parse", "HEAD")).toBe(tip);
    expect(git(again.path, "branch", "--show-current")).toBe(a.branch);
    expect((await make(2)).created).toBe(false);
    expect(git(b.path, "show", ":f")).toBe(b.branch);
  },
  30_000,
);

it.skipIf(process.platform === "win32")(
  "keeps a workspace when checkpoint or unmount fails",
  async () => {
    const a = await make(1);
    for (const file of ["fail-save", "busy"]) {
      writeFileSync(join(home(), file), "");
      await expect(take(a.path)).rejects.toThrow();
      expect(git(a.path, "branch", "--show-current")).toBe(a.branch);
      rmSync(join(home(), file));
    }
    expect((await take(a.path)).result).toBe("removed");
  },
  20_000,
);

it.skipIf(process.platform === "win32")(
  "reuses one baseline project across commits and remote ref updates, respecting an older SHA and a missing task base",
  async () => {
    const sha = git(project(), "rev-parse", "HEAD");
    writeFileSync(join(project(), "f"), "next");
    git(project(), "commit", "-qam", "next");
    const nextSha = git(project(), "rev-parse", "HEAD");
    git(project(), "update-ref", "refs/remotes/origin/old", sha);
    const first = await make(1, sha);
    const second = await make(2, sha);
    expect(git(first.path, "rev-parse", "HEAD")).toBe(sha);
    expect(git(second.path, "rev-parse", "HEAD")).toBe(sha);
    expect(readdirSync(join(home(), "tasks"))).toHaveLength(1);
    // Advance remote refs and delete a stale one: reusing the same project must sync refs and HEAD.
    git(project(), "push", "-q", "origin", "main");
    git(project(), "update-ref", "refs/remotes/origin/added", nextSha);
    git(project(), "update-ref", "-d", "refs/remotes/origin/old");
    const third = await make(3, "yuki/task-99");
    expect(third.baseGone).toBe(true);
    expect(git(third.path, "rev-parse", "HEAD")).toBe(nextSha);
    expect(readFileSync(join(third.path, "f"), "utf8")).toBe("next");
    expect(git(third.path, "rev-parse", "refs/remotes/origin/main")).toBe(
      nextSha,
    );
    expect(git(third.path, "rev-parse", "refs/remotes/origin/added")).toBe(
      nextSha,
    );
    expect(() =>
      git(third.path, "rev-parse", "--verify", "refs/remotes/origin/old"),
    ).toThrow();
    expect(readdirSync(join(home(), "tasks"))).toHaveLength(1);
    await expect(make(4, "no-base")).rejects.toThrow();
    expect(existsSync(join(root(), "task-4"))).toBe(false);
  },
  20_000,
);

it.skipIf(process.platform === "win32")(
  "reuses pre-seeded deps across code commits and isolates a new snapshot when the lockfile changes",
  async () => {
    writeFileSync(join(project(), "package.json"), '{"name":"test"}');
    writeFileSync(join(project(), "pnpm-lock.yaml"), "lockfileVersion: '9.0'");
    git(project(), "add", "package.json", "pnpm-lock.yaml");
    git(project(), "commit", "-qm", "deps-v1");
    git(project(), "push", "-q", "origin", "main");
    mkdirSync(join(project(), "node_modules"));
    writeFileSync(join(project(), "node_modules", "library"), "v1");
    await prepareDeps({
      projectPath: project(),
      worktreePath: project(),
      cacheRoot: depsRoot(root()),
      projectId: "alpha",
      warn: () => {},
    });
    const first = await make(1);
    expect(
      readFileSync(join(first.path, "node_modules", "library"), "utf8"),
    ).toBe("v1");
    expect(readdirSync(join(home(), "tasks"))).toHaveLength(1);
    // Code-only commit keeps the lockfile unchanged: must reuse the same seeded project.
    writeFileSync(join(project(), "f"), "code-v2");
    git(project(), "add", "f");
    git(project(), "commit", "-qm", "code-v2");
    git(project(), "push", "-q", "origin", "main");
    const second = await make(2);
    expect(readFileSync(join(second.path, "f"), "utf8")).toBe("code-v2");
    expect(
      readFileSync(join(second.path, "node_modules", "library"), "utf8"),
    ).toBe("v1");
    expect(readdirSync(join(home(), "tasks"))).toHaveLength(1);
    // Lockfile change must not reuse the stale v1 node_modules snapshot.
    writeFileSync(join(project(), "pnpm-lock.yaml"), "lockfileVersion: '9.1'");
    git(project(), "add", "pnpm-lock.yaml");
    git(project(), "commit", "-qm", "deps-v2");
    git(project(), "push", "-q", "origin", "main");
    const third = await make(3);
    expect(existsSync(join(third.path, "node_modules"))).toBe(false);
    expect(readdirSync(join(home(), "tasks"))).toHaveLength(2);
  },
  20_000,
);

it.skipIf(process.platform === "win32")(
  "seeds workspace sub-package node_modules into the LayerFS baseline snapshot",
  async () => {
    writeFileSync(join(project(), "package.json"), '{"name":"mono"}');
    writeFileSync(
      join(project(), "pnpm-workspace.yaml"),
      "packages:\n  - apps/*\n",
    );
    writeFileSync(join(project(), "pnpm-lock.yaml"), "lockfileVersion: '9.0'");
    mkdirSync(join(project(), "apps", "client"), { recursive: true });
    writeFileSync(
      join(project(), "apps", "client", "package.json"),
      '{"name":"@mono/client"}',
    );
    git(
      project(),
      "add",
      "package.json",
      "pnpm-workspace.yaml",
      "pnpm-lock.yaml",
      "apps/client/package.json",
    );
    git(project(), "commit", "-qm", "workspace-deps");
    git(project(), "push", "-q", "origin", "main");
    mkdirSync(join(project(), "node_modules"), { recursive: true });
    writeFileSync(join(project(), "node_modules", "library"), "root-v1");
    mkdirSync(join(project(), "apps", "client", "node_modules"), {
      recursive: true,
    });
    writeFileSync(
      join(project(), "apps", "client", "node_modules", "jsqr"),
      "client-v1",
    );
    await prepareDeps({
      projectPath: project(),
      worktreePath: project(),
      cacheRoot: depsRoot(root()),
      projectId: "alpha",
      warn: () => {},
    });

    const first = await make(1);
    expect(
      readFileSync(join(first.path, "node_modules", "library"), "utf8"),
    ).toBe("root-v1");
    expect(
      readFileSync(
        join(first.path, "apps", "client", "node_modules", "jsqr"),
        "utf8",
      ),
    ).toBe("client-v1");
  },
  20_000,
);

it.skipIf(process.platform === "win32")(
  "does not reuse a pre-v3 LayerFS baseline project when a v3 deps cache exists",
  async () => {
    writeFileSync(join(project(), "package.json"), '{"name":"mono"}');
    writeFileSync(
      join(project(), "pnpm-workspace.yaml"),
      "packages:\n  - apps/*\n",
    );
    writeFileSync(join(project(), "pnpm-lock.yaml"), "lockfileVersion: '9.0'");
    mkdirSync(join(project(), "apps", "client"), { recursive: true });
    writeFileSync(
      join(project(), "apps", "client", "package.json"),
      '{"name":"@mono/client"}',
    );
    git(
      project(),
      "add",
      "package.json",
      "pnpm-workspace.yaml",
      "pnpm-lock.yaml",
      "apps/client/package.json",
    );
    git(project(), "commit", "-qm", "workspace-deps");
    git(project(), "push", "-q", "origin", "main");

    // Pre-populate the exact legacy pre-fix LayerFS baseline key (`"cached"` without
    // DEPS_CACHE_VERSION) containing ONLY root `node_modules` and NO `apps/client/node_modules`,
    // mirroring the stale v2 baseline (`tasks/pbcc4084...`) that broke task #282.
    const sha = git(project(), "rev-parse", "HEAD");
    const hash32 = (...parts: string[]): string =>
      createHash("sha256")
        .update(JSON.stringify(parts))
        .digest("hex")
        .slice(0, 32);
    const oids = BUILT_FROM.map((name) => {
      try {
        const oid = git(project(), "rev-parse", `${sha}:${name}`);
        return `${name}:${oid}`;
      } catch {
        return `${name}:-`;
      }
    });
    const legacyDepsKey = hash32(
      JSON.stringify([[".", "pnpm-lock.yaml", oids, "cached"]]),
    );
    const legacyProject = `p${hash32("v2", "alpha", project(), "sha1", legacyDepsKey)}`;
    const legacyMain = join(home(), "tasks", legacyProject, "branches", "main");
    mkdirSync(join(legacyMain, "node_modules"), { recursive: true });
    writeFileSync(join(legacyMain, "node_modules", "library"), "stale-v2-root");

    // Build a genuine v3 .deps cache (with workspace sub-package node_modules).
    mkdirSync(join(project(), "node_modules"), { recursive: true });
    writeFileSync(join(project(), "node_modules", "library"), "fresh-v3-root");
    mkdirSync(join(project(), "apps", "client", "node_modules"), {
      recursive: true,
    });
    writeFileSync(
      join(project(), "apps", "client", "node_modules", "jsqr"),
      "fresh-v3-client",
    );
    await prepareDeps({
      projectPath: project(),
      worktreePath: project(),
      cacheRoot: depsRoot(root()),
      projectId: "alpha",
      warn: () => {},
    });

    const created = await make(1);
    const record = JSON.parse(
      readFileSync(join(root(), ".layerfs", "task-1.json"), "utf8"),
    ) as { project: string };
    expect(record.project).not.toBe(`tasks/${legacyProject}`);
    expect(
      readFileSync(join(created.path, "node_modules", "library"), "utf8"),
    ).toBe("fresh-v3-root");
    expect(
      readFileSync(
        join(created.path, "apps", "client", "node_modules", "jsqr"),
        "utf8",
      ),
    ).toBe("fresh-v3-client");
  },
  20_000,
);

it.skipIf(process.platform === "win32")(
  "computes pnpm verifyDepsBeforeRun guard env only for LayerFS workspaces without overriding user config",
  async () => {
    const first = await make(1);
    const nested = join(first.path, "apps", "client");
    mkdirSync(nested, { recursive: true });

    expect(layerfsSessionEnv(first.path, {})).toEqual({
      pnpm_config_verify_deps_before_run: "warn",
    });
    expect(layerfsSessionEnv(nested, {})).toEqual({
      pnpm_config_verify_deps_before_run: "warn",
    });
    // Never override an explicit user-set value (lowercase or uppercase).
    expect(
      layerfsSessionEnv(first.path, {
        pnpm_config_verify_deps_before_run: "error",
      }),
    ).toBeUndefined();
    expect(
      layerfsSessionEnv(first.path, {
        PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN: "install",
      }),
    ).toBeUndefined();
    // Regular Git repository or non-LayerFS worktree gets no guard env.
    expect(layerfsSessionEnv(project(), {})).toBeUndefined();
  },
  20_000,
);

it.skipIf(process.platform === "win32")(
  "uses quiet git fetch when seeding and syncing so many remote refs emit no ref noise",
  async () => {
    const fetchCalls: string[][] = [];
    const spyingRunner: GitRunner = {
      build: "host",
      async ask(args, cwd, what) {
        if (args[0] === "fetch") {
          fetchCalls.push([...args]);
        }
        return runner.ask(args, cwd, what);
      },
    };
    const head = git(project(), "rev-parse", "HEAD");
    // Seed 50 remote refs via update-ref --stdin and verify every fetch passes --quiet.
    const updates = Array.from(
      { length: 50 },
      (_, i) => `create refs/remotes/origin/branch-${i} ${head}`,
    ).join("\n");
    execFileSync("git", ["-C", project(), "update-ref", "--stdin"], {
      input: `${updates}\n`,
      env: gitEnv(process.env),
      stdio: ["pipe", "pipe", "pipe"],
    });
    const first = await prepareWorktree(spyingRunner, {
      projectPath: project(),
      root: root(),
      projectId: "alpha",
      number: 1,
    });
    expect(git(first.path, "rev-parse", "refs/remotes/origin/branch-49")).toBe(
      head,
    );
    writeFileSync(join(project(), "f"), "after-many-refs");
    git(project(), "commit", "-qam", "after-many-refs");
    git(project(), "push", "-q", "origin", "main");
    const second = await prepareWorktree(spyingRunner, {
      projectPath: project(),
      root: root(),
      projectId: "alpha",
      number: 2,
    });
    expect(git(second.path, "rev-parse", "HEAD")).toBe(
      git(project(), "rev-parse", "HEAD"),
    );
    expect(fetchCalls.length).toBeGreaterThanOrEqual(2);
    for (const args of fetchCalls) {
      expect(args).toContain("--quiet");
    }
  },
  20_000,
);

it.skipIf(process.platform === "win32")(
  "seeds only completed lockfile caches and never imports arbitrary ignored files",
  async () => {
    writeFileSync(join(project(), "package.json"), '{"name":"test"}');
    writeFileSync(join(project(), "pnpm-lock.yaml"), "lockfileVersion: '9.0'");
    git(project(), "add", "package.json", "pnpm-lock.yaml");
    git(project(), "commit", "-qm", "deps");
    git(project(), "push", "-q", "origin", "main");
    mkdirSync(join(project(), "node_modules"));
    writeFileSync(join(project(), "node_modules", "library"), "kept");
    await prepareDeps({
      projectPath: project(),
      worktreePath: project(),
      cacheRoot: depsRoot(root()),
      projectId: "alpha",
      warn: () => {},
    });
    writeFileSync(join(project(), "node_modules", "library"), "unrelated");
    const first = await make(1);
    expect(
      readFileSync(join(first.path, "node_modules", "library"), "utf8"),
    ).toBe("kept");
    expect(existsSync(join(first.path, ".env"))).toBe(false);
  },
  15_000,
);

it.skipIf(process.platform === "win32")(
  "restores the last checkpoint with staged and unstaged changes after loss of the mount",
  async () => {
    const first = await make(1);
    writeFileSync(join(first.path, "f"), "staged");
    git(first.path, "add", "f");
    writeFileSync(join(first.path, "f"), "dirty");
    expect(await checkpointWorkspace(first.path, root())).toBe(true);
    const id = readFileSync(join(first.path, ".git/yuki-layerfs"), "utf8");
    rmSync(first.path, { recursive: true });
    rmSync(join(home(), `${id}.json`));
    vi.stubEnv("YUKI_LAYERFS_BIN", "");
    await expect(make(1)).rejects.toThrow();
    expect(existsSync(first.path)).toBe(false);
    vi.stubEnv("YUKI_LAYERFS_BIN", join(dir, "layerfs"));
    writeFileSync(join(home(), "fail-mount"), "");
    await expect(make(1)).rejects.toThrow();
    expect(git(project(), "worktree", "list", "--porcelain")).not.toContain(
      first.path,
    );
    await expect(removeDeadWorktree(root(), first.path)).rejects.toThrow();
    rmSync(join(home(), "fail-mount"));
    const reopened = await make(1);
    expect(git(reopened.path, "show", ":f")).toBe("staged");
    expect(readFileSync(join(reopened.path, "f"), "utf8")).toBe("dirty");
  },
  15_000,
);

it.skipIf(process.platform === "win32")(
  "keeps a hidden untracked file added during LayerFS cleanup",
  async () => {
    const task = await make(1);
    git(task.path, "config", "status.showUntrackedFiles", "no");
    const draft = join(task.path, "notes.txt");
    const writing: GitRunner = {
      ...runner,
      async ask(args, cwd, what) {
        // The task is clean at first. Write between the two checks around the checkpoint.
        if (args.includes("for-each-ref")) {
          writeFileSync(draft, "draft\n");
        }
        return runner.ask(args, cwd, what);
      },
    };
    await expect(
      takeAwayWorktree(writing, {
        path: task.path,
        projectPath: project(),
        branch: task.branch,
        deleteBranch: true,
      }),
    ).rejects.toThrow("Task changed while saving");
    expect(readFileSync(draft, "utf8")).toBe("draft\n");
  },
);

it.skipIf(process.platform === "win32")(
  "retains unpublished commits on discard and retires only a proven landed task branch",
  async () => {
    const first = await make(1);
    git(first.path, "commit", "--allow-empty", "-qm", "private");
    const tip = git(first.path, "rev-parse", "HEAD");
    writeFileSync(join(first.path, "f"), "discard");
    const input = {
      path: first.path,
      projectPath: project(),
      branch: first.branch,
      deleteBranch: true,
    };
    expect(
      await takeAwayWorktree(runner, { ...input, discardChanges: true }),
    ).toEqual({ result: "removed", branch: "kept" });
    await make(1);
    expect(git(first.path, "rev-parse", "HEAD")).toBe(tip);
    expect(git(first.path, "status", "--porcelain")).toBe("");
    git(project(), "fetch", first.path, "HEAD:refs/heads/landed");
    git(project(), "tag", "main", "landed");
    expect(await takeAwayWorktree(runner, { ...input, base: "main" })).toEqual({
      result: "removed",
      branch: "kept",
    });
    await make(1);
    expect(
      await takeAwayWorktree(runner, { ...input, base: "landed" }),
    ).toEqual({ result: "removed", branch: "deleted" });
    expect(existsSync(join(root(), ".layerfs/task-1.json"))).toBe(false);
  },
  20_000,
);

it.skipIf(process.platform === "win32")(
  "keeps legacy tasks on the same checkout and refuses to snapshot credential-bearing origins",
  async () => {
    vi.stubEnv("YUKI_LAYERFS_BIN", "");
    const original = await make(7);
    vi.stubEnv("YUKI_LAYERFS_BIN", join(dir, "layerfs"));
    expect(await make(7)).toEqual({
      ...original,
      created: false,
      baseSync: undefined,
    });
    git(
      project(),
      "remote",
      "set-url",
      "origin",
      "https://user:secret@127.0.0.1:1/app.git",
    );
    await expect(make(8)).rejects.toThrow();
    expect(existsSync(home())).toBe(false);
  },
);

it.skipIf(process.platform === "win32")(
  "cuts new LayerFS tasks from latest origin/main even when project checkout is on an old task branch or detached HEAD, and falls back to cached remote when offline",
  async () => {
    const peer = join(dir, "peer");
    git(dir, "clone", "-q", bareOrigin(), peer);
    writeFileSync(join(peer, "f"), "from-origin-main");
    git(peer, "add", "f");
    git(peer, "commit", "-qm", "advance origin main");
    git(peer, "push", "-q", "origin", "main");
    const remoteTip = git(peer, "rev-parse", "HEAD");

    // Put the project's main checkout on an old task branch with its own extra commit.
    git(project(), "checkout", "-q", "-b", "yuki/task-245");
    writeFileSync(join(project(), "stale.txt"), "old-task-work");
    git(project(), "add", "stale.txt");
    git(project(), "commit", "-qm", "old task commit");
    const staleTip = git(project(), "rev-parse", "HEAD");

    const fresh = await make(250);
    expect(fresh.layerfs).toBe(true);
    expect(fresh.baseSync).toMatchObject({
      status: "fast_forwarded",
      baseRef: "origin/main",
      upstream: "origin/main",
      startCommit: remoteTip,
    });
    expect(git(fresh.path, "rev-parse", "HEAD")).toBe(remoteTip);
    expect(existsSync(join(fresh.path, "stale.txt"))).toBe(false);
    // Main checkout remains untouched on yuki/task-245.
    expect(git(project(), "symbolic-ref", "--short", "HEAD")).toBe(
      "yuki/task-245",
    );
    expect(git(project(), "rev-parse", "HEAD")).toBe(staleTip);

    // Offline fallback on detached HEAD: uses cached origin/main without failing.
    git(project(), "checkout", "-q", "--detach", staleTip);
    git(
      project(),
      "remote",
      "set-url",
      "origin",
      join(dir, "missing-origin.git"),
    );
    const offline = await make(251);
    expect(offline.layerfs).toBe(true);
    expect(offline.baseSync).toMatchObject({
      status: "cached_remote",
      baseRef: "origin/main",
      upstream: "origin/main",
      startCommit: remoteTip,
    });
    expect(git(offline.path, "rev-parse", "HEAD")).toBe(remoteTip);
  },
  20_000,
);

it.skipIf(process.platform === "win32")(
  "delivers a branch to a bare remote and starts the next task from the updated local checkout",
  async () => {
    const remote = join(dir, "origin.git");
    git(dir, "init", "--bare", "-q", "-b", "main", remote);
    git(project(), "remote", "set-url", "origin", remote);
    git(project(), "push", "origin", "main");
    git(project(), "remote", "set-head", "origin", "main");
    const first = await make(1);
    expect(git(first.path, "symbolic-ref", "refs/remotes/origin/HEAD")).toBe(
      "refs/remotes/origin/main",
    );
    writeFileSync(join(first.path, "feature"), "delivered");
    git(first.path, "add", "feature");
    git(first.path, "commit", "-qm", "feature");
    git(first.path, "push", "-u", "origin", "HEAD");
    const tip = git(first.path, "rev-parse", "HEAD");
    expect(git(remote, "rev-parse", first.branch)).toBe(tip);
    expect(git(project(), "rev-parse", "HEAD")).not.toBe(tip);
    expect(git(first.path, "diff", "--name-only", "origin/main...HEAD")).toBe(
      "feature",
    );
    git(project(), "fetch", "origin");
    git(project(), "merge", "--ff-only", `origin/${first.branch}`);
    git(project(), "push", "-q", "origin", "main");
    expect(git((await make(2)).path, "rev-parse", "HEAD")).toBe(tip);
    git(project(), "commit", "--allow-empty", "-qm", "later");
    const facts = await inspectWorktree(runner, {
      path: first.path,
      projectPath: project(),
    });
    expect(facts.ahead).toBe(0);
    expect(git(first.path, "rev-parse", "HEAD")).toBe(tip);
  },
  20_000,
);

it.skipIf(process.platform === "win32")(
  "never treats a mount with a missing record as a normal directory",
  async () => {
    const first = await make(1);
    rmSync(join(root(), ".layerfs/task-1.json"));
    await expect(make(1)).rejects.toThrow();
    await expect(checkpointWorkspace(first.path, root())).rejects.toThrow();
    await expect(removeDeadWorktree(root(), first.path)).rejects.toThrow();
    await expect(take(first.path)).rejects.toThrow();
    expect(readFileSync(join(first.path, "f"), "utf8")).toBe("base");
  },
);

it.skipIf(process.platform === "win32")(
  "rejects credentials on non-origin remotes and preserves non-origin remotes and HEAD in mounted workspaces",
  async () => {
    // Secondary remote with embedded credentials must be refused even when origin is clean.
    git(
      project(),
      "remote",
      "add",
      "backup",
      "https://alice:topsecret@example.invalid/backup.git",
    );
    await expect(make(1)).rejects.toHaveProperty(
      "said",
      expect.stringMatching(/credential helper/u),
    );
    expect(existsSync(home())).toBe(false);
    git(project(), "remote", "remove", "backup");

    // Non-origin checkouts (e.g. `upstream` + `mirror`, no `origin`) keep remotes and upstream/HEAD.
    git(project(), "remote", "remove", "origin");
    const upstreamBare = join(dir, "upstream.git");
    git(dir, "init", "--bare", "-q", "-b", "main", upstreamBare);
    git(project(), "remote", "add", "upstream", upstreamBare);
    git(
      project(),
      "remote",
      "add",
      "mirror",
      "git@example.invalid:sample/mirror.git",
    );
    git(project(), "push", "-q", "upstream", "HEAD:main");
    git(project(), "fetch", "-q", "upstream");
    git(project(), "remote", "set-head", "upstream", "main");

    const first = await make(1);
    expect(git(first.path, "remote").split(/\r?\n/u).toSorted()).toEqual([
      "mirror",
      "upstream",
    ]);
    expect(git(first.path, "remote", "get-url", "upstream")).toBe(upstreamBare);
    expect(git(first.path, "remote", "get-url", "mirror")).toBe(
      "git@example.invalid:sample/mirror.git",
    );
    expect(git(first.path, "symbolic-ref", "refs/remotes/upstream/HEAD")).toBe(
      "refs/remotes/upstream/main",
    );
  },
  20_000,
);

it.skipIf(process.platform === "win32")(
  "aborts hung git cat-file blob on timeout without wedging serializeLayer",
  async () => {
    writeFileSync(join(project(), "package.json"), '{"name":"test"}');
    writeFileSync(join(project(), "pnpm-lock.yaml"), "lockfileVersion: '9.0'");
    git(project(), "add", "package.json", "pnpm-lock.yaml");
    git(project(), "commit", "-qm", "deps");
    git(project(), "push", "-q", "origin", "main");
    mkdirSync(join(project(), "node_modules"));
    writeFileSync(join(project(), "node_modules", "library"), "cached");
    await prepareDeps({
      projectPath: project(),
      worktreePath: project(),
      cacheRoot: depsRoot(root()),
      projectId: "alpha",
      warn: () => {},
    });

    const realGit = execFileSync("which", ["git"], {
      encoding: "utf8",
    }).trim();
    const slowBlobGit = join(dir, "slow-blob-git");
    writeFileSync(
      slowBlobGit,
      `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "cat-file" ]; then
    exec sleep 30
  fi
done
exec "${realGit}" "$@"
`,
    );
    chmodSync(slowBlobGit, 0o755);

    const timedRunner: GitRunner = {
      ...runner,
      gitProgram: slowBlobGit,
      blobTimeoutMs: 120,
    };

    await expect(
      prepareWorktree(timedRunner, {
        projectPath: project(),
        root: root(),
        projectId: "alpha",
        number: 1,
      }),
    ).rejects.toHaveProperty(
      "said",
      expect.stringMatching(/timed out after 120 ms/u),
    );

    // Lock is released cleanly: normal creation immediately succeeds.
    const recovered = await make(1);
    expect(
      readFileSync(join(recovered.path, "node_modules", "library"), "utf8"),
    ).toBe("cached");
  },
  15_000,
);

it.skipIf(process.platform === "win32")(
  "cleans up half-created ready:false workspaces via removeDeadWorktree and bounds unreferenced tasks/p* base projects",
  async () => {
    // 1. A failed initial mount rolls back its own fresh `ready: false` registration, while a
    // pre-existing half-created `ready: false` workspace (e.g. left by a crash) can still be
    // removed via `removeDeadWorktree`.
    mkdirSync(home(), { recursive: true });
    writeFileSync(join(home(), "fail-mount"), "");
    await expect(make(1)).rejects.toThrow();
    const brokenPath = join(root(), "task-1");
    const brokenRecord = join(root(), ".layerfs", "task-1.json");
    expect(existsSync(brokenPath)).toBe(false);
    expect(existsSync(brokenRecord)).toBe(false);
    rmSync(join(home(), "fail-mount"));

    mkdirSync(brokenPath, { recursive: true });
    writeFileSync(
      brokenRecord,
      JSON.stringify({
        id: `w${"1".repeat(32)}`,
        project: `tasks/p${"a".repeat(32)}`,
        source: project(),
        directory: "alpha",
        branch: "yuki/task-1",
        sha: "0".repeat(40),
        ready: false,
      }),
    );
    await removeDeadWorktree(root(), brokenPath);
    expect(existsSync(brokenPath)).toBe(false);
    expect(existsSync(brokenRecord)).toBe(false);

    // 2. Evolving lockfile baselines + discard snapshot retire superseded unreferenced tasks/p* projects.
    writeFileSync(join(project(), ".gitignore"), ".env\nnode_modules/\n");
    writeFileSync(join(project(), "package.json"), '{"name":"gc"}');
    for (const [num, lockVer] of [
      [1, "9.0"],
      [2, "9.1"],
      [3, "9.2"],
    ] as const) {
      writeFileSync(
        join(project(), "pnpm-lock.yaml"),
        `lockfileVersion: '${lockVer}'\n# ${num}\n`,
      );
      git(project(), "add", ".gitignore", "package.json", "pnpm-lock.yaml");
      git(project(), "commit", "-qm", `deps-${num}`);
      rmSync(join(project(), "node_modules"), {
        recursive: true,
        force: true,
      });
      mkdirSync(join(project(), "node_modules"));
      writeFileSync(join(project(), "node_modules", "ver"), lockVer);
      await prepareDeps({
        projectPath: project(),
        worktreePath: project(),
        cacheRoot: depsRoot(root()),
        projectId: "alpha",
        warn: () => {},
      });

      const task = await make(num);
      writeFileSync(join(task.path, "dirty"), "temp");
      // Discard creates a per-SHA `snapshot` project, then landing retires both branch and snapshot project.
      await takeAwayWorktree(runner, {
        path: task.path,
        projectPath: project(),
        branch: task.branch,
        discardChanges: true,
        deleteBranch: false,
      });
      await make(num);
      expect(
        await takeAwayWorktree(runner, {
          path: task.path,
          projectPath: project(),
          branch: task.branch,
          deleteBranch: true,
        }),
      ).toEqual({ result: "removed", branch: "deleted" });
    }

    // All 3 tasks have landed and been removed: per-SHA snapshot projects and older v1/v2 baselines
    // were automatically pruned, keeping at most 1 warm baseline project.
    expect(readdirSync(join(home(), "tasks")).length).toBeLessThanOrEqual(1);

    // Explicit TTL / zero-retention sweep reclaims the remaining warm baseline too.
    await pruneLayerProjects(root(), { maxBaselinesPerProject: 0 });
    expect(readdirSync(join(home(), "tasks"))).toHaveLength(0);
  },
  30_000,
);

// Run explicitly on a prepared host. Keep even a successful Store until its daemon exits.
it.skipIf(process.env.YUKI_TEST_LAYERFS_NATIVE !== "1")(
  "native LayerFS mounts keep concurrent commits separate across unmount and reopen",
  async () => {
    native = true;
    vi.stubEnv("YUKI_LAYERFS_BIN", undefined);
    const [a, b] = await Promise.all([make(1), make(2)]);
    expect(a.layerfs && b.layerfs).toBe(true);
    const snapshot = await captureSnapshot(a.path, root());
    expect(snapshot.layer).toBe(true);
    writeFileSync(join(a.path, "f"), "unexpected");
    expect(await verifyAndRestoreIfMutated(a.path, snapshot, root())).toBe(
      true,
    );
    expect(readFileSync(join(a.path, "f"), "utf8")).toBe("base");
    for (const task of [a, b]) {
      writeFileSync(join(task.path, "f"), task.branch);
      git(task.path, "add", "f");
    }
    for (const task of [a, b]) {
      expect(git(task.path, "show", ":f")).toBe(task.branch);
      git(task.path, "commit", "-qm", task.branch);
      expect((await take(task.path)).result).toBe("removed");
    }
    expect(readFileSync(join(project(), "f"), "utf8")).toBe("dirty");
    for (const number of [1, 2]) {
      const task = await make(number);
      expect(git(task.path, "show", "HEAD:f")).toBe(task.branch);
      expect((await take(task.path)).result).toBe("removed");
    }
  },
  180_000,
);
