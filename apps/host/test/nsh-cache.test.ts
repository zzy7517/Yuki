import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  dockerArgsFor,
  installArchiveToCache,
  pinnedBinaryPath,
  resolveToolsDir,
} from "../../../scripts/nsh.mjs";

const dirs: string[] = [];

function scratch(prefix = "nsh-cache-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeFakeArchive(workDir: string, marker: string) {
  const src = join(workDir, `src-${marker}`);
  const binDir = join(src, "nsh", "bin");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(binDir, "nsh"), `#!/bin/sh\necho "nsh ${marker}"\n`, {
    mode: 0o755,
  });
  const archivePath = join(workDir, `nsh-${marker}.tar.gz`);
  execFileSync("tar", ["-czf", archivePath, "-C", src, "nsh"]);
  const sha256 = createHash("sha256")
    .update(readFileSync(archivePath))
    .digest("hex");
  return {
    archivePath,
    release: { archive: `nsh-${marker}.tar.gz`, sha256 },
  };
}

describe("scripts/nsh.mjs shared cache", () => {
  it("resolves a cross-worktree shared cache directory on each platform", () => {
    expect(
      resolveToolsDir({
        root: "/worktrees/task-1",
        env: { YUKI_NSH_CACHE_DIR: "/custom/cache" },
        platform: "linux",
        homeDir: "/home/alice",
      }),
    ).toBe("/custom/cache");

    expect(
      resolveToolsDir({
        root: "/worktrees/task-1",
        env: { XDG_CACHE_HOME: "/xdg/cache" },
        platform: "linux",
        homeDir: "/home/alice",
      }),
    ).toBe(join("/xdg/cache", "yuki-nsh"));

    expect(
      resolveToolsDir({
        root: "/worktrees/task-1",
        env: {},
        platform: "linux",
        homeDir: "/home/alice",
      }),
    ).toBe(join("/home/alice", ".cache", "yuki-nsh"));

    expect(
      resolveToolsDir({
        root: "/worktrees/task-1",
        env: {},
        platform: "darwin",
        homeDir: "/Users/alice",
      }),
    ).toBe(join("/Users/alice", "Library", "Caches", "yuki-nsh"));

    expect(
      resolveToolsDir({
        root: "/worktrees/task-1",
        env: { LOCALAPPDATA: String.raw`C:\Users\alice\AppData\Local` },
        platform: "win32",
        homeDir: String.raw`C:\Users\alice`,
      }),
    ).toBe(join(String.raw`C:\Users\alice\AppData\Local`, "yuki-nsh"));

    expect(
      resolveToolsDir({
        root: "/worktrees/task-1",
        env: {},
        platform: "linux",
        homeDir: "",
      }),
    ).toBe(join("/worktrees/task-1", ".tools"));
  });

  it("verifies checksum, unpacks atomically, removes temporary tarball, and tolerates concurrent winner", () => {
    const dir = scratch();
    const toolsDir = join(dir, "cache");
    mkdirSync(toolsDir, { recursive: true });

    const good = makeFakeArchive(dir, "0.9.0");
    const installed = installArchiveToCache({
      toolsDir,
      archivePath: good.archivePath,
      release: good.release,
      version: "0.9.0",
      platform: "linux",
    });

    expect(installed).toBe(pinnedBinaryPath(toolsDir, "0.9.0", "linux"));
    expect(existsSync(installed)).toBe(true);
    // Temporary tarball and staging directories must be cleaned up!
    expect(existsSync(good.archivePath)).toBe(false);
    expect(readdirSync(toolsDir)).toEqual(["nsh-v0.9.0"]);

    // Concurrent second install with valid archive succeeds cleanly and cleans up staging + tarball.
    const second = makeFakeArchive(dir, "0.9.0-dup");
    expect(
      installArchiveToCache({
        toolsDir,
        archivePath: second.archivePath,
        release: second.release,
        version: "0.9.0",
        platform: "linux",
      }),
    ).toBe(installed);
    expect(existsSync(second.archivePath)).toBe(false);
    expect(readdirSync(toolsDir)).toEqual(["nsh-v0.9.0"]);

    // Tampered archive is rejected and deleted without touching the existing valid install.
    const bad = makeFakeArchive(dir, "bad");
    expect(() =>
      installArchiveToCache({
        toolsDir,
        archivePath: bad.archivePath,
        release: { archive: bad.release.archive, sha256: "0".repeat(64) },
        version: "0.9.1",
        platform: "linux",
      }),
    ).toThrow(/checksum differs/iu);
    expect(existsSync(bad.archivePath)).toBe(false);
    expect(existsSync(join(toolsDir, "nsh-v0.9.1"))).toBe(false);
    expect(existsSync(installed)).toBe(true);
  });

  it("mounts the shared cache into docker when toolsDir sits outside repoRoot", () => {
    const external = dockerArgsFor({
      repoRoot: "/worktrees/task-1",
      appDir: "/worktrees/task-1/apps/client",
      toolsDir: "/home/alice/.cache/yuki-nsh",
      homeDir: "/home/alice/.cache/yuki-nsh/nsh-home",
      pinnedPath: "/home/alice/.cache/yuki-nsh/nsh-v0.9.0/nsh/bin/nsh",
      argv: ["check"],
      uid: 1000,
      gid: 1000,
    });
    expect(external).toContain(
      "--volume=/home/alice/.cache/yuki-nsh:/home/alice/.cache/yuki-nsh:ro",
    );
    expect(external).toContain("--volume=/worktrees/task-1:/worktrees/task-1");

    const internal = dockerArgsFor({
      repoRoot: "/worktrees/task-1",
      appDir: "/worktrees/task-1/apps/client",
      toolsDir: "/worktrees/task-1/.tools",
      homeDir: "/worktrees/task-1/.tools/nsh-home",
      pinnedPath: "/worktrees/task-1/.tools/nsh-v0.9.0/nsh/bin/nsh",
      argv: ["check"],
      uid: 1000,
      gid: 1000,
    });
    expect(internal).not.toContain(
      "--volume=/worktrees/task-1/.tools:/worktrees/task-1/.tools:ro",
    );
  });
});
