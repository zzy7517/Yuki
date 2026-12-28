import {
  LAYERFS_DEFAULT_WORKSPACES,
  LAYERFS_MAX_WORKSPACES,
  LAYERFS_MIN_WORKSPACES,
  type LayerMountSlots,
  type LayerUpdateLimitResult,
} from "@yuki/client-contracts";
import { isRecord, parseJson } from "@yuki/json";
import { lstat, mkdir, readdir, readFile, realpath } from "node:fs/promises";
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
import { probeMount } from "./mount";
import { parseLayerRecordData } from "./records";
import { serializeLayer } from "./serialize";
import { readLayerJsonRecord } from "./storage";

/** One LayerFS workspace slot currently held by the host daemon. */
export interface LayerMountSlot {
  /** Daemon workspace handle, e.g. `host:w...`. */
  readonly workspace: string;
  /** Workspace short name / LayerFS branch id, e.g. `w...`. */
  readonly branch: string;
  /** Recorded mount path (normalized to the configured worktrees root when inside it). */
  readonly path: string;
  /**
   * Original claimed path string from the host that owns this slot (matched on the execution
   * machine with `realpath(root)` so symlinked roots align across SSH).
   */
  readonly claimedPath?: string;
  /** Task directory id (`directory.id`) read from `.layerfs/<dir>.json` when matching `branch`. */
  readonly directoryId?: string;
  /** Whether `.layerfs/<dir>.json` exists for this slot and is marked `ready: true`. */
  readonly ready?: boolean;
  /**
   * True when the daemon holds this slot yet its mountpoint is gone/empty on disk or missing
   * from `/proc/mounts` on a real Linux FUSE sandbox.
   */
  readonly ghost: boolean;
  /**
   * True when LayerFS already recorded retained teardown custody (`do not resend`).
   * Callers must never re-send `workspace unmount` on a retained slot.
   */
  readonly retained: boolean;
}

export interface LayerMountSnapshot {
  readonly slots: LayerMountSlots;
  readonly slotEntries: readonly LayerMountSlot[];
}

export interface RawSandboxSlot {
  readonly workspace: string;
  readonly branch: string;
  readonly path: string;
  readonly retained: boolean;
}

export interface RawSandboxState {
  readonly daemonRunning: boolean;
  readonly daemonTasksMounted: number;
  readonly sandboxCapacity?: number;
  readonly isFuseRoute: boolean;
  readonly entries: readonly RawSandboxSlot[];
}

const validLimit = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isInteger(value) &&
  value >= LAYERFS_MIN_WORKSPACES &&
  value <= LAYERFS_MAX_WORKSPACES;

async function readConfiguredMax(
  root: string,
  machine: "linux-host" | "macos-host",
): Promise<number | undefined> {
  const rec = await readLayerJsonRecord(
    join(
      root,
      ".layerfs",
      "runtime",
      "home",
      "machine",
      machine,
      "record.json",
    ),
  ).catch(() => {});
  return validLimit(rec?.workspaces) ? rec.workspaces : undefined;
}

/** Decode Linux `/proc/mounts` octal escape sequences such as `\040` (space). */
function unescapeMountPath(raw: string): string {
  return raw.replaceAll(/\\([0-7]{3})/gu, (_match, octal: string) =>
    String.fromCodePoint(Number.parseInt(octal, 8)),
  );
}

/**
 * Read active Linux mountpoints from `/proc/mounts` once per snapshot.
 * Returns `undefined` outside Linux or when `/proc/mounts` cannot be read (read failure = unknown).
 */
async function readLinuxMountPoints(): Promise<
  ReadonlySet<string> | undefined
> {
  if (process.platform !== "linux") {
    return undefined;
  }
  const text = await readFile("/proc/mounts", "utf8").catch(() => {});
  if (text === undefined) {
    return undefined;
  }
  const points = new Set<string>();
  for (const line of text.split("\n")) {
    if (line === "") {
      continue;
    }
    const target = line.split(" ")[1];
    if (target !== undefined && target !== "") {
      points.add(resolve(unescapeMountPath(target)));
    }
  }
  return points;
}

