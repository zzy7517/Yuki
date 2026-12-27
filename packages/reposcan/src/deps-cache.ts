import { runCommand } from "./commands";
import { byName } from "./scan";
import {
  existsSync,
  lstatSync,
  readdirSync,
  statSync,
  type Stats,
} from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";

import {
  type InstallPoint,
  type DepsInput,
  DEPENDENCIES,
  DEPS_INSTALL_TIMEOUT_MS,
  SPLIT,
  directorySegment,
  insideWorktree,
  isRecord,
  said,
} from "./deps-layout";
import {
  findWorkspaceModuleDirs,
  compatibleWorkspaceRoot,
  relocatePnpmWorkspaceState,
} from "./deps-workspace";
/**
 * How many kept lockfile snapshots are retained per `(project, directory)` before the least
 * recently used ones are evicted. Keeps active branches fast without letting churning lockfiles
 * (especially Yarn / npm trees that do not deduplicate across snapshots) accumulate indefinitely.
 */
export const MAX_KEPT_PER_DIRECTORY = 3;

/** How often a waiting task looks again for the marker, or for the lock to be given up. */
const HOLD_POLL_MS = 500;

/**
 * After this long, a lock left by a task that died is taken rather than waited on. An install may
 * take `DEPS_INSTALL_TIMEOUT_MS`, so a lock held longer than that — plus a little — is a holder
 * that never finished; waiters take it rather than each installing their own while it was still
 * alive.
 */
const HOLD_STALE_MS = DEPS_INSTALL_TIMEOUT_MS + 5 * 60 * 1000;
/** Written last, so an entry without it is an install that did not finish. */
const MARKER = ".yuki-deps.json";

/**
 * Cache layout version:
 * - v2 replaced unversioned copies that could contain zero-byte files from a failed reflink.
 * - v3 also captures workspace sub-package `node_modules` directories and strips in-tree
 *   `.pnpm-store` caches so monorepo clones do not trigger `verifyDepsBeforeRun` reinstalls.
 */
export const DEPS_CACHE_VERSION = 3;

/** Subdirectory under a cache entry holding cloned workspace sub-package `node_modules`. */
const WORKSPACE_MODULES = "workspaces";

/** In-tree pnpm store created when pnpm falls back across devices; never cached in `.deps`. */
const PNPM_IN_TREE_STORE = ".pnpm-store";

/**
 * The name an install's lock takes beside the entry it guards. A file, made exclusively: it is not
 * one of the entries a sweep meets, so nothing but its holder and the tasks waiting on it take it.
 */
const LOCKING = ".lock";

