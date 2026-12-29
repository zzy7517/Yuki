import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveShellRealpath } from "../src/ssh/shell-places";
import { validateContainedCwd, validateLocalCwd } from "../src/swarms/store";
import { SwarmError } from "../src/swarms/types";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const raw = mkdtempSync(join(tmpdir(), prefix));
  const dir = realpathSync(raw);
  tempDirs.push(dir);
  return dir;
}

function createGitRepoWithSubdir(root: string): {
  readonly repoRoot: string;
  readonly subDir: string;
} {
  const repoRoot = join(root, "repo");
  const subDir = join(repoRoot, "packages", "sub");
  mkdirSync(subDir, { recursive: true });
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
  };
  execFileSync("git", ["init", "--quiet", "-b", "main", repoRoot], { env });
  writeFileSync(join(repoRoot, "README.md"), "Root repo\n");
  writeFileSync(join(subDir, "index.ts"), "export const answer = 42;\n");
  return { repoRoot, subDir };
}

async function resolveRealDir(target: string): Promise<string | null> {
  try {
    const canonical = realpathSync(target);
    return statSync(canonical).isDirectory() ? canonical : null;
  } catch {
    return null;
  }
}

async function runPosixRealpath(target: string): Promise<string | null> {
  const physical = await resolveShellRealpath(target, async (script) => {
    try {
      const stdout = execFileSync("/bin/sh", ["-c", script], {
        encoding: "utf8",
        timeout: 2000,
        env: { PATH: process.env.PATH },
      });
      return { code: 0, stdout: `login banner\n${stdout}`, stderr: "" };
    } catch {
      return { code: 1, stdout: "", stderr: "" };
    }
  });
  return physical;
}

async function expectBadCwd(
  promise: Promise<string>,
  messagePart: string,
): Promise<void> {
  const failure = await promise.catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(SwarmError);
  if (failure instanceof SwarmError) {
    expect(failure.status).toBe(403);
    expect(failure.code).toBe("bad_cwd");
    expect(failure.message).toContain(messagePart);
  }
}

