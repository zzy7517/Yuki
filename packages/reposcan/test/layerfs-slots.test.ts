import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { worktreeInventory } from "../src/cleanup";
import {
  layerGuide,
  layerMountSnapshot,
  setLayerMaxWorkspaces,
  unmountLayer,
} from "../src/layerfs";
import { prepareWorktree, type GitRunner } from "../src/worktree";

const dirs: string[] = [];

function tempDir(prefix = "yuki-layer-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const git: GitRunner = {
  build: "host",
  async ask(args, cwd) {
    try {
      const stdout = execFileSync("git", ["-C", cwd, ...args], {
        encoding: "utf8",
      });
      return { ok: true, stdout };
    } catch (error) {
      const err = error as { stderr?: string; status?: number };
      return {
        ok: false,
        why: "refused",
        ...(typeof err.status === "number" ? { exitCode: err.status } : {}),
        said: (err.stderr?.trim() ?? "") || "git failed",
      };
    }
  },
};

function initRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["-C", dir, "init", "-b", "main", "-q"]);
  execFileSync("git", ["-C", dir, "config", "user.name", "Test"]);
  execFileSync("git", ["-C", dir, "config", "user.email", "test@example.com"]);
  writeFileSync(join(dir, "README.md"), "hello\n");
  execFileSync("git", ["-C", dir, "add", "README.md"]);
  execFileSync("git", ["-C", dir, "commit", "-q", "-m", "init"]);
}

function setupFakeCli(dir: string): string {
  const bin = join(dir, "layerfs");
  copyFileSync(join(import.meta.dirname, "fixtures", "layerfs.cjs"), bin);
  chmodSync(bin, 0o700);
  vi.stubEnv("YUKI_LAYERFS_BIN", bin);
  return bin;
}

describe.skipIf(process.platform === "win32")(
  "LayerFS mount slots, limit updates, and safe unmount",
  () => {
    it("omits slot metadata for machines where LayerFS is not installed", async () => {
      vi.stubEnv("YUKI_LAYERFS_BIN", "");
      const base = tempDir();
      const root = join(base, "worktrees");
      mkdirSync(root, { recursive: true });
      expect(await layerMountSnapshot(root)).toBeUndefined();
      const inventory = await worktreeInventory(root, []);
      expect(inventory.layerSlots).toBeUndefined();
      expect(inventory.layerMounted).toBeUndefined();
    });

    it("reports mounted count, capacity, mounted paths (including via symlinks), and guide slots", async () => {
      const base = tempDir();
      setupFakeCli(base);
      const repo = join(base, "repo");
      const root = join(base, "worktrees");
      initRepo(repo);
      mkdirSync(root, { recursive: true });

      // Before any mount, read-only probe does not create runtime home and reports 0 / 16.
      const before = await layerMountSnapshot(root);
      expect(before?.slots).toEqual({
        mountedCount: 0,
        maxWorkspaces: 16,
        daemonRunning: false,
      });
      expect(existsSync(join(root, ".layerfs", "runtime", "home"))).toBe(false);

      const wt1 = await prepareWorktree(git, {
        projectPath: repo,
        projectId: "p1",
        number: 1,
        root,
      });
      const wt2 = await prepareWorktree(git, {
        projectPath: repo,
        projectId: "p1",
        number: 2,
        root,
      });
      const unmounted = join(root, "task-3");

      const inv = await worktreeInventory(root, [
        wt1.path,
        wt2.path,
        unmounted,
      ]);
      expect(inv.layerSlots).toEqual({
        mountedCount: 2,
        maxWorkspaces: 16,
        daemonRunning: true,
      });
      expect(inv.layerMounted).toEqual({
        [wt1.path]: true,
        [wt2.path]: true,
      });

      // Symlinked worktrees root still attributes mounted slots cleanly (claimed + leftover).
      const alias = join(base, "worktrees-link");
      symlinkSync(root, alias, "dir");
      const aliasPath1 = join(alias, "task-1");
      const aliasPath2 = join(alias, "task-2");
      const aliasInv = await worktreeInventory(alias, [aliasPath1]);
      expect(aliasInv.layerMounted).toEqual({
        [aliasPath1]: true,
        [aliasPath2]: true,
      });

      const guide = await layerGuide(root, {});
      expect(guide.checks?.slots).toEqual({
        mountedCount: 2,
        maxWorkspaces: 16,
        daemonRunning: true,
      });
    });

    it("validates 1-256 bounds, updates limit when idle, and reports inUse while daemon is running", async () => {
      const base = tempDir();
      setupFakeCli(base);
      const repo = join(base, "repo");
      const root = join(base, "worktrees");
      initRepo(repo);
      mkdirSync(root, { recursive: true });

      for (const bad of [0, -1, 257, 1.5, Number.NaN]) {
        expect(await setLayerMaxWorkspaces(root, bad)).toEqual({
          ok: false,
          reason: "invalid",
        });
      }

      // Idle machine: update succeeds and subsequent probe/guide reflect 64 immediately.
      const updated = await setLayerMaxWorkspaces(root, 64);
      expect(updated).toEqual({
        ok: true,
        maxWorkspaces: 64,
        slots: { mountedCount: 0, maxWorkspaces: 64, daemonRunning: false },
      });
      expect((await layerMountSnapshot(root))?.slots).toEqual({
        mountedCount: 0,
        maxWorkspaces: 64,
        daemonRunning: false,
      });

      // Mount one workspace so daemon is live: update must cleanly report `inUse`.
      await prepareWorktree(git, {
        projectPath: repo,
        projectId: "p1",
        number: 1,
        root,
      });
      const refused = await setLayerMaxWorkspaces(root, 128);
      expect(refused).toMatchObject({
        ok: false,
        reason: "inUse",
        slots: { mountedCount: 1, maxWorkspaces: 64, daemonRunning: true },
      });
    });

    it("safely checkpoints and unmounts without deleting snapshots or uncommitted work, and skips Busy mounts", async () => {
      const base = tempDir();
      setupFakeCli(base);
      const repo = join(base, "repo");
      const root = join(base, "worktrees");
      initRepo(repo);
      mkdirSync(root, { recursive: true });

      const wt = await prepareWorktree(git, {
        projectPath: repo,
        projectId: "p1",
        number: 7,
        root,
      });
      writeFileSync(join(wt.path, "draft.txt"), "keep-me-safely\n");

      // Busy mount is safely skipped without --force/--discard and without touching files.
      const runtime = join(root, ".layerfs", "runtime");
      writeFileSync(join(runtime, "busy"), "");
      expect(await unmountLayer(wt.path, root)).toMatchObject({
        outcome: "skipped",
        reason: "busy",
      });
      expect(readFileSync(join(wt.path, "draft.txt"), "utf8")).toBe(
        "keep-me-safely\n",
      );
      const unmounts = readFileSync(join(runtime, "unmounts.log"), "utf8")
        .trim()
        .split("\n")
        .map(
          (line) => JSON.parse(line) as { force: boolean; discard: boolean },
        );
      expect(unmounts).toEqual([
        expect.objectContaining({ force: false, discard: false }),
      ]);

      // Clear busy -> safe unmount succeeds, frees slot, keeps .layerfs record and snapshot!
      rmSync(join(runtime, "busy"));
      expect(await unmountLayer(wt.path, root)).toEqual({
        outcome: "unmounted",
      });
      expect(existsSync(wt.path)).toBe(false);
      expect(existsSync(join(root, ".layerfs", "task-7.json"))).toBe(true);
      expect((await layerMountSnapshot(root))?.slots.mountedCount).toBe(0);

      // Re-calling unmountLayer on already-unmounted task skips cleanly.
      expect(await unmountLayer(wt.path, root)).toEqual({
        outcome: "skipped",
        reason: "not-mounted",
      });

      // Reopening the task remounts the exact saved snapshot with uncommitted work intact!
      const reopened = await prepareWorktree(git, {
        projectPath: repo,
        projectId: "p1",
        number: 7,
        root,
      });
      expect(readFileSync(join(reopened.path, "draft.txt"), "utf8")).toBe(
        "keep-me-safely\n",
      );
    });
  },
);