/** A completed entry is immutable while waiters clone it. Installation and eviction hold the per-entry lock. */
export async function prepareInstallPoint(
  input: DepsInput,
  point: InstallPoint,
  entry: string,
  install: () => Promise<boolean>,
): Promise<"cloned" | "installed" | "none"> {
  const at = join(input.worktreePath, point.directory);
  const target = join(at, DEPENDENCIES);
  const clone = async (marker: ValidKeptMarker): Promise<"cloned" | "none"> => {
    try {
      await cloneEntry(entry, marker.workspaceDirs, at);
      await touchMarker(entry);
      return "cloned";
    } catch (error) {
      input.warn(
        `[deps] could not clone the kept dependencies of ${point.directory}: ${said(error)}`,
      );
    }
    return "none";
  };
  async function backfill(workspaceDirs: readonly string[]): Promise<boolean> {
    await release(entry);
    try {
      const added = await cloneMissingWorkspaceDirs(entry, workspaceDirs, at);
      if (added.length > 0) {
        await touchMarker(entry);
        return true;
      }
    } catch (error) {
      input.warn(
        `[deps] could not backfill workspace dependencies of ${point.directory}: ${said(error)}`,
      );
    }
    return false;
  }

  // Something is already there: the executor made it, or an earlier run of this task did. Left
  // alone, and kept if it is not kept yet — it cost what it cost, and the next task can have it.
  if (occupied(target)) {
    let backfilled = false;
    if (input.cachedOnly !== true) {
      const ready = await readKeptMarker(entry, point);
      if (
        ready !== null &&
        hasMissingWorkspaceDirs(ready.workspaceDirs, at) &&
        (await compatibleWorkspaceRoot(entry, at))
      ) {
        backfilled = await backfill(ready.workspaceDirs);
      }
      await relocatePnpmWorkspaceState(at);
    }
    // An existing worktree may itself be a copy of an old, damaged entry.
    if (backfilled) {
      return "cloned";
    }
    if (input.cachedOnly === true || occupied(join(entry, MARKER))) {
      return "none";
    }
    return (await keepIfNoOneElseIs(input, point, entry))
      ? "installed"
      : "none";
  }

  const ready = await readKeptMarker(entry, point);
  if (ready !== null) {
    // A keeper that died after writing the marker may have left the lock; it blocks nothing of
    // this clone, but would block a later install of a raised lockfile that shares the name.
    await release(entry);
    return clone(ready);
  }

  if (input.cachedOnly === true) {
    return "none";
  }
  // Nothing kept and nothing installed: the host installs, once, and keeps what came out. One
  // directory at a time, since a monorepo's `apps/a` and `apps/b` install apart. A task that
  // arrives while another is installing this lockfile waits for the marker and clones what it
  // kept — without holding the lock across the copy, so the waiters that arrived with it clone
  // side by side rather than one cloning while the next times out into another install.
  let holding = await hold(
    entry,
    async () => {
      const resolved = await keptHere(entry, point);
      return resolved;
    },
    input.warn,
  );
  try {
    const waited = await readKeptMarker(entry, point);
    if (waited !== null) {
      if (holding) {
        await release(entry);
        holding = false;
      }
      return await clone(waited);
    }
    const seeded = await seedFromSibling(input, point, entry, at);
    if (seeded === undefined && occupied(target)) {
      return "none";
    }
    if (!(await install())) {
      if (seeded !== undefined) {
        await discardSeeded(seeded);
      }
      return "none";
    }
    if (!holding) {
      // Waited out a dead lock, or could not make one: install here, keep nothing — the entry
      // belongs to whoever next holds the lock, not to a task that never took it.
      return "none";
    }
    // Kept only by the task that held the lock: another task's entry is not this one's to take.
    if (await keep(input, point, entry)) {
      await pruneDirectoryOverflow(
        join(input.cacheRoot, input.projectId),
        point.directory,
        entry,
        MAX_KEPT_PER_DIRECTORY,
      );
      return "installed";
    }
    return "none";
  } finally {
    if (holding) {
      await release(entry);
    }
  }
}

export interface CachedDepEntry {
  readonly directory: string;
  readonly lockfile: string;
  readonly key: string;
}

/** Completed dependency cache entries at `DEPS_CACHE_VERSION` currently stored for `projectId`. */
export async function listCachedDeps(
  cacheRoot: string,
  projectId: string,
): Promise<readonly CachedDepEntry[]> {
  const projectDir = join(cacheRoot, projectId);
  let entries = undefined;
  try {
    entries = await readdir(projectDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const found: CachedDepEntry[] = [];
  for (const item of entries) {
    if (!item.isDirectory()) {
      continue;
    }
    const splitAt = item.name.lastIndexOf(SPLIT);
    if (splitAt === -1) {
      continue;
    }
    const marker = await readMarker(join(projectDir, item.name));
    if (
      marker?.version !== DEPS_CACHE_VERSION ||
      typeof marker.directory !== "string" ||
      typeof marker.lockfile !== "string" ||
      parseWorkspaceDirs(marker.workspaceDirs) === null
    ) {
      continue;
    }
    const key = item.name.slice(splitAt + 1);
    if (item.name !== `${directorySegment(marker.directory)}${SPLIT}${key}`) {
      continue;
    }
    found.push({
      directory: marker.directory,
      lockfile: marker.lockfile,
      key,
    });
  }
  found.sort(
    (left, right) =>
      left.directory.localeCompare(right.directory) ||
      left.lockfile.localeCompare(right.lockfile) ||
      left.key.localeCompare(right.key),
  );
  return found;
}

interface KeptMarker {
  version?: unknown;
  directory?: unknown;
  lockfile?: unknown;
  workspaceDirs?: unknown;
}

interface ValidKeptMarker {
  readonly directory: string;
  readonly lockfile: string;
  readonly workspaceDirs: readonly string[];
}

interface SeededTree {
  readonly path: string;
  readonly dev: number;
  readonly ino: number;
}

function isValidWorkspaceDir(directory: string): boolean {
  if (directory === "" || directory === "." || directory.includes("\\")) {
    return false;
  }
  if (directory.startsWith("/") || directory.endsWith("/")) {
    return false;
  }
  const parts = directory.split("/");
  return parts.every((part) => part !== "" && part !== "." && part !== "..");
}

function parseWorkspaceDirs(value: unknown): string[] | null {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    return null;
  }
  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !isValidWorkspaceDir(item)) {
      return null;
    }
    if (!seen.has(item)) {
      seen.add(item);
      dirs.push(item);
    }
  }
  return dirs;
}

