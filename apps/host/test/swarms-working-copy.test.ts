import { Refusal } from "@yuki/host-core/wire";
import { PathRules, PlaceError } from "@yuki/places";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { MachineOf } from "../src/machine-work";
import {
  type PrepareSwarmWorkingCopyDeps,
  SWARM_GIT_CREATE_TIMEOUT_MS,
  SWARM_GIT_PROBE_TIMEOUT_MS,
  type SwarmWorkingCopyMachine,
  type SwarmWorkingCopyMachineOf,
  SwarmWorkingCopyError,
  prepareSwarmWorkingCopy,
} from "../src/swarms/working-copy";
import { gitHere } from "../src/tasks/workspace";

const PRIMARY_MACHINE_ID = "primary";
const tempDirs: string[] = [];

const adaptMachineOf = (fn: MachineOf): SwarmWorkingCopyMachineOf => fn;

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = "yuki-swarm-workcopy-"): string {
  const raw = mkdtempSync(join(tmpdir(), prefix));
  const dir = realpathSync(raw);
  tempDirs.push(dir);
  return dir;
}

function runGitSync(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: "1",
    },
  }).trim();
}

function createRepoWithSubdir(root: string): {
  readonly repoRoot: string;
  readonly subDir: string;
} {
  const repoRoot = join(root, "repo");
  const subDir = join(repoRoot, "packages", "sub");
  mkdirSync(subDir, { recursive: true });
  execFileSync("git", ["init", "--quiet", "-b", "main", repoRoot], {
    env: {
      PATH: process.env.PATH,
      HOME: root,
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
  writeFileSync(join(repoRoot, "README.md"), "Root repo\n");
  writeFileSync(join(subDir, "index.ts"), "export const answer = 42;\n");
  runGitSync(repoRoot, "add", ".");
  runGitSync(
    repoRoot,
    "-c",
    "user.name=Swarm Test",
    "-c",
    "user.email=swarm-test@example.invalid",
    "commit",
    "--quiet",
    "-m",
    "Initial commit",
  );
  return { repoRoot, subDir };
}

function createLocalMachine(home: string): SwarmWorkingCopyMachine {
  const git = gitHere("git").ask;
  const rules = new PathRules("posix", home);
  return {
    rules: async () => rules,
    place: async (op) => {
      const target = join(op.parent, op.name);
      mkdirSync(target);
      return { path: target, display: rules.display(target) };
    },
    git,
    discard: async (path) => {
      rmSync(path, { recursive: true, force: true });
    },
  };
}

function createLocalDeps(root: string): {
  readonly dataDir: string;
  readonly deps: PrepareSwarmWorkingCopyDeps;
} {
  const dataDir = join(root, "data");
  const localMachine = createLocalMachine(root);
  const deps: PrepareSwarmWorkingCopyDeps = {
    dataDir,
    primaryMachineId: PRIMARY_MACHINE_ID,
    machineOf: (machineId) => {
      if (machineId !== PRIMARY_MACHINE_ID) {
        throw new Error(`unexpected machineId ${machineId}`);
      }
      return localMachine;
    },
  };
  return { dataDir, deps };
}

function listLooseObjectFiles(repoDir: string): string[] {
  const objectsDir = join(repoDir, ".git", "objects");
  const files: string[] = [];
  if (!existsSync(objectsDir)) {
    return files;
  }
  for (const entry of readdirSync(objectsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.length !== 2) {
      continue;
    }
    const bucket = join(objectsDir, entry.name);
    for (const obj of readdirSync(bucket, { withFileTypes: true })) {
      if (obj.isFile()) {
        files.push(join(entry.name, obj.name));
      }
    }
  }
  return files;
}

describe("prepareSwarmWorkingCopy", () => {
  it("accepts Setsuna's MachineOf type directly without casts", () => {
    expect(typeof adaptMachineOf).toBe("function");
  });

  it("returns baseCwd directly for inherit without invoking git or machineOf", async () => {
    const root = makeTempDir();
    let machineCalls = 0;
    const deps: PrepareSwarmWorkingCopyDeps = {
      dataDir: join(root, "data"),
      primaryMachineId: PRIMARY_MACHINE_ID,
      machineOf: () => {
        machineCalls += 1;
        throw new Error("machineOf should not be called for inherit");
      },
    };

    const result = await prepareSwarmWorkingCopy(
      {
        swarmId: "sw_12345678",
        memberName: "reader",
        machineId: PRIMARY_MACHINE_ID,
        baseCwd: join(root, "not-even-a-repo"),
        workspace: "inherit",
      },
      deps,
    );

    expect(result).toEqual({ cwd: join(root, "not-even-a-repo") });
    expect(result.workdir).toBeUndefined();
    expect(result.branch).toBeUndefined();
    expect(result.promptBranch).toBeUndefined();
    expect(result.cleanup).toBeUndefined();
    expect(machineCalls).toBe(0);
  });

  it("refuses unknown workspace strategies with 400 bad_workspace", async () => {
    const root = makeTempDir();
    const { deps } = createLocalDeps(root);

    for (const invalid of ["copy", "", " share "]) {
      const failure = await prepareSwarmWorkingCopy(
        {
          swarmId: "sw_12345678",
          memberName: "worker",
          machineId: PRIMARY_MACHINE_ID,
          baseCwd: root,
          workspace: invalid,
        },
        deps,
      ).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(SwarmWorkingCopyError);
      expect(failure).toBeInstanceOf(Refusal);
      if (failure instanceof SwarmWorkingCopyError) {
        expect(failure.status).toBe(400);
        expect(failure.code).toBe("bad_workspace");
      }
    }
  });

  it("refuses empty baseCwd for share and branch with 400 no_cwd", async () => {
    const root = makeTempDir();
    const { deps } = createLocalDeps(root);

    for (const workspace of ["share", "branch"] as const) {
      const failure = await prepareSwarmWorkingCopy(
        {
          swarmId: "sw_12345678",
          memberName: "worker",
          machineId: PRIMARY_MACHINE_ID,
          baseCwd: "   ",
          workspace,
        },
        deps,
      ).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(SwarmWorkingCopyError);
      if (failure instanceof SwarmWorkingCopyError) {
        expect(failure.status).toBe(400);
        expect(failure.code).toBe("no_cwd");
      }
    }
  });

  it("refuses non-git directories for share and branch with 400 not_a_repo", async () => {
    const root = makeTempDir();
    const plainDir = join(root, "plain");
    mkdirSync(plainDir, { recursive: true });
    const { deps } = createLocalDeps(root);

    for (const workspace of ["share", "branch"] as const) {
      const failure = await prepareSwarmWorkingCopy(
        {
          swarmId: "sw_12345678",
          memberName: "worker",
          machineId: PRIMARY_MACHINE_ID,
          baseCwd: plainDir,
          workspace,
        },
        deps,
      ).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(SwarmWorkingCopyError);
      if (failure instanceof SwarmWorkingCopyError) {
        expect(failure.status).toBe(400);
        expect(failure.code).toBe("not_a_repo");
      }
    }
  });

  it.each(["share", "branch"])(
    "keeps a replacement directory on %s rollback",
    async (workspace) => {
      const root = makeTempDir();
      const { repoRoot } = createRepoWithSubdir(root);
      const { deps } = createLocalDeps(root);
      const copy = await prepareSwarmWorkingCopy(
        {
          swarmId: "sw_12345678",
          memberName: "api",
          machineId: PRIMARY_MACHINE_ID,
          baseCwd: repoRoot,
          workspace,
        },
        deps,
      );
      renameSync(copy.cwd, join(root, "original"));
      mkdirSync(copy.cwd);
      const draft = join(copy.cwd, "draft.txt");
      writeFileSync(draft, "keep");
      await copy.cleanup?.();
      expect(readFileSync(draft, "utf8")).toBe("keep");
    },
  );

  it("creates a real git worktree for share, preserves packages/sub, and rolls back via cleanup()", async () => {
    const root = makeTempDir();
    const { repoRoot, subDir } = createRepoWithSubdir(root);
    const { dataDir, deps } = createLocalDeps(root);

    const prepared = await prepareSwarmWorkingCopy(
      {
        swarmId: "sw_12345678",
        memberName: "api",
        machineId: PRIMARY_MACHINE_ID,
        baseCwd: subDir,
        workspace: "share",
      },
      deps,
    );

    const expectedDest = join(dataDir, "swarms", "sw_12345678", "work", "api");
    const expectedSub = join(expectedDest, "packages", "sub");

    expect(prepared.cwd).toBe(expectedSub);
    expect(prepared.workdir).toBe(expectedSub);
    expect(prepared.branch).toBe("swarm/api-123456");
    expect(prepared.promptBranch).toBe("swarm/api");
    expect(prepared.cleanup).toBeDefined();

    // Linked git worktree has a `.git` file pointing back to the main repo.
    expect(statSync(join(expectedDest, ".git")).isFile()).toBe(true);
    expect(readFileSync(join(expectedSub, "index.ts"), "utf8")).toBe(
      "export const answer = 42;\n",
    );
    expect(runGitSync(expectedDest, "branch", "--show-current")).toBe(
      "swarm/api-123456",
    );
    expect(runGitSync(repoRoot, "worktree", "list", "--porcelain")).toContain(
      expectedDest,
    );

    // Rollback removes both the newly created worktree root and its freshly created branch,
    // so retrying `swarm_add` with the same member name succeeds instead of colliding on the branch.
    await prepared.cleanup?.();
    expect(existsSync(expectedDest)).toBe(false);
    expect(
      runGitSync(repoRoot, "worktree", "list", "--porcelain"),
    ).not.toContain(expectedDest);
    expect(runGitSync(repoRoot, "branch", "--list", "swarm/api-123456")).toBe(
      "",
    );

    const retried = await prepareSwarmWorkingCopy(
      {
        swarmId: "sw_12345678",
        memberName: "api",
        machineId: PRIMARY_MACHINE_ID,
        baseCwd: subDir,
        workspace: "share",
      },
      deps,
    );
    expect(retried.cwd).toBe(expectedSub);
    expect(retried.workdir).toBe(expectedSub);
    expect(retried.branch).toBe("swarm/api-123456");
    expect(retried.promptBranch).toBe("swarm/api");
    expect(retried.cleanup).toBeDefined();
    expect(runGitSync(expectedDest, "branch", "--show-current")).toBe(
      "swarm/api-123456",
    );
    await retried.cleanup?.();
    expect(existsSync(expectedDest)).toBe(false);
    expect(runGitSync(repoRoot, "branch", "--list", "swarm/api-123456")).toBe(
      "",
    );
  });

  it("creates an independent no-hardlinks clone for branch, preserves packages/sub, and rolls back via cleanup()", async () => {
    const root = makeTempDir();
    const { repoRoot, subDir } = createRepoWithSubdir(root);
    const { dataDir, deps } = createLocalDeps(root);

    const prepared = await prepareSwarmWorkingCopy(
      {
        swarmId: "sw_abcdef99",
        memberName: "web",
        machineId: PRIMARY_MACHINE_ID,
        baseCwd: subDir,
        workspace: "branch",
      },
      deps,
    );

    const expectedDest = join(dataDir, "swarms", "sw_abcdef99", "work", "web");
    const expectedSub = join(expectedDest, "packages", "sub");

    expect(prepared.cwd).toBe(expectedSub);
    expect(prepared.workdir).toBe(expectedSub);
    expect(prepared.branch).toBe("swarm/web-abcdef");
    expect(prepared.promptBranch).toBe("swarm/web");
    expect(prepared.cleanup).toBeDefined();

    // Independent clone has its own `.git` directory and is not registered as a worktree.
    expect(statSync(join(expectedDest, ".git")).isDirectory()).toBe(true);
    expect(
      runGitSync(repoRoot, "worktree", "list", "--porcelain"),
    ).not.toContain(expectedDest);
    expect(readFileSync(join(expectedSub, "index.ts"), "utf8")).toBe(
      "export const answer = 42;\n",
    );
    expect(runGitSync(expectedDest, "branch", "--show-current")).toBe(
      "swarm/web-abcdef",
    );

    // `--no-hardlinks` copies loose object files instead of hardlinking inodes.
    const repoObjects = listLooseObjectFiles(repoRoot);
    const cloneObjects = listLooseObjectFiles(expectedDest);
    expect(repoObjects.length).toBeGreaterThan(0);
    for (const relObj of repoObjects) {
      if (cloneObjects.includes(relObj)) {
        const srcStat = statSync(join(repoRoot, ".git", "objects", relObj));
        const dstStat = statSync(join(expectedDest, ".git", "objects", relObj));
        expect(dstStat.ino).not.toBe(srcStat.ino);
      }
    }

    await prepared.cleanup?.();
    expect(existsSync(expectedDest)).toBe(false);
  });

  it("handles default branch label, custom branchPrefix, and reuse across share and branch", async () => {
    const root = makeTempDir();
    const { repoRoot, subDir } = createRepoWithSubdir(root);
    const { dataDir, deps } = createLocalDeps(root);
    const swarmId = "sw_12345678";

    // Default branch prompt label (`swarm/first`) and reuse preserves default label.
    const first = await prepareSwarmWorkingCopy(
      {
        swarmId,
        memberName: "first",
        machineId: PRIMARY_MACHINE_ID,
        baseCwd: repoRoot,
        workspace: "share",
      },
      deps,
    );
    expect(first.branch).toBe("swarm/first-123456");
    expect(first.promptBranch).toBe("swarm/first");
    expect(first.cleanup).toBeDefined();

    const firstReused = await prepareSwarmWorkingCopy(
      {
        swarmId,
        memberName: "first",
        machineId: PRIMARY_MACHINE_ID,
        baseCwd: repoRoot,
        workspace: "share",
      },
      deps,
    );
    expect(firstReused.cwd).toBe(first.cwd);
    expect(firstReused.workdir).toBe(first.workdir);
    expect(firstReused.branch).toBe("swarm/first-123456");
    expect(firstReused.promptBranch).toBe("swarm/first");
    expect(firstReused.cleanup).toBeUndefined();

    // Custom branchPrefix (`swarm/team/`) for both share and branch, initial + reused.
    const prefixCalls: {
      readonly repoRoot: string;
      readonly generated: string;
    }[] = [];
    const branchPrefix = (rootDir: string, generated: string): string => {
      prefixCalls.push({ repoRoot: rootDir, generated });
      return `swarm/team/${generated}`;
    };

    for (const kind of ["share", "branch"] as const) {
      const expectedBranch = `swarm/team/swarm/${kind}-123456`;
      const expectedDest = join(dataDir, "swarms", swarmId, "work", kind);
      const expectedSub = join(expectedDest, "packages", "sub");

      const created = await prepareSwarmWorkingCopy(
        {
          swarmId,
          memberName: kind,
          machineId: PRIMARY_MACHINE_ID,
          baseCwd: subDir,
          workspace: kind,
          branchPrefix,
        },
        deps,
      );
      expect(created.cwd).toBe(expectedSub);
      expect(created.workdir).toBe(expectedSub);
      expect(created.branch).toBe(expectedBranch);
      expect(created.promptBranch).toBe(expectedBranch);
      expect(created.cleanup).toBeDefined();
      expect(runGitSync(expectedDest, "branch", "--show-current")).toBe(
        expectedBranch,
      );

      // Write an untracked marker file to prove reuse does not overwrite or recreate dest.
      const markerPath = join(expectedDest, "sentinel.txt");
      writeFileSync(markerPath, "keep-me\n");

      const reused = await prepareSwarmWorkingCopy(
        {
          swarmId,
          memberName: kind,
          machineId: PRIMARY_MACHINE_ID,
          baseCwd: subDir,
          workspace: kind,
          branchPrefix,
        },
        deps,
      );
      expect(reused.cwd).toBe(expectedSub);
      expect(reused.workdir).toBe(expectedSub);
      expect(reused.branch).toBe(expectedBranch);
      expect(reused.promptBranch).toBe(expectedBranch);
      expect(reused.cleanup).toBeUndefined();
      expect(readFileSync(markerPath, "utf8")).toBe("keep-me\n");
    }

    // branchPrefix hook was invoked once per fresh creation, receiving the repo root.
    expect(prefixCalls).toEqual([
      { repoRoot, generated: "swarm/share-123456" },
      { repoRoot, generated: "swarm/branch-123456" },
    ]);
  });

  it("discards a newly cloned directory when branch checkout fails", async () => {
    const root = makeTempDir();
    const { repoRoot } = createRepoWithSubdir(root);
    const { dataDir, deps } = createLocalDeps(root);
    const expectedDest = join(
      dataDir,
      "swarms",
      "sw_12345678",
      "work",
      "broken",
    );

    const failure = await prepareSwarmWorkingCopy(
      {
        swarmId: "sw_12345678",
        memberName: "broken",
        machineId: PRIMARY_MACHINE_ID,
        baseCwd: repoRoot,
        workspace: "branch",
        branchPrefix: () => "invalid..branch",
      },
      deps,
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(SwarmWorkingCopyError);
    if (failure instanceof SwarmWorkingCopyError) {
      expect(failure.status).toBe(400);
      expect(failure.code).toBe("git_failed");
    }
    expect(existsSync(expectedDest)).toBe(false);
  });

  it("computes POSIX SSH remote paths, creates parent directories via place mkdir, and cleans up remotely", async () => {
    const remoteMachineId = "ssh-devbox";
    const remoteHome = "/home/alice";
    const remoteRepoRoot = "/home/alice/projects/demo";
    const remoteSubDir = "/home/alice/projects/demo/packages/sub";
    const swarmId = "sw_99aabbcc";

    interface RecordedGit {
      readonly args: readonly string[];
      readonly cwd: string;
      readonly what: string;
      readonly limitMs: number | undefined;
    }

    interface RecordedMkdir {
      readonly parent: string;
      readonly name: string;
    }

    const createRemoteMock = (options: {
      readonly existingBranch?: string;
      readonly existingDetached?: boolean;
    }): {
      readonly gitCalls: RecordedGit[];
      readonly mkdirCalls: RecordedMkdir[];
      readonly discarded: string[];
      readonly deps: PrepareSwarmWorkingCopyDeps;
    } => {
      const gitCalls: RecordedGit[] = [];
      const mkdirCalls: RecordedMkdir[] = [];
      const discarded: string[] = [];
      const remoteRules = new PathRules("posix", remoteHome);
      const hasExistingCheckout =
        options.existingBranch !== undefined ||
        options.existingDetached === true;

      const remoteMachine: SwarmWorkingCopyMachine = {
        directoryIdentity: async () => "1:2",
        rules: async () => remoteRules,
        place: async (op) => {
          mkdirCalls.push({ parent: op.parent, name: op.name });
          // Simulate pre-existing `.yuki-remote` (PlaceError) and `swarms` (Refusal) dirs.
          if (op.name === ".yuki-remote") {
            throw new PlaceError("exists");
          }
          if (op.name === "swarms") {
            throw new Refusal("exists", "already exists");
          }
          const created = posix.join(op.parent, op.name);
          return { path: created, display: remoteRules.display(created) };
        },
        git: async (args, cwd, what, limitMs) => {
          gitCalls.push({ args, cwd, what, limitMs });
          if (args[0] === "rev-parse" && args[1] === "--show-toplevel") {
            if (cwd === remoteSubDir) {
              return { ok: true, stdout: `${remoteRepoRoot}\n` };
            }
            if (hasExistingCheckout) {
              return { ok: true, stdout: `${cwd}\n` };
            }
            return {
              ok: false,
              why: "refused",
              said: "fatal: cannot change to directory",
            };
          }
          if (args[0] === "rev-parse" && args[1] === "--show-prefix") {
            return { ok: true, stdout: "packages/sub/\n" };
          }
          if (
            args[0] === "rev-parse" &&
            args[1] === "--verify" &&
            args[2] === "HEAD"
          ) {
            if (cwd === remoteRepoRoot || hasExistingCheckout) {
              return { ok: true, stdout: "0123456789abcdef\n" };
            }
            return {
              ok: false,
              why: "refused",
              said: "fatal: Needed a single revision",
            };
          }
          if (args[0] === "symbolic-ref") {
            if (options.existingBranch !== undefined) {
              return { ok: true, stdout: `${options.existingBranch}\n` };
            }
            return {
              ok: false,
              why: "refused",
              said: "fatal: ref HEAD is not a symbolic ref",
            };
          }
          if (
            args[0] === "worktree" ||
            args[0] === "branch" ||
            args[0] === "clone" ||
            args[0] === "checkout"
          ) {
            return { ok: true, stdout: "" };
          }
          return { ok: false, why: "refused", said: "unexpected git call" };
        },
        discard: async (path) => {
          discarded.push(path);
        },
      };

      return {
        gitCalls,
        mkdirCalls,
        discarded,
        deps: {
          dataDir: "/local/should-not-be-used",
          primaryMachineId: PRIMARY_MACHINE_ID,
          machineOf: (machineId) => {
            if (machineId !== remoteMachineId) {
              throw new Error(`unexpected machineId ${machineId}`);
            }
            return remoteMachine;
          },
        },
      };
    };

    // 1. Remote `share`
    const shareMock = createRemoteMock({});
    const shareResult = await prepareSwarmWorkingCopy(
      {
        swarmId,
        memberName: "worker",
        machineId: remoteMachineId,
        baseCwd: remoteSubDir,
        workspace: "share",
      },
      shareMock.deps,
    );

    const expectedShareParent = `${remoteHome}/.yuki-remote/swarms/${swarmId}/work`;
    const expectedShareDest = `${expectedShareParent}/worker`;
    const expectedShareSub = `${expectedShareDest}/packages/sub`;

    expect(shareResult.cwd).toBe(expectedShareSub);
    expect(shareResult.workdir).toBe(expectedShareSub);
    expect(shareResult.branch).toBe("swarm/worker-99aabb");
    expect(shareResult.promptBranch).toBe("swarm/worker");
    expect(shareMock.mkdirCalls).toEqual([
      { parent: remoteHome, name: ".yuki-remote" },
      { parent: `${remoteHome}/.yuki-remote`, name: "swarms" },
      { parent: `${remoteHome}/.yuki-remote/swarms`, name: swarmId },
      { parent: `${remoteHome}/.yuki-remote/swarms/${swarmId}`, name: "work" },
      { parent: expectedShareParent, name: "worker" },
    ]);
    expect(shareMock.gitCalls).toEqual([
      {
        args: ["rev-parse", "--show-toplevel"],
        cwd: remoteSubDir,
        what: "swarm repo root",
        limitMs: SWARM_GIT_PROBE_TIMEOUT_MS,
      },
      {
        args: ["rev-parse", "--show-prefix"],
        cwd: remoteSubDir,
        what: "swarm repo prefix",
        limitMs: SWARM_GIT_PROBE_TIMEOUT_MS,
      },
      {
        args: ["rev-parse", "--show-toplevel"],
        cwd: expectedShareDest,
        what: "swarm existing root",
        limitMs: SWARM_GIT_PROBE_TIMEOUT_MS,
      },
      {
        args: [
          "worktree",
          "add",
          "-b",
          "swarm/worker-99aabb",
          "--",
          expectedShareDest,
          "HEAD",
        ],
        cwd: remoteRepoRoot,
        what: "swarm worktree add",
        limitMs: SWARM_GIT_CREATE_TIMEOUT_MS,
      },
    ]);

    await shareResult.cleanup?.();
    expect(shareMock.gitCalls.slice(-2)).toEqual([
      {
        args: ["worktree", "remove", "--force", "--", expectedShareDest],
        cwd: remoteRepoRoot,
        what: "swarm worktree remove",
        limitMs: SWARM_GIT_CREATE_TIMEOUT_MS,
      },
      {
        args: ["branch", "-D", "--", "swarm/worker-99aabb"],
        cwd: remoteRepoRoot,
        what: "swarm worktree branch delete",
        limitMs: SWARM_GIT_CREATE_TIMEOUT_MS,
      },
    ]);

    // 2. Remote `branch`
    const branchMock = createRemoteMock({});
    const branchResult = await prepareSwarmWorkingCopy(
      {
        swarmId,
        memberName: "clone-worker",
        machineId: remoteMachineId,
        baseCwd: remoteSubDir,
        workspace: "branch",
        branchPrefix: (_root, generated) => `team/${generated}`,
      },
      branchMock.deps,
    );

    const expectedCloneDest = `${expectedShareParent}/clone-worker`;
    const expectedCloneSub = `${expectedCloneDest}/packages/sub`;

    expect(branchResult.cwd).toBe(expectedCloneSub);
    expect(branchResult.workdir).toBe(expectedCloneSub);
    expect(branchResult.branch).toBe("team/swarm/clone-worker-99aabb");
    expect(branchResult.promptBranch).toBe("team/swarm/clone-worker-99aabb");
    expect(branchMock.gitCalls.slice(3)).toEqual([
      {
        args: ["rev-parse", "--verify", "HEAD"],
        cwd: remoteRepoRoot,
        what: "swarm repo head",
        limitMs: SWARM_GIT_PROBE_TIMEOUT_MS,
      },
      {
        args: [
          "clone",
          "--local",
          "--no-hardlinks",
          "--",
          remoteRepoRoot,
          expectedCloneDest,
        ],
        cwd: expectedShareParent,
        what: "swarm clone",
        limitMs: SWARM_GIT_CREATE_TIMEOUT_MS,
      },
      {
        args: [
          "checkout",
          "-b",
          "team/swarm/clone-worker-99aabb",
          "0123456789abcdef",
        ],
        cwd: expectedCloneDest,
        what: "swarm checkout",
        limitMs: SWARM_GIT_CREATE_TIMEOUT_MS,
      },
    ]);

    await branchResult.cleanup?.();
    expect(branchMock.discarded).toEqual([expectedCloneDest]);
    const replaced = createRemoteMock({});
    let identity = "1:2";
    const machine = replaced.deps.machineOf(remoteMachineId);
    const owned = await prepareSwarmWorkingCopy(
      {
        swarmId,
        memberName: "other",
        machineId: remoteMachineId,
        baseCwd: remoteSubDir,
        workspace: "branch",
      },
      {
        ...replaced.deps,
        machineOf: () => ({
          ...machine,
          directoryIdentity: async () => identity,
        }),
      },
    );
    identity = "1:3";
    await owned.cleanup?.();
    expect(replaced.discarded).toEqual([]);

    // 3. Remote existing checkout reuse (skips mkdir and skips worktree/clone creation)
    const reuseMock = createRemoteMock({
      existingBranch: "team/swarm/worker-99aabb",
    });
    const reuseResult = await prepareSwarmWorkingCopy(
      {
        swarmId,
        memberName: "worker",
        machineId: remoteMachineId,
        baseCwd: remoteSubDir,
        workspace: "share",
      },
      reuseMock.deps,
    );
    expect(reuseResult).toEqual({
      cwd: expectedShareSub,
      workdir: expectedShareSub,
      branch: "team/swarm/worker-99aabb",
      promptBranch: "team/swarm/worker-99aabb",
    });
    expect(reuseResult.cleanup).toBeUndefined();
    expect(reuseMock.mkdirCalls).toEqual([]);
    expect(reuseMock.gitCalls).toHaveLength(5);

    // 3b. Remote detached-HEAD existing checkout reuses cleanly with short promptBranch.
    const detachedMock = createRemoteMock({ existingDetached: true });
    const detachedResult = await prepareSwarmWorkingCopy(
      {
        swarmId,
        memberName: "worker",
        machineId: remoteMachineId,
        baseCwd: remoteSubDir,
        workspace: "share",
      },
      detachedMock.deps,
    );
    expect(detachedResult).toEqual({
      cwd: expectedShareSub,
      workdir: expectedShareSub,
      promptBranch: "swarm/worker",
    });
    expect(detachedResult.branch).toBeUndefined();
    expect(detachedResult.cleanup).toBeUndefined();
    expect(detachedMock.mkdirCalls).toEqual([]);

    // 4. Remote mkdir failure (non-exists) fails with 400 git_failed.
    const deniedRules = new PathRules("posix", remoteHome);
    const deniedMachine: SwarmWorkingCopyMachine = {
      rules: async () => deniedRules,
      place: async () => {
        throw new PlaceError("denied");
      },
      git: async (args, cwd) => {
        if (
          args[0] === "rev-parse" &&
          args[1] === "--show-toplevel" &&
          cwd === remoteRepoRoot
        ) {
          return { ok: true, stdout: `${remoteRepoRoot}\n` };
        }
        if (args[0] === "rev-parse" && args[1] === "--show-prefix") {
          return { ok: true, stdout: "\n" };
        }
        return { ok: false, why: "refused", said: "no such directory" };
      },
      discard: async () => {
        // Not called when mkdir fails before creation.
      },
    };
    const deniedFailure = await prepareSwarmWorkingCopy(
      {
        swarmId,
        memberName: "denied-worker",
        machineId: remoteMachineId,
        baseCwd: remoteRepoRoot,
        workspace: "share",
      },
      {
        dataDir: "/local/unused",
        primaryMachineId: PRIMARY_MACHINE_ID,
        machineOf: () => deniedMachine,
      },
    ).catch((error: unknown) => error);
    expect(deniedFailure).toBeInstanceOf(SwarmWorkingCopyError);
    if (deniedFailure instanceof SwarmWorkingCopyError) {
      expect(deniedFailure.status).toBe(400);
      expect(deniedFailure.code).toBe("git_failed");
    }
  });

  it("preserves pre-existing non-git files at dest when clone fails (Postmortem 040)", async () => {
    const root = makeTempDir();
    const { repoRoot } = createRepoWithSubdir(root);
    const { dataDir, deps } = createLocalDeps(root);
    const existingDest = join(
      dataDir,
      "swarms",
      "sw_12345678",
      "work",
      "occupied",
    );
    mkdirSync(existingDest, { recursive: true });
    const draftPath = join(existingDest, "keep.txt");
    writeFileSync(draftPath, "do not delete\n");

    const failure = await prepareSwarmWorkingCopy(
      {
        swarmId: "sw_12345678",
        memberName: "occupied",
        machineId: PRIMARY_MACHINE_ID,
        baseCwd: repoRoot,
        workspace: "branch",
      },
      deps,
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(SwarmWorkingCopyError);
    if (failure instanceof SwarmWorkingCopyError) {
      expect(failure.status).toBe(400);
      expect(failure.code).toBe("git_failed");
    }
    expect(readFileSync(draftPath, "utf8")).toBe("do not delete\n");
  });

  it("does not false-positive reuse a plain non-git dir inside an enclosing git repo", async () => {
    const enclosing = makeTempDir("yuki-swarm-enclosing-");
    const { repoRoot: enclosingRepo } = createRepoWithSubdir(enclosing);
    const sourceRoot = makeTempDir("yuki-swarm-source-");
    const { repoRoot: sourceRepo } = createRepoWithSubdir(sourceRoot);

    const nestedDataDir = join(enclosingRepo, "nested-data");
    const localMachine = createLocalMachine(enclosing);
    const deps: PrepareSwarmWorkingCopyDeps = {
      dataDir: nestedDataDir,
      primaryMachineId: PRIMARY_MACHINE_ID,
      machineOf: () => localMachine,
    };

    // 1. Non-empty plain dir inside enclosing git repo must NOT be treated as a reusable checkout.
    const occupiedDest = join(
      nestedDataDir,
      "swarms",
      "sw_12345678",
      "work",
      "occupied",
    );
    mkdirSync(occupiedDest, { recursive: true });
    const sentinel = join(occupiedDest, "keep.txt");
    writeFileSync(sentinel, "preserve-me\n");

    for (const workspace of ["share", "branch"] as const) {
      const failure = await prepareSwarmWorkingCopy(
        {
          swarmId: "sw_12345678",
          memberName: "occupied",
          machineId: PRIMARY_MACHINE_ID,
          baseCwd: sourceRepo,
          workspace,
        },
        deps,
      ).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(SwarmWorkingCopyError);
      if (failure instanceof SwarmWorkingCopyError) {
        expect(failure.status).toBe(400);
        expect(failure.code).toBe("git_failed");
      }
      expect(readFileSync(sentinel, "utf8")).toBe("preserve-me\n");
    }

    // An existing empty directory is not ours to remove on rollback.
    const emptyPlainDest = join(
      nestedDataDir,
      "swarms",
      "sw_12345678",
      "work",
      "fresh",
    );
    mkdirSync(emptyPlainDest, { recursive: true });

    await expect(
      prepareSwarmWorkingCopy(
        {
          swarmId: "sw_12345678",
          memberName: "fresh",
          machineId: PRIMARY_MACHINE_ID,
          baseCwd: sourceRepo,
          workspace: "share",
        },
        deps,
      ),
    ).rejects.toMatchObject({ code: "git_failed" });
    expect(statSync(emptyPlainDest).isDirectory()).toBe(true);
    expect(existsSync(join(emptyPlainDest, ".git"))).toBe(false);
  });

  it("reuses an existing detached-HEAD checkout cleanly for share and branch", async () => {
    const root = makeTempDir();
    const { subDir } = createRepoWithSubdir(root);
    const { dataDir, deps } = createLocalDeps(root);
    const swarmId = "sw_12345678";

    for (const workspace of ["share", "branch"] as const) {
      const memberName = `detached-${workspace}`;
      const expectedDest = join(dataDir, "swarms", swarmId, "work", memberName);
      const expectedSub = join(expectedDest, "packages", "sub");

      const created = await prepareSwarmWorkingCopy(
        {
          swarmId,
          memberName,
          machineId: PRIMARY_MACHINE_ID,
          baseCwd: subDir,
          workspace,
        },
        deps,
      );
      expect(created.cleanup).toBeDefined();

      // Switch checkout to a detached HEAD and write a marker proving reuse does not overwrite.
      runGitSync(expectedDest, "checkout", "--quiet", "--detach", "HEAD");
      const markerPath = join(expectedDest, "detached-marker.txt");
      writeFileSync(markerPath, "stay-intact\n");

      const reused = await prepareSwarmWorkingCopy(
        {
          swarmId,
          memberName,
          machineId: PRIMARY_MACHINE_ID,
          baseCwd: subDir,
          workspace,
        },
        deps,
      );
      expect(reused.cwd).toBe(expectedSub);
      expect(reused.workdir).toBe(expectedSub);
      expect(reused.branch).toBeUndefined();
      expect(reused.promptBranch).toBe(`swarm/${memberName}`);
      expect(reused.cleanup).toBeUndefined();
      expect(readFileSync(markerPath, "utf8")).toBe("stay-intact\n");
    }
  });

  it("rejects custom branchPrefix values starting with '-' or containing whitespace or NUL", async () => {
    const root = makeTempDir();
    const { repoRoot } = createRepoWithSubdir(root);
    const { dataDir, deps } = createLocalDeps(root);

    const badBranches = [
      "-bad",
      "--orphan",
      "bad branch",
      "bad\tbranch",
      "bad\nbranch",
      "bad\0branch",
    ];
    for (const workspace of ["share", "branch"] as const) {
      for (const bad of badBranches) {
        const failure = await prepareSwarmWorkingCopy(
          {
            swarmId: "sw_12345678",
            memberName: "guarded",
            machineId: PRIMARY_MACHINE_ID,
            baseCwd: repoRoot,
            workspace,
            branchPrefix: () => bad,
          },
          deps,
        ).catch((error: unknown) => error);

        expect(failure).toBeInstanceOf(SwarmWorkingCopyError);
        if (failure instanceof SwarmWorkingCopyError) {
          expect(failure.status).toBe(400);
          expect(failure.code).toBe("git_failed");
        }
      }
    }
    expect(
      existsSync(join(dataDir, "swarms", "sw_12345678", "work", "guarded")),
    ).toBe(false);
  });

  it("branches share and branch working copies off a linked task worktree's exact HEAD commit (not main repo HEAD)", async () => {
    const root = makeTempDir();
    const { repoRoot } = createRepoWithSubdir(root);
    const { dataDir, deps } = createLocalDeps(root);

    const mainHead = runGitSync(repoRoot, "rev-parse", "HEAD");
    const taskWorktree = join(dataDir, "worktrees", "task-42");
    runGitSync(
      repoRoot,
      "worktree",
      "add",
      "-b",
      "feat/task-42",
      "--",
      taskWorktree,
      "HEAD",
    );
    writeFileSync(join(taskWorktree, "task-only.txt"), "from-task-branch\n");
    runGitSync(taskWorktree, "add", "task-only.txt");
    runGitSync(
      taskWorktree,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "task worktree commit",
    );
    const taskHead = runGitSync(taskWorktree, "rev-parse", "HEAD");
    expect(taskHead).not.toBe(mainHead);

    for (const workspace of ["share", "branch"] as const) {
      const prepared = await prepareSwarmWorkingCopy(
        {
          swarmId: "sw_778899aa",
          memberName: `w-${workspace}`,
          machineId: PRIMARY_MACHINE_ID,
          baseCwd: taskWorktree,
          workspace,
        },
        deps,
      );
      expect(runGitSync(prepared.cwd, "rev-parse", "HEAD")).toBe(taskHead);
      expect(readFileSync(join(prepared.cwd, "task-only.txt"), "utf8")).toBe(
        "from-task-branch\n",
      );
      await prepared.cleanup?.();
    }
  });
});
