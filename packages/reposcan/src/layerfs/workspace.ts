import {
  mkdir,
  realpath,
  rm,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type {
  GitRunner,
  TakingInput,
  WorktreeTaking,
  Worktree,
  WorktreeInput,
} from "../worktree-types";
import {
  isRetainedTeardownError,
  LayerCli,
  layerBinary,
  parseLayerCliError,
} from "./cli";
import { serializeLayer } from "./serialize";
import { readRawSandboxSlots, type RawSandboxSlot } from "./slots";

import {
  rootOf,
  fileOf,
  canonicalLockKey,
  marker,
  missing,
  directoryDefinitelyGone,
  type RecordOfLayer,
  readLayerRecord,
  replaceLayerRecord,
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
import { git, layerTip, layerStatus, initializeLayerCheckout } from "./git";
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
    const mount = async (): Promise<Record<string, unknown>> => {
      const resolved = await cli.call(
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
      return resolved;
    };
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
    await replaceLayerRecord(path, { ...readyLayer, ready: true });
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
  return serializeLayer(await canonicalLockKey(path), async () => {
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
    let newlyRegistered = false;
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
          ? await fromTask(upstream, cli, async (source) => {
              const resolved = await seedLayer(
                runner,
                cli,
                input,
                { source, base: `refs/heads/${base}`, branch },
                registerTaskRecord,
              );
              return resolved;
            })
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
      newlyRegistered = true;
    }
    if (
      layer.source !== input.projectPath ||
      layer.directory !== input.projectId
    ) {
      throw new Error("The task directory belongs to a different project");
    }
    try {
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
    } catch (error) {
      // Only roll back a brand-new `ready: false` registration created by this call so a
      // failed mount (e.g. `Capacity`) or checkout init never leaves orphan metadata/dirs
      // that force a retry onto a duplicate alternate slot (`task-N-<hash>`).
      if (newlyRegistered) {
        await rollbackNewLayer(path, layer);
      }
      throw error;
    }
  });
}

async function rollbackNewLayer(
  path: string,
  layer: RecordOfLayer,
): Promise<void> {
  let current: RecordOfLayer | undefined = undefined;
  try {
    current = await readLayerRecord(path);
  } catch {
    // Unreadable record means unknown: never delete metadata we cannot verify.
    return;
  }
  // Never roll back once the workspace has been published as ready.
  if (current !== undefined && (current.id !== layer.id || current.ready)) {
    return;
  }
  const cli = await cliFor(path).catch(() => {});
  const state = await probeMount(path).catch(() => "broken" as const);
  if (state === "broken") {
    return;
  }
  if (cli) {
    // Best-effort commit before unmount so a mount dirtied by `initializeLayerCheckout` does
    // not get refused with `Dirty`; also attempt unmount when empty in case a daemon slot exists.
    if (state === "mounted") {
      await cli
        .call("workspace", "commit", `host:${layer.id}`, "-m", "Rollback")
        .catch(() => {});
    }
    const unmounted = await cli
      .call("workspace", "unmount", `host:${layer.id}`)
      .then((reply) => reply.ok === true)
      .catch(
        (error: unknown) => parseLayerCliError(error)?.error === "NotFound",
      );
    if (!unmounted) {
      return;
    }
  } else if (state === "mounted") {
    return;
  }
  await rmdir(path).catch(() => {});
  if (cli) {
    await cli.call("branch", "remove", layer.project, layer.id).catch(() => {});
  }
  await unlink(fileOf(path)).catch(() => {});
}

/**
 * Handle `removeDeadWorktree` for LayerFS directories:
 * - Refuses active or recoverable `ready: true` workspaces whose source project still exists;
 * - Cleans up half-created failed workspaces (`ready: false`) and dead workspaces whose source
 *   repository is permanently gone (unmounting mounted or ghost daemon slots first, refusing to
 *   unlink metadata on `Retained` custody, removing `.layerfs/task-*.json`, and pruning
 *   unreferenced `tasks/p*` snapshots).
 */
export async function removeDeadLayer(path: string): Promise<boolean> {
  const within = resolve(path);
  return serializeLayer(await canonicalLockKey(within), async () => {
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
      // Directory is absent/empty: check whether the daemon still holds a ghost slot before
      // unlinking `.layerfs/<dir>.json` so we never leave an unattributed ghost slot behind.
      if (cli) {
        const raw = await readRawSandboxSlots(worktreesRoot, cli);
        if (raw === undefined) {
          throw new Error(
            "Could not verify LayerFS sandbox state before removing dead workspace",
          );
        }
        const ghostSlot = raw.entries.find(
          (entry) => entry.workspace === `host:${layer.id}`,
        );
        if (ghostSlot !== undefined) {
          if (ghostSlot.retained) {
            throw new Error(RETAINED_DETAIL);
          }
          await cli
            .call("workspace", "unmount", ghostSlot.workspace)
            .catch((error: unknown) => {
              if (parseLayerCliError(error)?.error !== "NotFound") {
                throw error;
              }
            });
        }
      }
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
      readonly reason:
        | "not-layerfs"
        | "not-mounted"
        | "busy"
        | "broken"
        | "retained";
      readonly detail?: string;
    }
  | { readonly outcome: "failed"; readonly error: string };

const RETAINED_DETAIL =
  "LayerFS retained teardown custody; release after active mounts clear and the daemon restarts";

function findMatchingRawSlot(
  entries: readonly RawSandboxSlot[],
  candidatePaths: ReadonlySet<string>,
  layer: RecordOfLayer | undefined,
): RawSandboxSlot | undefined {
  const layerHandle = layer === undefined ? undefined : `host:${layer.id}`;
  return entries.find(
    (entry) =>
      (entry.path !== "" && candidatePaths.has(resolve(entry.path))) ||
      (layerHandle !== undefined && entry.workspace === layerHandle),
  );
}

/**
 * Safely checkpoint and unmount a mounted LayerFS task workspace — including ghost slots whose
 * directory was removed while the daemon still holds a slot, and orphan duplicate slots —
 * without deleting `ready: true` snapshots, branches, uncommitted changes, or task records.
 *
 * Fail-closed on unreadable sandbox state or `Retained` custody (`do not resend`), never passes
 * `--discard` or `--force`, never kills external processes, and safely skips `Busy` or
 * unresponsive mounts so callers can move on to the next reclaimable slot.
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
  const dirName = basename(within);
  const normalizedInRoot = join(resolvedRoot, dirName);
  const candidatePaths = new Set<string>([
    within,
    normalizedInRoot,
    join(canonicalRoot, dirName),
  ]);

  return serializeLayer(await canonicalLockKey(normalizedInRoot), async () => {
    const rawLayer = await readLayerRecord(normalizedInRoot).catch(() => null);
    const layer = rawLayer ?? undefined;

    const cli = await cliFor(normalizedInRoot).catch(() => {});
    if (cli === undefined) {
      return { outcome: "skipped", reason: "not-layerfs" };
    }
    const sandbox = await readRawSandboxSlots(resolvedRoot, cli);
    if (sandbox === undefined) {
      // Read failure means unknown: never risk resending unmount to a Retained slot.
      return {
        outcome: "failed",
        error: "Could not read LayerFS sandbox state before unmounting",
      };
    }

    const slot = findMatchingRawSlot(sandbox.entries, candidatePaths, layer);
    if (slot === undefined && layer === undefined) {
      return { outcome: "skipped", reason: "not-layerfs" };
    }
    if (slot?.retained === true) {
      return {
        outcome: "skipped",
        reason: "retained",
        detail: RETAINED_DETAIL,
      };
    }

    const mountState = await probeMount(within).catch(() => "broken" as const);
    if (mountState === "broken") {
      return {
        outcome: "skipped",
        reason: "broken",
        detail: "The workspace mount is unresponsive (I/O error)",
      };
    }

    if (slot === undefined) {
      return {
        outcome: "skipped",
        reason: layer?.ready === true ? "not-mounted" : "not-layerfs",
      };
    }

    const handle = slot.workspace;
    const recordMatchesSlot = layer !== undefined && slot.branch === layer.id;

    try {
      if (mountState === "mounted" && recordMatchesSlot && layer.ready) {
        await save(cli, within, layer);
      } else {
        // Best-effort checkpoint for ghost or mismatched/unready slots, but abort immediately
        // if LayerFS reports Retained custody (`do not resend`) so we never resend unmount.
        try {
          await cli.call(
            "workspace",
            "commit",
            handle,
            "-m",
            "Save task workspace",
          );
        } catch (commitError) {
          const parsedCommit = parseLayerCliError(commitError);
          if (isRetainedTeardownError(parsedCommit)) {
            return {
              outcome: "skipped",
              reason: "retained",
              detail: parsedCommit?.message ?? RETAINED_DETAIL,
            };
          }
        }
      }
      const reply = await cli.call("workspace", "unmount", handle);
      if (reply.ok !== true) {
        return {
          outcome: "failed",
          error: "LayerFS did not confirm the unmount",
        };
      }
      // Best-effort cleanup of the now-empty mountpoint after LayerFS confirmed unmount.
      await rmdir(within).catch(() => {});
      // Half-created failed workspaces (`ready: false`) whose record matches the released slot
      // carry no committed user branch to reopen; reclaim their orphan record and branch.
      if (recordMatchesSlot && !layer.ready) {
        await cli
          .call("branch", "remove", layer.project, layer.id)
          .catch(() => {});
        await unlink(fileOf(normalizedInRoot)).catch(() => {});
      }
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
        if (mountState === "unmounted") {
          await rmdir(within).catch(() => {});
        }
        return { outcome: "skipped", reason: "not-mounted" };
      }
      if (isRetainedTeardownError(parsed)) {
        return {
          outcome: "skipped",
          reason: "retained",
          detail: parsed?.message ?? RETAINED_DETAIL,
        };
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
  return serializeLayer(await canonicalLockKey(path), async () => {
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
    const status = await layerStatus(runner, path);
    if (status !== "" && input.discardChanges !== true) {
      return { result: "kept", why: "uncommitted" };
    }
    const { head, onlyTask, landed } = await layerTip(runner, input, layer);
    if (status !== "" && !onlyTask) {
      return { result: "kept", why: "uncommitted" };
    }
    await save(cli, path, layer);
    if (
      (await git(runner, path, "rev-parse", "HEAD")) !== head ||
      (await layerStatus(runner, path)) !== status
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
          await replaceLayerRecord(path, fresh);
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
    const retained = input.deleteBranch === true ? "kept" : "none";
    return { result: "removed", branch: landed ? "deleted" : retained };
  });
}
