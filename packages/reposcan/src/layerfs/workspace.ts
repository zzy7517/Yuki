import { randomUUID } from "node:crypto";
import {
  mkdir,
  realpath,
  rename,
  rm,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type {
  TakingInput,
  WorktreeTaking,
  Worktree,
  WorktreeInput,
} from "../worktree-types";
import { CLEANUP_STATUS_ARGS, cleanupBaseRef } from "../git";
import type { GitRunner } from "../worktree-git";
import { LayerCli, layerBinary, parseLayerCliError } from "./cli";
import { serializeLayer } from "./serialize";

import {
  rootOf,
  fileOf,
  marker,
  missing,
  directoryDefinitelyGone,
  type RecordOfLayer,
  readLayerRecord,
} from "./records";
import {
  LayerRecoveryError,
  probeMount,
  detachBrokenMount,
  cliFor,
  owned,
  probeWorkspace,
  save,
  checkOrphan,
  layerDependency,
} from "./mount";
import { git, initializeLayerCheckout } from "./git";
import { seedLayer, fromTask } from "./seed";
import { protectInFlightProject, pruneLayerProjectsLocked } from "./prune";
async function openLayer(
  runner: GitRunner,
  cli: LayerCli,
  path: string,
  layer: RecordOfLayer,
): Promise<boolean> {
  const mountState = await probeWorkspace(path, layer);
  if (mountState === "mounted") {
    // A directory left by a failed mount must not be mistaken for a live workspace.
    await cli.call("workspace", "status", `host:${layer.id}`);
    if (layer.ready) {
      return false;
    }
  } else {
    if (mountState === "broken") {
      await detachBrokenMount(cli, path, layer);
    }
    await mkdir(path, { recursive: true, mode: 0o700 });
    const actual = await realpath(path);
    const mount = (): Promise<Record<string, unknown>> =>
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
      if (parseLayerCliError(error)?.error !== "Exists") {
        throw error;
      }
      if (mountState === "broken" || (await probeMount(path)) !== "unmounted") {
        throw new LayerRecoveryError(layer, error);
      }
      // Older Yuki versions could lazy-detach the kernel mount while LayerFS
      // retained the workspace. Recover that registration at most once.
      await detachBrokenMount(cli, path, layer);
      return mount();
    });
    if (
      mountedAt.workspace !== `host:${layer.id}` ||
      mountedAt.path !== actual
    ) {
      throw new Error("LayerFS mounted an unexpected workspace");
    }
  }
  if (!layer.ready) {
    await initializeLayerCheckout(runner, path, layer);
    await writeFile(marker(path), layer.id);
    await save(cli, path, layer);
    const { sync: _sync, ...readyLayer } = layer;
    const temp = `${fileOf(path)}.${randomUUID()}`;
    await writeFile(temp, JSON.stringify({ ...readyLayer, ready: true }), {
      flag: "wx",
      mode: 0o600,
    });
    await rename(temp, fileOf(path));
  }
  await owned(path, layer);
  return true;
}

interface LayerOpening {
  path: string;
  cwd: string;
  branch?: string | undefined;
  base?: string | undefined;
  baseGone?: true | undefined;
  resolvedStart?: string | undefined;
}

