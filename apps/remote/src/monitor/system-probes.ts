/**
 * Low-level OS probes and pure parsers for machine CPU, reclaim-aware memory (including
 * Linux cgroup v2 limits/pressure and macOS vm_stat/jetsam pressure), and volume disk space.
 *
 * Every probe is read-only, strictly timeout-bounded, and degrades cleanly on failure so it
 * never blocks or destabilizes the host or remote daemon event loop.
 */
import type {
  MachineDiskSnapshot,
  MemoryPressureLevel,
} from "@yuki/client-contracts";
import { execFile } from "node:child_process";
import { readFile, statfs } from "node:fs/promises";
import { cpus, freemem, loadavg, totalmem } from "node:os";
import process from "node:process";

const PROBE_TIMEOUT_MS = 1500;
const MAX_PROBE_BUFFER_BYTES = 1024 * 1024;
const HIGH_MEMORY_WARNING_PERCENT = 85;
const HIGH_MEMORY_CRITICAL_PERCENT = 95;

export interface DeviceCpuTimeSample {
  readonly busyMs: number;
  readonly totalMs: number;
}

export interface MemoryPressureReading {
  readonly effectiveTotalBytes: number;
  readonly availableBytes: number;
  readonly pressure: MemoryPressureLevel | null;
}

export interface CgroupMemoryStat {
  readonly inactiveFileBytes: number;
  readonly activeFileBytes: number;
  readonly slabReclaimableBytes: number;
  readonly dirtyBytes: number;
}

export interface CgroupMemoryState {
  readonly path: string;
  readonly maxBytes: number;
  readonly currentBytes: number;
  readonly hardHeadroomBytes: number;
  readonly reclaimableBytes: number;
  readonly psiSomeAvg10: number | null;
}

export function readDeviceCpuSample(): {
  sample: DeviceCpuTimeSample;
  logicalCores: number;
} {
  const list = cpus();
  let busyMs = 0;
  let totalMs = 0;
  for (const cpu of list) {
    const { user, nice, sys, idle, irq } = cpu.times;
    const total = user + nice + sys + idle + irq;
    busyMs += total - idle;
    totalMs += total;
  }
  return {
    sample: { busyMs, totalMs },
    logicalCores: Math.max(1, list.length),
  };
}

export function toDeviceCpuCores(
  current: DeviceCpuTimeSample,
  previous: DeviceCpuTimeSample | null,
  logicalCores: number,
): number | null {
  if (previous === null) {
    return null;
  }
  const busyDelta = current.busyMs - previous.busyMs;
  const totalDelta = current.totalMs - previous.totalMs;
  if (busyDelta < 0 || totalDelta <= 0) {
    return null;
  }
  return (
    (Math.min(busyDelta, totalDelta) / totalDelta) * Math.max(1, logicalCores)
  );
}

export function readLoadAvg1m(
  platform: NodeJS.Platform = process.platform,
): number | null {
  if (platform === "win32") {
    return null;
  }
  const value = loadavg()[0];
  return typeof value === "number" && Number.isFinite(value)
    ? Math.round(value * 100) / 100
    : null;
}

export function parseLinuxMeminfoAvailableBytes(raw: string): number | null {
  const match = /MemAvailable:\s+(\d+)/u.exec(raw);
  if (match?.[1] === undefined) {
    return null;
  }
  const kib = Number.parseInt(match[1], 10);
  return Number.isFinite(kib) && kib >= 0 ? kib * 1024 : null;
}

export function parseCgroupLimit(raw: string | null): number | null {
  if (raw === null) {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "max") {
    return null;
  }
  const value = Number.parseInt(trimmed, 10);
  return Number.isFinite(value) && value > 0 ? value : null;
}

export function parseCgroupMemoryStat(raw: string): CgroupMemoryStat {
  const values = new Map<string, number>();
  for (const line of raw.split("\n")) {
    const match = /^([a-z_]+)\s+(\d+)$/u.exec(line.trim());
    if (match?.[1] !== undefined && match[2] !== undefined) {
      values.set(match[1], Number.parseInt(match[2], 10));
    }
  }
  return {
    inactiveFileBytes: values.get("inactive_file") ?? 0,
    activeFileBytes: values.get("active_file") ?? 0,
    slabReclaimableBytes: values.get("slab_reclaimable") ?? 0,
    dirtyBytes:
      (values.get("file_dirty") ?? 0) + (values.get("file_writeback") ?? 0),
  };
}

export function computeCgroupReclaimableBytes(stat: CgroupMemoryStat): number {
  const cleanInactiveFile = Math.max(
    0,
    stat.inactiveFileBytes - stat.dirtyBytes,
  );
  return cleanInactiveFile + Math.floor(stat.slabReclaimableBytes / 2);
}

