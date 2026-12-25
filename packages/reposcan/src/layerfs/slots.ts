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

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const validLimit = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isInteger(value) &&
  value >= LAYERFS_MIN_WORKSPACES &&
  value <= LAYERFS_MAX_WORKSPACES;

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

async function readConfiguredMax(
  root: string,
  machine: "linux-host" | "macos-host",
): Promise<number | undefined> {
  const rec = await readJsonFile(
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
  return validLimit(rec?.workspaces) ? rec.workspaces : undefined;
}

/**
 * Read-only probe of LayerFS host-sandbox mount slot usage and configured capacity.
 * Never initializes `home`, never creates directories, and never stats FUSE mountpoints.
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

  const activeForNew = () =>
    layerBinary(root, false).then(
      (found) => found !== undefined,
      () => false,
    );

  const homeInfo = await lstat(join(root, ".layerfs", "runtime", "home")).catch(
    () => undefined,
  );
  if (!homeInfo?.isDirectory()) {
    if (!options.includeWhenInactive && !(await activeForNew())) {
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

  const configuredMax = await readConfiguredMax(root, machine);
  const cli = new LayerCli(bin, join(root, ".layerfs"));
  const mountedHandles = new Set<string>();
  const mountedPaths = new Set<string>();
  let mountedCount = 0;
  let daemonRunning = false;
  let sandboxCapacity: number | undefined;

  try {
    const reply = await cli.call("sandbox", "get", "host", "--detail");
    if (validLimit(reply.workspace_capacity)) {
      sandboxCapacity = reply.workspace_capacity;
    }
    if (Array.isArray(reply.daemons)) {
      daemonRunning = reply.daemons.some(
        (d) => isRecord(d) && d.started === true && d.ended === false,
      );
    }
    if (Array.isArray(reply.workspaces)) {
      mountedCount = reply.workspaces.length;
      for (const item of reply.workspaces) {
        if (!isRecord(item)) continue;
        if (typeof item.workspace === "string")
          mountedHandles.add(item.workspace);
        if (typeof item.path === "string" && item.path !== "") {
          mountedPaths.add(resolve(item.path));
        }
      }
    }
  } catch (error) {
    if (parseLayerCliError(error)?.error !== "NotFound") return undefined;
  }

  if (
    !options.includeWhenInactive &&
    mountedCount === 0 &&
    !(await activeForNew())
  ) {
    return undefined;
  }

  // Once the daemon exits, `machine/<host>/record.json` holds the updated limit until next mount.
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

/** Attribute mounted host-sandbox slots to workspace paths by `.layerfs/<dir>.json` handle or path. */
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
    const inRoot = parent === root || parent === canonicalRoot;
    const canonicalPath = inRoot ? join(canonicalRoot, name) : resolved;

    if (
      snapshot.mountedPaths.has(resolved) ||
      snapshot.mountedPaths.has(canonicalPath)
    ) {
      result[rawPath] = true;
      continue;
    }
    if (inRoot && parseWorktreeDir(name) !== undefined) {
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
 * Update the machine's LayerFS per-daemon workspace limit (1–256) via
 * `layerfs machine update <linux-host|macos-host> --workspaces <K> --detail --json`.
 * Never kills a running daemon; reports `reason: "inUse"` with fresh slot counts when refused.
 */
export async function setLayerMaxWorkspaces(
  directory: string,
  maxWorkspaces: number,
): Promise<LayerUpdateLimitResult> {
  if (!validLimit(maxWorkspaces)) return { ok: false, reason: "invalid" };
  const machine = hostMachineName();
  if (!machine) return { ok: false, reason: "unavailable" };
  const root = resolve(directory);
  const settings = await layerSettings(root).catch(() => undefined);
  const bin = await installedLayer(root, settings, true).catch(() => undefined);
  if (!bin) return { ok: false, reason: "unavailable" };

  const layerDir = join(root, ".layerfs");
  const probeSlots = () =>
    layerMountSnapshot(root, { includeWhenInactive: true })
      .then((snap) => snap?.slots)
      .catch(() => undefined);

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
      if (reply.ok !== true) return { ok: false, reason: "failed" };
      const slots: LayerMountSlots = (await probeSlots()) ?? {
        mountedCount: 0,
        maxWorkspaces,
        daemonRunning: false,
      };
      return { ok: true, maxWorkspaces: slots.maxWorkspaces, slots };
    } catch (error) {
      const parsed = parseLayerCliError(error);
      const slots = await probeSlots();
      const reason =
        parsed?.error === "InUse"
          ? "inUse"
          : parsed?.error === "InvalidInput"
            ? "invalid"
            : "failed";
      const detail =
        parsed?.message ??
        (error instanceof Error ? error.message : String(error));
      return {
        ok: false,
        reason,
        ...(detail ? { detail } : {}),
        ...(slots ? { slots } : {}),
      };
    }
  });
}
