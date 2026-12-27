import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  parseWorktreeDir,
  taskNumberFromBranch,
  worktreeDirName,
} from "../branches";
import type { TakingInput, WorktreeTaking } from "../cleanup";
import {
  BUILT_FROM,
  DEPS_CACHE_VERSION,
  depsRoot,
  INSTALLS,
  listCachedDeps,
  lockfileKeyFrom,
  prepareDeps,
} from "../deps";
import { CLEANUP_STATUS_ARGS, cleanupBaseRef, gitEnv } from "../git";
import { nonInteractiveRemoteGitArgs } from "../remote-git";
import type { GitRunner, Worktree, WorktreeInput } from "../worktree";
import { LayerCli, layerBinary, parseLayerCliError } from "./cli";
import { serializeLayer } from "./serialize";

/** Default timeout budget for streaming a single lockfile blob via `git cat-file blob`. */
export const GIT_BLOB_TIMEOUT_MS = 15_000;

/** Default retention bounds for unreferenced `tasks/p*` base LayerFS projects. */
const DEFAULT_MAX_BASELINES_PER_PROJECT = 1;
const DEFAULT_MAX_UNREFERENCED_PROJECTS = 8;

/**
 * Ref-counted LayerFS project names seeded by an in-flight operation (such as `takeLayer` with
 * `discardChanges: true`) before its `.layerfs/<task>.json` record is atomically swapped on disk.
 * Protected from concurrent `pruneLayerProjectsLocked` sweeps until the operation settles.
 */
const inFlightLayerProjects = new Map<string, Map<string, number>>();

function protectInFlightProject(
  layerRoot: string,
  project: string,
): () => void {
  const key = resolve(layerRoot);
  let counts = inFlightLayerProjects.get(key);
  if (counts === undefined) {
    counts = new Map<string, number>();
    inFlightLayerProjects.set(key, counts);
  }
  counts.set(project, (counts.get(project) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = inFlightLayerProjects.get(key);
    if (current === undefined) return;
    const next = (current.get(project) ?? 0) - 1;
    if (next <= 0) current.delete(project);
    else current.set(project, next);
    if (current.size === 0) inFlightLayerProjects.delete(key);
  };
}

const hash = (...parts: string[]): string =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
const rootOf = (path: string): string =>
  join(dirname(resolve(path)), ".layerfs");
const fileOf = (path: string): string =>
  join(rootOf(path), basename(path) + ".json");
const projectsFileOf = (layerRoot: string): string =>
  join(layerRoot, "projects.json");
const marker = (path: string): string => join(path, ".git", "yuki-layerfs");
const missing = (error: unknown): boolean =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

/** True when a filesystem error indicates a poisoned or disconnected FUSE mountpoint. */
export function isBrokenMountError(error: unknown): boolean {
  if (!(error instanceof Error) || !("code" in error)) return false;
  return error.code === "EIO" || error.code === "ENOTCONN";
}

type MountState = "mounted" | "unmounted" | "broken";

/** Probe whether a mount directory is live, absent/empty, or stuck in FUSE I/O failure. */
async function probeMount(path: string): Promise<MountState> {
  const entry = await lstat(path).catch((error: unknown) => {
    if (missing(error)) return undefined;
    if (isBrokenMountError(error)) return "broken" as const;
    throw error;
  });
  if (entry === "broken") return "broken";
  if (entry === undefined) return "unmounted";
  if (!entry.isDirectory()) throw new Error("Unexpected mount point");
  const entries = await readdir(path).catch((error: unknown) => {
    if (isBrokenMountError(error)) return "broken" as const;
    throw error;
  });
  if (entries === "broken") return "broken";
  return entries.length > 0 ? "mounted" : "unmounted";
}

/** True when `path` is currently a poisoned or disconnected FUSE mountpoint (`EIO` / `ENOTCONN`). */
export async function isBrokenMount(path: string): Promise<boolean> {
  try {
    return (await probeMount(path)) === "broken";
  } catch {
    return false;
  }
}

/** Keep CLI details in the host log and a path-free recovery instruction on the task. */
export class LayerRecoveryError extends Error {
  constructor(layer: RecordOfLayer, cause: unknown, checkpoint?: string) {
    const detail = parseLayerCliError(cause)?.message ?? String(cause);
    const recovery = checkpoint
      ? `Saved checkpoint ${checkpoint}. Recover with layerfs project export ${layer.project} <new-directory> --branch ${layer.id} --at ${checkpoint}.`
      : `Checkpoint not confirmed. Keep the overlay and inspect layerfs workspace doctor host:${layer.id}.`;
    super(`LayerFS mount unresponsive (I/O error). ${recovery} ${detail}`, {
      cause,
    });
  }
}

/**
 * A dead mount cannot attest to its identity via .git. Check the independent
 * host registry before using the daemon to checkpoint without traversing FUSE.
 */
async function saveBrokenMount(
  cli: LayerCli,
  path: string,
  layer: RecordOfLayer,
): Promise<string> {
  try {
    const target = join(await realpath(dirname(resolve(path))), basename(path));
    const handle = "host:" + layer.id;
    const { items, next_cursor, not_listed } = await cli.call(
      "workspace",
      "list",
      "--sandbox",
      "host",
      "--limit",
      "1000",
      "--detail",
    );
    if (
      !Array.isArray(items) ||
      next_cursor != null ||
      (not_listed != null &&
        (!Array.isArray(not_listed) || not_listed.length !== 0))
    )
      throw new Error("Missing LayerFS registry");
    const matches = items.filter(
      (item: unknown): item is Record<string, unknown> =>
        typeof item === "object" &&
        item !== null &&
        (("workspace" in item && item.workspace === handle) ||
          ("path" in item && item.path === target)),
    );
    const [entry] = matches;
    if (
      !entry ||
      matches.length !== 1 ||
      entry.workspace !== handle ||
      entry.path !== target ||
      entry.project !== layer.project ||
      entry.branch !== layer.id ||
      entry.caller !== "yuki"
    )
      throw new Error("Cannot verify the LayerFS workspace registration");
    return await commitWorkspace(cli, layer);
  } catch (error) {
    throw new LayerRecoveryError(layer, error);
  }
}

// A failed teardown can retain the handle even when the kernel directory looks empty.
async function detachBrokenMount(
  cli: LayerCli,
  path: string,
  layer: RecordOfLayer,
): Promise<void> {
  const checkpoint = await saveBrokenMount(cli, path, layer);
  try {
    const reply = await cli.call("workspace", "unmount", "host:" + layer.id);
    if (reply.ok !== true || (await probeMount(path)) !== "unmounted")
      throw new Error("LayerFS did not confirm a clean unmount");
  } catch (error) {
    throw new LayerRecoveryError(layer, error, checkpoint);
  }
}

/** True only when `lstat` proves the path is absent or not a directory (never on EIO/EACCES). */
async function directoryDefinitelyGone(path: string): Promise<boolean> {
  try {
    const entry = await lstat(path);
    return !entry.isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR";
  }
}

interface RecordOfLayer {
  id: string;
  project: string;
  source: string;
  directory: string;
  branch: string;
  sha: string;
  ready: boolean;
  sync?: boolean;
}

interface LayerProjectMeta {
  kind: "baseline" | "snapshot";
  group: string;
  source: string;
  touchedAt: number;
}

function isLayerProjectName(value: string): boolean {
  return /^tasks\/p[a-f0-9]{32}$/.test(value);
}

export function parseLayerRecordData(data: unknown): RecordOfLayer | undefined {
  if (
    data !== null &&
    typeof data === "object" &&
    "id" in data &&
    typeof data.id === "string" &&
    /^w[a-f0-9]{32}$/.test(data.id) &&
    "project" in data &&
    typeof data.project === "string" &&
    isLayerProjectName(data.project) &&
    "source" in data &&
    typeof data.source === "string" &&
    "directory" in data &&
    typeof data.directory === "string" &&
    "branch" in data &&
    typeof data.branch === "string" &&
    "sha" in data &&
    typeof data.sha === "string" &&
    "ready" in data &&
    typeof data.ready === "boolean" &&
    (!("sync" in data) || typeof data.sync === "boolean")
  ) {
    return {
      id: data.id,
      project: data.project,
      source: data.source,
      directory: data.directory,
      branch: data.branch,
      sha: data.sha,
      ready: data.ready,
      ...("sync" in data && typeof data.sync === "boolean"
        ? { sync: data.sync }
        : {}),
    };
  }
  return undefined;
}

async function read(path: string): Promise<RecordOfLayer | undefined> {
  const text = await readFile(fileOf(path), "utf8").catch((error: unknown) => {
    if (missing(error)) return undefined;
    throw error;
  });
  if (text === undefined) return undefined;
  const parsed = parseLayerRecordData(JSON.parse(text));
  if (parsed !== undefined) return parsed;
  throw new Error("Unreadable workspace record");
}

async function readProjectRegistry(
  layerRoot: string,
): Promise<Record<string, LayerProjectMeta> | undefined> {
  const text = await readFile(projectsFileOf(layerRoot), "utf8").catch(
    (error: unknown) => {
      if (missing(error)) return "";
      return undefined;
    },
  );
  if (text === undefined) return undefined;
  if (text === "") return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      return undefined;
    const out: Record<string, LayerProjectMeta> = {};
    for (const [key, val] of Object.entries(parsed)) {
      if (
        !isLayerProjectName(key) ||
        typeof val !== "object" ||
        val === null ||
        !("kind" in val) ||
        (val.kind !== "baseline" && val.kind !== "snapshot") ||
        !("group" in val) ||
        typeof val.group !== "string" ||
        !("source" in val) ||
        typeof val.source !== "string" ||
        !("touchedAt" in val) ||
        typeof val.touchedAt !== "number"
      ) {
        continue;
      }
      out[key] = {
        kind: val.kind,
        group: val.group,
        source: val.source,
        touchedAt: val.touchedAt,
      };
    }
    return out;
  } catch {
    return undefined;
  }
}

