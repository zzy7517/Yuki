/*
 * The dependencies a task's worktree needs, cloned rather than installed again.
 *
 * A task's worktree is a new checkout, so what the project ignores (`node_modules`, `.env`) is not
 * in it and the executor installs whatever the task needs — every task, from an empty tree. Two
 * installs of one lockfile are the same bytes. Nothing kept them: a finished task's clean worktree
 * is taken away whole (`reposcan/worktree.ts`), its dependencies with it, and the next task
 * installs from scratch. Ten tasks of one repository are ten copies of one tree, and on a machine
 * whose root partition holds them that is what fills it.
 *
 * So the host installs them itself, once per lockfile, and keeps what came out. The first task of a
 * lockfile installs as it always did; what the install left is cloned aside under
 * `<worktrees dir>/.deps/<project id>/<directory>@<lockfiles>/`, and every task after it clones
 * that instead. The clone is a filesystem copy-on-write one — `reflink` on Linux, `clonefile` on
 * APFS — so the bytes are shared while the files are not: taking one task's copy away cannot reach
 * the kept one, and a write into one task's copy allocates its own blocks rather than showing up in
 * another's. A plain copy is what happens where the filesystem cannot do that; only slower to make,
 * not wrong.
 * Do not move the worktrees directory across filesystems afterwards: a cross-device `mv` materialises
 * every clone into a full tree and the sharing is gone.
 *
 * Two things are deliberate.
 *
 * The dependencies are found, not declared. A lockfile is the project's own statement of what it
 * installs and which manager installs it (`INSTALLS` is orca's table, MIT,
 * `setup-script-package-manager-suggestion.ts`), so no file of ours has to be added to anyone's
 * repository and nothing changes for a project without one. That also means no configuration and
 * no dependency of ours for reading configuration.
 *
 * An install is kept only when it said it finished: the marker below is written last, and an entry
 * without one is read by nothing. An install cut short leaves a tree that looks installed and is
 * not — one of the two worktrees this was written for held 1.2 GB and no `yarn.lock` fingerprint at
 * all, an install that never completed — and cloning that into the next task would spread the
 * damage rather than save anything.
 *
 * One installer per lockfile, the rest waiting on it. Two tasks of one project can start at the same
 * moment, and both would find nothing kept: two installs of one tree, side by side, and whichever
 * `keep` finished last taking the entry from the other. So an install is done under a lock made
 * beside the entry (`<entry>.lock`), and the task that finds it taken waits for the marker — not for
 * the lock itself — then clones what the marker names, without holding the lock across the copy: a
 * second waiter must not queue behind the first's clone and time out into yet another install. A
 * lock whose holder died (no marker, older than any install may be) is taken; until then the
 * waiters stay, rather than each installing their own while the first is still at work.
 *
 * None of it fails a run. A project whose install needs a network it does not have, a package
 * manager that is not on the PATH, a filesystem that cannot clone: each is a line in the host's log
 * and the executor installs as it did before.
 */
