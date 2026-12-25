import type { LayerStorage } from "@yuki/client-contracts";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { parseWorktreeDir } from "../branches";
import { parseLayerRecordData } from "./workspace";

// LayerFS 2 host layout. Never walk a mount, open a database, run the CLI or
// follow paths supplied by a record. The worktrees root itself may be an alias.
async function directory(root: string, ...parts: string[]): Promise<string> {
  let path = root;
  for (const part of parts) {
    path = join(path, part);
    const info = await lstat(path);
    if (!info.isDirectory()) {
      throw new Error("Unexpected LayerFS directory");
    }
  }
  return path;
}

export function isRecord(data: unknown): data is Record<string, unknown> {
  return typeof data === "object" && data !== null && !Array.isArray(data);
}

export async function readLayerJsonRecord(
  path: string,
): Promise<Record<string, unknown>> {
  const info = await lstat(path);
  if (!info.isFile() || info.size > 65_536) {
    throw new Error("Unexpected LayerFS record");
  }
  const data: unknown = JSON.parse(await readFile(path, "utf8"));
  if (!isRecord(data)) {
    throw new Error("Invalid LayerFS record");
  }
  return data;
}

const record = readLayerJsonRecord;

// Blocks include free pages within the database. They say nothing about
// reclaimable bytes, shared extents, or the eventual result of a checkpoint.
async function allocated(
  dir: string,
  files: Set<string>,
  name: string,
): Promise<number> {
  let bytes = 0;
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    if (suffix !== "" && !files.has(name + suffix)) {
      continue;
    }
    const info = await lstat(join(dir, name + suffix));
    if (!info.isFile() || info.nlink !== 1) {
      throw new Error("Unexpected LayerFS database");
    }
    bytes += info.blocks * 512;
  }
  if (!Number.isSafeInteger(bytes) || bytes < 0) {
    throw new Error("Invalid block count");
  }
  return bytes;
}

async function overlayDirectory(home: string, host: string): Promise<string> {
  const sandbox = await record(join(host, "record.json"));
  const daemon = await record(
    join(await directory(host, "daemon", "tasks"), "record.json"),
  );
  if (
    sandbox.v !== 1 ||
    sandbox.layout !== 4 ||
    sandbox.name !== "host" ||
    sandbox.machine !== "linux-host" ||
    sandbox.runtime !== "process" ||
    daemon.v !== 1 ||
    daemon.store !== "tasks" ||
    daemon.runtime !== "process" ||
    daemon.platform !== "linux" ||
    typeof daemon.name !== "string" ||
    !/^layerfs-[0-9a-f]+-host$/u.test(daemon.name)
  ) {
    throw new Error("Unknown LayerFS layout");
  }
  return directory(
    home,
    "machine",
    "linux-host",
    "run",
    daemon.name,
    "daemon",
    "tasks",
    "overlay",
  );
}

async function overlayTotals(
  home: string,
): Promise<NonNullable<LayerStorage["overlays"]>> {
  const path = await overlayDirectory(
    home,
    await directory(home, "sandbox", "host"),
  );
  let bytes = 0;
  let count = 0;
  const files = new Set(await readdir(path));
  for (const file of files) {
    if (!/^[1-9]\d*\.sqlite$/u.test(file)) {
      continue;
    }
    bytes += await allocated(path, files, file);
    count++;
  }
  return { bytes, count };
}

/** Best effort, only for the machine guide. A stopped daemon can still have a shared store. */
export async function layerStorage(
  root: string,
): Promise<LayerStorage | undefined> {
  try {
    const home = await directory(root, ".layerfs", "runtime", "home");
    const store = await directory(home, "store", "tasks");
    const sharedBytes = await allocated(
      store,
      new Set(await readdir(store)),
      "store.sqlite",
    );
    const overlays = await overlayTotals(home).catch(() => null);
    return { sharedBytes, ...(overlays !== null && { overlays }) };
  } catch {
    return undefined;
  }
}

// Join both registries by workspace identity and canonical path, once per
// scan. Never attribute a reused task directory by its task number alone.
export async function layerOverlaySizes(
  root: string,
  paths: readonly string[],
): Promise<Record<string, number | null>> {
  const result: Record<string, number | null> = {};
  const layer = await directory(root, ".layerfs");
  const canonical = await realpath(root);
  const tasks = new Map<
    string,
    { path: string; project: string; id: string }
  >();
  for (const path of paths) {
    const parent = dirname(resolve(path));
    const name = basename(path);
    if (
      (parent !== resolve(root) && parent !== canonical) ||
      !parseWorktreeDir(name)
    ) {
      continue;
    }
    const task = parseLayerRecordData(
      await record(join(layer, `${name}.json`)).catch(() => null),
    );
    if (task?.ready !== true) {
      continue;
    }
    result[path] = null;
    tasks.set(join(canonical, name), {
      path,
      project: task.project,
      id: task.id,
    });
  }
  if (tasks.size === 0) {
    return result;
  }
  try {
    const home = await directory(layer, "runtime", "home");
    const host = await directory(home, "sandbox", "host");
    const overlays = await overlayDirectory(home, host);
    const registry = await directory(host, "workspace");
    const files = new Set(await readdir(overlays));
    const seen = new Set<string>();
    const owners = new Map<number, string>();
    for (const file of await readdir(registry)) {
      if (!/^[a-f0-9]{64}\.json$/u.test(file)) {
        continue;
      }
      const entry = await record(join(registry, file)).catch(() => null);
      if (
        !entry ||
        entry.v !== 1 ||
        entry.store !== "tasks" ||
        entry.caller !== "yuki" ||
        typeof entry.path !== "string" ||
        typeof entry.project !== "string" ||
        typeof entry.namespace !== "number" ||
        !Number.isSafeInteger(entry.namespace) ||
        entry.namespace <= 0
      ) {
        continue;
      }
      const task = tasks.get(entry.path);
      if (
        !task ||
        task.id !== entry.branch ||
        task.project !== `tasks/${entry.project}`
      ) {
        continue;
      }
      // Ambiguous records cannot establish which task owns the database.
      const owner = owners.get(entry.namespace);
      if (owner !== undefined) {
        result[owner] = null;
      }
      result[task.path] =
        owner !== undefined || seen.has(task.path)
          ? null
          : await allocated(overlays, files, `${entry.namespace}.sqlite`).catch(
              () => null,
            );
      seen.add(task.path);
      owners.set(entry.namespace, task.path);
    }
  } catch {
    // Keep the engine label when this runtime cannot report writable sizes.
  }
  return result;
}