async function writeProjectRegistry(
  layerRoot: string,
  registry: Record<string, LayerProjectMeta>,
): Promise<void> {
  await mkdir(layerRoot, { recursive: true, mode: 0o700 });
  const target = projectsFileOf(layerRoot);
  const temp = `${target}.${randomUUID()}`;
  await writeFile(temp, JSON.stringify(registry), { flag: "wx", mode: 0o600 });
  await rename(temp, target);
}

async function touchLayerProject(
  layerRoot: string,
  project: string,
  meta: LayerProjectMeta,
): Promise<void> {
  const registry = (await readProjectRegistry(layerRoot)) ?? {};
  registry[project] = meta;
  await writeProjectRegistry(layerRoot, registry);
}

async function git(
  runner: GitRunner,
  cwd: string,
  ...args: string[]
): Promise<string> {
  const reply = await runner.ask(args, cwd, "preparing the task repository");
  if (!reply.ok) throw new Error(reply.said);
  return reply.stdout.trim();
}

async function temporary<T>(
  root: string,
  use: (dir: string) => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(join(root, "seed-"));
  try {
    return await use(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function cliFor(path: string): Promise<LayerCli> {
  const bin = await layerBinary(dirname(resolve(path)), true);
  if (!bin)
    throw new Error("The saved workspace needs LayerFS on this machine");
  return new LayerCli(bin, rootOf(path));
}

async function owned(path: string, layer: RecordOfLayer): Promise<void> {
  try {
    if (
      !(await lstat(path)).isDirectory() ||
      !(await lstat(join(path, ".git"))).isDirectory() ||
      (await readFile(marker(path), "utf8")) !== layer.id
    )
      throw new Error("The workspace does not match its mount record");
  } catch (error) {
    if (isBrokenMountError(error)) {
      throw new LayerRecoveryError(layer, error);
    }
    throw error;
  }
}

async function probeWorkspace(
  path: string,
  layer: RecordOfLayer,
): Promise<MountState> {
  let mountState = await probeMount(path);
  if (mountState === "mounted" && layer.ready) {
    // Directory entries can still be cached when .git already returns EIO.
    try {
      await owned(path, layer);
    } catch (error) {
      if (!(error instanceof LayerRecoveryError)) throw error;
      mountState = "broken";
    }
  }
  return mountState;
}

async function save(
  cli: LayerCli,
  path: string,
  layer: RecordOfLayer,
): Promise<void> {
  await owned(path, layer);
  await commitWorkspace(cli, layer);
}

async function commitWorkspace(
  cli: LayerCli,
  layer: RecordOfLayer,
): Promise<string> {
  const saved = await cli.call(
    "workspace",
    "commit",
    "host:" + layer.id,
    "-m",
    "Save task workspace",
  );
  if (typeof saved.commit !== "string" || saved.commit === "")
    throw new Error("LayerFS did not confirm the checkpoint");
  return saved.commit;
}

export async function checkpointWorkspace(
  path: string,
  root: string,
): Promise<boolean> {
  const parent = dirname(resolve(path));
  const resolvedRoot = resolve(root);
  if (
    parent !== resolvedRoot &&
    parent !== (await realpath(resolvedRoot).catch(() => undefined))
  )
    return false;
  // Use the configured root for the serialization key and the CLI's LAYERFS_ROOT.
  path = join(resolvedRoot, basename(resolve(path)));
  return serializeLayer(fileOf(path), async () => {
    const layer = await read(path);
    if (!layer) {
      await checkOrphan(path);
      return false;
    }
    if (!layer.ready) throw new Error("The task workspace is not ready");
    // Checkpoints also run while a worker is active. Never detach under it.
    const state = await probeWorkspace(path, layer);
    if (state === "unmounted")
      throw new Error("The LayerFS workspace is not mounted");
    const cli = await cliFor(path);
    if (state === "broken") {
      const checkpoint = await saveBrokenMount(cli, path, layer);
      throw new LayerRecoveryError(
        layer,
        "Reopen the task to restore access.",
        checkpoint,
      );
    }
    await commitWorkspace(cli, layer);
    return true;
  });
}

async function checkOrphan(path: string): Promise<void> {
  try {
    await lstat(marker(path));
  } catch (error) {
    // A linked Git worktree has a .git file, so the marker lookup returns ENOTDIR.
    if (
      missing(error) ||
      (error instanceof Error && "code" in error && error.code === "ENOTDIR")
    )
      return;
    throw error;
  }
  throw new Error("Missing LayerFS task record");
}

export async function hasLayer(path: string): Promise<boolean> {
  if (await read(path)) return true;
  await checkOrphan(path);
  return false;
}

const PNPM_VERIFY_DEPS_ENV = "pnpm_config_verify_deps_before_run";

/** True when `cwd` itself or an ancestor directory is a mounted LayerFS task workspace. */
function insideLayerWorkspace(cwd: string): boolean {
  let current = resolve(cwd);
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      const info = lstatSync(marker(current), { throwIfNoEntry: false });
      if (info?.isFile() === true) return true;
    } catch {
      // Unreadable or broken mount; stop probing this level and continue up.
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return false;
}

/**
 * Default session environment guards for LayerFS workspaces.
 *
 * pnpm v12 enables `verifyDepsBeforeRun=install` by default; on a LayerFS FUSE mount, an
 * implicit pre-script reinstall hits cross-device `storeDir` fallback and concurrently deletes
 * `node_modules/.pnpm`, which can latch LayerFS v2.0.0 FUSE `EIO`. Setting `"warn"` prevents
 * destructive implicit purges while still warning loudly when dependencies drift, and never
 * overrides an explicit user-configured `pnpm_config_verify_deps_before_run` value.
 */
export function layerfsSessionEnv(
  cwd: string,
  existingEnv: Readonly<Record<string, string | null | undefined>> = {},
): Readonly<Record<string, string>> | undefined {
  if (!insideLayerWorkspace(cwd)) return undefined;
  for (const [key, value] of Object.entries(existingEnv)) {
    if (
      key.toLowerCase() === PNPM_VERIFY_DEPS_ENV &&
      value !== undefined &&
      value !== ""
    ) {
      return undefined;
    }
  }
  return { [PNPM_VERIFY_DEPS_ENV]: "warn" };
}

/** Git can only enumerate linked worktrees. Include active independent task directories too. */
export async function layerPaths(
  root: string,
  source: string,
): Promise<string[]> {
  const entries = await readdir(join(root, ".layerfs")).catch(
    (error: unknown) => {
      if (missing(error)) return [];
      throw error;
    },
  );
  const paths: string[] = [];
  for (const file of entries) {
    if (!file.endsWith(".json")) continue;
    const dirName = basename(file, ".json");
    if (parseWorktreeDir(dirName) === undefined) continue;
    const path = join(root, dirName);
    const layer = await read(path);
    if (
      layer?.ready &&
      layer.source === source &&
      (await probeMount(path)) === "mounted"
    ) {
      try {
        await owned(path, layer);
        paths.push(path);
      } catch (error) {
        if (error instanceof LayerRecoveryError) continue;
        throw error;
      }
    }
  }
  return paths;
}

/** A dependency can live in a separate repository even after unmount. */
export async function layerDependency(
  input: WorktreeInput,
  base: string,
): Promise<{ path: string; record: RecordOfLayer } | undefined> {
  const number = input.baseTaskNumber ?? taskNumberFromBranch(base);
  if (number === undefined || number === input.number) return undefined;
  for (const primary of [true, false]) {
    const path = join(
      input.root,
      worktreeDirName(number, input.projectId, primary),
    );
    const record = await read(path);
    if (
      record &&
      record.source === input.projectPath &&
      record.directory === input.projectId &&
      (input.baseTaskNumber !== undefined || record.branch === base)
    ) {
      return { path, record };
    }
  }
  return undefined;
}

async function fromTask<T>(
  dependency: { path: string; record: RecordOfLayer },
  cli: LayerCli,
  use: (source: string) => Promise<T>,
): Promise<T> {
  const { path, record } = dependency;
  if (!record.ready) {
    throw new Error("The dependency is not ready");
  }
  if ((await probeMount(path)) === "mounted") {
    await owned(path, record);
    return use(path);
  }
  return temporary(cli.root, async (dir) => {
    await cli.call(
      "project",
      "export",
      record.project,
      dir,
      "--branch",
      record.id,
    );
    await owned(dir, record);
    return use(dir);
  });
}

function assertCredentialFreeRemoteUrl(url: string): void {
  if (/^[^/\s:@]+:[^/\s@]+@[^/\s:]+:/.test(url)) {
    throw new Error(
      "Use a credential helper for the project remote before creating a snapshot",
    );
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(
        "Use a credential helper for the project remote before creating a snapshot",
      );
    }
    if (
      (parsed.username && parsed.protocol !== "ssh:") ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    ) {
      throw new Error(
        "Use a credential helper for the project remote before creating a snapshot",
      );
    }
  }
}

export interface ValidatedRemote {
  readonly name: string;
  readonly url: string;
}

/**
 * Inspect and validate EVERY configured remote URL (`url` and `pushurl`) in `source` so
 * non-`origin` remotes cannot smuggle plaintext credentials, and return all configured remotes
 * so non-`origin` repositories (e.g. `upstream` or multi-remote checkouts) stay configured inside
 * the mounted LayerFS workspace.
 */
async function validatedRemotesOf(
  runner: GitRunner,
  source: string,
): Promise<ValidatedRemote[]> {
  const rawConfigs = await runner.ask(
    ["config", "--get-regexp", "^remote\\..*\\.(url|pushurl)$"],
    source,
    "reading project remote URLs",
  );
  if (rawConfigs.ok) {
    for (const line of rawConfigs.stdout.split(/\r?\n/)) {
      if (line === "") continue;
      const sepIdx = line.indexOf(" ");
      if (sepIdx < 0) continue;
      const value = line.slice(sepIdx + 1).trim();
      if (value !== "") assertCredentialFreeRemoteUrl(value);
    }
  } else if (!(rawConfigs.why === "refused" && rawConfigs.exitCode === 1)) {
    throw new Error(rawConfigs.said);
  }

  const namesOut = await git(runner, source, "remote");
  const names = namesOut
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((name) => /^[\w.][\w.-]*$/.test(name));
  const remotes: ValidatedRemote[] = [];
  for (const name of names) {
    const urlsReply = await runner.ask(
      ["config", "--get-all", `remote.${name}.url`],
      source,
      `reading remote.${name}.url`,
    );
    if (!urlsReply.ok) continue;
    const urls = urlsReply.stdout
      .split(/\r?\n/)
      .map((u) => u.trim())
      .filter((u) => u !== "");
    for (const url of urls) {
      assertCredentialFreeRemoteUrl(url);
    }
    const primaryUrl = urls[0];
    if (primaryUrl !== undefined) {
      remotes.push({ name, url: primaryUrl });
    }
  }
  return remotes;
}

/** Sync `refs/remotes/<name>/HEAD` symbolic refs for all remotes present in `source` (not just `origin`). */
async function syncDefaultRemoteHeads(
  runner: GitRunner,
  source: string,
  target: string,
): Promise<void> {
  const reply = await runner.ask(
    ["for-each-ref", "--format=%(refname)%09%(symref)", "refs/remotes"],
    source,
    "reading default remote branches",
  );
  if (!reply.ok) return;
  for (const line of reply.stdout.split(/\r?\n/)) {
    if (line === "") continue;
    const [ref, symref] = line.split("\t");
    if (!ref || !symref) continue;
    const match = /^refs\/remotes\/([^/\s]+)\/HEAD$/.exec(ref);
    if (match === null) continue;
    const remoteName = match[1]!;
    if (
      symref.startsWith(`refs/remotes/${remoteName}/`) &&
      !/\s/.test(symref)
    ) {
      await git(runner, target, "symbolic-ref", ref, symref);
    }
  }
}

/**
 * Stream one git blob directly into a sha256 hasher without buffering large lockfiles,
 * bounded by a strict timeout and non-interactive git flags so partial-clone network hangs
 * can never stall LayerFS creation or `serializeLayer` locks.
 */
async function hashGitBlob(
  runner: GitRunner,
  source: string,
  oid: string,
  expectedSize: number,
  target: ReturnType<typeof createHash>,
): Promise<void> {
  const program = runner.gitProgram ?? "git";
  const timeoutMs = Math.max(1, runner.blobTimeoutMs ?? GIT_BLOB_TIMEOUT_MS);
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn(
      program,
      [...nonInteractiveRemoteGitArgs(), "-C", source, "cat-file", "blob", oid],
      {
        env: gitEnv(process.env),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let bytes = 0;
    let settled = false;
    const err: Buffer[] = [];

    const killChild = (): void => {
      child.stdout.destroy();
      child.stderr.destroy();
      try {
        child.kill("SIGTERM");
      } catch {
        // Already exited.
      }
      setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already exited.
        }
      }, 250).unref?.();
    };

    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(error);
    };

    const timer = setTimeout(() => {
      killChild();
      fail(
        new Error(
          `git cat-file blob ${oid} timed out after ${String(timeoutMs)} ms`,
        ),
      );
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on("data", (chunk: Buffer) => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > expectedSize) {
        killChild();
        fail(
          new Error(
            `git cat-file blob ${oid} exceeded expected size (${String(bytes)} > ${String(expectedSize)})`,
          ),
        );
        return;
      }
      target.update(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (!settled && err.length < 16) err.push(chunk);
    });
    child.on("error", (error) => {
      fail(error instanceof Error ? error : new Error(String(error)));
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        rejectPromise(
          new Error(
            Buffer.concat(err).toString("utf8").trim() ||
              `git cat-file blob ${oid} exited ${String(code)}`,
          ),
        );
        return;
      }
      if (bytes !== expectedSize) {
        rejectPromise(
          new Error(
            `git cat-file blob ${oid} size mismatch (${String(bytes)} !== ${String(expectedSize)})`,
          ),
        );
        return;
      }
      resolvePromise();
    });
  });
}

