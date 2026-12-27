import { byName, SKIPPED_PROJECT_DIRS } from "./scan";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import process from "node:process";

import { DEPENDENCIES, FIND_DEPTH, INSTALLS, isRecord } from "./deps-layout";
/** pnpm v10+ workspace state file whose project/file keys hold absolute worktree paths. */
const PNPM_WORKSPACE_STATE = ".pnpm-workspace-state-v1.json";

/** Discover workspace sub-package directories under `installRoot` that hold their own `node_modules`. */
export function findWorkspaceModuleDirs(installRoot: string): string[] {
  const found: string[] = [];
  const walk = (rel: string, depth: number): void => {
    if (depth > FIND_DEPTH) {
      return;
    }
    const current = rel === "" ? installRoot : join(installRoot, rel);
    let entries = undefined;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of entries) {
      if (!item.isDirectory()) {
        continue;
      }
      if (SKIPPED_PROJECT_DIRS.has(item.name)) {
        continue;
      }
      const nextRel = rel === "" ? item.name : join(rel, item.name);
      const nextFull = join(installRoot, nextRel);
      // Do not capture an independent nested lockfile project as part of the parent workspace.
      if (
        INSTALLS.some((manager) => existsSync(join(nextFull, manager.lockfile)))
      ) {
        continue;
      }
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
  return found.toSorted(byName);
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
  let raw = "";
  try {
    raw = await readFile(statePath, "utf8");
  } catch (error) {
    const code =
      error instanceof Error && "code" in error ? error.code : undefined;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return "missing";
    }
    return "unreadable";
  }
  let parsed: unknown = undefined;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return "unreadable";
  }
  if (!isRecord(parsed)) {
    return "unreadable";
  }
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
export async function compatibleWorkspaceRoot(
  entry: string,
  installRoot: string,
): Promise<boolean> {
  const worktreeState = await readPnpmLockfileDigest(installRoot);
  if (worktreeState === "unreadable") {
    return false;
  }
  if (worktreeState === "missing") {
    return true;
  }
  const entryState = await readPnpmLockfileDigest(entry);
  if (entryState === "unreadable") {
    return false;
  }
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
  if (firstKey === undefined || firstKey === "") {
    return undefined;
  }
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
    if (key.length < shortest.length) {
      shortest = key;
    }
  }
  if (isPrefixOfAll(shortest)) {
    return shortest;
  }
  if (validationFiles !== undefined) {
    for (const fileKey of Object.keys(validationFiles)) {
      const suffix =
        fileKey.endsWith("/pnpm-lock.yaml") ||
        fileKey.endsWith(String.raw`\pnpm-lock.yaml`)
          ? "/pnpm-lock.yaml".length
          : 0;
      if (suffix === 0) {
        continue;
      }
      const candidate = fileKey.slice(0, fileKey.length - suffix);
      if (isPrefixOfAll(candidate)) {
        return candidate;
      }
    }
  }
  return undefined;
}

/** Rewrite absolute worktree root keys in pnpm's workspace state file to match `installRoot`. */
export async function relocatePnpmWorkspaceState(
  installRoot: string,
): Promise<void> {
  const statePath = join(installRoot, DEPENDENCIES, PNPM_WORKSPACE_STATE);
  let raw = "";
  try {
    raw = await readFile(statePath, "utf8");
  } catch {
    return;
  }
  let parsed: unknown = undefined;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return;
  }
  if (!isRecord(parsed) || !isRecord(parsed.projects)) {
    return;
  }
  const validationFiles =
    isRecord(parsed.validation) && isRecord(parsed.validation.files)
      ? parsed.validation.files
      : undefined;
  const oldRoot = inferPnpmOldRoot(parsed.projects, validationFiles);
  if (oldRoot === undefined) {
    return;
  }

  const newRoot = await realpath(installRoot).catch(() => resolve(installRoot));
  if (oldRoot === newRoot) {
    return;
  }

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
