import {
  LAYERFS_DEFAULT_WORKSPACES,
  LAYERFS_MAX_WORKSPACES,
  LAYERFS_MIN_WORKSPACES,
  type LayerMountSlots,
  type LayerUpdateLimitResult,
} from "@yuki/client-contracts";
import { lstat, mkdir, readFile, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { parseWorktreeDir } from "../branches";
import {
  hostMachineName,
  installedLayer,
  layerBinary,
  LayerCli,
  layerSettings,
  parseLayerCliError,
} from "./cli";
import { serializeLayer } from "./serialize";
import { parseLayerRecordData } from "./workspace";

export interface LayerMountSnapshot {
  readonly slots: LayerMountSlots;
  readonly mountedHandles: ReadonlySet<string>;
  readonly mountedPaths: ReadonlySet<string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validWorkspacesLimit(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= LAYERFS_MIN_WORKSPACES &&
    value <= LAYERFS_MAX_WORKSPACES
  );
}

async function readJsonFile(
  path: string,
): Promise<Record<string, unknown> | undefined> {
  const info = await lstat(path).catch(() => undefined);
  if (!info?.isFile() || info.size > 65_536) return undefined;
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

async function hasDirectory(path: string): Promise<boolean> {
  const info = await lstat(path).catch(() => undefined);
  return info?.isDirectory() === true;
}

/**
 * Read the configured `workspaces` limit from LayerFS's host machine record without invoking
 * mutating commands. Returns undefined when unset (meaning default 16) or unreadable.
 */
async function readConfiguredMaxWorkspaces(
  root: string,
  machine: "linux-host" | "macos-host",
): Promise<number | undefined> {
  const record = await readJsonFile(
    join(
      root,
      ".layerfs",
      "runtime",
      "home",
      "machine",
      machine,
      "record.json",
    ),
  );
  return validWorkspacesLimit(record?.workspaces)
    ? record.workspaces
    : undefined;
}

async function listHostWorkspaceHandles(
  cli: LayerCli,
): Promise<ReadonlySet<string>> {
  const handles = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 10; page += 1) {
    const args = ["workspace", "list", "--sandbox", "host", "--limit", "1000"];
    if (cursor !== undefined) args.push("--cursor", cursor);
    let reply: Record<string, unknown>;
    try {
      reply = await cli.call(...args);
    } catch (error) {
      if (parseLayerCliError(error)?.error === "NotFound") return handles;
      throw error;
    }
    if (Array.isArray(reply.items)) {
      for (const item of reply.items) {
        if (isRecord(item) && typeof item.workspace === "string") {
          handles.add(item.workspace);
        }
      }
    }
    if (typeof reply.next_cursor === "string" && reply.next_cursor !== "") {
      cursor = reply.next_cursor;
    } else {
      break;
    }
  }
  return handles;
}

/**
 * Read-only probe of LayerFS host-sandbox mount slot usage and configured capacity.
 *
 * Never initializes `home`, never creates directories, and returns undefined when LayerFS is not
 * installed (or, unless `includeWhenInactive` is set, when LayerFS is inactive with zero mounts).
 */
export async function layerMountSnapshot(
  directory: string,
  options: { readonly includeWhenInactive?: boolean } = {},
): Promise<LayerMountSnapshot | undefined> {
  const machine = hostMachineName();
  if (!machine) return undefined;
  const root = resolve(directory);
  const settings = await layerSettings(root).catch(() => undefined);
  const bin = await installedLayer(root, settings, true).catch(() => undefined);
  if (!bin) return undefined;

  const isActiveForNew = () =>
    layerBinary(root, false).then(
      (found) => found !== undefined,
      () => false,
    );

  const homeDir = join(root, ".layerfs", "runtime", "home");
  if (!(await hasDirectory(homeDir))) {
    if (!options.includeWhenInactive && !(await isActiveForNew())) {
      return undefined;
    }
    return {
      slots: {
        mountedCount: 0,
        maxWorkspaces: LAYERFS_DEFAULT_WORKSPACES,
        daemonRunning: false,
      },
      mountedHandles: new Set(),
      mountedPaths: new Set(),
    };
  }

  const configuredMax = await readConfiguredMaxWorkspaces(root, machine);
  const cli = new LayerCli(bin, join(root, ".layerfs"));
  const mountedHandles = new Set<string>();
  const mountedPaths = new Set<string>();
  let mountedCount = 0;
  let daemonRunning = false;
  let sandboxCapacity: number | undefined;

  try {
    const reply = await cli.call("sandbox", "get", "host", "--detail");
    if (validWorkspacesLimit(reply.workspace_capacity)) {
      sandboxCapacity = reply.workspace_capacity;
    }
    if (Array.isArray(reply.daemons)) {
      for (const daemon of reply.daemons) {
        if (!isRecord(daemon)) continue;
        if (daemon.started === true && daemon.ended === false) {
          daemonRunning = true;
        }
      }
    }
    if (Array.isArray(reply.workspaces)) {
      mountedCount = reply.workspaces.length;
      for (const item of reply.workspaces) {
        if (!isRecord(item)) continue;
        if (typeof item.workspace === "string") {
          mountedHandles.add(item.workspace);
        }
        if (typeof item.path === "string" && item.path !== "") {
          // Never stat/realpath the FUSE mountpoint itself during a read-only slot probe;
          // `openLayer` mounts at the canonical path and `layerMountedPaths` resolves the root.
          mountedPaths.add(resolve(item.path));
        }
      }
    } else {
      const listed = await listHostWorkspaceHandles(cli).catch(() => undefined);
      if (listed !== undefined) {
        for (const handle of listed) mountedHandles.add(handle);
        mountedCount = mountedHandles.size;
      } else if (Array.isArray(reply.daemons)) {
        for (const daemon of reply.daemons) {
          if (
            isRecord(daemon) &&
            daemon.store === "tasks" &&
            typeof daemon.mounted === "number" &&
            Number.isSafeInteger(daemon.mounted) &&
            daemon.mounted >= 0
          ) {
            mountedCount = daemon.mounted;
          }
        }
      }
    }
  } catch (error) {
    if (parseLayerCliError(error)?.error !== "NotFound") {
      return undefined;
    }
  }

  if (
    !options.includeWhenInactive &&
    mountedCount === 0 &&
    !(await isActiveForNew())
  ) {
    return undefined;
  }

  // When no host daemon is alive, `machine update --workspaces` has already persisted the limit
  // into `machine/<host>/record.json` while `sandbox get` may still show the previous daemon's
  // capacity until the next mount starts a fresh daemon.
  const maxWorkspaces =
    !daemonRunning && configuredMax !== undefined
      ? configuredMax
      : (sandboxCapacity ?? configuredMax ?? LAYERFS_DEFAULT_WORKSPACES);

  return {
    slots: { mountedCount, maxWorkspaces, daemonRunning },
    mountedHandles,
    mountedPaths,
  };
}

/**
 * Attribute currently mounted host-sandbox LayerFS slots to the given workspace paths by matching
 * each task's `.layerfs/<dir>.json` mount handle (`host:<id>`) or canonical path.
 */
export async function layerMountedPaths(
  directory: string,
  paths: readonly string[],
  snapshot: LayerMountSnapshot,
): Promise<Record<string, boolean>> {
  const result: Record<string, boolean> = {};
  if (
    paths.length === 0 ||
    (snapshot.mountedHandles.size === 0 && snapshot.mountedPaths.size === 0)
  ) {
    return result;
  }
  const root = resolve(directory);
  const canonicalRoot = await realpath(root).catch(() => root);
  const layerDir = join(root, ".layerfs");

  for (const rawPath of paths) {
    const resolved = resolve(rawPath);
    const parent = dirname(resolved);
    const name = basename(resolved);
    const canonicalPath =
      parent === root || parent === canonicalRoot
        ? join(canonicalRoot, name)
        : resolved;

    if (
      snapshot.mountedPaths.has(resolved) ||
      snapshot.mountedPaths.has(canonicalPath)
    ) {
      result[rawPath] = true;
      continue;
    }
    if (
      (parent === root || parent === canonicalRoot) &&
      parseWorktreeDir(name) !== undefined
    ) {
      const record = parseLayerRecordData(
        await readJsonFile(join(layerDir, `${name}.json`)),
      );
      if (record && snapshot.mountedHandles.has(`host:${record.id}`)) {
        result[rawPath] = true;
      }
    }
  }
  return result;
}

/**
 * Update the machine's LayerFS per-daemon workspace capacity (1–256) via
 * `layerfs machine update <linux-host|macos-host> --workspaces <K> --detail --json`.
 *
 * LayerFS v2.0.0 refuses `machine update` with `InUse` while the host sandbox daemon is running;
 * this function never kills daemons or drops mounts and reports `reason: "inUse"` cleanly with
 * fresh slot diagnostics.
 */
export async function setLayerMaxWorkspaces(
  directory: string,
  maxWorkspaces: number,
): Promise<LayerUpdateLimitResult> {
  if (!validWorkspacesLimit(maxWorkspaces)) {
    return { ok: false, reason: "invalid" };
  }
  const machine = hostMachineName();
  if (!machine) {
    return { ok: false, reason: "unavailable" };
  }
  const root = resolve(directory);
  const settings = await layerSettings(root).catch(() => undefined);
  const bin = await installedLayer(root, settings, true).catch(() => undefined);
  if (!bin) {
    return { ok: false, reason: "unavailable" };
  }

  const layerDir = join(root, ".layerfs");
  return serializeLayer(layerDir, async () => {
    await mkdir(layerDir, { recursive: true, mode: 0o700 });
    const cli = new LayerCli(bin, layerDir);
    try {
      await cli.call("home", "init");
      const reply = await cli.call(
        "machine",
        "update",
        machine,
        "--workspaces",
        String(maxWorkspaces),
        "--detail",
      );
      if (reply.ok !== true) {
        return { ok: false, reason: "failed" };
      }
      const snapshot = await layerMountSnapshot(root, {
        includeWhenInactive: true,
      }).catch(() => undefined);
      const slots: LayerMountSlots = snapshot?.slots ?? {
        mountedCount: 0,
        maxWorkspaces,
        daemonRunning: false,
      };
      return {
        ok: true,
        maxWorkspaces: slots.maxWorkspaces,
        slots,
      };
    } catch (error) {
      const parsed = parseLayerCliError(error);
      const snapshot = await layerMountSnapshot(root, {
        includeWhenInactive: true,
      }).catch(() => undefined);
      if (parsed?.error === "InUse") {
        return {
          ok: false,
          reason: "inUse",
          ...(parsed.message ? { detail: parsed.message } : {}),
          ...(snapshot ? { slots: snapshot.slots } : {}),
        };
      }
      if (parsed?.error === "InvalidInput") {
        return {
          ok: false,
          reason: "invalid",
          ...(parsed.message ? { detail: parsed.message } : {}),
          ...(snapshot ? { slots: snapshot.slots } : {}),
        };
      }
      const detail =
        parsed?.message ??
        (error instanceof Error ? error.message : String(error));
      return {
        ok: false,
        reason: "failed",
        ...(detail ? { detail } : {}),
        ...(snapshot ? { slots: snapshot.slots } : {}),
      };
    }
  });
}