function repoRelativePath(
  prefix: string,
  directory: string,
  name: string,
): string {
  const subdir = directory === "." ? "" : directory.replaceAll("\\", "/");
  return [prefix, subdir, name].filter((part) => part !== "").join("/");
}

/**
 * Fingerprint the dependency lockfile state at `sha` against completed `.deps` cache entries so
 * LayerFS base snapshots stay reusable across commits and remote branch updates while invalidating
 * whenever lockfiles change or a new `.deps` cache becomes available.
 */
async function depsSignature(
  runner: GitRunner,
  source: string,
  sha: string,
  prefix: string,
  cacheRoot: string,
  projectId: string,
): Promise<string> {
  const cached = await listCachedDeps(cacheRoot, projectId);
  if (cached.length === 0) return "";
  const cachedByDir = new Map<string, Set<string>>();
  for (const entry of cached) {
    const bucket = cachedByDir.get(entry.directory) ?? new Set<string>();
    bucket.add(`${entry.lockfile}\u0000${entry.key}`);
    cachedByDir.set(entry.directory, bucket);
  }
  const directories = [...cachedByDir.keys()].sort();
  const paths: string[] = [];
  for (const directory of directories) {
    for (const name of BUILT_FROM) {
      paths.push(repoRelativePath(prefix, directory, name));
    }
  }
  const tree = await git(
    runner,
    source,
    "ls-tree",
    "--format=%(objecttype)\t%(objectsize)\t%(objectname)\t%(path)",
    sha,
    "--",
    ...paths,
  );
  const blobs = new Map<string, { size: number; oid: string }>();
  for (const line of tree.split("\n")) {
    if (line === "") continue;
    const [type, sizeText, oid, filePath] = line.split("\t");
    if (
      type !== "blob" ||
      sizeText === undefined ||
      oid === undefined ||
      filePath === undefined
    )
      continue;
    const size = Number(sizeText);
    if (!Number.isSafeInteger(size) || size < 0) continue;
    blobs.set(filePath, { size, oid });
  }
  const parts: unknown[] = [];
  for (const directory of directories) {
    const matched = INSTALLS.find((manager) =>
      blobs.has(repoRelativePath(prefix, directory, manager.lockfile)),
    );
    if (!matched) continue;
    const oids: string[] = [];
    for (const name of BUILT_FROM) {
      const blob = blobs.get(repoRelativePath(prefix, directory, name));
      oids.push(blob ? `${name}:${blob.oid}` : `${name}:-`);
    }
    const bucket = cachedByDir.get(directory);
    const hasManagerCache =
      bucket !== undefined &&
      [...bucket].some((item) => item.startsWith(`${matched.lockfile}\u0000`));
    let hit = false;
    if (hasManagerCache) {
      const key = await lockfileKeyFrom(async (name, target) => {
        const blob = blobs.get(repoRelativePath(prefix, directory, name));
        if (!blob) return false;
        target.update(`${name}\u0000${blob.size}\u0000`);
        await hashGitBlob(runner, source, blob.oid, blob.size, target);
        return true;
      });
      hit = bucket.has(`${matched.lockfile}\u0000${key}`);
    }
    parts.push([
      directory,
      matched.lockfile,
      oids,
      hit ? `cached:v${String(DEPS_CACHE_VERSION)}` : "uncached",
    ]);
  }
  return parts.length === 0 ? "" : hash(JSON.stringify(parts));
}