export async function prepareLayer(
  runner: GitRunner,
  input: WorktreeInput,
  opening: LayerOpening,
): Promise<Worktree | "occupied" | undefined> {
  const { path, cwd, branch, base, resolvedStart } = opening;
  let { baseGone } = opening;
  return serializeLayer(fileOf(path), async () => {
    let layer = await readLayerRecord(path);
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
      if (branch === undefined || branch === "") {
        await checkOrphan(path);
        return undefined;
      }
      const bin = await layerBinary(dirname(resolve(path)));
      const upstream =
        base !== undefined && base !== "" && !hasKnownBranch
          ? await layerDependency(input, base)
          : undefined;
      if (bin === undefined || bin === "") {
        if (upstream) {
          throw new Error("The dependency requires LayerFS");
        }
        return undefined;
      }
      const cli = new LayerCli(bin, rootOf(path));
      await mkdir(cli.root, { recursive: true, mode: 0o700 });
      const registerTaskRecord = async (
        seededLayer: RecordOfLayer,
      ): Promise<void> => {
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
          ? await fromTask(upstream, cli, (source) =>
              seedLayer(
                runner,
                cli,
                input,
                { source, base: `refs/heads/${base}`, branch },
                registerTaskRecord,
              ),
            )
          : undefined;
      if (dependency) {
        baseGone = undefined;
      }
      layer =
        dependency ??
        (await seedLayer(
          runner,
          cli,
          input,
          {
            source: input.projectPath,
            base:
              (resolvedStart ?? "") ||
              (baseGone ? "HEAD" : (base ?? "") || "HEAD"),
            branch,
          },
          registerTaskRecord,
        ));
    }
    if (
      layer.source !== input.projectPath ||
      layer.directory !== input.projectId
    ) {
      throw new Error("The task directory belongs to a different project");
    }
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

/**
 * Handle `removeDeadWorktree` for LayerFS directories:
 * - Refuses active or recoverable `ready: true` workspaces whose source project still exists;
 * - Cleans up half-created failed workspaces (`ready: false`) and dead workspaces whose source
 *   repository is permanently gone (unmounting first if mounted, removing `.layerfs/task-*.json`,
 *   and pruning unreferenced `tasks/p*` snapshots).
 */
export async function removeDeadLayer(path: string): Promise<boolean> {
  const within = resolve(path);
  return serializeLayer(fileOf(within), async () => {
    const layer = await readLayerRecord(within);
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
    const cli =
      bin !== undefined && bin !== ""
        ? new LayerCli(bin, rootOf(within))
        : undefined;
    const mountState = await probeMount(within);
    if (mountState === "mounted") {
      if (!cli) {
        throw new Error("The saved workspace needs LayerFS on this machine");
      }
      const reply = await cli.call("workspace", "unmount", `host:${layer.id}`);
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
        if (!missing(error)) {
          throw error;
        }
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
      if (!missing(error)) {
        throw error;
      }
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
    const layer = await readLayerRecord(within).catch(() => undefined);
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
      const reply = await cli.call("workspace", "unmount", `host:${layer.id}`);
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
          ...(parsed.message !== undefined && parsed.message !== ""
            ? { detail: parsed.message }
            : {}),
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
    const layer = await readLayerRecord(path);
    if (!layer) {
      await checkOrphan(path);
      return undefined;
    }
    if (
      !layer.ready ||
      (input.projectPath !== undefined &&
        input.projectPath !== "" &&
        layer.source !== input.projectPath)
    ) {
      throw new Error("Cannot verify the task workspace");
    }
    const cli = await cliFor(path);
    if ((await probeMount(path)) === "broken") {
      if (input.discardChanges !== true) {
        throw new Error(
          "The LayerFS workspace mount is unresponsive (I/O error). Reopen the task to attempt recovery.",
        );
      }
      await detachBrokenMount(cli, path, layer);
      await openLayer(runner, cli, path, layer);
    }
    await owned(path, layer);
    const status = await git(runner, path, ...CLEANUP_STATUS_ARGS);
    if (status !== "" && input.discardChanges !== true) {
      return { result: "kept", why: "uncommitted" };
    }
    const head = await git(runner, path, "rev-parse", "HEAD");
    const branchRef = `refs/heads/${layer.branch}`;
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
      input.deleteBranch === true &&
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
    if (status !== "" && !onlyTask) {
      return { result: "kept", why: "uncommitted" };
    }
    await save(cli, path, layer);
    if (
      (await git(runner, path, "rev-parse", "HEAD")) !== head ||
      (await git(runner, path, ...CLEANUP_STATUS_ARGS)) !== status
    ) {
      throw new Error("Task changed while saving");
    }
    let releaseFresh: (() => void) | undefined;
    try {
      // A requested discard retains the Git tip but must not restore a dirty index on reopen.
      const fresh =
        status !== "" && !landed
          ? await seedLayer(
              runner,
              cli,
              {
                projectId: layer.directory,
                projectPath: layer.source,
                root: dirname(path),
              },
              { source: path, base: head, branch: layer.branch },
              async (seededLayer) => {
                releaseFresh = protectInFlightProject(
                  cli.root,
                  seededLayer.project,
                );
              },
            )
          : undefined;
      const reply = await cli.call("workspace", "unmount", `host:${layer.id}`);
      if (reply.ok !== true) {
        throw new Error("LayerFS did not confirm the unmount");
      }
      await rmdir(path);
      if (fresh) {
        await serializeLayer(cli.root, async () => {
          await cli.call("branch", "fork", fresh.project, fresh.id, "main");
          const temp = `${fileOf(path)}.${randomUUID()}`;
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
        if (removed.ok !== true) {
          throw new Error("LayerFS did not confirm branch removal");
        }
        if (landed) {
          await unlink(fileOf(path));
        }
        await serializeLayer(cli.root, () =>
          pruneLayerProjectsLocked(dirname(resolve(path)), cli),
        ).catch(() => undefined);
      }
    } finally {
      releaseFresh?.();
    }
    return {
      result: "removed",
      branch: landed
        ? "deleted"
        : input.deleteBranch === true
          ? "kept"
          : "none",
    };
  });
}
