import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const brokenMounts = new Map<string, "EIO" | "ENOTCONN">();
const lazyUnmounts: string[] = [];
let lazyUnmountClears = true;
let onRmdir: ((target: string) => Promise<void> | void) | undefined;

function brokenErrorFor(target: unknown): NodeJS.ErrnoException | undefined {
  if (typeof target !== "string") return undefined;
  const resolved = resolve(target);
  const canonicalParent = (() => {
    try {
      return realpathSync(join(resolved, ".."));
    } catch {
      return undefined;
    }
  })();
  const candidates =
    canonicalParent === undefined
      ? [resolved]
      : [
          resolved,
          join(canonicalParent, resolved.slice(resolved.lastIndexOf("/") + 1)),
        ];
  for (const [mount, code] of brokenMounts) {
    if (
      candidates.some(
        (candidate) => candidate === mount || candidate.startsWith(`${mount}/`),
      )
    ) {
      const error = new Error(
        `${code}: ${code === "EIO" ? "i/o error" : "socket is not connected"}, stat '${target}'`,
      ) as NodeJS.ErrnoException;
      error.code = code;
      return error;
    }
  }
  return undefined;
}

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    lstat: async (
      target: Parameters<typeof actual.lstat>[0],
      options?: Parameters<typeof actual.lstat>[1],
    ) => {
      const broken = brokenErrorFor(target);
      if (broken) throw broken;
      return actual.lstat(target, options);
    },
    stat: async (
      target: Parameters<typeof actual.stat>[0],
      options?: Parameters<typeof actual.stat>[1],
    ) => {
      const broken = brokenErrorFor(target);
      if (broken) throw broken;
      return actual.stat(target, options);
    },
    readdir: async (
      target: Parameters<typeof actual.readdir>[0],
      options?: Parameters<typeof actual.readdir>[1],
    ) => {
      const broken = brokenErrorFor(target);
      if (broken) throw broken;
      return actual.readdir(
        target,
        options as Parameters<typeof actual.readdir>[1],
      );
    },
    rmdir: async (
      target: Parameters<typeof actual.rmdir>[0],
      options?: Parameters<typeof actual.rmdir>[1],
    ) => {
      const result = await actual.rmdir(target, options);
      if (typeof target === "string" && onRmdir !== undefined) {
        await onRmdir(target);
      }
      return result;
    },
  };
});

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  const isLazyUnmount = (file: string): boolean =>
    file === "fusermount3" || file === "fusermount" || file === "umount";
  const handleLazy = (args: readonly string[] | null | undefined): boolean => {
    const target = Array.isArray(args) ? args.at(-1) : undefined;
    if (typeof target !== "string") return false;
    lazyUnmounts.push(resolve(target));
    if (lazyUnmountClears) brokenMounts.delete(resolve(target));
    return true;
  };
  const wrappedExecFile = ((
    file: string,
    args?: readonly string[] | null,
    options?: unknown,
    callback?: (...cbArgs: unknown[]) => void,
  ) => {
    const cb =
      typeof options === "function"
        ? (options as (...cbArgs: unknown[]) => void)
        : callback;
    if (isLazyUnmount(file) && cb && handleLazy(args)) {
      cb(null, "", "");
      return {} as ReturnType<typeof actual.execFile>;
    }
    return actual.execFile(
      file,
      args as readonly string[],
      options as Parameters<typeof actual.execFile>[2],
      cb as Parameters<typeof actual.execFile>[3],
    );
  }) as typeof actual.execFile;
  const actualPromisified = promisify(actual.execFile);
  Object.defineProperty(wrappedExecFile, promisify.custom, {
    value: async (
      file: string,
      args?: readonly string[] | null,
      options?: Parameters<typeof actualPromisified>[2],
    ) => {
      if (isLazyUnmount(file) && handleLazy(args)) {
        return { stdout: "", stderr: "" };
      }
      return actualPromisified(file, args ?? [], options);
    },
  });
  return {
    ...actual,
    execFile: wrappedExecFile,
  };
});

import {
  checkpointWorkspace,
  gitEnv,
  inspectWorktree,
  leftoverWorktrees,
  listWorktrees,
  prepareWorktree,
  pruneLayerProjects,
  removeDeadWorktree,
  takeAwayWorktree,
  type GitRunner,
} from "../src";

let dir = "";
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

function installUnmountHook(cliPath: string): void {
  const fixture = readFileSync(
    join(import.meta.dirname, "fixtures/layerfs.cjs"),
    "utf8",
  );
  writeFileSync(cliPath, fixture);
  chmodSync(cliPath, 0o700);
}