/**
 * Inspect a `<sha256>.unmount` sidecar file once.
 * Fail-closed: if the `.unmount` marker exists on disk yet cannot be read or parsed, treat it as
 * retained (`true`) so we never risk violating upstream's `do not resend` contract.
 */
async function isUnmountFileRetained(filePath: string): Promise<boolean> {
  const info = await lstat(filePath).catch(() => {});
  if (info === undefined || !info.isFile() || info.size > 65_536) {
    return true;
  }
  const raw = await readFile(filePath, "utf8").catch(() => {});
  if (raw === undefined) {
    return true;
  }
  try {
    const parsed = parseJson(raw);
    if (isRecord(parsed) && typeof parsed.state === "string") {
      return parsed.state === "Retained";
    }
  } catch {
    // Non-JSON unmount sidecar; fall through to literal state token check.
  }
  return /\bRetained\b/u.test(raw);
}

/**
 * Read LayerFS host sandbox `workspace/*.json` registry files directly (without traversing any FUSE
 * mount) so ghost or retained slots remain visible even if `sandbox get` omits or truncates them.
 */
async function readSandboxWorkspaceRecords(
  root: string,
): Promise<Map<string, RawSandboxSlot>> {
  const out = new Map<string, RawSandboxSlot>();
  const registry = join(
    root,
    ".layerfs",
    "runtime",
    "home",
    "sandbox",
    "host",
    "workspace",
  );
  const files = await readdir(registry).catch(() => {});
  if (files === undefined) {
    return out;
  }
  const fileSet = new Set(files);
  for (const file of files) {
    if (!/^[a-f0-9]{64}\.json$/u.test(file)) {
      continue;
    }
    const rec = await readLayerJsonRecord(join(registry, file)).catch(() => {});
    if (
      rec === undefined ||
      rec.v !== 1 ||
      rec.store !== "tasks" ||
      typeof rec.name !== "string" ||
      rec.name === ""
    ) {
      continue;
    }
    const workspace = `host:${rec.name}`;
    const branch =
      typeof rec.branch === "string" && rec.branch !== ""
        ? rec.branch
        : rec.name;
    const rawPath =
      typeof rec.path === "string" && rec.path !== "" ? resolve(rec.path) : "";
    const unmountName = `${file.slice(0, -".json".length)}.unmount`;
    const retained = fileSet.has(unmountName)
      ? await isUnmountFileRetained(join(registry, unmountName))
      : false;
    out.set(workspace, { workspace, branch, path: rawPath, retained });
  }
  return out;
}

function isRetainedSandboxItem(item: Record<string, unknown>): boolean {
  if (
    item.state === "busy" &&
    isRecord(item.op) &&
    item.op.name === "unmount"
  ) {
    return true;
  }
  return typeof item.reason === "string" && /retained/iu.test(item.reason);
}

/**
 * Lightweight single-source-of-truth reader of the host sandbox's daemon slots.
 * Combines `sandbox get host --detail` with on-disk `workspace/*.json` + `.unmount` records
 * without probing any sibling mountpoints or `/proc/mounts`.
 * Returns `undefined` when `sandbox get` fails with a non-`NotFound` error (read failure = unknown).
 */
