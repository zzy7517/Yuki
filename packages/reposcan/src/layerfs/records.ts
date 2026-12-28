import { isRecord, parseJson } from "@yuki/json";
import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

export const rootOf = (path: string): string =>
  join(dirname(resolve(path)), ".layerfs");
export const fileOf = (path: string): string =>
  join(rootOf(path), `${basename(path)}.json`);

/**
 * Canonical serialization key for a task workspace path so symlinked roots
 * (e.g. `~/.yuki-remote/worktrees` -> `/data/yuki-remote/worktrees`) share one lock
 * without ever traversing inside a FUSE mountpoint.
 */
export async function canonicalLockKey(path: string): Promise<string> {
  const resolved = resolve(path);
  const parent = await realpath(dirname(resolved)).catch(() =>
    dirname(resolved),
  );
  return fileOf(join(parent, basename(resolved)));
}
const projectsFileOf = (layerRoot: string): string =>
  join(layerRoot, "projects.json");
export const marker = (path: string): string =>
  join(path, ".git", "yuki-layerfs");
export const missing = (error: unknown): boolean =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

/** True only when `lstat` proves the path is absent or not a directory (never on EIO/EACCES). */
export async function directoryDefinitelyGone(path: string): Promise<boolean> {
  try {
    const entry = await lstat(path);
    return !entry.isDirectory();
  } catch (error) {
    const code = isRecord(error) ? error.code : undefined;
    return code === "ENOENT" || code === "ENOTDIR";
  }
}

export interface RecordOfLayer {
  id: string;
  project: string;
  source: string;
  directory: string;
  branch: string;
  sha: string;
  ready: boolean;
  sync?: boolean;
}

export interface LayerProjectMeta {
  kind: "baseline" | "snapshot";
  group: string;
  source: string;
  touchedAt: number;
}

export function isLayerProjectName(value: string): boolean {
  return /^tasks\/p[a-f0-9]{32}$/u.test(value);
}

export function parseLayerRecordData(data: unknown): RecordOfLayer | undefined {
  if (
    data !== null &&
    typeof data === "object" &&
    "id" in data &&
    typeof data.id === "string" &&
    /^w[a-f0-9]{32}$/u.test(data.id) &&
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

export async function readLayerRecord(
  path: string,
): Promise<RecordOfLayer | undefined> {
  const text = await readFile(fileOf(path), "utf8").catch((error: unknown) => {
    if (missing(error)) {
      return;
    }
    throw error;
  });
  if (text === undefined) {
    return undefined;
  }
  const parsed = parseLayerRecordData(parseJson(text));
  if (parsed !== undefined) {
    return parsed;
  }
  throw new Error("Unreadable workspace record");
}

export async function readProjectRegistry(
  layerRoot: string,
): Promise<Record<string, LayerProjectMeta> | undefined> {
  const text = await readFile(projectsFileOf(layerRoot), "utf8").catch(
    (error: unknown) => (missing(error) ? "" : null),
  );
  if (text === null) {
    return undefined;
  }
  if (text === "") {
    return {};
  }
  try {
    const parsed: unknown = parseJson(text);
    if (!isRecord(parsed)) {
      return undefined;
    }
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

export async function writeProjectRegistry(
  layerRoot: string,
  registry: Record<string, LayerProjectMeta>,
): Promise<void> {
  await mkdir(layerRoot, { recursive: true, mode: 0o700 });
  const target = projectsFileOf(layerRoot);
  const temp = `${target}.${randomUUID()}`;
  await writeFile(temp, JSON.stringify(registry), { flag: "wx", mode: 0o600 });
  await rename(temp, target);
}

export async function touchLayerProject(
  layerRoot: string,
  project: string,
  meta: LayerProjectMeta,
): Promise<void> {
  const registry = (await readProjectRegistry(layerRoot)) ?? {};
  registry[project] = meta;
  await writeProjectRegistry(layerRoot, registry);
}

export function newLayerId(): string {
  return `w${randomUUID().replaceAll("-", "")}`;
}

/** Publish an existing workspace's new state by replacing its record atomically. */
export async function replaceLayerRecord(
  path: string,
  layer: RecordOfLayer,
): Promise<void> {
  const target = fileOf(path);
  const temp = `${target}.${randomUUID()}`;
  await writeFile(temp, JSON.stringify(layer), { flag: "wx", mode: 0o600 });
  await rename(temp, target);
}