async function seed(
  runner: GitRunner,
  cli: LayerCli,
  input: Pick<WorktreeInput, "projectId" | "projectPath" | "root">,
  source: string,
  base: string,
  branch: string,
  onSeededInLock?: (
    layer: RecordOfLayer,
    meta: LayerProjectMeta,
  ) => Promise<void>,
): Promise<RecordOfLayer> {
  const sha = await git(
    runner,
    source,
    "rev-parse",
    "--verify",
    "--end-of-options",
    base + "^{commit}",
  );
  // Validate EVERY remote URL in the project repository before initializing LayerFS home or store.
  await validatedRemotesOf(runner, input.projectPath);
  const prefix = await git(
    runner,
    input.projectPath,
    "rev-parse",
    "--show-prefix",
  );
  const objectFormat = sha.length === 64 ? "sha256" : "sha1";
  const sharedBaseline = source === input.projectPath;
  const depsKey = sharedBaseline
    ? await depsSignature(
        runner,
        source,
        sha,
        prefix,
        depsRoot(input.root),
        input.projectId,
      )
    : "";
  const project = sharedBaseline
    ? "tasks/p" +
      hash("v2", input.projectId, input.projectPath, objectFormat, depsKey)
    : "tasks/p" +
      hash("snapshot", input.projectId, input.projectPath, objectFormat, sha);
  const meta: LayerProjectMeta = {
    kind: sharedBaseline ? "baseline" : "snapshot",
    group: `${input.projectId}\u0000${input.projectPath}`,
    source: input.projectPath,
    touchedAt: Date.now(),
  };

  return await serializeLayer(cli.root, async () => {
    const seeded = await temporary(cli.root, async (dir) =>
      cli.seed(project, async () => {
        // Import only the selected Git history and tracked files. Never walk the project directory.
        await git(runner, dir, "init", "-q", "--object-format=" + objectFormat);
        await git(
          runner,
          dir,
          "fetch",
          "--quiet",
          "--no-tags",
          "--no-write-fetch-head",
          "--no-recurse-submodules",
          "--",
          await git(runner, source, "rev-parse", "--show-toplevel"),
          sha,
          "+refs/remotes/*:refs/remotes/*",
        );
        await syncDefaultRemoteHeads(runner, source, dir);
        await git(runner, dir, "checkout", "--detach", "-q", sha);
        // A cold install still runs at the final path via the host's normal dependency step.
        await prepareDeps({
          cacheRoot: depsRoot(input.root),
          projectPath: input.projectPath,
          worktreePath: join(dir, prefix),
          projectId: input.projectId,
          cachedOnly: true,
          // The normal dependency pass reports failures at the final path.
          warn: () => {},
        });
        return dir;
      }),
    );
    const layer: RecordOfLayer = {
      id: "w" + randomUUID().replaceAll("-", ""),
      project,
      branch,
      sha,
      source: input.projectPath,
      directory: input.projectId,
      ready: false,
      ...(sharedBaseline && !seeded ? { sync: true } : {}),
    };
    await touchLayerProject(cli.root, project, meta);
    if (onSeededInLock) {
      await onSeededInLock(layer, meta);
    }
    return layer;
  });
}