describe("validateContainedCwd physical-path containment", () => {
  it("blocks symlink escapes to /etc, ~/.ssh, and remoteDataDir while allowing valid git-repo subdirectories", async () => {
    const root = makeTempDir("yuki-swarm-contain-");
    const { repoRoot, subDir } = createGitRepoWithSubdir(root);
    const outsideEtc = join(root, "fake-etc");
    const outsideSsh = join(root, "fake-ssh");
    const remoteDataDir = join(root, ".yuki-remote");
    const swarmData = join(remoteDataDir, "swarms", "sw_0123456789");
    const ownWorktree = join(remoteDataDir, "worktrees", "task-42");
    const ownWorktreeSub = join(ownWorktree, "packages", "api");
    const siblingWorktree = join(remoteDataDir, "worktrees", "task-99");
    const prefixCollision = `${repoRoot}-evil`;
    mkdirSync(outsideEtc, { recursive: true });
    mkdirSync(outsideSsh, { recursive: true });
    mkdirSync(swarmData, { recursive: true });
    mkdirSync(ownWorktreeSub, { recursive: true });
    mkdirSync(siblingWorktree, { recursive: true });
    mkdirSync(prefixCollision, { recursive: true });

    // Symlinks placed inside the allowed project repo and inside the trusted task worktree.
    const escapeEtc = join(repoRoot, "escape-etc");
    const escapeSsh = join(repoRoot, "escape-ssh");
    const escapeData = join(repoRoot, "escape-data");
    const escapeSibling = join(ownWorktree, "escape-sibling");
    const escapeOutside = join(ownWorktree, "escape-out");
    symlinkSync(outsideEtc, escapeEtc);
    symlinkSync(outsideSsh, escapeSsh);
    symlinkSync(swarmData, escapeData);
    symlinkSync(siblingWorktree, escapeSibling);
    symlinkSync(outsideEtc, escapeOutside);

    // Symlinked alias pointing to the repo root (simulating /var -> /private/var).
    const aliasedRepo = join(root, "repo-alias");
    symlinkSync(repoRoot, aliasedRepo);

    // Verify with both Node realpath and POSIX shell `cd -P && pwd -P` resolvers.
    for (const resolver of [resolveRealDir, runPosixRealpath]) {
      // 1. Valid subdirectory inside a git repo (no `.git` at subDir itself) MUST succeed.
      expect(
        await validateContainedCwd({
          candidate: subDir,
          flavor: "posix",
          dataDir: remoteDataDir,
          allowedRoots: [repoRoot],
          resolveRealDirectory: resolver,
        }),
      ).toBe(subDir);

      // 2. Symlinked root alias matches physical candidate.
      expect(
        await validateContainedCwd({
          candidate: join(aliasedRepo, "packages", "sub"),
          flavor: "posix",
          dataDir: remoteDataDir,
          allowedRoots: [aliasedRepo],
          resolveRealDirectory: resolver,
        }),
      ).toBe(subDir);

      // 3. Own trusted task worktree subdirectory inside dataDir is allowed.
      expect(
        await validateContainedCwd({
          candidate: ownWorktreeSub,
          flavor: "posix",
          dataDir: remoteDataDir,
          allowedRoots: [repoRoot],
          trustedRoots: [ownWorktree],
          resolveRealDirectory: resolver,
        }),
      ).toBe(ownWorktreeSub);

      // 4. Symlink escapes to /etc, ~/.ssh, and remoteDataDir MUST be refused.
      await expectBadCwd(
        validateContainedCwd({
          candidate: escapeEtc,
          flavor: "posix",
          dataDir: remoteDataDir,
          allowedRoots: [repoRoot],
          resolveRealDirectory: resolver,
        }),
        "allowed project directories",
      );
      await expectBadCwd(
        validateContainedCwd({
          candidate: escapeSsh,
          flavor: "posix",
          dataDir: remoteDataDir,
          allowedRoots: [repoRoot],
          resolveRealDirectory: resolver,
        }),
        "allowed project directories",
      );
      await expectBadCwd(
        validateContainedCwd({
          candidate: escapeData,
          flavor: "posix",
          dataDir: remoteDataDir,
          allowedRoots: [repoRoot],
          resolveRealDirectory: resolver,
        }),
        "host data directory",
      );
      await expectBadCwd(
        validateContainedCwd({
          candidate: escapeSibling,
          flavor: "posix",
          dataDir: remoteDataDir,
          allowedRoots: [repoRoot],
          trustedRoots: [ownWorktree],
          resolveRealDirectory: resolver,
        }),
        "host data directory",
      );
      await expectBadCwd(
        validateContainedCwd({
          candidate: escapeOutside,
          flavor: "posix",
          dataDir: remoteDataDir,
          allowedRoots: [repoRoot],
          trustedRoots: [ownWorktree],
          resolveRealDirectory: resolver,
        }),
        "allowed project directories",
      );
      await expectBadCwd(
        validateContainedCwd({
          candidate: prefixCollision,
          flavor: "posix",
          dataDir: remoteDataDir,
          allowedRoots: [repoRoot],
          resolveRealDirectory: resolver,
        }),
        "allowed project directories",
      );
    }

    // 5. Non-existent paths, files, and failing resolvers fail closed.
    const regularFile = join(repoRoot, "README.md");
    await expectBadCwd(
      validateContainedCwd({
        candidate: regularFile,
        flavor: "posix",
        dataDir: remoteDataDir,
        allowedRoots: [repoRoot],
        resolveRealDirectory: resolveRealDir,
      }),
      "existing directory",
    );
    await expectBadCwd(
      validateContainedCwd({
        candidate: subDir,
        flavor: "posix",
        dataDir: remoteDataDir,
        allowedRoots: [repoRoot],
        resolveRealDirectory: async () => {
          throw new Error("ssh disconnected");
        },
      }),
      "existing directory",
    );

    // 6. Local wrapper shares the exact same symlink containment rules.
    expect(
      validateLocalCwd({
        rawCwd: subDir,
        dataDir: remoteDataDir,
        allowedRoots: [repoRoot],
        anchorCwd: repoRoot,
      }),
    ).toBe(subDir);
    expect(() =>
      validateLocalCwd({
        rawCwd: escapeData,
        dataDir: remoteDataDir,
        allowedRoots: [repoRoot],
        anchorCwd: repoRoot,
      }),
    ).toThrow("host data directory");
    expect(() =>
      validateLocalCwd({
        rawCwd: escapeEtc,
        dataDir: remoteDataDir,
        allowedRoots: [repoRoot],
        anchorCwd: repoRoot,
      }),
    ).toThrow("allowed project directories");
  });
});