export async function readRawSandboxSlots(
  root: string,
  cli: LayerCli,
): Promise<RawSandboxState | undefined> {
  const byHandle = new Map<
    string,
    { workspace: string; branch: string; path: string; retained: boolean }
  >();
  let daemonRunning = false;
  let daemonTasksMounted = 0;
  let sandboxCapacity: number | undefined = undefined;
  let isFuseRoute = false;

  try {
    const reply = await cli.call("sandbox", "get", "host", "--detail");
    if (validLimit(reply.workspace_capacity)) {
      sandboxCapacity = reply.workspace_capacity;
    }
    if (typeof reply.route === "string" && reply.route.startsWith("fuse")) {
      isFuseRoute = true;
    }
    if (Array.isArray(reply.daemons)) {
      for (const daemon of reply.daemons) {
        if (!isRecord(daemon)) {
          continue;
        }
        if (daemon.started === true && daemon.ended === false) {
          daemonRunning = true;
        }
        if (
          daemon.store === "tasks" &&
          typeof daemon.mounted === "number" &&
          Number.isInteger(daemon.mounted) &&
          daemon.mounted > daemonTasksMounted
        ) {
          daemonTasksMounted = daemon.mounted;
        }
      }
    }
    if (Array.isArray(reply.workspaces)) {
      for (const item of reply.workspaces) {
        if (!isRecord(item) || typeof item.workspace !== "string") {
          continue;
        }
        const workspace = item.workspace;
        const branch =
          typeof item.branch === "string" && item.branch !== ""
            ? item.branch
            : workspace.replace(/^host:/u, "");
        const rawPath =
          typeof item.path === "string" && item.path !== ""
            ? resolve(item.path)
            : "";
        byHandle.set(workspace, {
          workspace,
          branch,
          path: rawPath,
          retained: isRetainedSandboxItem(item),
        });
      }
    }
  } catch (error) {
    if (parseLayerCliError(error)?.error !== "NotFound") {
      return undefined;
    }
  }

  const diskRecords = await readSandboxWorkspaceRecords(root);
  for (const [workspace, diskEntry] of diskRecords) {
    const existing = byHandle.get(workspace);
    if (existing === undefined) {
      byHandle.set(workspace, { ...diskEntry });
    } else {
      if (existing.path === "" && diskEntry.path !== "") {
        existing.path = diskEntry.path;
      }
      if (diskEntry.retained) {
        existing.retained = true;
      }
    }
  }

  return {
    daemonRunning,
    daemonTasksMounted,
    ...(sandboxCapacity !== undefined ? { sandboxCapacity } : {}),
    isFuseRoute,
    entries: [...byHandle.values()],
  };
}

/** Normalize a slot path under `root` / `canonicalRoot` to `join(root, name)` when inside it. */
function normalizeWorktreeSlotPath(
  slotPath: string,
  root: string,
  canonicalRoot: string,
): string {
  if (slotPath === "") {
    return "";
  }
  const resolved = resolve(slotPath);
  const parent = dirname(resolved);
  return parent === root || parent === canonicalRoot
    ? join(root, basename(resolved))
    : resolved;
}

/** Canonicalize only the parent directory of `slotPath` so symlinks align without touching FUSE. */
async function canonicalizeSlotPath(slotPath: string): Promise<string> {
  const resolved = resolve(slotPath);
  const parent = await realpath(dirname(resolved)).catch(() =>
    dirname(resolved),
  );
  return join(parent, basename(resolved));
}

async function readSlotRecordMeta(
  normalizedPath: string,
  root: string,
  canonicalRoot: string,
  layerDir: string,
  branch: string,
): Promise<{ directoryId?: string; ready?: boolean }> {
  if (normalizedPath === "") {
    return {};
  }
  const parent = dirname(normalizedPath);
  const name = basename(normalizedPath);
  if (
    (parent !== root && parent !== canonicalRoot) ||
    parseWorktreeDir(name) === undefined
  ) {
    return {};
  }
  const record = parseLayerRecordData(
    await readLayerJsonRecord(join(layerDir, `${name}.json`)).catch(() => {}),
  );
  if (record === undefined || record.id !== branch) {
    return {};
  }
  return { directoryId: record.directory, ready: record.ready };
}

/**
 * Read-only probe of LayerFS host-sandbox mount slot usage and configured capacity.
 * Never initializes `home` and never creates directories.
 */
