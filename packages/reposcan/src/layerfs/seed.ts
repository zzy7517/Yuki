import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { WorktreeInput, GitRunner } from "../worktree-types";
import { depsRoot, prepareDeps } from "../deps";
import { depsSignature, seedHash } from "./seed-digest";
import type { LayerCli } from "./cli";
import { serializeLayer } from "./serialize";

import {
  type RecordOfLayer,
  newLayerId,
  type LayerProjectMeta,
  touchLayerProject,
} from "./records";
import { probeMount, owned } from "./mount";
import { git, syncDefaultRemoteHeads, validatedRemotesOf } from "./git";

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
    ? `tasks/p${seedHash(
        "v2",
        input.projectId,
        input.projectPath,
        objectFormat,
        depsKey,
      )}`
    : `tasks/p${seedHash(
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
    const seeded = await temporary(cli.root, async (dir) => {
      const created = await cli.seed(project, async () => {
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
      });
      return created;
    });
    const layer: RecordOfLayer = {
      id: newLayerId(),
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
