import { streamCommandBytes } from "../commands";
import { createHash } from "node:crypto";
import {
  BUILT_FROM,
  DEPS_CACHE_VERSION,
  INSTALLS,
  listCachedDeps,
  lockfileKeyFrom,
} from "../deps";
import { gitEnv } from "../git";
import { nonInteractiveRemoteGitArgs } from "../remote-git";
import type { GitRunner } from "../worktree-types";
import { git } from "./git";

/** Default timeout budget for streaming a single lockfile blob via `git cat-file blob`. */
export const GIT_BLOB_TIMEOUT_MS = 15_000;

export const seedHash = (...parts: string[]): string =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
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
  await streamCommandBytes(
    program,
    [...nonInteractiveRemoteGitArgs(), "-C", source, "cat-file", "blob", oid],
    {
      env: gitEnv(process.env),
      timeoutMs,
      expectedSize,
      label: `git cat-file blob ${oid}`,
    },
    (chunk) => {
      target.update(chunk);
    },
  );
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
export async function depsSignature(
  runner: GitRunner,
  source: string,
  sha: string,
  prefix: string,
  cacheRoot: string,
  projectId: string,
): Promise<string> {
  const cached = await listCachedDeps(cacheRoot, projectId);
  if (cached.length === 0) {
    return "";
  }
  const cachedByDir = new Map<string, Set<string>>();
  for (const entry of cached) {
    const bucket = cachedByDir.get(entry.directory) ?? new Set<string>();
    bucket.add(`${entry.lockfile}\u0000${entry.key}`);
    cachedByDir.set(entry.directory, bucket);
  }
  const directories = [...cachedByDir.keys()].toSorted();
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
    if (line === "") {
      continue;
    }
    const [type, sizeText, oid, filePath] = line.split("\t");
    if (
      type !== "blob" ||
      sizeText === undefined ||
      oid === undefined ||
      filePath === undefined
    ) {
      continue;
    }
    const size = Number(sizeText);
    if (!Number.isSafeInteger(size) || size < 0) {
      continue;
    }
    blobs.set(filePath, { size, oid });
  }
  const parts: unknown[] = [];
  for (const directory of directories) {
    const matched = INSTALLS.find((manager) =>
      blobs.has(repoRelativePath(prefix, directory, manager.lockfile)),
    );
    if (!matched) {
      continue;
    }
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
        if (!blob) {
          return false;
        }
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
  return parts.length === 0 ? "" : seedHash(JSON.stringify(parts));
}