describe.skipIf(process.env.YUKI_TEST_LAYERFS_NATIVE !== "1")(
  "native LayerFS 2.0.0 slots, limit update, and safe unmount",
  () => {
    it("verifies real layerfs 2.0.0 limit update, Busy skip, and snapshot-preserving unmount", async () => {
      vi.stubEnv(
        "YUKI_LAYERFS_BIN",
        (process.env.YUKI_NATIVE_LAYERFS_BIN ?? "") || undefined,
      );
      const base = tempDir("yuki-layer-native-slots-");
      const repo = join(base, "repo");
      const root = join(base, "worktrees");
      initRepo(repo);
      mkdirSync(root, { recursive: true });

      try {
        // 1. Update limit before daemon starts.
        const updated = await setLayerMaxWorkspaces(root, 32);
        expect(updated).toEqual({
          ok: true,
          maxWorkspaces: 32,
          slots: { mountedCount: 0, maxWorkspaces: 32, daemonRunning: false },
        });

        // 2. Mount workspace and write uncommitted file.
        const wt = await prepareWorktree(git, {
          projectPath: repo,
          projectId: "p1",
          number: 11,
          root,
        });
        writeFileSync(join(wt.path, "unsaved.txt"), "native-uncommitted\n");

        const inv = await worktreeInventory(root, [wt.path]);
        expect(inv.layerSlots).toEqual({
          mountedCount: 1,
          maxWorkspaces: 32,
          daemonRunning: true,
        });
        expect(inv.layerMounted).toEqual({ [wt.path]: true });

        // 3. Updating limit while daemon is running cleanly returns inUse.
        expect(await setLayerMaxWorkspaces(root, 64)).toMatchObject({
          ok: false,
          reason: "inUse",
          slots: { mountedCount: 1, maxWorkspaces: 32, daemonRunning: true },
        });

        // 4. Process holding cwd inside mount causes Busy skip (never force-kills).
        const holder = spawn("sleep", ["3"], { cwd: wt.path, stdio: "ignore" });
        await new Promise((resolve) => {
          setTimeout(resolve, 200);
        });
        try {
          expect(await unmountLayer(wt.path, root)).toMatchObject({
            outcome: "skipped",
            reason: "busy",
          });
        } finally {
          holder.kill("SIGTERM");
          await new Promise((resolve) => {
            holder.once("close", resolve);
          });
        }

        // 5. Safe unmount saves snapshot, frees slot, and preserves uncommitted edits on reopen!
        expect(await unmountLayer(wt.path, root)).toEqual({
          outcome: "unmounted",
        });
        expect((await layerMountSnapshot(root))?.slots.mountedCount).toBe(0);

        const reopened = await prepareWorktree(git, {
          projectPath: repo,
          projectId: "p1",
          number: 11,
          root,
        });
        expect(readFileSync(join(reopened.path, "unsaved.txt"), "utf8")).toBe(
          "native-uncommitted\n",
        );
        // Clean unmount before temp directory removal.
        expect(await unmountLayer(reopened.path, root)).toEqual({
          outcome: "unmounted",
        });
      } finally {
        // Ensure daemon doesn't hold temp dir open if an assertion failed mid-test.
        await unmountLayer(join(root, "task-11"), root).catch(() => undefined);
      }
    }, 30_000);
  },
);