async function openLayer(
  runner: GitRunner,
  cli: LayerCli,
  path: string,
  layer: RecordOfLayer,
): Promise<boolean> {
  const mountState = await probeWorkspace(path, layer);
  if (mountState === "mounted") {
    // A directory left by a failed mount must not be mistaken for a live workspace.
    await cli.call("workspace", "status", "host:" + layer.id);
    if (layer.ready) return false;
  } else {
    if (mountState === "broken") {
      await detachBrokenMount(cli, path, layer);
    }
    await mkdir(path, { recursive: true, mode: 0o700 });
    const actual = await realpath(path);
    const mount = () =>
      cli.call(
        "workspace",
        "mount",
        layer.project,
        layer.id,
        "--host",
        "--path",
        actual,
        "--name",
        layer.id,
      );
    const mountedAt = await mount().catch(async (error: unknown) => {
      if (parseLayerCliError(error)?.error !== "Exists") throw error;
      if (mountState === "broken" || (await probeMount(path)) !== "unmounted")
        throw new LayerRecoveryError(layer, error);
      // Older Yuki versions could lazy-detach the kernel mount while LayerFS
      // retained the workspace. Recover that registration at most once.
      await detachBrokenMount(cli, path, layer);
      return mount();
    });
    if (mountedAt.workspace !== "host:" + layer.id || mountedAt.path !== actual)
      throw new Error("LayerFS mounted an unexpected workspace");
  }
  if (!layer.ready) {
    if (!(await lstat(join(path, ".git"))).isDirectory())
      throw new Error("Workspace base changed during creation");
    if (layer.sync === true) {
      await git(
        runner,
        path,
        "fetch",
        "--quiet",
        "--prune",
        "--no-tags",
        "--no-write-fetch-head",
        "--no-recurse-submodules",
        "--",
        await git(runner, layer.source, "rev-parse", "--show-toplevel"),
        layer.sha,
        "+refs/remotes/*:refs/remotes/*",
      );
      await syncDefaultRemoteHeads(runner, layer.source, path);
      if ((await git(runner, path, "rev-parse", "HEAD")) !== layer.sha) {
        await git(runner, path, "checkout", "--detach", "-q", layer.sha);
      }
    }
    if ((await git(runner, path, "rev-parse", "HEAD")) !== layer.sha)
      throw new Error("Workspace base changed during creation");
    const current = await git(runner, path, "branch", "--show-current");
    if (current === "") await git(runner, path, "switch", "-c", layer.branch);
    else if (current !== layer.branch)
      throw new Error("Unexpected task branch");
    // A project may have its own author identity. Never copy the whole config (hooks, tokens).
    for (const key of ["user.name", "user.email"]) {
      const identity = await runner.ask(
        ["config", "--local", "--get", key],
        layer.source,
        "reading Git identity",
      );
      if (identity.ok)
        await git(
          runner,
          path,
          "config",
          "--local",
          key,
          identity.stdout.trim(),
        );
    }
    const remotes = await validatedRemotesOf(runner, layer.source);
    for (const remote of remotes) {
      await git(
        runner,
        path,
        "config",
        `remote.${remote.name}.url`,
        remote.url,
      );
      await git(
        runner,
        path,
        "config",
        `remote.${remote.name}.fetch`,
        `+refs/heads/*:refs/remotes/${remote.name}/*`,
      );
    }
    await syncDefaultRemoteHeads(runner, layer.source, path);
    await writeFile(marker(path), layer.id);
    await save(cli, path, layer);
    const { sync: _sync, ...readyLayer } = layer;
    const temp = fileOf(path) + "." + randomUUID();
    await writeFile(temp, JSON.stringify({ ...readyLayer, ready: true }), {
      flag: "wx",
      mode: 0o600,
    });
    await rename(temp, fileOf(path));
  }
  await owned(path, layer);
  return true;
}

