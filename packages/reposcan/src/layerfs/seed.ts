import { streamCommandBytes } from "../commands";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { WorktreeInput } from "../worktree-types";
import {
  BUILT_FROM,
  DEPS_CACHE_VERSION,
  depsRoot,
  INSTALLS,
  listCachedDeps,
  lockfileKeyFrom,
  prepareDeps,
} from "../deps";
import { gitEnv } from "../git";
import { nonInteractiveRemoteGitArgs } from "../remote-git";
import type { GitRunner } from "../worktree-git";
import type { LayerCli } from "./cli";
import { serializeLayer } from "./serialize";

import {
  type RecordOfLayer,
  type LayerProjectMeta,
  touchLayerProject,
} from "./records";
import { probeMount, owned } from "./mount";
import { git, syncDefaultRemoteHeads, validatedRemotesOf } from "./git";
/** Default timeout budget for streaming a single lockfile blob via `git cat-file blob`. */
export const GIT_BLOB_TIMEOUT_MS = 15_000;

const hash = (...parts: string[]): string =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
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

export async function fromTask<T>(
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
async function depsSignature(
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
  return parts.length === 0 ? "" : hash(JSON.stringify(parts));
}

export async function seedLayer(
  runner: GitRunner,
  cli: LayerCli,
  input: Pick<WorktreeInput, "projectId" | "projectPath" | "root">,
  revision: { source: string; base: string; branch: string },
  onSeededInLock?: (
    layer: RecordOfLayer,
    meta: LayerProjectMeta,
  ) => Promise<void>,
): Promise<RecordOfLayer> {
  const { source, base, branch } = revision;
  const sha = await git(
    runner,
    source,
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${base}^{commit}`,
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
    ? `tasks/p${hash(
        "v2",
        input.projectId,
        input.projectPath,
        objectFormat,
        depsKey,
      )}`
    : `tasks/p${hash(
        "snapshot",
        input.projectId,
        input.projectPath,
        objectFormat,
        sha,
      )}`;
  const meta: LayerProjectMeta = {
    kind: sharedBaseline ? "baseline" : "snapshot",
    group: `${input.projectId}\u0000${input.projectPath}`,
    source: input.projectPath,
    touchedAt: Date.now(),
  };

  return serializeLayer(cli.root, async () => {
    const seeded = await temporary(cli.root, async (dir) =>
      cli.seed(project, async () => {
        // Import only the selected Git history and tracked files. Never walk the project directory.
        await git(runner, dir, "init", "-q", `--object-format=${objectFormat}`);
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
      id: `w${randomUUID().replaceAll("-", "")}`,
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