import { runCommand } from "./commands";
import { createHash } from "node:crypto";
import { SKIPPED_PROJECT_DIRS } from "./scan";
import { existsSync, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import process from "node:process";

import {
  type InstallPoint,
  type DepsInput,
  type DepsOutcome,
  BUILT_FROM,
  DEPS_INSTALL_TIMEOUT_MS,
  FIND_DEPTH,
  INSTALLS,
  SPLIT,
  directorySegment,
  insideWorktree,
  said,
} from "./deps-layout";
import { prepareInstallPoint } from "./deps-cache";

export {
  type DepsInput,
  type DepsOutcome,
  type InstallPoint,
  BUILT_FROM,
  DEPS_INSTALL_TIMEOUT_MS,
  INSTALLS,
  depsRoot,
  insideWorktree,
  said,
} from "./deps-layout";
export {
  type CachedDepEntry,
  DEPS_CACHE_VERSION,
  MAX_KEPT_PER_DIRECTORY,
  evictStale,
  listCachedDeps,
} from "./deps-cache";

/** How much of an install's own noise is kept, in bytes. */
const INSTALL_MAX_BUFFER = 8 * 1024 * 1024;

/**
 * Give a worktree the dependencies its project installs, cloning what is already kept. Never
 * throws: what went wrong is said to `warn`, and the run goes on without it.
 */
export async function prepareDeps(input: DepsInput): Promise<DepsOutcome> {
  // A shell is what a project's install is written for, and this is the one host that has no
  // shell of its own on Windows. Nothing is kept there; the executor installs as it always did.
  if (process.platform === "win32") {
    return { kind: "none" };
  }

  let points: InstallPoint[];
  try {
    points = await findInstallPoints(input.worktreePath);
  } catch (error) {
    input.warn(`[deps] could not read the project's lockfiles: ${said(error)}`);
    return { kind: "failed", said: said(error) };
  }
  if (points.length === 0) {
    return { kind: "none" };
  }

  let cloned = 0;
  let kept = 0;
  for (const point of points) {
    if (!insideWorktree(input.worktreePath, point.directory)) {
      continue;
    }
    const at = join(input.worktreePath, point.directory);

    let entry: string;
    try {
      entry = join(
        input.cacheRoot,
        input.projectId,
        await entryName(at, point.directory),
      );
    } catch (error) {
      input.warn(
        `[deps] could not read ${point.lockfile} in ${point.directory}: ${said(error)}`,
      );
      continue;
    }

    const result = await prepareInstallPoint(input, point, entry, async () => {
      const resolved = await install(input, point);
      return resolved;
    });
    if (result === "cloned") {
      cloned++;
    }
    if (result === "installed") {
      kept++;
    }
  }

  if (kept === 0 && cloned === 0) {
    return { kind: "none" };
  }
  return kept > 0
    ? { kind: "installed", directories: kept + cloned }
    : { kind: "cloned", directories: cloned };
}

/**
 * The directories a project installs dependencies in, found by its lockfiles. A directory with a
 * lockfile is an install point and is not looked into further: what is under it is that install's.
 */
export async function findInstallPoints(
  projectPath: string,
): Promise<InstallPoint[]> {
  const found: InstallPoint[] = [];
  const seen = new Set<string>();
  const look = async (directory: string, depth: number): Promise<void> => {
    const at = join(projectPath, directory);
    for (const manager of INSTALLS) {
      if (!existsSync(join(at, manager.lockfile))) {
        continue;
      }
      const real = resolve(at);
      if (!seen.has(real)) {
        seen.add(real);
        found.push({
          directory: directory === "" ? "." : directory,
          command: manager.command,
          lockfile: manager.lockfile,
        });
      }
      return;
    }
    if (depth >= FIND_DEPTH) {
      return;
    }
    let entries;
    try {
      entries = readdirSync(at, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      if (SKIPPED_PROJECT_DIRS.has(entry.name)) {
        continue;
      }
      await look(
        directory === "" ? entry.name : join(directory, entry.name),
        depth + 1,
      );
    }
  };
  await look("", 0);
  return found;
}

/**
 * Compute a lockfile key from a custom reader of `BUILT_FROM` files (e.g. disk or git blobs),
 * keeping the hash format identical to `lockfileKey`.
 */
export async function lockfileKeyFrom(
  feed: (
    name: (typeof BUILT_FROM)[number],
    hash: ReturnType<typeof createHash>,
  ) => Promise<boolean>,
): Promise<string> {
  const hash = createHash("sha256");
  for (const name of BUILT_FROM) {
    // Said as absent rather than skipped: a project that gains a lockfile must not keep the name
    // of a tree it installed without one.
    if (!(await feed(name, hash))) {
      hash.update(`${name}\u0000-\u0000`);
    }
  }
  return hash.digest("hex").slice(0, 16);
}

/**
 * What an install of this directory is a function of, as one name: the lockfiles and manifests
 * beside it, and their bytes. Two branches that install the same way share it; one that raised a
 * dependency does not.
 */
export async function lockfileKey(directoryPath: string): Promise<string> {
  return lockfileKeyFrom(async (name, hash) => {
    let contents: Buffer;
    try {
      contents = await readFile(join(directoryPath, name));
    } catch {
      return false;
    }
    hash.update(`${name}\u0000${contents.byteLength}\u0000`);
    hash.update(contents);
    return true;
  });
}

/**
 * The one name a directory's kept tree takes under its project: the directory of the project it was
 * installed in, and the lockfiles it was installed from. Both, because two directories of one
 * project can hold the same lockfile — a monorepo's `apps/a` and `apps/b` pinning the same versions
 * — and one install is not the other's tree: a package's `postinstall` writes what the directory it
 * runs in asks for. The directory is folded into one segment, so the sweep still meets every kept
 * tree at one level under its project.
 */
async function entryName(
  directoryPath: string,
  directory: string,
): Promise<string> {
  return `${directorySegment(directory)}${SPLIT}${await lockfileKey(
    directoryPath,
  )}`;
}

/**
 * Run a project's install in the worktree it belongs to, and say whether it finished. The
 * executor's own environment with the two paths orca gives a setup script (MIT,
 * `setup-hook-env-vars.ts`), so the project's script can reach the checkout it was copied from.
 */
async function install(
  input: DepsInput,
  point: InstallPoint,
): Promise<boolean> {
  try {
    await runCommand("/bin/sh", ["-c", point.command], {
      cwd: join(input.worktreePath, point.directory),
      timeout: input.timeoutMs ?? DEPS_INSTALL_TIMEOUT_MS,
      maxBuffer: INSTALL_MAX_BUFFER,
      env: {
        ...process.env,
        YUKI_WORKTREE_PATH: input.worktreePath,
        YUKI_ROOT_PATH: input.projectPath,
      },
    });
    return true;
  } catch (error) {
    input.warn(
      `[deps] ${point.command} did not finish in ${point.directory} (${said(error)}); the task installs what it needs itself`,
    );
    return false;
  }
}
