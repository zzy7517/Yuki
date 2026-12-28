import type { LayerMountSlots } from "@yuki/client-contracts";
import { lstat, readdir, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  isBrokenMountError,
  layerMountSnapshot,
  matchLayerSlots,
  removeDeadLayer,
  type LayerMountSlot,
} from "./layerfs";
import { parseLegacyWorktreeDir, parseWorktreeDir } from "./branches";
import { layerOverlaySizes } from "./layerfs/storage";
import { byName } from "./scan";

/** A worktree directory under the worktrees' root that no task's path names. */
export interface Leftover {
  readonly path: string;
  /**
   * The project's id, when the directory is the older `<root>/<project id>/task-<N>`.
   * Empty for `task-<N>` directly under the root: the name does not carry the id.
   */
  readonly projectId: string;
  /** The task's number, as the directory's name says (`task-<N>`). */
  readonly number: number;
}

/** The directories directly under `dir`, by name: not a link, which could lead out of the root. */
async function directoriesIn(dir: string): Promise<string[]> {
  let names: string[] = [];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const name of names.toSorted()) {
    const entry = await lstat(join(dir, name)).catch((error: unknown) =>
      isBrokenMountError(error) ? ("broken" as const) : undefined,
    );
    if (entry === "broken" || entry?.isDirectory() === true) {
      out.push(name);
    }
  }
  return out;
}

/**
 * The worktrees under `root` (`<root>/task-<N>`, and the older `<root>/<project id>/task-<N>`)
 * that no path in `claimed` names, as a host names the worktrees its tasks have there. Their
 * tasks are gone, or their projects;
 * nothing is done to one until it is read (`inspectWorktree`) and the user asks
 * (`takeAwayWorktree`, `removeDeadWorktree`).
 */
export async function leftoverWorktrees(
  root: string,
  claimed: Iterable<string>,
): Promise<Leftover[]> {
  const taken = new Set([...claimed].map((one) => resolve(one)));
  const out: Leftover[] = [];
  for (const name of await directoriesIn(root)) {
    const flat = parseWorktreeDir(name);
    if (flat !== undefined) {
      const path = join(root, name);
      if (!taken.has(resolve(path))) {
        out.push({ path, projectId: "", number: flat.number });
      }
      continue;
    }
    for (const child of await directoriesIn(join(root, name))) {
      const legacy = parseLegacyWorktreeDir(child);
      if (legacy === undefined) {
        continue;
      }
      const path = join(root, name, child);
      if (taken.has(resolve(path))) {
        continue;
      }
      out.push({ path, projectId: name, number: legacy.number });
    }
  }
  return out.toSorted((left, right) => byName(left.path, right.path));
}

export interface WorktreeInventory {
  readonly leftovers: readonly Leftover[];
  readonly layerOverlays?: Record<string, number | null>;
  /** Workspace paths currently occupying a host-sandbox LayerFS mount slot. */
  readonly layerMounted?: Record<string, boolean>;
  /** Live LayerFS host-sandbox mount slot usage and capacity on this machine. */
  readonly layerSlots?: LayerMountSlots;
  /** Authoritative list of LayerFS slots held by the host daemon (including ghost/orphan slots). */
  readonly layerSlotEntries?: readonly LayerMountSlot[];
}

/** Only the settings scan requests this inventory. Cleanup never needs storage metadata. */
export async function worktreeInventory(
  root: string,
  claimed: readonly string[],
): Promise<WorktreeInventory> {
  const leftovers = await leftoverWorktrees(root, claimed);
  const leftoverPaths = leftovers.map((one) => one.path);
  const paths = [...claimed, ...leftoverPaths];
  const [layerOverlays, snapshot] = await Promise.all([
    layerOverlaySizes(root, paths).catch(() => null),
    layerMountSnapshot(root).catch(() => null),
  ]);
  const matched =
    snapshot !== undefined && snapshot !== null
      ? await matchLayerSlots(root, claimed, leftoverPaths, snapshot).catch(
          () => null,
        )
      : null;
  const layerMounted = matched?.layerMounted ?? null;
  const layerSlotEntries = matched?.layerSlotEntries ?? null;
  return {
    leftovers,
    ...(layerOverlays !== null && Object.keys(layerOverlays).length > 0
      ? { layerOverlays }
      : {}),
    ...(layerMounted !== null && Object.keys(layerMounted).length > 0
      ? { layerMounted }
      : {}),
    ...(snapshot !== undefined && snapshot !== null
      ? { layerSlots: snapshot.slots }
      : {}),
    ...(layerSlotEntries !== null && layerSlotEntries.length > 0
      ? { layerSlotEntries }
      : {}),
  };
}

/**
 * A leftover whose repository is gone, taken away as plain files: git has nothing to say of it,
 * so nothing is checked and everything in it is lost. A directory named as a worktree, directly
 * under `root` or under one project's directory of it, goes this way: it is Yuki's own, made by a run.
 */
export async function removeDeadWorktree(
  root: string,
  path: string,
): Promise<void> {
  const within = resolve(path);
  const base = resolve(root);
  const name = basename(within);
  const parent = dirname(within);
  const flat = parent === base && parseWorktreeDir(name) !== undefined;
  const nested =
    dirname(parent) === base && parseLegacyWorktreeDir(name) !== undefined;
  if (!flat && !nested) {
    throw new Error(`not a worktree of ${root}: ${path}`);
  }
  if (await removeDeadLayer(within)) {
    return;
  }
  await rm(within, { recursive: true, force: true });
}