export async function prepareLayer(
  runner: GitRunner,
  input: WorktreeInput,
  path: string,
  cwd: string,
  branch?: string,
  base?: string,
  baseGone?: true,
  resolvedStart?: string,
): Promise<Worktree | "occupied" | undefined> {
  return serializeLayer(fileOf(path), async () => {
    let layer = await read(path);
    const hasKnownBranch = (input.known ?? "") !== "";
    // A saved layer outlives its mount. Check ownership before opening it, even
    // when a competing task registered it while our base was being resolved.
    if (
      layer &&
      (input.branchName ?? "") !== "" &&
      (layer.directory !== input.projectId ||
        layer.source !== input.projectPath ||
        (!hasKnownBranch && input.place !== path))
    ) {
      return "occupied";
    }
    if (!layer) {
      if (!branch) {
        await checkOrphan(path);
        return undefined;
      }
      const bin = await layerBinary(dirname(resolve(path)));
      const upstream =
        base !== undefined && base !== "" && !hasKnownBranch
          ? await layerDependency(input, base)
          : undefined;
      if (!bin) {
        if (upstream) {
          throw new Error("The dependency requires LayerFS");
        }
        return undefined;
      }
      const cli = new LayerCli(bin, rootOf(path));
      await mkdir(cli.root, { recursive: true, mode: 0o700 });
      const registerTaskRecord = async (seededLayer: RecordOfLayer) => {
        await cli.call(
          "branch",
          "fork",
          seededLayer.project,
          seededLayer.id,
          "main",
        );
        try {
          await writeFile(fileOf(path), JSON.stringify(seededLayer), {
            flag: "wx",
            mode: 0o600,
          });
        } catch (error) {
          await cli
            .call("branch", "remove", seededLayer.project, seededLayer.id)
            .catch(() => undefined);
          throw error;
        }
      };
      const dependency =
        base !== undefined && upstream
          ? await fromTask(upstream, cli, async (source) => {
              const seeded = await seed(
                runner,
                cli,
                input,
                source,
                `refs/heads/${base}`,
                branch,
                registerTaskRecord,
              );
              return seeded;
            })
          : undefined;
      if (dependency) baseGone = undefined;
      layer =
        dependency ??
        (await seed(
          runner,
          cli,
          input,
          input.projectPath,
          resolvedStart || (baseGone ? "HEAD" : base || "HEAD"),
          branch,
          registerTaskRecord,
        ));
    }
    if (
      layer.source !== input.projectPath ||
      layer.directory !== input.projectId
    )
      throw new Error("The task directory belongs to a different project");
    const created = await openLayer(runner, await cliFor(path), path, layer);
    const on = await git(runner, path, "branch", "--show-current");
    return {
      path,
      cwd,
      created,
      branch: on || layer.branch,
      layerfs: true,
      ...(baseGone ? { baseGone } : {}),
    };
  });
}

export interface PruneLayerOptions {
  readonly maxAgeMs?: number;
  readonly maxBaselinesPerProject?: number;
  readonly maxUnreferencedProjects?: number;
  readonly now?: number;
}

async function deleteLayerProject(
  cli: LayerCli,
  project: string,
): Promise<boolean> {
  try {
    let reply = await cli.call("project", "delete", project);
    if (reply.home_entry_kept === true) {
      reply = await cli.call("project", "delete", project);
    }
    return reply.ok === true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === 125) {
      const stderr =
        "stderr" in error && typeof error.stderr === "string"
          ? error.stderr
          : "";
      const stdout =
        "stdout" in error && typeof error.stdout === "string"
          ? error.stdout
          : "";
      for (const out of [stderr, stdout]) {
        if (out.trimStart().startsWith("{")) {
          try {
            const parsed = JSON.parse(out) as { error?: unknown };
            if (parsed.error === "NotFound") return true;
          } catch {
            // Fall through and retain entry for next sweep.
          }
        }
      }
    }
    return false;
  }
}