export async function layerMountSnapshot(
  directory: string,
  options: { readonly includeWhenInactive?: boolean } = {},
): Promise<LayerMountSnapshot | undefined> {
  const machine = hostMachineName();
  if (!machine) {
    return undefined;
  }
  const root = resolve(directory);
  const settings = (await layerSettings(root).catch(() => null)) ?? undefined;
  const bin =
    (await installedLayer(root, settings, true).catch(() => null)) ?? undefined;
  if (bin === undefined || bin === "") {
    return undefined;
  }

  const activeForNew = async (): Promise<boolean> => {
    const outcome = await layerBinary(root, false).then(
      (found) => found !== undefined,
      () => false,
    );
    return outcome;
  };

  const homeInfo = await lstat(join(root, ".layerfs", "runtime", "home")).catch(
    () => {},
  );
  if (homeInfo?.isDirectory() !== true) {
    if (options.includeWhenInactive !== true && !(await activeForNew())) {
      return undefined;
    }
    return {
      slots: {
        mountedCount: 0,
        maxWorkspaces: LAYERFS_DEFAULT_WORKSPACES,
        daemonRunning: false,
      },
      slotEntries: [],
    };
  }

  const configuredMax = await readConfiguredMax(root, machine);
  const cli = new LayerCli(bin, join(root, ".layerfs"));
  const raw = await readRawSandboxSlots(root, cli);
  if (raw === undefined) {
    return undefined;
  }

  const canonicalRoot = await realpath(root).catch(() => root);
  const layerDir = join(root, ".layerfs");
  const linuxMounts = raw.isFuseRoute
    ? await readLinuxMountPoints()
    : undefined;

  const slotEntries: LayerMountSlot[] = [];
  for (const entry of raw.entries) {
    const normalizedPath = normalizeWorktreeSlotPath(
      entry.path,
      root,
      canonicalRoot,
    );

    let ghost = false;
    if (entry.path === "") {
      ghost = true;
    } else {
      const state = await probeMount(entry.path).catch(() => "broken" as const);
      if (state === "unmounted") {
        ghost = true;
      } else if (state === "mounted" && linuxMounts !== undefined) {
        const canonicalSlot = await canonicalizeSlotPath(entry.path);
        if (
          !linuxMounts.has(resolve(entry.path)) &&
          !linuxMounts.has(canonicalSlot)
        ) {
          ghost = true;
        }
      }
    }

    const meta = await readSlotRecordMeta(
      normalizedPath,
      root,
      canonicalRoot,
      layerDir,
      entry.branch,
    );

    slotEntries.push({
      workspace: entry.workspace,
      branch: entry.branch,
      path: normalizedPath || entry.path,
      ...meta,
      ghost,
      retained: entry.retained,
    });
  }

  const mountedCount = Math.max(slotEntries.length, raw.daemonTasksMounted);
  if (
    options.includeWhenInactive !== true &&
    mountedCount === 0 &&
    !(await activeForNew())
  ) {
    return undefined;
  }

  // Once the daemon exits, `machine/<host>/record.json` holds the updated limit until next mount.
  const maxWorkspaces =
    !raw.daemonRunning && configuredMax !== undefined
      ? configuredMax
      : (raw.sandboxCapacity ?? configuredMax ?? LAYERFS_DEFAULT_WORKSPACES);

  return {
    slots: { mountedCount, maxWorkspaces, daemonRunning: raw.daemonRunning },
    slotEntries,
  };
}

/**
 * Single-pass attribution joining host-provided `claimed` and `leftoverPaths` against
 * `snapshot.slotEntries` (resolving symlinked worktrees roots once on the execution machine).
 */
