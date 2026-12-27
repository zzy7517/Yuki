/**
 * Process-tree ownership attribution and Linux cgroup v2 per-session accounting.
 *
 * Attributes each live process to at most one session root via:
 * 1. Direct root PID match
 * 2. POSIX process group ID match (`processGroupId`)
 * 3. Ancestor chain walk with PID-reuse guard (`parent.startedAtMs <= child.startedAtMs`)
 */
import type { ProcessTableEntry } from "./process-table";
import { parseSelfCgroupV2Path, readFileSafe } from "./system-probes";

export interface ProcessTreeRootSet {
  readonly sessionId: string;
  readonly rootPids: readonly number[];
}

export interface ProcessTreeAggregate {
  memoryBytes: number;
  cpuTimeMicros: number;
  processCount: number;
}

export interface CgroupSessionReading {
  readonly memoryBytes: number;
  readonly cpuTimeMicros: number | null;
  readonly processCount: number | null;
}

export function aggregateProcessTreeUsage(
  entries: readonly ProcessTableEntry[],
  roots: readonly ProcessTreeRootSet[],
): Map<string, ProcessTreeAggregate> {
  const aggregates = new Map<string, ProcessTreeAggregate>();
  for (const rootSet of roots) {
    aggregates.set(rootSet.sessionId, {
      memoryBytes: 0,
      cpuTimeMicros: 0,
      processCount: 0,
    });
  }

  const entryByPid = new Map(entries.map((entry) => [entry.pid, entry]));
  const ownerByRootPid = new Map<number, string>();
  for (const rootSet of roots) {
    for (const pid of rootSet.rootPids) {
      if (pid > 1 && !ownerByRootPid.has(pid)) {
        ownerByRootPid.set(pid, rootSet.sessionId);
      }
    }
  }

  for (const entry of entries) {
    const owner = resolveOwner(entry, entryByPid, ownerByRootPid);
    if (owner === null) {
      continue;
    }
    const aggregate = aggregates.get(owner);
    if (aggregate === undefined) {
      continue;
    }
    aggregate.memoryBytes += entry.memoryBytes;
    aggregate.cpuTimeMicros += entry.cpuTimeMicros;
    aggregate.processCount += 1;
  }

  return aggregates;
}

function resolveOwner(
  entry: ProcessTableEntry,
  entryByPid: ReadonlyMap<number, ProcessTableEntry>,
  ownerByRootPid: ReadonlyMap<number, string>,
): string | null {
  const direct = ownerByRootPid.get(entry.pid);
  if (direct !== undefined) {
    return direct;
  }
  if (entry.processGroupId !== null) {
    const groupOwner = ownerByRootPid.get(entry.processGroupId);
    if (groupOwner !== undefined) {
      return groupOwner;
    }
  }

  const seen = new Set<number>([entry.pid]);
  let child = entry;
  while (child.parentPid > 1 && !seen.has(child.parentPid)) {
    seen.add(child.parentPid);
    const parent = entryByPid.get(child.parentPid);
    if (parent === undefined || parent.startedAtMs > child.startedAtMs) {
      return null;
    }
    const parentOwner = ownerByRootPid.get(parent.pid);
    if (parentOwner !== undefined) {
      return parentOwner;
    }
    child = parent;
  }
  return null;
}

/**
 * Given a session's MCP shim `(shimPid, shimPpid)` and the daemon's own PID, walk upward in
 * the process table to locate the runtime root process directly spawned under `daemonPid`.
 *
 * Never returns `daemonPid` or PID <= 1 so the daemon itself is never attributed to a session.
 */
export function resolveSessionRootPid(
  entries: readonly ProcessTableEntry[],
  shimPid: number | undefined,
  shimPpid: number | undefined,
  daemonPid: number,
): number | null {
  const entryByPid = new Map(entries.map((entry) => [entry.pid, entry]));
  const startPid =
    shimPpid !== undefined && shimPpid > 1 && shimPpid !== daemonPid
      ? shimPpid
      : shimPid !== undefined && shimPid > 1 && shimPid !== daemonPid
        ? (entryByPid.get(shimPid)?.parentPid ?? null)
        : null;

  if (startPid === null || startPid <= 1 || startPid === daemonPid) {
    return null;
  }

  let current = entryByPid.get(startPid);
  if (current === undefined) {
    return null;
  }

  const seen = new Set<number>([current.pid]);
  while (current.parentPid > 1 && current.parentPid !== daemonPid) {
    if (seen.has(current.parentPid)) {
      break;
    }
    seen.add(current.parentPid);
    const parent = entryByPid.get(current.parentPid);
    if (parent === undefined || parent.startedAtMs > current.startedAtMs) {
      break;
    }
    current = parent;
  }

  if (current.pid <= 1 || current.pid === daemonPid) {
    return null;
  }
  return current.pid;
}

export function parseCgroupCpuUsageUsec(raw: string): number | null {
  const match = /^usage_usec\s+(\d+)$/mu.exec(raw);
  if (match?.[1] === undefined) {
    return null;
  }
  const value = Number.parseInt(match[1], 10);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Read exact Linux cgroup v2 accounting for a session root PID when it runs inside a
 * dedicated cgroup distinct from the daemon's own cgroup.
 */
export async function readCgroupSessionUsage(
  rootPid: number,
  daemonCgroupPath: string | null,
  options?: {
    readonly readText?: (
      path: string,
    ) => Promise<string | null> | string | null;
    readonly procRoot?: string;
    readonly cgroupRoot?: string;
  },
): Promise<CgroupSessionReading | null> {
  if (rootPid <= 1) {
    return null;
  }
  const readText = options?.readText ?? readFileSafe;
  const procRoot = options?.procRoot ?? "/proc";
  const cgroupRoot = options?.cgroupRoot ?? "/sys/fs/cgroup";

  const rawCgroup = await readText(`${procRoot}/${String(rootPid)}/cgroup`);
  if (rawCgroup === null) {
    return null;
  }
  const sessionCgroupPath = parseSelfCgroupV2Path(rawCgroup);
  if (
    sessionCgroupPath === null ||
    sessionCgroupPath === "/" ||
    sessionCgroupPath === daemonCgroupPath
  ) {
    return null;
  }

  const prefix = `${cgroupRoot}${sessionCgroupPath}`;
  const [memRaw, cpuRaw, pidsRaw] = await Promise.all([
    readText(`${prefix}/memory.current`),
    readText(`${prefix}/cpu.stat`),
    readText(`${prefix}/pids.current`),
  ]);
  if (memRaw === null) {
    return null;
  }
  const memoryBytes = Number.parseInt(memRaw.trim(), 10);
  if (!Number.isFinite(memoryBytes) || memoryBytes < 0) {
    return null;
  }

  const cpuTimeMicros =
    cpuRaw === null ? null : parseCgroupCpuUsageUsec(cpuRaw);

  const parsedPids =
    pidsRaw === null ? Number.NaN : Number.parseInt(pidsRaw.trim(), 10);
  const processCount =
    Number.isFinite(parsedPids) && parsedPids >= 0 ? parsedPids : null;

  return { memoryBytes, cpuTimeMicros, processCount };
}