async function pruneLayerProjectsLocked(
  worktreesRoot: string,
  cli: LayerCli,
  options: PruneLayerOptions = {},
): Promise<number> {
  const layerRoot = cli.root;
  const now = options.now ?? Date.now();
  const maxBaselines =
    options.maxBaselinesPerProject ?? DEFAULT_MAX_BASELINES_PER_PROJECT;
  const maxUnreferenced =
    options.maxUnreferencedProjects ?? DEFAULT_MAX_UNREFERENCED_PROJECTS;

  const entries = await readdir(layerRoot).catch((error: unknown) => {
    if (missing(error)) return [] as string[];
    return undefined;
  });
  // Read failure means unknown: never delete projects when task records cannot be listed.
  if (entries === undefined) return 0;

  const registry = await readProjectRegistry(layerRoot);
  if (registry === undefined) return 0;

  const referenced = new Set<string>();
  const protectedProjects = inFlightLayerProjects.get(resolve(layerRoot));
  if (protectedProjects !== undefined) {
    for (const project of protectedProjects.keys()) referenced.add(project);
  }
  for (const file of entries) {
    if (!file.endsWith(".json")) continue;
    if (file === "settings.json" || file === "projects.json") continue;
    const raw = await readFile(join(layerRoot, file), "utf8").catch(
      (error: unknown) => {
        if (missing(error)) return "";
        return undefined;
      },
    );
    // Any unreadable or corrupt task record aborts pruning so an unknown reference is never dropped.
    if (raw === undefined) return 0;
    if (raw === "") continue;
    let parsed: RecordOfLayer | undefined;
    try {
      parsed = parseLayerRecordData(JSON.parse(raw));
    } catch {
      return 0;
    }
    if (parsed === undefined) return 0;

    // Reclaim unmounted orphan task records whose source project directory is permanently gone.
    // Never delete `ready: false` records while `source` still exists: `takeLayer` with
    // `discardChanges: true` persists a fresh `ready: false` snapshot without a mount directory
    // until the next `prepareWorktree` reopens it, and half-created failed mounts leave a mount
    // directory behind that `removeDeadWorktree` cleans up explicitly.
    const dirName = basename(file, ".json");
    const taskPath = join(worktreesRoot, dirName);
    const hasTaskDir = await lstat(taskPath).then(
      () => true,
      (error: unknown) => !missing(error),
    );
    if (!hasTaskDir && (await directoryDefinitelyGone(parsed.source))) {
      await cli
        .call("branch", "remove", parsed.project, parsed.id)
        .catch(() => undefined);
      await unlink(join(layerRoot, file)).catch(() => undefined);
      continue;
    }

    referenced.add(parsed.project);
  }

  // Discover any unrecorded `tasks/p*` projects directly from LayerFS store if supported.
  const listed = await cli
    .call("project", "list", "--store", "tasks")
    .catch(() => undefined);
  if (listed && Array.isArray(listed.items)) {
    for (const item of listed.items) {
      if (
        typeof item === "object" &&
        item !== null &&
        "project" in item &&
        typeof item.project === "string" &&
        isLayerProjectName(item.project) &&
        !(item.project in registry)
      ) {
        registry[item.project] = {
          kind: "snapshot",
          group: item.project,
          source: "",
          touchedAt: 0,
        };
      }
    }
  }

  const toDelete = new Set<string>();
  const keptBaselinesByGroup = new Map<
    string,
    { project: string; touchedAt: number }[]
  >();

  for (const [project, meta] of Object.entries(registry)) {
    if (referenced.has(project)) continue;
    if (meta.kind === "snapshot") {
      toDelete.add(project);
      continue;
    }
    if (
      options.maxAgeMs !== undefined &&
      now - meta.touchedAt >= options.maxAgeMs
    ) {
      toDelete.add(project);
      continue;
    }
    if (meta.source !== "" && (await directoryDefinitelyGone(meta.source))) {
      toDelete.add(project);
      continue;
    }
    const list = keptBaselinesByGroup.get(meta.group) ?? [];
    list.push({ project, touchedAt: meta.touchedAt });
    keptBaselinesByGroup.set(meta.group, list);
  }

  const survivingBaselines: { project: string; touchedAt: number }[] = [];
  for (const list of keptBaselinesByGroup.values()) {
    list.sort((a, b) => b.touchedAt - a.touchedAt);
    for (let i = 0; i < list.length; i += 1) {
      const entry = list[i]!;
      if (i >= maxBaselines) toDelete.add(entry.project);
      else survivingBaselines.push(entry);
    }
  }

  if (survivingBaselines.length > maxUnreferenced) {
    survivingBaselines.sort((a, b) => b.touchedAt - a.touchedAt);
    for (const overflow of survivingBaselines.slice(maxUnreferenced)) {
      toDelete.add(overflow.project);
    }
  }

  let deleted = 0;
  let registryChanged = false;
  for (const project of toDelete) {
    if (await deleteLayerProject(cli, project)) {
      delete registry[project];
      deleted += 1;
      registryChanged = true;
    }
  }
  if (registryChanged) {
    await writeProjectRegistry(layerRoot, registry);
  }
  return deleted;
}

/**
 * Bounded GC for unreferenced LayerFS `tasks/p*` base snapshots and unmounted orphan records
 * under `<worktreesRoot>/.layerfs`. Safe to invoke periodically (e.g. from `DepsTidy`) or after
 * workspace teardown; never removes a project referenced by any live or saved task record.
 */
export async function pruneLayerProjects(
  worktreesRoot: string,
  options: PruneLayerOptions = {},
): Promise<number> {
  const resolvedRoot = resolve(worktreesRoot);
  const layerRoot = join(resolvedRoot, ".layerfs");
  const hasLayerDir = await lstat(layerRoot).then(
    (s) => s.isDirectory(),
    () => false,
  );
  if (!hasLayerDir) return 0;
  const bin = await layerBinary(resolvedRoot, true).catch(() => undefined);
  if (!bin) return 0;
  const cli = new LayerCli(bin, layerRoot);
  return await serializeLayer(cli.root, () =>
    pruneLayerProjectsLocked(resolvedRoot, cli, options),
  );
}

/**
 * Handle `removeDeadWorktree` for LayerFS directories:
 * - Refuses active or recoverable `ready: true` workspaces whose source project still exists;
 * - Cleans up half-created failed workspaces (`ready: false`) and dead workspaces whose source
 *   repository is permanently gone (unmounting first if mounted, removing `.layerfs/task-*.json`,
 *   and pruning unreferenced `tasks/p*` snapshots).
 */
export async function removeDeadLayer(path: string): Promise<boolean> {
  const within = resolve(path);
  return await serializeLayer(fileOf(within), async () => {
    const layer = await read(within);
    if (!layer) {
      await checkOrphan(within);
      return false;
    }
    const sourceGone = await directoryDefinitelyGone(layer.source);
    if (layer.ready && !sourceGone) {
      throw new Error("A mounted workspace cannot be removed as plain files");
    }

    const worktreesRoot = dirname(within);
    const bin = await layerBinary(worktreesRoot, true);
    const cli = bin ? new LayerCli(bin, rootOf(within)) : undefined;
    const mountState = await probeMount(within);
    if (mountState === "mounted") {
      if (!cli) {
        throw new Error("The saved workspace needs LayerFS on this machine");
      }
      const reply = await cli.call("workspace", "unmount", "host:" + layer.id);
      if (reply.ok !== true) {
        throw new Error("LayerFS did not confirm the unmount");
      }
      await rmdir(within);
    } else if (mountState === "broken") {
      if (!cli) {
        throw new Error("The saved workspace needs LayerFS on this machine");
      }
      await detachBrokenMount(cli, within, layer);
      await rmdir(within).catch((error: unknown) => {
        if (!missing(error)) throw error;
      });
    } else {
      await rm(within, { recursive: true, force: true });
    }

    if (cli) {
      await cli
        .call("branch", "remove", layer.project, layer.id)
        .catch(() => undefined);
    }
    await unlink(fileOf(within)).catch((error: unknown) => {
      if (!missing(error)) throw error;
    });
    if (cli) {
      await serializeLayer(cli.root, () =>
        pruneLayerProjectsLocked(worktreesRoot, cli),
      ).catch(() => undefined);
    }
    return true;
  });
}