export async function matchLayerSlots(
  directory: string,
  claimed: readonly string[],
  leftoverPaths: readonly string[],
  snapshot: LayerMountSnapshot,
): Promise<{
  readonly layerMounted: Record<string, boolean>;
  readonly layerSlotEntries: readonly LayerMountSlot[];
}> {
  if (snapshot.slotEntries.length === 0) {
    return { layerMounted: {}, layerSlotEntries: [] };
  }
  const root = resolve(directory);
  const canonicalRoot = await realpath(root).catch(() => root);
  const layerDir = join(root, ".layerfs");

  const slotIndexByPath = new Map<string, number>();
  const slotIndexByHandle = new Map<string, number>();
  for (const [index, slot] of snapshot.slotEntries.entries()) {
    slotIndexByHandle.set(slot.workspace, index);
    if (slot.path !== "") {
      const resolved = resolve(slot.path);
      slotIndexByPath.set(resolved, index);
      const parent = dirname(resolved);
      const name = basename(resolved);
      if (parent === root || parent === canonicalRoot) {
        slotIndexByPath.set(join(root, name), index);
        slotIndexByPath.set(join(canonicalRoot, name), index);
      }
    }
  }

  const recordCache = new Map<string, string | null>();
  const handleForWorktreeName = async (
    name: string,
  ): Promise<string | undefined> => {
    const cached = recordCache.get(name);
    if (cached !== undefined) {
      return cached ?? undefined;
    }
    const record = parseLayerRecordData(
      await readLayerJsonRecord(join(layerDir, `${name}.json`)).catch(() => {}),
    );
    const handle = record === undefined ? null : `host:${record.id}`;
    recordCache.set(name, handle);
    return handle ?? undefined;
  };

  const findSlotIndex = async (
    rawPath: string,
  ): Promise<number | undefined> => {
    const resolved = resolve(rawPath);
    const direct = slotIndexByPath.get(resolved);
    if (direct !== undefined) {
      return direct;
    }
    const parent = dirname(resolved);
    const name = basename(resolved);
    if (parent !== root && parent !== canonicalRoot) {
      return undefined;
    }
    const canonicalHit = slotIndexByPath.get(join(canonicalRoot, name));
    if (canonicalHit !== undefined) {
      return canonicalHit;
    }
    if (parseWorktreeDir(name) !== undefined) {
      const handle = await handleForWorktreeName(name);
      if (handle !== undefined) {
        return slotIndexByHandle.get(handle);
      }
    }
    return undefined;
  };

  const layerMounted: Record<string, boolean> = {};
  const claimedBySlot = new Map<number, string>();

  for (const rawPath of claimed) {
    const idx = await findSlotIndex(rawPath);
    if (idx !== undefined) {
      layerMounted[rawPath] = true;
      if (!claimedBySlot.has(idx)) {
        claimedBySlot.set(idx, rawPath);
      }
    }
  }
  for (const rawPath of leftoverPaths) {
    const idx = await findSlotIndex(rawPath);
    if (idx !== undefined) {
      layerMounted[rawPath] = true;
    }
  }

  const layerSlotEntries = snapshot.slotEntries.map((slot, index) => {
    const claimedPath = claimedBySlot.get(index);
    return claimedPath !== undefined ? { ...slot, claimedPath } : slot;
  });

  return { layerMounted, layerSlotEntries };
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
  if (!validLimit(maxWorkspaces)) {
    return { ok: false, reason: "invalid" };
  }
  const machine = hostMachineName();
  if (!machine) {
    return { ok: false, reason: "unavailable" };
  }
  const root = resolve(directory);
  const settings = (await layerSettings(root).catch(() => null)) ?? undefined;
  const bin =
    (await installedLayer(root, settings, true).catch(() => null)) ?? undefined;
  if (bin === undefined || bin === "") {
    return { ok: false, reason: "unavailable" };
  }

  const layerDir = join(root, ".layerfs");
  const probeSlots = async (): Promise<LayerMountSlots | undefined> => {
    const outcome = await layerMountSnapshot(root, {
      includeWhenInactive: true,
    })
      .then((snap) => snap?.slots ?? null)
      .catch(() => null);
    return outcome ?? undefined;
  };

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