/** Read a kept entry's marker JSON, or null if absent or unreadable. */
async function readMarker(entry: string): Promise<KeptMarker | null> {
  try {
    const parsed: unknown = JSON.parse(
      await readFile(join(entry, MARKER), "utf8"),
    );
    if (!isRecord(parsed)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/** Validate that a kept entry matches the current cache layout version and install point. */
async function readKeptMarker(
  entry: string,
  point: InstallPoint,
): Promise<ValidKeptMarker | null> {
  const marker = await readMarker(entry);
  if (
    marker?.version !== DEPS_CACHE_VERSION ||
    marker.directory !== point.directory ||
    marker.lockfile !== point.lockfile
  ) {
    return null;
  }
  const workspaceDirs = parseWorkspaceDirs(marker.workspaceDirs);
  if (workspaceDirs === null) {
    return null;
  }
  return {
    directory: marker.directory,
    lockfile: marker.lockfile,
    workspaceDirs,
  };
}

/** Direct clones and incremental installs must agree on which snapshots can be reused. */
async function keptHere(entry: string, point: InstallPoint): Promise<boolean> {
  return (await readKeptMarker(entry, point)) !== null;
}

/** Refresh a kept entry's marker mtime on clone so LRU eviction tracks last use, not creation. */
async function touchMarker(entry: string): Promise<void> {
  const now = new Date();
  await utimes(join(entry, MARKER), now, now).catch(() => {});
}

/** True only when both paths live on the same filesystem device (required for CoW extent sharing). */
async function sameFilesystem(left: string, right: string): Promise<boolean> {
  try {
    const [leftStat, rightStat] = await Promise.all([stat(left), stat(right)]);
    return leftStat.dev === rightStat.dev;
  } catch {
    return false;
  }
}

async function discardSeeded(trees: readonly SeededTree[]): Promise<void> {
  for (let i = trees.length - 1; i >= 0; i -= 1) {
    const item = trees[i];
    if (item === undefined) {
      continue;
    }
    const current = await lstat(item.path).catch(() => {});
    if (current?.dev === item.dev && current.ino === item.ino) {
      await discardCopy(item.path).catch(() => {});
    }
  }
}

/** Cheap check whether any recorded workspace sub-package directory exists without `node_modules`. */
function hasMissingWorkspaceDirs(
  workspaceDirs: readonly string[],
  installRoot: string,
): boolean {
  for (const subDir of workspaceDirs) {
    const subRel = join(...subDir.split("/"));
    if (!insideWorktree(installRoot, subRel)) {
      continue;
    }
    const pkgDir = join(installRoot, subRel);
    const pkgInfo = lstatSync(pkgDir, { throwIfNoEntry: false });
    if (pkgInfo?.isDirectory() !== true) {
      continue;
    }
    if (!occupied(join(pkgDir, DEPENDENCIES))) {
      return true;
    }
  }
  return false;
}

/**
 * Clone any missing workspace sub-package `node_modules` directories from `entry` into
 * `installRoot`, rolling back newly created sub-package trees if any clone fails.
 */
async function cloneMissingWorkspaceDirs(
  entry: string,
  workspaceDirs: readonly string[],
  installRoot: string,
): Promise<SeededTree[]> {
  const created: SeededTree[] = [];
  try {
    for (const subDir of workspaceDirs) {
      const subRel = join(...subDir.split("/"));
      if (!insideWorktree(installRoot, subRel)) {
        continue;
      }
      const pkgDir = join(installRoot, subRel);
      const pkgInfo = await lstat(pkgDir).catch(() => {});
      if (pkgInfo?.isDirectory() !== true) {
        continue;
      }
      const subTarget = join(pkgDir, DEPENDENCIES);
      if (occupied(subTarget)) {
        continue;
      }
      const subSource = join(entry, WORKSPACE_MODULES, subRel, DEPENDENCIES);
      const subStats = await cloneTree(subSource, subTarget);
      created.push({ path: subTarget, dev: subStats.dev, ino: subStats.ino });
    }
    return created;
  } catch (error) {
    await discardSeeded(created);
    throw error;
  }
}

/**
 * Clone a kept cache entry (root `node_modules` plus every recorded workspace sub-package
 * `node_modules`) into `installRoot`, rolling back newly created trees if any step fails.
 */
async function cloneEntry(
  entry: string,
  workspaceDirs: readonly string[],
  installRoot: string,
): Promise<SeededTree[]> {
  const created: SeededTree[] = [];
  const rootTarget = join(installRoot, DEPENDENCIES);
  try {
    const rootStats = await cloneTree(join(entry, DEPENDENCIES), rootTarget);
    created.push({ path: rootTarget, dev: rootStats.dev, ino: rootStats.ino });
    const subTrees = await cloneMissingWorkspaceDirs(
      entry,
      workspaceDirs,
      installRoot,
    );
    created.push(...subTrees);
    await relocatePnpmWorkspaceState(installRoot);
    return created;
  } catch (error) {
    await discardSeeded(created);
    throw error;
  }
}

/**
 * Find the most recently used completed sibling cache entry for the same `(project, directory,
 * lockfile manager)` and CoW-clone it into `installRoot` before running an incremental install.
 * On reflink/clonefile filesystems this costs ~0 extra disk blocks and preserves physical extent
 * sharing for every unchanged package (especially valuable for Yarn / npm lockfile updates).
 * Skipped across filesystem boundaries (such as FUSE mounts) where CoW extent sharing is
 * impossible and copying an incompatible store layout forces package managers to wipe `.pnpm`.
 */
async function seedFromSibling(
  input: DepsInput,
  point: InstallPoint,
  targetEntry: string,
  installRoot: string,
): Promise<SeededTree[] | undefined> {
  const projectDir = join(input.cacheRoot, input.projectId);
  let entries = undefined;
  try {
    entries = readdirSync(projectDir, { withFileTypes: true });
  } catch {
    return undefined;
  }
  const now = Date.now();
  let bestPath: string | null = null;
  let bestMarker: ValidKeptMarker | null = null;
  let bestMtime = -1;
  for (const item of entries) {
    if (!item.isDirectory()) {
      continue;
    }
    const candidate = join(projectDir, item.name);
    if (candidate === targetEntry) {
      continue;
    }
    // Skip an entry whose install is actively writing to it.
    const lock = `${candidate}${LOCKING}`;
    try {
      if (now - statSync(lock).mtimeMs < HOLD_STALE_MS) {
        continue;
      }
    } catch {
      // No active lock.
    }
    const marker = await readKeptMarker(candidate, point);
    if (marker === null) {
      continue;
    }
    let mtimeMs = 0;
    try {
      mtimeMs = statSync(join(candidate, MARKER)).mtimeMs;
    } catch {
      continue;
    }
    if (mtimeMs > bestMtime) {
      bestMtime = mtimeMs;
      bestPath = candidate;
      bestMarker = marker;
    }
  }
  if (bestPath === null || bestMarker === null) {
    return undefined;
  }
  if (!(await sameFilesystem(bestPath, installRoot))) {
    return undefined;
  }
  try {
    return await cloneEntry(bestPath, bestMarker.workspaceDirs, installRoot);
  } catch {
    // A concurrent installer may own target. Only cloneTree owns its scratch directory.
    return undefined;
  }
}

/** Keep what an install left, when what it left is there to keep. */
async function keep(
  input: DepsInput,
  point: InstallPoint,
  entry: string,
): Promise<boolean> {
  const at = join(input.worktreePath, point.directory);
  const from = join(at, DEPENDENCIES);
  try {
    const fromInfo = await lstat(from);
    if (!fromInfo.isDirectory()) {
      return false;
    }
  } catch {
    return false;
  }
  try {
    // The tree is cloned in and the marker written over it, so a reader that finds the marker finds
    // a whole tree: an entry half made is an entry nothing reads.
    await discardCopy(entry);
    await mkdir(entry, { recursive: true });
    await cloneTree(from, join(entry, DEPENDENCIES));
    await discardCopy(join(entry, DEPENDENCIES, PNPM_IN_TREE_STORE)).catch(
      () => {},
    );
    const workspaceDirs = findWorkspaceModuleDirs(at);
    for (const subDir of workspaceDirs) {
      const subRel = join(...subDir.split("/"));
      await cloneTree(
        join(at, subRel, DEPENDENCIES),
        join(entry, WORKSPACE_MODULES, subRel, DEPENDENCIES),
      );
    }
    await writeFile(
      join(entry, MARKER),
      `${JSON.stringify(
        {
          version: DEPS_CACHE_VERSION,
          directory: point.directory,
          command: point.command,
          lockfile: point.lockfile,
          workspaceDirs,
          keptAt: new Date().toISOString(),
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    return true;
  } catch (error) {
    input.warn(
      `[deps] could not keep the installed dependencies of ${point.directory}: ${said(error)}`,
    );
    await discardCopy(entry).catch(() => {});
    return false;
  }
}

/**
 * Keep what an install left, when no one else is keeping it: the entry belongs to the task that
 * holds the lock, so a task that finds it taken leaves the entry where it is.
 */
async function keepIfNoOneElseIs(
  input: DepsInput,
  point: InstallPoint,
  entry: string,
): Promise<boolean> {
  if (
    !(await hold(
      entry,
      async () => {
        const resolved = await keptHere(entry, point);
        return resolved;
      },
      input.warn,
    ))
  ) {
    return false;
  }
  try {
    // Another task may have kept this lockfile while this one waited for the lock.
    if (occupied(join(entry, MARKER))) {
      return false;
    }
    return await keep(input, point, entry);
  } finally {
    await release(entry);
  }
}

/**
 * Take the lock an install of this entry is done under, waiting while another task holds it. What
 * is waited for is the marker: the task that holds the lock writes it last, so finding it means
 * there is a tree to clone — and finding it returns `false` without taking the lock, so every
 * waiter that saw the marker clones on its own rather than serialising behind one copy. A lock
 * whose holder died (no marker, older than `HOLD_STALE_MS`) is taken. Says `false` when the marker
 * is already there, or when the lock could not be made at all — the caller clones or installs
 * without keeping, either way.
 */
async function hold(
  entry: string,
  kept: () => Promise<boolean>,
  warn: (message: string) => void,
): Promise<boolean> {
  const lock = `${entry}${LOCKING}`;
  for (;;) {
    // The tree this directory installs is what the waiters came for: take nothing when it is kept,
    // so a clone does not hold the lock against the tasks that arrived with this one. A holder that
    // wrote the marker and died before release leaves the lock; it is not needed once it is kept.
    if (await kept()) {
      await rm(lock, { force: true }).catch(() => {});
      return false;
    }
    try {
      await mkdir(dirname(entry), { recursive: true });
      const made = await open(lock, "wx");
      await made.close();
      // Another task may have kept it in the gap between the check and the lock.
      if (await kept()) {
        await rm(lock, { force: true }).catch(() => {});
        return false;
      }
      return true;
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !("code" in error) ||
        error.code !== "EEXIST"
      ) {
        warn(`[deps] could not lock ${entry}: ${said(error)}`);
        return false;
      }
    }
    try {
      const info = await stat(lock);
      if (Date.now() - info.mtimeMs > HOLD_STALE_MS) {
        // A task that held this and died: taken, and tried again.
        await rm(lock, { force: true });
        continue;
      }
    } catch {
      // Taken away while it was looked at: the next turn makes it anew.
      continue;
    }
    await sleep(HOLD_POLL_MS);
  }
}

/** Give up the lock an install was done under, for the task that comes next. */
async function release(entry: string): Promise<void> {
  await rm(`${entry}${LOCKING}`, { force: true }).catch(() => {});
}

/** A dangling link also occupies the destination. Leave inaccessible paths alone. */
function occupied(path: string): boolean {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  } catch {
    return true;
  }
}

/**
 * Copy privately on the destination filesystem. GNU cp falls back per file with
 * --reflink=auto, so no second copy can descend into a partial first attempt.
 */
async function cloneTree(from: string, to: string): Promise<Stats> {
  const fromInfo = await lstat(from);
  if (!fromInfo.isDirectory()) {
    throw new Error(`Expected a directory at ${from}`);
  }
  const parent = dirname(to);
  await mkdir(parent, { recursive: true });
  // A read-only directory can be renamed within its parent, but cannot change parents on Linux.
  const scratch = await mkdtemp(join(parent, ".yuki-deps-"));
  try {
    const clone = process.platform === "linux" ? "--reflink=auto" : "-c";
    await runCommand("cp", ["-a", clone, `${from}/.`, scratch]);
    const copied = await lstat(scratch);
    if (occupied(to)) {
      throw new Error(`Destination already exists: ${to}`);
    }
    await rename(scratch, to);
    return copied;
  } catch (error) {
    await discardCopy(scratch);
    throw error;
  }
}

/** cp -a preserves read-only directories. Only change permissions inside a discarded copy. */
async function discardCopy(path: string): Promise<void> {
  const remove = async (): Promise<void> => {
    await rm(path, { recursive: true, force: true });
  };
  try {
    await remove();
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error)) {
      throw error;
    }
    if (error.code !== "EACCES" && error.code !== "EPERM") {
      throw error;
    }
    await allowRemoval(path);
    await remove();
  }
}

/** Files need no change, and package symlinks can point outside the copy. */
async function allowRemoval(path: string): Promise<void> {
  const info = await lstat(path);
  if (!info.isDirectory()) {
    return;
  }
  await chmod(path, 0o700);
  for (const item of await readdir(path, { withFileTypes: true })) {
    if (item.isDirectory()) {
      await allowRemoval(join(path, item.name));
    }
  }
}

/** Group key for LRU bounding: normalises legacy unnamed entries with the same directory prefix. */
function directoryGroupOf(
  entryNameStr: string,
  marker: KeptMarker | null,
): string {
  if (typeof marker?.directory === "string") {
    return directorySegment(marker.directory);
  }
  const splitAt = entryNameStr.lastIndexOf(SPLIT);
  return splitAt !== -1 ? entryNameStr.slice(0, splitAt) : "";
}

/**
 * Trim excess snapshots for one `(project, directory)` right after a new snapshot is kept, so
 * both local and SSH remote `.deps` caches stay bounded even between periodic sweeps.
 */
async function pruneDirectoryOverflow(
  projectDir: string,
  directory: string,
  keepEntry: string,
  maxPerDirectory: number,
  now: number = Date.now(),
): Promise<number> {
  if (maxPerDirectory <= 0) {
    return 0;
  }
  let entries = undefined;
  try {
    entries = readdirSync(projectDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  const group = directorySegment(directory);
  const candidates: { path: string; name: string; mtimeMs: number }[] = [];
  for (const item of entries) {
    if (!item.isDirectory()) {
      continue;
    }
    const at = join(projectDir, item.name);
    if (at === keepEntry) {
      continue;
    }
    const lock = `${at}${LOCKING}`;
    try {
      if (now - statSync(lock).mtimeMs < HOLD_STALE_MS) {
        continue;
      }
    } catch {
      // No active lock.
    }
    const marker = await readMarker(at);
    if (directoryGroupOf(item.name, marker) !== group) {
      continue;
    }
    let mtimeMs = 0;
    try {
      mtimeMs = statSync(join(at, MARKER)).mtimeMs;
    } catch {
      mtimeMs = 0;
    }
    candidates.push({ path: at, name: item.name, mtimeMs });
  }
  // `keepEntry` itself occupies one slot, so at most `maxPerDirectory - 1` siblings stay.
  const keepSiblings = Math.max(0, maxPerDirectory - 1);
  if (candidates.length <= keepSiblings) {
    return 0;
  }
  candidates.sort(
    (left, right) =>
      right.mtimeMs - left.mtimeMs || byName(right.name, left.name),
  );
  let evicted = 0;
  for (const stale of candidates.slice(keepSiblings)) {
    try {
      await discardCopy(stale.path);
      evicted += 1;
    } catch {
      // Left for the next sweep.
    }
  }
  return evicted;
}

/**
 * Take away the kept trees nothing has cloned for a while, and cap the number of snapshots kept
 * per `(project, directory)` (`maxPerDirectory`, least recently used evicted first). A tree is a
 * function of the directory it was installed in and the lockfiles it was installed from, and a
 * lockfile a branch no longer has is a tree nothing asks for again; the marker's own time is what
 * says when it was last kept or cloned, so a branch that comes back keeps what it had. A tree an
 * install is holding is left where it is (`LOCKING`, younger than `HOLD_STALE_MS`): the marker is
 * written last, and the sweep would otherwise read an install still being cloned into its entry as
 * one that never finished. A lock older than that is a holder that died, the same one `hold`
 * takes; it is removed and the entry is judged by its marker, or as unfinished when it has none.
 */
export async function evictStale(
  cacheRoot: string,
  olderThanMs: number,
  now: number = Date.now(),
  maxPerDirectory: number = MAX_KEPT_PER_DIRECTORY,
): Promise<number> {
  let evicted = 0;
  let projects = undefined;
  try {
    projects = readdirSync(cacheRoot, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const project of projects) {
    if (!project.isDirectory()) {
      continue;
    }
    const projectDir = join(cacheRoot, project.name);
    let entries = undefined;
    try {
      entries = readdirSync(projectDir, { withFileTypes: true });
    } catch {
      continue;
    }
    const keptByGroup = new Map<
      string,
      { path: string; name: string; mtimeMs: number }[]
    >();
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const at = join(projectDir, entry.name);
      // An install still cloning into this entry holds `<entry>.lock`, and the marker is written
      // last, so the tree would otherwise read as one that never finished. A lock older than
      // `HOLD_STALE_MS` is a holder that died — `hold` takes those — and is removed, so a branch
      // nothing asks for again does not keep its tree for good.
      const lock = `${at}${LOCKING}`;
      try {
        if (now - statSync(lock).mtimeMs < HOLD_STALE_MS) {
          continue;
        }
        await rm(lock, { force: true });
      } catch {
        // No lock, or it went away as it was looked at. One that is still there could not be
        // taken: the entry stays for the next sweep.
        if (existsSync(lock)) {
          continue;
        }
      }
      let mtimeMs: number | null = null;
      try {
        mtimeMs = statSync(join(at, MARKER)).mtimeMs;
      } catch {
        // No marker: an install that did not finish, and nothing worth keeping either way.
      }
      if (mtimeMs !== null && now - mtimeMs < olderThanMs) {
        const marker = await readMarker(at);
        const group = directoryGroupOf(entry.name, marker);
        const list = keptByGroup.get(group) ?? [];
        list.push({ path: at, name: entry.name, mtimeMs });
        keptByGroup.set(group, list);
        continue;
      }
      try {
        await discardCopy(at);
        evicted += 1;
      } catch {
        // Left for the next sweep.
      }
    }
    if (maxPerDirectory > 0) {
      evicted += await evictOverflowGroups(keptByGroup, maxPerDirectory);
    }
  }
  return evicted;
}

async function evictOverflowGroups(
  keptByGroup: Map<string, { path: string; name: string; mtimeMs: number }[]>,
  maxPerDirectory: number,
): Promise<number> {
  let evicted = 0;
  for (const items of keptByGroup.values()) {
    if (items.length <= maxPerDirectory) {
      continue;
    }
    items.sort(
      (left, right) =>
        right.mtimeMs - left.mtimeMs || byName(right.name, left.name),
    );
    for (const overflow of items.slice(maxPerDirectory)) {
      try {
        await discardCopy(overflow.path);
        evicted += 1;
      } catch {
        // Left for the next sweep.
      }
    }
  }
  return evicted;
}