export function parseCgroupPressureSomeAvg10(raw: string): number | null {
  const match = /^some\s+avg10=([\d.]+)/mu.exec(raw);
  if (match?.[1] === undefined) {
    return null;
  }
  const value = Number.parseFloat(match[1]);
  return Number.isFinite(value) ? value : null;
}

export function parseSelfCgroupV2Path(raw: string): string | null {
  for (const rawLine of raw.split("\n")) {
    const line = rawLine.trim();
    if (line.startsWith("0::")) {
      const path = line.slice(3).trim();
      return path === "" ? "/" : path;
    }
  }
  return null;
}

export async function readFileSafe(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

export async function readCgroupMemoryState(options?: {
  readonly readText?: (path: string) => Promise<string | null> | string | null;
  readonly procSelfCgroupPath?: string;
  readonly cgroupRoot?: string;
}): Promise<CgroupMemoryState | null> {
  const readText = options?.readText ?? readFileSafe;
  const procSelfCgroupPath = options?.procSelfCgroupPath ?? "/proc/self/cgroup";
  const cgroupRoot = options?.cgroupRoot ?? "/sys/fs/cgroup";

  const selfRaw = await readText(procSelfCgroupPath);
  if (selfRaw === null) {
    return null;
  }
  const cgroupPath = parseSelfCgroupV2Path(selfRaw);
  if (cgroupPath === null) {
    return null;
  }

  let tightest: { prefix: string; maxBytes: number } | null = null;
  let current = cgroupPath;
  for (let depth = 0; depth < 20; depth += 1) {
    const prefix = `${cgroupRoot}${current === "/" ? "" : current}`;
    const limit = parseCgroupLimit(await readText(`${prefix}/memory.max`));
    if (limit !== null && (tightest === null || limit < tightest.maxBytes)) {
      tightest = { prefix, maxBytes: limit };
    }
    if (current === "/" || current === "") {
      break;
    }
    const slash = current.lastIndexOf("/");
    const parent = slash <= 0 ? "/" : current.slice(0, slash);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  if (tightest === null) {
    return null;
  }

  const [currentRaw, statRaw, pressureRaw] = await Promise.all([
    readText(`${tightest.prefix}/memory.current`),
    readText(`${tightest.prefix}/memory.stat`),
    readText(`${tightest.prefix}/memory.pressure`),
  ]);
  if (currentRaw === null) {
    return null;
  }
  const currentBytes = Number.parseInt(currentRaw.trim(), 10);
  if (!Number.isFinite(currentBytes) || currentBytes < 0) {
    return null;
  }

  const stat = parseCgroupMemoryStat(statRaw ?? "");
  const psiSomeAvg10 = parseCgroupPressureSomeAvg10(pressureRaw ?? "");

  return {
    path: tightest.prefix,
    maxBytes: tightest.maxBytes,
    currentBytes,
    hardHeadroomBytes: Math.max(0, tightest.maxBytes - currentBytes),
    reclaimableBytes: computeCgroupReclaimableBytes(stat),
    psiSomeAvg10,
  };
}

export function parseDarwinPressureLevel(
  raw: string,
): MemoryPressureLevel | null {
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) {
    return null;
  }
  const value = Number.parseInt(trimmed, 10);
  if (value === 1) {
    return "normal";
  }
  if (value === 2) {
    return "warning";
  }
  if (value === 4) {
    return "critical";
  }
  return null;
}

export function parseDarwinAvailableMemoryBytes(
  vmStatOutput: string,
): number | null {
  const pageSizeMatch = /page size of\s+(\d+)\s+bytes/iu.exec(vmStatOutput);
  if (pageSizeMatch?.[1] === undefined) {
    return null;
  }
  const pageSize = Number.parseInt(pageSizeMatch[1], 10);
  if (!Number.isFinite(pageSize) || pageSize <= 0) {
    return null;
  }

  const counters = new Map<string, number>();
  for (const rawLine of vmStatOutput.split("\n")) {
    const match = /^"?([^":]+?)"?:\s+(\d+)\.?$/u.exec(rawLine.trim());
    if (match?.[1] !== undefined && match[2] !== undefined) {
      counters.set(match[1].toLowerCase(), Number.parseInt(match[2], 10));
    }
  }

  const freePages = counters.get("pages free") ?? 0;
  const speculativePages = counters.get("pages speculative") ?? 0;
  const purgeablePages = counters.get("pages purgeable") ?? 0;
  const inactivePages = counters.get("pages inactive") ?? 0;
  const fileBackedPages = counters.get("file-backed pages");

  if (
    freePages === 0 &&
    speculativePages === 0 &&
    purgeablePages === 0 &&
    inactivePages === 0
  ) {
    return null;
  }

  const reclaimableCachedPages =
    fileBackedPages !== undefined
      ? Math.min(fileBackedPages, inactivePages)
      : inactivePages;
  const availablePages =
    freePages + speculativePages + purgeablePages + reclaimableCachedPages;
  return availablePages * pageSize;
}

