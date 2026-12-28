import { lstatSync } from "node:fs";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  parseWorktreeDir,
  taskNumberFromBranch,
  worktreeDirName,
} from "../branches";
import type { WorktreeInput } from "../worktree-types";
import { LayerCli, layerBinary, parseLayerCliError } from "./cli";
import { serializeLayer } from "./serialize";

import {
  rootOf,
  canonicalLockKey,
  marker,
  missing,
  type RecordOfLayer,
  readLayerRecord,
} from "./records";
/** True when a filesystem error indicates a poisoned or disconnected FUSE mountpoint. */
export function isBrokenMountError(error: unknown): boolean {
  if (!(error instanceof Error) || !("code" in error)) {
    return false;
  }
  return error.code === "EIO" || error.code === "ENOTCONN";
}

type MountState = "mounted" | "unmounted" | "broken";

/** Probe whether a mount directory is live, absent/empty, or stuck in FUSE I/O failure. */
export async function probeMount(path: string): Promise<MountState> {
  const entry = await lstat(path).catch((error: unknown) => {
    if (missing(error)) {
      return null;
    }
    if (isBrokenMountError(error)) {
      return "broken" as const;
    }
    throw error;
  });
  if (entry === "broken") {
    return "broken";
  }
  if (entry === null) {
    return "unmounted";
  }
  if (!entry.isDirectory()) {
    throw new Error("Unexpected mount point");
  }
  const entries = await readdir(path).catch((error: unknown) => {
    if (isBrokenMountError(error)) {
      return "broken" as const;
    }
    throw error;
  });
  if (entries === "broken") {
    return "broken";
  }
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
    const recovery =
      checkpoint !== undefined && checkpoint !== ""
        ? `Saved checkpoint ${checkpoint}. Recover with layerfs project export ${layer.project} <new-directory> --branch ${layer.id} --at ${checkpoint}.`
        : `Checkpoint not confirmed. Keep the overlay and inspect layerfs workspace doctor host:${layer.id}.`;
    super(`LayerFS mount unresponsive (I/O error). ${recovery} ${detail}`, {
      cause,
    });
    this.name = "LayerRecoveryError";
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
    const parent = dirname(resolve(path));
    const target = join(await realpath(parent), basename(path));
    const handle = `host:${layer.id}`;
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
      (next_cursor !== undefined && next_cursor !== null) ||
      (not_listed !== undefined &&
        not_listed !== null &&
        (!Array.isArray(not_listed) || not_listed.length > 0))
    ) {
      throw new Error("Missing LayerFS registry");
    }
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
    ) {
      throw new Error("Cannot verify the LayerFS workspace registration");
    }
    return await commitWorkspace(cli, layer);
  } catch (error) {
    throw new LayerRecoveryError(layer, error);
  }
}

// A failed teardown can retain the handle even when the kernel directory looks empty.
export async function detachBrokenMount(
  cli: LayerCli,
  path: string,
  layer: RecordOfLayer,
): Promise<void> {
  const checkpoint = await saveBrokenMount(cli, path, layer);
  try {
    const reply = await cli.call("workspace", "unmount", `host:${layer.id}`);
    if (reply.ok !== true || (await probeMount(path)) !== "unmounted") {
      throw new Error("LayerFS did not confirm a clean unmount");
    }
  } catch (error) {
    throw new LayerRecoveryError(layer, error, checkpoint);
  }
}

export async function cliFor(path: string): Promise<LayerCli> {
  const bin = await layerBinary(dirname(resolve(path)), true);
  if (bin === undefined || bin === "") {
    throw new Error("The saved workspace needs LayerFS on this machine");
  }
  return new LayerCli(bin, rootOf(path));
}

async function realDirectory(path: string): Promise<boolean> {
  const entry = await lstat(path);
  return entry.isDirectory();
}

export async function owned(path: string, layer: RecordOfLayer): Promise<void> {
  try {
    if (
      !(await realDirectory(path)) ||
      !(await realDirectory(join(path, ".git"))) ||
      (await readFile(marker(path), "utf8")) !== layer.id
    ) {
      throw new Error("The workspace does not match its mount record");
    }
  } catch (error) {
    if (isBrokenMountError(error)) {
      throw new LayerRecoveryError(layer, error);
    }
    throw error;
  }
}

export async function probeWorkspace(
  path: string,
  layer: RecordOfLayer,
): Promise<MountState> {
  let mountState = await probeMount(path);
  if (mountState === "mounted" && layer.ready) {
    // Directory entries can still be cached when .git already returns EIO.
    try {
      await owned(path, layer);
    } catch (error) {
      if (!(error instanceof LayerRecoveryError)) {
        throw error;
      }
      mountState = "broken";
    }
  }
  return mountState;
}

export async function save(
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
    `host:${layer.id}`,
    "-m",
    "Save task workspace",
  );
  if (typeof saved.commit !== "string" || saved.commit === "") {
    throw new Error("LayerFS did not confirm the checkpoint");
  }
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
    parent !== (await realpath(resolvedRoot).catch(() => {}))
  ) {
    return false;
  }
  // Use the configured root for CLI's LAYERFS_ROOT and canonicalize the lock key across symlinks.
  path = join(resolvedRoot, basename(resolve(path)));
  return serializeLayer(await canonicalLockKey(path), async () => {
    const layer = await readLayerRecord(path);
    if (!layer) {
      await checkOrphan(path);
      return false;
    }
    if (!layer.ready) {
      throw new Error("The task workspace is not ready");
    }
    // Checkpoints also run while a worker is active. Never detach under it.
    const state = await probeWorkspace(path, layer);
    if (state === "unmounted") {
      throw new Error("The LayerFS workspace is not mounted");
    }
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

export async function checkOrphan(path: string): Promise<void> {
  try {
    await lstat(marker(path));
  } catch (error) {
    // A linked Git worktree has a .git file, so the marker lookup returns ENOTDIR.
    if (
      missing(error) ||
      (error instanceof Error && "code" in error && error.code === "ENOTDIR")
    ) {
      return;
    }
    throw error;
  }
  throw new Error("Missing LayerFS task record");
}

export async function hasLayer(path: string): Promise<boolean> {
  if (await readLayerRecord(path)) {
    return true;
  }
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
      if (info?.isFile() === true) {
        return true;
      }
    } catch {
      // Unreadable or broken mount; stop probing this level and continue up.
    }
    const parent = dirname(current);
    if (parent === current) {
      break;
    }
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
  if (!insideLayerWorkspace(cwd)) {
    return undefined;
  }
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
      if (missing(error)) {
        return [];
      }
      throw error;
    },
  );
  const paths: string[] = [];
  for (const file of entries) {
    if (!file.endsWith(".json")) {
      continue;
    }
    const dirName = basename(file, ".json");
    if (parseWorktreeDir(dirName) === undefined) {
      continue;
    }
    const path = join(root, dirName);
    const layer = await readLayerRecord(path);
    if (
      layer?.ready === true &&
      layer.source === source &&
      (await probeMount(path)) === "mounted"
    ) {
      try {
        await owned(path, layer);
        paths.push(path);
      } catch (error) {
        if (error instanceof LayerRecoveryError) {
          continue;
        }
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
  if (number === undefined || number === input.number) {
    return undefined;
  }
  for (const primary of [true, false]) {
    const path = join(
      input.root,
      worktreeDirName(number, input.projectId, primary),
    );
    const record = await readLayerRecord(path);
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
