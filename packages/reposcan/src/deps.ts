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
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { byName, SKIPPED_PROJECT_DIRS } from "./scan";
import { pruneLayerProjects } from "./layerfs";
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
  realpath,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

const run = promisify(execFile);

/**
 * How long an install may take before it is given up on. Nothing waits on it: the run goes on. Said
 * here for the host too: a worktree made on a machine reached over ssh has its dependencies put in
 * before the program answers (`apps/remote`, `worktree.create`), so the host's wait for that answer
 * is longer than its usual one for a request — by this, and more.
 */
export const DEPS_INSTALL_TIMEOUT_MS = 15 * 60 * 1000;

/** How much of an install's own noise is kept, in bytes. */
const INSTALL_MAX_BUFFER = 8 * 1024 * 1024;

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

/**
 * How deep a lockfile is looked for. A package manager's own tree is never entered
 * (`node_modules`), nor git's, so this only has to cover a monorepo's `apps/<name>` and the like.
 */
const FIND_DEPTH = 4;

/**
 * Which manager a lockfile is, and what it runs. In the order they are looked for, so a directory
 * with more than one is read by the first — a project keeping a stale `package-lock.json` beside
 * its `pnpm-lock.yaml` is a pnpm project.
 */
export const INSTALLS = [
  { lockfile: "pnpm-lock.yaml", command: "pnpm install" },
  { lockfile: "yarn.lock", command: "yarn install" },
  { lockfile: "bun.lock", command: "bun install" },
  { lockfile: "bun.lockb", command: "bun install" },
  { lockfile: "package-lock.json", command: "npm install" },
  { lockfile: "npm-shrinkwrap.json", command: "npm install" },
] as const;

/**
 * What a kept tree is made from: the files that decide what an install produces. `package.json` is
 * here beside the lockfiles, since a lockfile that was not updated still describes what a manifest
 * asks for, and the two together are what the tree is a function of.
 */
export const BUILT_FROM = [
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "package.json",
] as const;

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

/** pnpm v10+ workspace state file whose project/file keys hold absolute worktree paths. */
const PNPM_WORKSPACE_STATE = ".pnpm-workspace-state-v1.json";

/** In-tree pnpm store created when pnpm falls back across devices; never cached in `.deps`. */
const PNPM_IN_TREE_STORE = ".pnpm-store";

/**
 * The name an install's lock takes beside the entry it guards. A file, made exclusively: it is not
 * one of the entries a sweep meets, so nothing but its holder and the tasks waiting on it take it.
 */
const LOCKING = ".lock";

/** What a directory's path is folded with inside its entry's name, and escaped by, doubled. */
const FOLDED = "+";

/** What a directory's name is parted from its lockfiles' by. */
const SPLIT = "@";

/** Where a directory's dependencies go: every package manager this host reads agrees on this. */
const DEPENDENCIES = "node_modules";

/** A place a project installs dependencies: the directory, and what installs them. */
export interface InstallPoint {
  /** Relative to the project, `.` for the project itself. */
  readonly directory: string;
  /** The command, run in that directory. */
  readonly command: string;
  /** The lockfile it was read of. */
  readonly lockfile: string;
}

/** What became of a worktree's dependencies. */
export type DepsOutcome =
  /** No lockfile, or nothing could be kept: the executor installs as it always did. */
  | { readonly kind: "none" }
  /** What the project installs was already kept, and cloned into the worktree. */
  | { readonly kind: "cloned"; readonly directories: number }
  /** The host installed it, and kept what came out for the tasks after. */
  | { readonly kind: "installed"; readonly directories: number }
  /** Nothing was cloned and nothing was kept; the log has the reason. */
  | { readonly kind: "failed"; readonly said: string };

export interface DepsInput {
  /** Populate a shared snapshot from completed cache entries without running project scripts. */
  readonly cachedOnly?: boolean;
  /** The project's own directory: the checkout the worktree was made of. */
  readonly projectPath: string;
  /** The worktree the task works in: where the dependencies go. */
  readonly worktreePath: string;
  /** Where kept trees live, on the worktrees' own filesystem (`<worktrees dir>/.deps`). */
  readonly cacheRoot: string;
  /** Which project, so two projects of one repository do not share a tree they cannot. */
  readonly projectId: string;
  readonly warn: (message: string) => void;
  readonly timeoutMs?: number | undefined;
}