export function deriveMemoryPressureFromPercent(
  usedPercent: number,
  psiSomeAvg10?: number | null,
): MemoryPressureLevel {
  if (
    usedPercent >= HIGH_MEMORY_CRITICAL_PERCENT ||
    (psiSomeAvg10 !== null && psiSomeAvg10 !== undefined && psiSomeAvg10 >= 25)
  ) {
    return "critical";
  }
  if (
    usedPercent >= HIGH_MEMORY_WARNING_PERCENT ||
    (psiSomeAvg10 !== null && psiSomeAvg10 !== undefined && psiSomeAvg10 >= 5)
  ) {
    return "warning";
  }
  return "normal";
}

function runCommandText(
  command: string,
  args: readonly string[],
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      command,
      [...args],
      {
        encoding: "utf8",
        timeout: timeoutMs,
        maxBuffer: MAX_PROBE_BUFFER_BYTES,
        env: { ...process.env, LC_ALL: "C", LANG: "C" },
      },
      (error, stdout) => {
        if (error !== null) {
          resolve(null);
          return;
        }
        resolve(stdout);
      },
    );
  });
}

export async function readMemoryPressureReading(
  platform: NodeJS.Platform = process.platform,
  native: { memory: number; available: number } | null = null,
): Promise<MemoryPressureReading> {
  const totalBytes = native?.memory ?? Math.max(1, totalmem());

  if (platform === "linux") {
    const [meminfo, cgroup] = await Promise.all([
      native === null ? readFileSafe("/proc/meminfo") : null,
      readCgroupMemoryState(),
    ]);
    const systemAvailable =
      native?.available ??
      (meminfo === null ? null : parseLinuxMeminfoAvailableBytes(meminfo)) ??
      freemem();
    const effectiveTotalBytes =
      cgroup !== null ? Math.min(totalBytes, cgroup.maxBytes) : totalBytes;
    const availableBytes = Math.min(
      effectiveTotalBytes,
      Math.max(
        0,
        cgroup !== null
          ? Math.min(
              systemAvailable,
              cgroup.hardHeadroomBytes + cgroup.reclaimableBytes,
            )
          : systemAvailable,
      ),
    );
    const usedPercent = Math.min(
      100,
      Math.max(
        0,
        Math.round(
          ((effectiveTotalBytes - availableBytes) / effectiveTotalBytes) * 100,
        ),
      ),
    );
    return {
      effectiveTotalBytes,
      availableBytes,
      pressure: deriveMemoryPressureFromPercent(
        usedPercent,
        cgroup?.psiSomeAvg10 ?? null,
      ),
    };
  }

  if (platform === "darwin") {
    const [vmStatOut, pressureOut] = await Promise.all([
      runCommandText("vm_stat", []),
      runCommandText("sysctl", ["-n", "kern.memorystatus_vm_pressure_level"]),
    ]);
    const parsedAvailable =
      vmStatOut === null ? null : parseDarwinAvailableMemoryBytes(vmStatOut);
    const availableBytes = Math.min(
      totalBytes,
      Math.max(
        0,
        parsedAvailable !== null
          ? Math.max(parsedAvailable, freemem())
          : freemem(),
      ),
    );
    const usedPercent = Math.min(
      100,
      Math.max(
        0,
        Math.round(((totalBytes - availableBytes) / totalBytes) * 100),
      ),
    );
    const darwinPressure =
      pressureOut === null ? null : parseDarwinPressureLevel(pressureOut);
    return {
      effectiveTotalBytes: totalBytes,
      availableBytes,
      pressure: darwinPressure ?? deriveMemoryPressureFromPercent(usedPercent),
    };
  }

  const availableBytes = Math.min(totalBytes, Math.max(0, freemem()));
  const usedPercent = Math.min(
    100,
    Math.max(0, Math.round(((totalBytes - availableBytes) / totalBytes) * 100)),
  );
  return {
    effectiveTotalBytes: totalBytes,
    availableBytes,
    pressure: deriveMemoryPressureFromPercent(usedPercent),
  };
}

export async function readDiskSnapshot(
  directory: string,
): Promise<MachineDiskSnapshot | null> {
  try {
    const stats = await statfs(directory);
    const totalBytes = stats.blocks * stats.bsize;
    const freeBytes = stats.bavail * stats.bsize;
    if (
      !Number.isFinite(totalBytes) ||
      totalBytes <= 0 ||
      !Number.isFinite(freeBytes) ||
      freeBytes < 0
    ) {
      return null;
    }
    const clampedFree = Math.min(totalBytes, freeBytes);
    const usedPercent = Math.min(
      100,
      Math.max(0, Math.round(((totalBytes - clampedFree) / totalBytes) * 100)),
    );
    return {
      freeBytes: clampedFree,
      totalBytes,
      usedPercent,
    };
  } catch {
    return null;
  }
}