export type LayerUnmountResult =
  | { readonly outcome: "unmounted" }
  | {
      readonly outcome: "skipped";
      readonly reason: "not-layerfs" | "not-mounted" | "busy" | "broken";
      readonly detail?: string;
    }
  | { readonly outcome: "failed"; readonly error: string };

/**
 * Safely checkpoint and unmount a mounted LayerFS task workspace without deleting its snapshot,
 * branch, uncommitted changes, or task record.
 *
 * Unlike `takeLayer`, this never passes `--discard` or `--force`, never removes the LayerFS
 * branch or `.layerfs/<task>.json`, and safely skips mounts reported as `Busy` or unresponsive.
 */
export async function unmountLayer(
  path: string,
  root: string,
): Promise<LayerUnmountResult> {
  const within = resolve(path);
  const resolvedRoot = resolve(root);
  const canonicalRoot = await realpath(resolvedRoot).catch(() => resolvedRoot);
  const parent = dirname(within);
  if (parent !== resolvedRoot && parent !== canonicalRoot) {
    return { outcome: "skipped", reason: "not-layerfs" };
  }
  return serializeLayer(fileOf(within), async () => {
    const layer = await read(within).catch(() => undefined);
    if (!layer || !layer.ready) {
      return { outcome: "skipped", reason: "not-layerfs" };
    }
    const mountState = await probeMount(within).catch(() => "broken" as const);
    if (mountState === "unmounted") {
      return { outcome: "skipped", reason: "not-mounted" };
    }
    if (mountState === "broken") {
      return {
        outcome: "skipped",
        reason: "broken",
        detail: "The workspace mount is unresponsive (I/O error)",
      };
    }
    try {
      const cli = await cliFor(within);
      await save(cli, within, layer);
      const reply = await cli.call("workspace", "unmount", "host:" + layer.id);
      if (reply.ok !== true) {
        return {
          outcome: "failed",
          error: "LayerFS did not confirm the unmount",
        };
      }
      // Best-effort cleanup of the now-empty mountpoint after LayerFS confirmed unmount.
      await rmdir(within).catch(() => undefined);
      return { outcome: "unmounted" };
    } catch (error) {
      const parsed = parseLayerCliError(error);
      if (parsed?.error === "Busy" || parsed?.error === "Dirty") {
        return {
          outcome: "skipped",
          reason: "busy",
          ...(parsed.message ? { detail: parsed.message } : {}),
        };
      }
      if (parsed?.error === "NotFound") {
        return { outcome: "skipped", reason: "not-mounted" };
      }
      return {
        outcome: "failed",
        error:
          parsed?.message ??
          (error instanceof Error ? error.message : String(error)),
      };
    }
  });
}

export async function takeLayer(
  runner: GitRunner,
  input: TakingInput,
): Promise<WorktreeTaking | undefined> {
  const { path } = input;
  return serializeLayer(fileOf(path), async () => {
    const layer = await read(path);
    if (!layer) {
      await checkOrphan(path);
      return undefined;
    }
    if (
      !layer.ready ||
      (input.projectPath && layer.source !== input.projectPath)
    )
      throw new Error("Cannot verify the task workspace");
    const cli = await cliFor(path);
    if ((await probeMount(path)) === "broken") {
      if (!input.discardChanges) {
        throw new Error(
          "The LayerFS workspace mount is unresponsive (I/O error). Reopen the task to attempt recovery.",
        );
      }
      await detachBrokenMount(cli, path, layer);
      await openLayer(runner, cli, path, layer);
    }
    await owned(path, layer);
    const status = await git(runner, path, ...CLEANUP_STATUS_ARGS);
    if (status !== "" && !input.discardChanges)
      return { result: "kept", why: "uncommitted" };
    const head = await git(runner, path, "rev-parse", "HEAD");
    const branchRef = "refs/heads/" + layer.branch;
    const onlyTask =
      (await git(
        runner,
        path,
        "for-each-ref",
        "--format=%(refname)",
        "refs/heads",
        "refs/tags",
        "refs/stash",
      )) === branchRef &&
      (await git(runner, path, "branch", "--show-current")) === layer.branch;
    // Never drop the only copy of a commit. Verify ancestry in the original project itself.
    const projectPath = input.projectPath ?? "";
    const named = input.base?.trim() ?? "";
    const base =
      input.deleteBranch &&
      onlyTask &&
      input.branch === layer.branch &&
      projectPath !== ""
        ? await cleanupBaseRef(
            runner,
            projectPath,
            named === "" ? "HEAD" : named,
          )
        : null;
    const landed =
      base !== null &&
      (
        await runner.ask(
          ["merge-base", "--is-ancestor", head, base],
          projectPath,
          "checking the task branch",
        )
      ).ok;
    if (status !== "" && !onlyTask)
      return { result: "kept", why: "uncommitted" };
    await save(cli, path, layer);
    if (
      (await git(runner, path, "rev-parse", "HEAD")) !== head ||
      (await git(runner, path, ...CLEANUP_STATUS_ARGS)) !== status
    )
      throw new Error("Task changed while saving");
    let releaseFresh: (() => void) | undefined;
    try {
      // A requested discard retains the Git tip but must not restore a dirty index on reopen.
      const fresh =
        status !== "" && !landed
          ? await seed(
              runner,
              cli,
              {
                projectId: layer.directory,
                projectPath: layer.source,
                root: dirname(path),
              },
              path,
              head,
              layer.branch,
              async (seededLayer) => {
                releaseFresh = protectInFlightProject(
                  cli.root,
                  seededLayer.project,
                );
              },
            )
          : undefined;
      const reply = await cli.call("workspace", "unmount", "host:" + layer.id);
      if (reply.ok !== true)
        throw new Error("LayerFS did not confirm the unmount");
      await rmdir(path);
      if (fresh) {
        await serializeLayer(cli.root, async () => {
          await cli.call("branch", "fork", fresh.project, fresh.id, "main");
          const temp = fileOf(path) + "." + randomUUID();
          await writeFile(temp, JSON.stringify(fresh), {
            flag: "wx",
            mode: 0o600,
          });
          await rename(temp, fileOf(path));
          releaseFresh?.();
        });
      }
      if (landed || fresh) {
        const removed = await cli.call(
          "branch",
          "remove",
          layer.project,
          layer.id,
        );
        if (removed.ok !== true)
          throw new Error("LayerFS did not confirm branch removal");
        if (landed) await unlink(fileOf(path));
        await serializeLayer(cli.root, () =>
          pruneLayerProjectsLocked(dirname(resolve(path)), cli),
        ).catch(() => undefined);
      }
    } finally {
      releaseFresh?.();
    }
    return {
      result: "removed",
      branch: landed ? "deleted" : input.deleteBranch ? "kept" : "none",
    };
  });
}