/**
 * Give a worktree the dependencies its project installs, cloning what is already kept. Never
 * throws: what went wrong is said to `warn`, and the run goes on without it.
 */
export async function prepareDeps(input: DepsInput): Promise<DepsOutcome> {
  // A shell is what a project's install is written for, and this is the one host that has no
  // shell of its own on Windows. Nothing is kept there; the executor installs as it always did.
  if (process.platform === "win32") return { kind: "none" };

  let points: InstallPoint[];
  try {
    points = await findInstallPoints(input.worktreePath);
  } catch (error) {
    input.warn(`[deps] could not read the project's lockfiles: ${said(error)}`);
    return { kind: "failed", said: said(error) };
  }
  if (points.length === 0) return { kind: "none" };

  let cloned = 0;
  let kept = 0;
  for (const point of points) {
    if (!insideWorktree(input.worktreePath, point.directory)) continue;
    const at = join(input.worktreePath, point.directory);
    const target = join(at, DEPENDENCIES);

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

    // Something is already there: the executor made it, or an earlier run of this task did. Left
    // alone, and kept if it is not kept yet — it cost what it cost, and the next task can have it.
    if (occupied(target)) {
      if (input.cachedOnly !== true) {
        const ready = await readKeptMarker(entry, point);
        if (
          ready !== null &&
          hasMissingWorkspaceDirs(ready.workspaceDirs, at) &&
          (await compatibleWorkspaceRoot(entry, at))
        ) {
          await release(entry);
          try {
            const added = await cloneMissingWorkspaceDirs(
              entry,
              ready.workspaceDirs,
              at,
            );
            if (added.length > 0) {
              await touchMarker(entry);
              cloned += 1;
            }
          } catch (error) {
            input.warn(
              `[deps] could not backfill workspace dependencies of ${point.directory}: ${said(error)}`,
            );
          }
        }
        await relocatePnpmWorkspaceState(at);
      }
      // An existing worktree may itself be a copy of an old, damaged entry.
      if (input.cachedOnly || occupied(join(entry, MARKER))) continue;
      if (await keepIfNoOneElseIs(input, point, entry)) kept += 1;
      continue;
    }

    const ready = await readKeptMarker(entry, point);
    if (ready !== null) {
      // A keeper that died after writing the marker may have left the lock; it blocks nothing of
      // this clone, but would block a later install of a raised lockfile that shares the name.
      await release(entry);
      try {
        await cloneEntry(entry, ready.workspaceDirs, at);
        await touchMarker(entry);
        cloned += 1;
      } catch (error) {
        input.warn(
          `[deps] could not clone the kept dependencies of ${point.directory}: ${said(error)}`,
        );
      }
      continue;
    }

    if (input.cachedOnly) continue;
    // Nothing kept and nothing installed: the host installs, once, and keeps what came out. One
    // directory at a time, since a monorepo's `apps/a` and `apps/b` install apart. A task that
    // arrives while another is installing this lockfile waits for the marker and clones what it
    // kept — without holding the lock across the copy, so the waiters that arrived with it clone
    // side by side rather than one cloning while the next times out into another install.
    let holding = await hold(entry, () => keptHere(entry, point), input.warn);
    try {
      const waited = await readKeptMarker(entry, point);
      if (waited !== null) {
        if (holding) {
          await release(entry);
          holding = false;
        }
        try {
          await cloneEntry(entry, waited.workspaceDirs, at);
          await touchMarker(entry);
          cloned += 1;
        } catch (error) {
          input.warn(
            `[deps] could not clone the kept dependencies of ${point.directory}: ${said(error)}`,
          );
        }
        continue;
      }
      const seeded = await seedFromSibling(input, point, entry, at);
      if (seeded === undefined && occupied(target)) continue;
      if (!(await install(input, point))) {
        if (seeded !== undefined) {
          await discardSeeded(seeded);
        }
        continue;
      }
      if (!holding) {
        // Waited out a dead lock, or could not make one: install here, keep nothing — the entry
        // belongs to whoever next holds the lock, not to a task that never took it.
        continue;
      }
      // Kept only by the task that held the lock: another task's entry is not this one's to take.
      if (await keep(input, point, entry)) {
        kept += 1;
        await pruneDirectoryOverflow(
          join(input.cacheRoot, input.projectId),
          point.directory,
          entry,
          MAX_KEPT_PER_DIRECTORY,
        );
      }
    } finally {
      if (holding) await release(entry);
    }
  }

  if (kept === 0 && cloned === 0) return { kind: "none" };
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
      if (!existsSync(join(at, manager.lockfile))) continue;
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
    if (depth >= FIND_DEPTH) return;
    let entries;
    try {
      entries = readdirSync(at, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (SKIPPED_PROJECT_DIRS.has(entry.name)) continue;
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
  let entries;
  try {
    entries = await readdir(projectDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const found: CachedDepEntry[] = [];
  for (const item of entries) {
    if (!item.isDirectory()) continue;
    const splitAt = item.name.lastIndexOf(SPLIT);
    if (splitAt < 0) continue;
    const marker = await readMarker(join(projectDir, item.name));
    if (
      marker?.version !== DEPS_CACHE_VERSION ||
      typeof marker.directory !== "string" ||
      typeof marker.lockfile !== "string" ||
      parseWorkspaceDirs(marker.workspaceDirs) === null
    )
      continue;
    const key = item.name.slice(splitAt + 1);
    if (item.name !== `${directorySegment(marker.directory)}${SPLIT}${key}`)
      continue;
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

/** A project directory as one name: nothing for the project itself, `app+front` for one below it. */
function directorySegment(directory: string): string {
  if (directory === ".") return "";
  return directory
    .split(sep)
    .map((one) => one.split(FOLDED).join(FOLDED + FOLDED))
    .join(FOLDED);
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidWorkspaceDir(directory: string): boolean {
  if (directory === "" || directory === "." || directory.includes("\\"))
    return false;
  if (directory.startsWith("/") || directory.endsWith("/")) return false;
  const parts = directory.split("/");
  return parts.every((part) => part !== "" && part !== "." && part !== "..");
}

function parseWorkspaceDirs(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !isValidWorkspaceDir(item)) return null;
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
  )
    return null;
  const workspaceDirs = parseWorkspaceDirs(marker.workspaceDirs);
  if (workspaceDirs === null) return null;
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

/** Discover workspace sub-package directories under `installRoot` that hold their own `node_modules`. */
function findWorkspaceModuleDirs(installRoot: string): string[] {
  const found: string[] = [];
  const walk = (rel: string, depth: number): void => {
    if (depth > FIND_DEPTH) return;
    const current = rel === "" ? installRoot : join(installRoot, rel);
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of entries) {
      if (!item.isDirectory()) continue;
      if (SKIPPED_PROJECT_DIRS.has(item.name)) continue;
      const nextRel = rel === "" ? item.name : join(rel, item.name);
      const nextFull = join(installRoot, nextRel);
      // Do not capture an independent nested lockfile project as part of the parent workspace.
      if (
        INSTALLS.some((manager) => existsSync(join(nextFull, manager.lockfile)))
      )
        continue;
      const manifest = lstatSync(join(nextFull, "package.json"), {
        throwIfNoEntry: false,
      });
      const modules = lstatSync(join(nextFull, DEPENDENCIES), {
        throwIfNoEntry: false,
      });
      if (manifest?.isFile() === true && modules?.isDirectory() === true) {
        found.push(nextRel.split(sep).join("/"));
      }
      walk(nextRel, depth + 1);
    }
  };
  walk("", 1);
  return found.sort(byName);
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

type PnpmLockfileState =
  | "missing"
  | "unreadable"
  | { readonly lockfile: string | undefined };

/** Read pnpm's recorded lockfile digest from `.pnpm-workspace-state-v1.json`. */
async function readPnpmLockfileDigest(
  installRoot: string,
): Promise<PnpmLockfileState> {
  const statePath = join(installRoot, DEPENDENCIES, PNPM_WORKSPACE_STATE);
  let raw: string;
  try {
    raw = await readFile(statePath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return "missing";
    return "unreadable";
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return "unreadable";
  }
  if (!isRecord(parsed)) return "unreadable";
  const lockfile =
    isRecord(parsed.validation) &&
    typeof parsed.validation.lockfile === "string"
      ? parsed.validation.lockfile
      : undefined;
  return { lockfile };
}

/**
 * Verify that an existing root `node_modules` tree matches the cached entry's pnpm lockfile
 * digest before backfilling missing workspace sub-package `node_modules` directories.
 */
async function compatibleWorkspaceRoot(
  entry: string,
  installRoot: string,
): Promise<boolean> {
  const worktreeState = await readPnpmLockfileDigest(installRoot);
  if (worktreeState === "unreadable") return false;
  if (worktreeState === "missing") return true;
  const entryState = await readPnpmLockfileDigest(entry);
  if (entryState === "unreadable") return false;
  if (
    entryState !== "missing" &&
    entryState.lockfile !== undefined &&
    worktreeState.lockfile !== undefined
  ) {
    return entryState.lockfile === worktreeState.lockfile;
  }
  return true;
}

/** Determine the previous workspace root prefix stored in pnpm's workspace state JSON. */
function inferPnpmOldRoot(
  projects: Record<string, unknown>,
  validationFiles: Record<string, unknown> | undefined,
): string | undefined {
  const projectKeys = Object.keys(projects);
  const [firstKey, ...restKeys] = projectKeys;
  if (firstKey === undefined || firstKey === "") return undefined;
  const isPrefixOfAll = (candidate: string): boolean =>
    candidate !== "" &&
    projectKeys.every(
      (key) =>
        key === candidate ||
        key.startsWith(`${candidate}/`) ||
        key.startsWith(`${candidate}\\`),
    );
  let shortest = firstKey;
  for (const key of restKeys) {
    if (key.length < shortest.length) shortest = key;
  }
  if (isPrefixOfAll(shortest)) return shortest;
  if (validationFiles !== undefined) {
    for (const fileKey of Object.keys(validationFiles)) {
      const suffix =
        fileKey.endsWith("/pnpm-lock.yaml") ||
        fileKey.endsWith("\\pnpm-lock.yaml")
          ? "/pnpm-lock.yaml".length
          : 0;
      if (suffix === 0) continue;
      const candidate = fileKey.slice(0, fileKey.length - suffix);
      if (isPrefixOfAll(candidate)) return candidate;
    }
  }
  return undefined;
}

/** Rewrite absolute worktree root keys in pnpm's workspace state file to match `installRoot`. */
async function relocatePnpmWorkspaceState(installRoot: string): Promise<void> {
  const statePath = join(installRoot, DEPENDENCIES, PNPM_WORKSPACE_STATE);
  let raw: string;
  try {
    raw = await readFile(statePath, "utf8");
  } catch {
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return;
  }
  if (!isRecord(parsed) || !isRecord(parsed.projects)) return;
  const validationFiles =
    isRecord(parsed.validation) && isRecord(parsed.validation.files)
      ? parsed.validation.files
      : undefined;
  const oldRoot = inferPnpmOldRoot(parsed.projects, validationFiles);
  if (oldRoot === undefined) return;

  const newRoot = await realpath(installRoot).catch(() => resolve(installRoot));
  if (oldRoot === newRoot) return;

  const remapKeys = (
    record: Record<string, unknown>,
  ): Record<string, unknown> => {
    const next: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record)) {
      if (key === oldRoot) {
        next[newRoot] = value;
      } else if (
        key.startsWith(`${oldRoot}/`) ||
        key.startsWith(`${oldRoot}\\`)
      ) {
        next[`${newRoot}${key.slice(oldRoot.length)}`] = value;
      } else {
        next[key] = value;
      }
    }
    return next;
  };

  const updated: Record<string, unknown> = {
    ...parsed,
    projects: remapKeys(parsed.projects),
  };
  if (isRecord(parsed.validation) && validationFiles !== undefined) {
    updated.validation = {
      ...parsed.validation,
      files: remapKeys(validationFiles),
    };
  }
  const dir = dirname(statePath);
  const temp = join(
    dir,
    `.yuki-pnpm-state-${String(process.pid)}-${String(Date.now())}-${Math.random().toString(16).slice(2)}`,
  );
  try {
    await writeFile(temp, `${JSON.stringify(updated, null, 2)}\n`, "utf8");
    await rename(temp, statePath);
  } catch {
    await rm(temp, { force: true }).catch(() => {});
  }
}

async function discardSeeded(trees: readonly SeededTree[]): Promise<void> {
  for (let i = trees.length - 1; i >= 0; i -= 1) {
    const item = trees[i];
    if (item === undefined) continue;
    const current = await lstat(item.path).catch(() => undefined);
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
    if (!insideWorktree(installRoot, subRel)) continue;
    const pkgDir = join(installRoot, subRel);
    const pkgInfo = lstatSync(pkgDir, { throwIfNoEntry: false });
    if (pkgInfo?.isDirectory() !== true) continue;
    if (!occupied(join(pkgDir, DEPENDENCIES))) return true;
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
      if (!insideWorktree(installRoot, subRel)) continue;
      const pkgDir = join(installRoot, subRel);
      const pkgInfo = await lstat(pkgDir).catch(() => undefined);
      if (pkgInfo?.isDirectory() !== true) continue;
      const subTarget = join(pkgDir, DEPENDENCIES);
      if (occupied(subTarget)) continue;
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
  let entries;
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
    if (!item.isDirectory()) continue;
    const candidate = join(projectDir, item.name);
    if (candidate === targetEntry) continue;
    // Skip an entry whose install is actively writing to it.
    const lock = `${candidate}${LOCKING}`;
    try {
      if (now - statSync(lock).mtimeMs < HOLD_STALE_MS) continue;
    } catch {
      // No active lock.
    }
    const marker = await readKeptMarker(candidate, point);
    if (marker === null) continue;
    let mtimeMs: number;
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
  if (bestPath === null || bestMarker === null) return undefined;
  if (!(await sameFilesystem(bestPath, installRoot))) return undefined;
  try {
    return await cloneEntry(bestPath, bestMarker.workspaceDirs, installRoot);
  } catch {
    // A concurrent installer may own target. Only cloneTree owns its scratch directory.
    return undefined;
  }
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
    await run("/bin/sh", ["-c", point.command], {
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

/** Keep what an install left, when what it left is there to keep. */
async function keep(
  input: DepsInput,
  point: InstallPoint,
  entry: string,
): Promise<boolean> {
  const at = join(input.worktreePath, point.directory);
  const from = join(at, DEPENDENCIES);
  try {
    if (!(await lstat(from)).isDirectory()) return false;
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
  if (!(await hold(entry, () => keptHere(entry, point), input.warn)))
    return false;
  try {
    // Another task may have kept this lockfile while this one waited for the lock.
    if (occupied(join(entry, MARKER))) return false;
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
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        warn(`[deps] could not lock ${entry}: ${said(error)}`);
        return false;
      }
    }
    try {
      if (Date.now() - (await stat(lock)).mtimeMs > HOLD_STALE_MS) {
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
  if (!(await lstat(from)).isDirectory())
    throw new Error(`Expected a directory at ${from}`);
  const parent = dirname(to);
  await mkdir(parent, { recursive: true });
  // A read-only directory can be renamed within its parent, but cannot change parents on Linux.
  const scratch = await mkdtemp(join(parent, ".yuki-deps-"));
  try {
    const clone = process.platform === "linux" ? "--reflink=auto" : "-c";
    await run("cp", ["-a", clone, `${from}/.`, scratch]);
    const copied = await lstat(scratch);
    if (occupied(to)) throw new Error(`Destination already exists: ${to}`);
    await rename(scratch, to);
    return copied;
  } catch (error) {
    await discardCopy(scratch);
    throw error;
  }
}

/** cp -a preserves read-only directories. Only change permissions inside a discarded copy. */
async function discardCopy(path: string): Promise<void> {
  const remove = (): Promise<void> =>
    rm(path, { recursive: true, force: true });
  try {
    await remove();
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error)) throw error;
    if (error.code !== "EACCES" && error.code !== "EPERM") throw error;
    await allowRemoval(path);
    await remove();
  }
}

/** Files need no change, and package symlinks can point outside the copy. */
async function allowRemoval(path: string): Promise<void> {
  const info = await lstat(path);
  if (!info.isDirectory()) return;
  await chmod(path, 0o700);
  for (const item of await readdir(path, { withFileTypes: true })) {
    if (item.isDirectory()) await allowRemoval(join(path, item.name));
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
  return splitAt >= 0 ? entryNameStr.slice(0, splitAt) : "";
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
  if (maxPerDirectory <= 0) return 0;
  let entries;
  try {
    entries = readdirSync(projectDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  const group = directorySegment(directory);
  const candidates: { path: string; name: string; mtimeMs: number }[] = [];
  for (const item of entries) {
    if (!item.isDirectory()) continue;
    const at = join(projectDir, item.name);
    if (at === keepEntry) continue;
    const lock = `${at}${LOCKING}`;
    try {
      if (now - statSync(lock).mtimeMs < HOLD_STALE_MS) continue;
    } catch {
      // No active lock.
    }
    const marker = await readMarker(at);
    if (directoryGroupOf(item.name, marker) !== group) continue;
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
  if (candidates.length <= keepSiblings) return 0;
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
  let projects;
  try {
    projects = readdirSync(cacheRoot, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    const projectDir = join(cacheRoot, project.name);
    let entries;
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
      if (!entry.isDirectory()) continue;
      const at = join(projectDir, entry.name);
      // An install still cloning into this entry holds `<entry>.lock`, and the marker is written
      // last, so the tree would otherwise read as one that never finished. A lock older than
      // `HOLD_STALE_MS` is a holder that died — `hold` takes those — and is removed, so a branch
      // nothing asks for again does not keep its tree for good.
      const lock = `${at}${LOCKING}`;
      try {
        if (now - statSync(lock).mtimeMs < HOLD_STALE_MS) continue;
        await rm(lock, { force: true });
      } catch {
        // No lock, or it went away as it was looked at. One that is still there could not be
        // taken: the entry stays for the next sweep.
        if (existsSync(lock)) continue;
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

/** Where a project's kept trees live under the worktrees directory. */
export const depsRoot = (worktreesDir: string): string =>
  join(worktreesDir, ".deps");

/**
 * How long a kept tree waits for a task to ask for it. A month is longer than any branch that is
 * being worked on stays unasked for, and short enough that a repository's abandoned lockfiles do
 * not stay on the disk forever.
 */
const KEEP_FOR_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * The kept trees, and the tidy that takes away the ones nothing has asked for. Made once beside the
 * board's own tidy (`archiver.ts`), which is what ticks: a kept tree is a copy of an install, and
 * the lockfile it was made from is what says it can be made again.
 */
export class DepsTidy {
  readonly #root: string;
  readonly #warn: (message: string) => void;

  constructor(input: { root: string; warn: (message: string) => void }) {
    this.#root = input.root;
    this.#warn = input.warn;
  }

  /** Take away what nothing has cloned for `KEEP_FOR_MS`. Never throws: the tidy is not a run. */
  async evict(now: number = Date.now()): Promise<void> {
    try {
      await evictStale(this.#root, KEEP_FOR_MS, now);
    } catch (error) {
      this.#warn(`[deps] taking away kept dependencies failed: ${said(error)}`);
    }
    if (basename(this.#root) === ".deps") {
      try {
        await pruneLayerProjects(dirname(this.#root), {
          maxAgeMs: KEEP_FOR_MS,
          now,
        });
      } catch (error) {
        this.#warn(
          `[layerfs] taking away stale base snapshots failed: ${said(error)}`,
        );
      }
    }
  }
}

/** Whether a directory a lockfile was found in is one the worktree may have dependencies in. */
export function insideWorktree(
  worktreePath: string,
  directory: string,
): boolean {
  if (directory === ".") return true;
  if (directory === "") return false;
  const root = resolve(worktreePath);
  const back = relative(root, resolve(root, directory));
  return (
    back !== "" &&
    back !== ".." &&
    !back.startsWith(`..${sep}`) &&
    !isAbsolute(back)
  );
}

/** A failure as one sentence for the log, without what reads of a stack. */
function said(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