beforeEach(() => {
  brokenMounts.clear();
  lazyUnmounts.length = 0;
  lazyUnmountClears = true;
  onRmdir = undefined;
  dir = mkdtempSync(join(tmpdir(), "yuki-layer-test-"));
  const cli = join(dir, "layerfs");
  installUnmountHook(cli);
  vi.stubEnv("YUKI_LAYERFS_BIN", cli);
  git(dir, "init", "-q", "-b", "main", project());
  writeFileSync(join(project(), "f"), "base");
  git(project(), "add", ".");
  git(project(), "commit", "-qm", "base");
  git(dir, "init", "--bare", "-q", "-b", "main", bareOrigin());
  git(project(), "remote", "add", "origin", bareOrigin());
  git(project(), "push", "-q", "origin", "main");
  git(project(), "remote", "set-head", "origin", "main");
});

afterEach(() => {
  brokenMounts.clear();
  onRmdir = undefined;
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")(
  "broken LayerFS FUSE mount (EIO / ENOTCONN) detection and recovery",
  () => {
    it("detaches a poisoned EIO mount on reopen and restores the last saved checkpoint", async () => {
      const first = await make(1);
      writeFileSync(join(first.path, "f"), "saved-work");
      git(first.path, "add", "f");
      git(first.path, "commit", "-qm", "saved");
      expect(await checkpointWorkspace(first.path, root())).toBe(true);
      writeFileSync(join(first.path, "f"), "unsaved-before-eio");

      // Simulate LayerFS v2.0.0 latching EIO while `workspace status` still reports ready.
      brokenMounts.set(resolve(first.path), "EIO");
      // When the daemon's force unmount succeeds, the kernel mount disappears; simulate that by
      // clearing the EIO fault on lazyUnmount if needed or via force unmount refusing first.
      writeFileSync(join(home(), "fail-force-unmount"), "");

      const reopened = await make(1);
      expect(reopened.created).toBe(true);
      expect(lazyUnmounts).toContain(resolve(first.path));
      const unmounts = readFileSync(join(home(), "unmounts.log"), "utf8")
        .trim()
        .split("\n")
        .map(
          (line) => JSON.parse(line) as { force: boolean; discard: boolean },
        );
      expect(unmounts.some((u) => u.force && u.discard)).toBe(true);
      expect(readFileSync(join(reopened.path, "f"), "utf8")).toBe("saved-work");
      expect(git(reopened.path, "branch", "--show-current")).toBe(first.branch);
    }, 20000);

    it("reports broken EIO mounts as unreadable instead of missing, fails checkpoint clearly, and isolates other tasks", async () => {
      const first = await make(1);
      const second = await make(2);
      brokenMounts.set(resolve(first.path), "EIO");

      // inspectWorktree must never report a poisoned EIO mount as `missing`.
      const facts = await inspectWorktree(runner, {
        path: first.path,
        projectPath: project(),
      });
      expect(facts.state).toBe("unreadable");
      expect(facts.said).toMatch(/I\/O error/i);

      // checkpointWorkspace fails with a clear mount-unresponsive diagnostic.
      await expect(checkpointWorkspace(first.path, root())).rejects.toThrow(
        /I\/O error/i,
      );

      // One broken mount must not break listing healthy sibling LayerFS tasks.
      const paths = await listWorktrees(runner, project(), root());
      expect(paths).toContain(second.path);
      expect(paths).not.toContain(first.path);

      // Downstream task depending on a broken upstream mount still exports its saved branch cleanly.
      const child = await make(3, first.branch);
      expect(git(child.path, "rev-parse", "HEAD")).toBe(
        git(project(), "rev-parse", "HEAD"),
      );
    }, 20000);

    it("refuses non-discard removal on a broken ENOTCONN mount and safely discards/retires when discardChanges is true", async () => {
      const first = await make(1);
      writeFileSync(join(first.path, "f"), "committed-work");
      git(first.path, "add", "f");
      git(first.path, "commit", "-qm", "committed");
      const tip = git(first.path, "rev-parse", "HEAD");
      expect(await checkpointWorkspace(first.path, root())).toBe(true);

      brokenMounts.set(resolve(first.path), "ENOTCONN");
      writeFileSync(join(home(), "fail-force-unmount"), "");

      // Without discardChanges: must NOT return `{ result: "absent" }` or drop the mount silently.
      await expect(
        takeAwayWorktree(runner, {
          path: first.path,
          projectPath: project(),
          branch: first.branch,
          deleteBranch: true,
        }),
      ).rejects.toThrow(/I\/O error/i);
      expect(existsSync(join(root(), ".layerfs", "task-1.json"))).toBe(true);

      // With discardChanges: detaches broken mount, checks committed branch ancestry, preserves
      // unmerged commits in the LayerFS branch, and unmounts cleanly.
      const taken = await takeAwayWorktree(runner, {
        path: first.path,
        projectPath: project(),
        branch: first.branch,
        deleteBranch: true,
        discardChanges: true,
      });
      expect(taken).toEqual({ result: "removed", branch: "kept" });
      expect(existsSync(first.path)).toBe(false);
      // Reopening recovers the committed tip cleanly.
      const reopened = await make(1);
      expect(git(reopened.path, "rev-parse", "HEAD")).toBe(tip);
    }, 20000);

    it("detaches a broken EIO mount in removeDeadWorktree when the source project is gone", async () => {
      const first = await make(1);
      brokenMounts.set(resolve(first.path), "EIO");
      writeFileSync(join(home(), "fail-force-unmount"), "");

      // While source still exists, ready:true workspace is still protected.
      await expect(removeDeadWorktree(root(), first.path)).rejects.toThrow(
        /cannot be removed as plain files/i,
      );

      // Once source project is permanently gone, removeDeadWorktree detaches the broken mount.
      rmSync(project(), { recursive: true, force: true });
      await removeDeadWorktree(root(), first.path);
      expect(existsSync(first.path)).toBe(false);
      expect(existsSync(join(root(), ".layerfs", "task-1.json"))).toBe(false);
      expect(lazyUnmounts).toContain(resolve(first.path));
    }, 20000);

    it("surfaces a clear error when neither force unmount nor lazy unmount can clear EIO", async () => {
      const first = await make(1);
      brokenMounts.set(resolve(first.path), "EIO");
      lazyUnmountClears = false;

      await expect(make(1)).rejects.toMatchObject({
        said: expect.stringMatching(
          /unresponsive \(I\/O error\) and could not be detached/,
        ),
      });
      expect(lazyUnmounts).toContain(resolve(first.path));
    }, 20000);

    it("surfaces broken EIO LayerFS mounts in leftoverWorktrees instead of hiding them", async () => {
      const first = await make(1);
      const second = await make(2);
      brokenMounts.set(resolve(first.path), "EIO");

      const leftovers = await leftoverWorktrees(root(), [second.path]);
      expect(leftovers).toEqual([
        { path: first.path, projectId: "", number: 1 },
      ]);
    }, 20000);

    it("canonicalizes symlinked worktree roots before calling lazy unmount on a broken EIO mount", async () => {
      const realRoot = join(dir, "real-worktrees");
      const linkRoot = join(dir, "linked-worktrees");
      mkdirSync(realRoot, { recursive: true });
      symlinkSync(realRoot, linkRoot);

      const first = await prepareWorktree(runner, {
        projectPath: project(),
        root: linkRoot,
        projectId: "alpha",
        number: 1,
      });
      expect(await checkpointWorkspace(first.path, linkRoot)).toBe(true);

      // Poison the canonical mountpoint (just like Linux VFS when accessing through a symlinked parent).
      const canonicalPath = join(realpathSync(realRoot), "task-1");
      brokenMounts.set(canonicalPath, "EIO");
      writeFileSync(
        join(linkRoot, ".layerfs", "runtime", "fail-force-unmount"),
        "",
      );

      const prevLen = lazyUnmounts.length;
      const reopened = await prepareWorktree(runner, {
        projectPath: project(),
        root: linkRoot,
        projectId: "alpha",
        number: 1,
      });
      expect(reopened.created).toBe(true);
      const calledTargets = lazyUnmounts.slice(prevLen);
      expect(calledTargets).toContain(canonicalPath);
      expect(calledTargets).not.toContain(resolve(first.path));
    }, 20000);

    it("protects a fresh discardChanges snapshot from concurrent pruneLayerProjects between unmount and branch fork", async () => {
      const first = await make(1);
      writeFileSync(join(first.path, "f"), "committed-tip");
      git(first.path, "add", "f");
      git(first.path, "commit", "-qm", "committed tip");
      const tip = git(first.path, "rev-parse", "HEAD");
      // Leave an uncommitted file so discardChanges seeds a fresh per-SHA snapshot project.
      writeFileSync(join(first.path, "dirty.txt"), "discard me");

      let prunedDuringUnmount = false;
      onRmdir = async (target) => {
        if (resolve(target) === resolve(first.path)) {
          prunedDuringUnmount = true;
          await pruneLayerProjects(root());
        }
      };

      const taken = await takeAwayWorktree(runner, {
        path: first.path,
        projectPath: project(),
        branch: first.branch,
        discardChanges: true,
        deleteBranch: false,
      });
      expect(prunedDuringUnmount).toBe(true);
      expect(taken).toEqual({ result: "removed", branch: "none" });

      // Reopening succeeds from the fresh snapshot with the committed tip intact and dirty file gone.
      const reopened = await make(1);
      expect(git(reopened.path, "rev-parse", "HEAD")).toBe(tip);
      expect(readFileSync(join(reopened.path, "f"), "utf8")).toBe(
        "committed-tip",
      );
      expect(existsSync(join(reopened.path, "dirty.txt"))).toBe(false);
    }, 20000);
  },
);
