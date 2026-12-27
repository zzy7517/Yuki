import { isRecord, parseJson } from "@yuki/json";
import { lstat, readFile, readdir, unlink } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { LayerCli, layerBinary } from "./cli";
import { serializeLayer } from "./serialize";

import {
  missing,
  directoryDefinitelyGone,
  type RecordOfLayer,
  isLayerProjectName,
  parseLayerRecordData,
  readProjectRegistry,
  writeProjectRegistry,
} from "./records";

/** Default retention bounds for unreferenced `tasks/p*` base LayerFS projects. */
const DEFAULT_MAX_BASELINES_PER_PROJECT = 1;
const DEFAULT_MAX_UNREFERENCED_PROJECTS = 8;

/**
 * Ref-counted LayerFS project names seeded by an in-flight operation (such as `takeLayer` with
 * `discardChanges: true`) before its `.layerfs/<task>.json` record is atomically swapped on disk.
 * Protected from concurrent `pruneLayerProjectsLocked` sweeps until the operation settles.
 */
const inFlightLayerProjects = new Map<string, Map<string, number>>();

export function protectInFlightProject(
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
    if (released) {
      return;
    }
    released = true;
    const current = inFlightLayerProjects.get(key);
    if (current === undefined) {
      return;
    }
    const next = (current.get(project) ?? 0) - 1;
    if (next <= 0) {
      current.delete(project);
    } else {
      current.set(project, next);
    }
    if (current.size === 0) {
      inFlightLayerProjects.delete(key);
    }
  };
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
            const parsed = parseJson(out);
            if (isRecord(parsed) && parsed.error === "NotFound") {
              return true;
            }
          } catch {
            // Fall through and retain entry for next sweep.
          }
        }
      }
    }
    return false;
  }
}

export async function pruneLayerProjectsLocked(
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
    if (missing(error)) {
      return [] as string[];
    }
    return undefined;
  });
  // Read failure means unknown: never delete projects when task records cannot be listed.
  if (entries === undefined) {
    return 0;
  }

  const registry = await readProjectRegistry(layerRoot);
  if (registry === undefined) {
    return 0;
  }

  const referenced = new Set<string>();
  const protectedProjects = inFlightLayerProjects.get(resolve(layerRoot));
  if (protectedProjects !== undefined) {
    for (const project of protectedProjects.keys()) {
      referenced.add(project);
    }
  }
  for (const file of entries) {
    if (!file.endsWith(".json")) {
      continue;
    }
    if (file === "settings.json" || file === "projects.json") {
      continue;
    }
    const raw = await readFile(join(layerRoot, file), "utf8").catch(
      (error: unknown) => {
        if (missing(error)) {
          return "";
        }
        return undefined;
      },
    );
    // Any unreadable or corrupt task record aborts pruning so an unknown reference is never dropped.
    if (raw === undefined) {
      return 0;
    }
    if (raw === "") {
      continue;
    }
    let parsed: RecordOfLayer | undefined;
    try {
      parsed = parseLayerRecordData(parseJson(raw));
    } catch {
      return 0;
    }
    if (parsed === undefined) {
      return 0;
    }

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
    if (referenced.has(project)) {
      continue;
    }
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
      if (i >= maxBaselines) {
        toDelete.add(entry.project);
      } else {
        survivingBaselines.push(entry);
      }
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
  if (!hasLayerDir) {
    return 0;
  }
  const bin = await layerBinary(resolvedRoot, true).catch(() => undefined);
  if (bin === undefined || bin === "") {
    return 0;
  }
  const cli = new LayerCli(bin, layerRoot);
  return serializeLayer(cli.root, () =>
    pruneLayerProjectsLocked(resolvedRoot, cli, options),
  );
}
