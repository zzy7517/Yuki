import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const brokenMounts = new Map<string, "EIO" | "ENOTCONN">();
let readdirOnly = false;
let onRmdir: ((target: string) => Promise<void> | void) | undefined;

function brokenErrorFor(target: unknown): NodeJS.ErrnoException | undefined {
  if (typeof target !== "string") {
    return undefined;
  }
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
    // The copy-based CLI empties the directory on a successful unmount.
    if (!existsSync(mount.endsWith("/.git") ? mount : join(mount, ".git"))) {
      brokenMounts.delete(mount);
      continue;
    }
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
      if (!readdirOnly && broken) {
        throw broken;
      }
      return actual.lstat(target, options);
    },
    stat: async (
      target: Parameters<typeof actual.stat>[0],
      options?: Parameters<typeof actual.stat>[1],
    ) => {
      const broken = brokenErrorFor(target);
      if (broken) {
        throw broken;
      }
      return actual.stat(target, options);
    },
    readdir: async (
      target: Parameters<typeof actual.readdir>[0],
      options?: Parameters<typeof actual.readdir>[1],
    ) => {
      const broken = brokenErrorFor(target);
      if (broken) {
        throw broken;
      }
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
  unmountLayer,
  type GitRunner,
} from "../src";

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
  readdirOnly = false;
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
  if (native) {
    native = false;
    console.info("Retained native LayerFS test directory", dir);
  } else {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe.skipIf(process.platform === "win32")(
  "broken LayerFS FUSE mount (EIO / ENOTCONN) detection and recovery",
  () => {
    it("checkpoints the writable layer before detaching a poisoned EIO mount on reopen", async () => {
      const first = await make(1);
      writeFileSync(join(first.path, "f"), "saved-work");
      git(first.path, "add", "f");
      git(first.path, "commit", "-qm", "saved");
      expect(await checkpointWorkspace(first.path, root())).toBe(true);
      writeFileSync(join(first.path, "f"), "unsaved-before-eio");

      // Simulate LayerFS v2.0.0 latching EIO while `workspace status` still reports ready.
      brokenMounts.set(resolve(first.path), "EIO");
      const reopened = await make(1);
      expect(reopened.created).toBe(true);
      const unmounts = readFileSync(join(home(), "unmounts.log"), "utf8")
        .trim()
        .split("\n")
        .map(
          (line) => JSON.parse(line) as { force: boolean; discard: boolean },
        );
      expect(unmounts).toEqual([
        expect.objectContaining({ force: false, discard: false }),
      ]);
      expect(readFileSync(join(reopened.path, "f"), "utf8")).toBe(
        "unsaved-before-eio",
      );
      expect(git(reopened.path, "branch", "--show-current")).toBe(first.branch);
    }, 20_000);

    it("recovers when cached directory entries still work but Git metadata returns EIO", async () => {
      const first = await make(1);
      writeFileSync(join(first.path, "f"), "unsaved");
      brokenMounts.set(join(first.path, ".git"), "EIO");
      const reopened = await make(1);
      expect(reopened.created).toBe(true);
      expect(readFileSync(join(reopened.path, "f"), "utf8")).toBe("unsaved");
    }, 20_000);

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
      expect(facts.said).toMatch(/I\/O error/iu);

      // checkpointWorkspace fails with a clear mount-unresponsive diagnostic.
      await expect(checkpointWorkspace(first.path, root())).rejects.toThrow(
        /I\/O error/iu,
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
    }, 20_000);

    it("refuses non-discard removal on a broken ENOTCONN mount and safely discards/retires when discardChanges is true", async () => {
      const first = await make(1);
      writeFileSync(join(first.path, "f"), "committed-work");
      git(first.path, "add", "f");
      git(first.path, "commit", "-qm", "committed");
      const tip = git(first.path, "rev-parse", "HEAD");
      expect(await checkpointWorkspace(first.path, root())).toBe(true);

      brokenMounts.set(resolve(first.path), "ENOTCONN");

      // Without discardChanges: must NOT return `{ result: "absent" }` or drop the mount silently.
      await expect(
        takeAwayWorktree(runner, {
          path: first.path,
          projectPath: project(),
          branch: first.branch,
          deleteBranch: true,
        }),
      ).rejects.toThrow(/I\/O error/iu);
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
    }, 20_000);

    it("detaches a broken EIO mount in removeDeadWorktree when the source project is gone", async () => {
      const first = await make(1);
      brokenMounts.set(resolve(first.path), "EIO");

      // While source still exists, ready:true workspace is still protected.
      await expect(removeDeadWorktree(root(), first.path)).rejects.toThrow(
        /cannot be removed as plain files/iu,
      );

      // Once source project is permanently gone, removeDeadWorktree detaches the broken mount.
      rmSync(project(), { recursive: true, force: true });
      await removeDeadWorktree(root(), first.path);
      expect(existsSync(first.path)).toBe(false);
      expect(existsSync(join(root(), ".layerfs", "task-1.json"))).toBe(false);
    }, 20_000);

    it.each(["fail-save", "busy", "dirty-on-unmount", "retained"])(
      "keeps the upper layer and avoids a second detach or mount on %s",
      async (failure) => {
        const first = await make(1);
        writeFileSync(join(first.path, "f"), "only on the upper layer");
        brokenMounts.set(resolve(first.path), "ENOTCONN");
        writeFileSync(join(home(), failure), "");
        await expect(make(1)).rejects.toMatchObject({
          message: expect.stringMatching(/LayerFS.*recovery/iu),
          said: expect.stringMatching(
            failure === "retained" ? /do not resend/u : /Busy|Dirty/u,
          ),
        });
        const log = join(home(), "unmounts.log");
        if (failure === "fail-save") {
          expect(existsSync(log)).toBe(false);
        } else {
          const calls = readFileSync(log, "utf8").trim().split("\n");
          expect(calls).toHaveLength(1);
          expect(JSON.parse(calls[0] ?? "")).toMatchObject({
            force: false,
            discard: false,
          });
        }
        expect(readFileSync(join(first.path, "f"), "utf8")).toBe(
          "only on the upper layer",
        );
        expect(existsSync(join(root(), ".layerfs", "task-1.json"))).toBe(true);
      },
      20_000,
    );

    it("refuses to act on another workspace's handle even with an EIO at the expected path", async () => {
      const first = await make(1);
      const second = await make(2);
      const record = join(root(), ".layerfs", "task-1.json");
      const other = readFileSync(join(root(), ".layerfs", "task-2.json"));
      writeFileSync(record, other);
      brokenMounts.set(resolve(first.path), "EIO");
      await expect(make(1)).rejects.toMatchObject({
        message: expect.stringMatching(/LayerFS.*recovery/iu),
      });
      expect(existsSync(join(home(), "unmounts.log"))).toBe(false);
      expect(readFileSync(join(second.path, "f"), "utf8")).toBe("base");
    }, 20_000);

    it("identifies the previous lazy detach with a retained registration instead of masking Exists as Git failure", async () => {
      const first = await make(1);
      // An empty mount point with the handle still retained in LayerFS.
      const upper = join(dir, "upper");
      renameSync(first.path, upper);
      mkdirSync(first.path);
      writeFileSync(join(home(), "retained"), "");
      await expect(
        prepareWorktree(
          { ...runner, build: "remote" },
          {
            projectPath: project(),
            root: root(),
            projectId: "alpha",
            number: 1,
            known: first.branch,
            place: first.path,
          },
        ),
      ).rejects.toMatchObject({
        message: expect.stringMatching(
          /LayerFS.*recovery.*SSH host's Details/iu,
        ),
        said: expect.stringMatching(/do not resend/u),
      });
      expect(existsSync(join(home(), "unmounts.log"))).toBe(false);
    }, 20_000);

    it("surfaces broken EIO LayerFS mounts in leftoverWorktrees instead of hiding them", async () => {
      const first = await make(1);
      const second = await make(2);
      brokenMounts.set(resolve(first.path), "EIO");

      const leftovers = await leftoverWorktrees(root(), [second.path]);
      expect(leftovers).toEqual([
        { path: first.path, projectId: "", number: 1 },
      ]);
    }, 20_000);

    it("recognizes a readdir-only fault through a symlinked root at save and reopen", async () => {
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
      writeFileSync(join(first.path, "f"), "rescue me");
      brokenMounts.set(canonicalPath, "EIO");
      readdirOnly = true;
      await expect(
        checkpointWorkspace(canonicalPath, linkRoot),
      ).rejects.toThrow(/I\/O error.*checkpoint.*project export/iu);
      const { project: savedProject, id } = JSON.parse(
        readFileSync(join(linkRoot, ".layerfs", "task-1.json"), "utf8"),
      );
      expect(
        readFileSync(
          join(linkRoot, ".layerfs", "runtime", savedProject, id, "f"),
          "utf8",
        ),
      ).toBe("rescue me");
      expect(
        existsSync(join(linkRoot, ".layerfs", "runtime", "unmounts.log")),
      ).toBe(false);
      const reopened = await prepareWorktree(runner, {
        projectPath: project(),
        root: linkRoot,
        projectId: "alpha",
        number: 1,
      });
      expect(reopened.created).toBe(true);
      expect(git(reopened.path, "branch", "--show-current")).toBe(first.branch);
    }, 20_000);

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
    }, 20_000);
  },
);

// Inject only the kernel probe failure. The registry, checkpoint and both mounts are real.
it.skipIf(process.env.YUKI_TEST_LAYERFS_NATIVE !== "1")(
  "native LayerFS recovery preserves changes across a simulated EIO",
  async () => {
    native = true;
    vi.stubEnv("YUKI_LAYERFS_BIN", undefined);
    const first = await make(1);
    expect(first.layerfs).toBe(true);
    writeFileSync(join(first.path, "f"), "only in the overlay");
    brokenMounts.set(resolve(first.path), "EIO");
    const reopened = await make(1);
    expect(reopened.created).toBe(true);
    expect(readFileSync(join(reopened.path, "f"), "utf8")).toBe(
      "only in the overlay",
    );
    expect(await unmountLayer(first.path, root())).toEqual({
      outcome: "unmounted",
    });
  },
  120_000,
);
