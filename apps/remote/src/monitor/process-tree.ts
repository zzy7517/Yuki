/**
 * Process-tree ownership attribution and Linux cgroup v2 per-session accounting.
 *
 * Attributes each live process to at most one session root via:
 * 1. Direct root PID match
 * 2. POSIX process group ID match (`processGroupId`)
 * 3. Ancestor chain walk with PID-reuse guard (`parent.startedAtMs <= child.startedAtMs`)
 */
import { sessionCounters } from "@yuki/native";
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

// One contiguous numeric copy. Strings, session IDs and process names stay
// in the host. The ABI is declared in native/core/sysmon.blood.
function table(
  entries: readonly ProcessTableEntry[],
  extra: number,
): BigUint64Array {
  const data = new BigUint64Array(1 + 6 * entries.length + extra);
  data[0] = BigInt(entries.length);
  let at = 1;
  for (const row of entries) {
    data[at++] = BigInt(row.pid);
    data[at++] = BigInt(row.parentPid);
    data[at++] = BigInt(row.processGroupId ?? 0);
    data[at++] = BigInt(row.startedAtMs);
    data[at++] = BigInt(row.cpuTimeMicros);
    data[at++] = BigInt(row.memoryBytes);
  }
  return data;
}

export function aggregateProcessTreeUsage(
  entries: readonly ProcessTableEntry[],
  roots: readonly ProcessTreeRootSet[],
): Map<string, ProcessTreeAggregate> {
  const size = roots.reduce((sum, root) => sum + 3 + root.rootPids.length, 0);
  const data = table(entries, size);
  let at = data.length - size;
  for (const root of roots) {
    at += 2;
    data[at++] = BigInt(root.rootPids.length);
    for (const pid of root.rootPids) {
      data[at++] = pidWord(pid);
    }
  }
  const rows = sessionCounters(data, 0, roots.length);
  return new Map(
    roots.map(({ sessionId }, i) => [
      sessionId,
      {
        processCount: Number(rows[i * 4 + 1]),
        cpuTimeMicros: Number(rows[i * 4 + 2]),
        memoryBytes: Number(rows[i * 4 + 3]),
      },
    ]),
  );
}

function pidWord(pid: number | undefined): bigint {
  return pid !== undefined && Number.isSafeInteger(pid) && pid > 1
    ? BigInt(pid)
    : 0n;
}
export function resolveSessionRoots(
  entries: readonly ProcessTableEntry[],
  queries: readonly {
    readonly shimPid?: number | undefined;
    readonly shimPpid?: number | undefined;
  }[],
  daemonPid: number,
): (number | null)[] {
  const data = table(entries, 3 * queries.length);
  let at = data.length - 3 * queries.length;
  for (const query of queries) {
    data[at++] = pidWord(query.shimPid);
    data[at++] = pidWord(query.shimPpid);
    at++;
  }
  const rows = sessionCounters(data, daemonPid, queries.length);
  return queries.map((_, i) => {
    const root = Number(rows[i * 4]);
    return root > 1 ? root : null;
  });
}
export function resolveSessionRootPid(
  entries: readonly ProcessTableEntry[],
  shimPid: number | undefined,
  shimPpid: number | undefined,
  daemonPid: number,
): number | null {
  return (
    resolveSessionRoots(entries, [{ shimPid, shimPpid }], daemonPid)[0] ?? null
  );
}

export function parseCgroupCpuUsageUsec(raw: string): number | null {
  const match = /^usage_usec\s+(\d+)$/mu.exec(raw);
  if (match?.[1] === undefined) {
    return null;
  }
  const value = Number(match[1]);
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
  const memoryBytes = memRaw.trim() === "" ? Number.NaN : Number(memRaw);
  if (!Number.isFinite(memoryBytes) || memoryBytes < 0) {
    return null;
  }

  const cpuTimeMicros =
    cpuRaw === null ? null : parseCgroupCpuUsageUsec(cpuRaw);

  const parsedPids =
    pidsRaw === null || pidsRaw.trim() === "" ? Number.NaN : Number(pidsRaw);
  const processCount =
    Number.isFinite(parsedPids) && parsedPids >= 0 ? parsedPids : null;

  return { memoryBytes, cpuTimeMicros, processCount };
}
