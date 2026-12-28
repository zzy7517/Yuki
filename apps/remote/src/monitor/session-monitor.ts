/**
 * On-demand session & machine resource aggregator (`SessionResourceMonitor`).
 *
 * Combines:
 * 1. `MachinePresenceResourceSampler` for whole-machine CPU / memory / disk
 * 2. Per-session process-tree / Linux cgroup v2 / macOS physical-footprint accounting
 * 3. Graceful fallback to OAR's `session.resources()` (RSS + process count) when no PID
 *    or process-table reading is available
 *
 * All probes are strictly timeout-bounded, concurrency-limited, and fail-open so resource
 * inspection never interferes with running tasks or sessions.
 */
import type {
  SessionMeasurementQuality,
  SessionMemoryKind,
} from "@yuki/client-contracts";
import type {
  RemoteMachineResourceSnapshot,
  RemoteSessionResourceEntry,
} from "@yuki/remote-protocol";
import process from "node:process";
import type { MachinePresenceResourceSampler } from "./machine-resources";
import { nativeSessions, type NativeUsage } from "./native";
import { readProcessTable, type ProcessTableSnapshot } from "./process-table";
import {
  aggregateProcessTreeUsage,
  readCgroupSessionUsage,
  resolveSessionRootPid,
  type CgroupSessionReading,
} from "./process-tree";
import { parseSelfCgroupV2Path, readFileSafe } from "./system-probes";

export type {
  RemoteMachineResourceSnapshot,
  RemoteSessionResourceEntry,
} from "@yuki/remote-protocol";

export const MAX_SESSION_RESOURCE_ROWS = 50;
const OAR_FALLBACK_TIMEOUT_MS = 1500;
const OAR_FALLBACK_CONCURRENCY = 4;

export interface MonitoredSessionInput {
  readonly sessionId: string;
  readonly hostId: string;
  readonly runtimeId: string;
  readonly cwd: string | null;
  readonly running: boolean;
  readonly startedAt: number;
  readonly shared?: boolean;
  /** Explicit root PIDs if known. */
  readonly rootPids?: readonly number[];
  /** MCP shim PID/PPID observed by the daemon, used to trace the runtime root PID. */
  readonly shimPid?: number;
  readonly shimPpid?: number;
  /** OAR fallback reader (`session.resources()`). */
  readonly readOarResources?: () => Promise<{
    readonly rss: number;
    readonly processes: number;
    readonly scope?: "shared_process";
  } | null>;
}

export interface SessionResourceMonitorDeps {
  readonly sampler: MachinePresenceResourceSampler;
  readonly listSessions: () => readonly MonitoredSessionInput[];
  readonly platform?: NodeJS.Platform;
  readonly ownPid?: number;
  readonly now?: () => number;
  readonly maxSessions?: number;
  readonly readProcessTable?: () => Promise<ProcessTableSnapshot>;
  readonly readDaemonCgroupPath?: () => Promise<string | null> | string | null;
  readonly readCgroupSession?: (
    rootPid: number,
    daemonCgroupPath: string | null,
  ) => Promise<CgroupSessionReading | null> | CgroupSessionReading | null;
  readonly readOwnMemoryBytes?: () => number;
  readonly readOwnCpuTimeMicros?: () => number;
}

interface CpuBaseline {
  readonly sampledAtMs: number;
  readonly cpuTimeMicros: number;
}

async function defaultReadDaemonCgroupPath(
  platform: NodeJS.Platform,
): Promise<string | null> {
  if (platform !== "linux") {
    return null;
  }
  const raw = await readFileSafe("/proc/self/cgroup");
  return raw === null ? null : parseSelfCgroupV2Path(raw);
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          resolve(null);
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } catch {
    return null;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = Array.from<R>({ length: items.length });
  let nextIndex = 0;
  const run = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const current = nextIndex;
      nextIndex += 1;
      results[current] = await worker(items[current]!);
    }
  };
  const workers = Array.from(
    { length: Math.min(Math.max(1, limit), items.length) },
    () => run(),
  );
  await Promise.all(workers);
  return results;
}

function computeCpuCores(
  currentCpuMicros: number | null,
  baseline: CpuBaseline | undefined,
  sampledAtMs: number,
): number | null {
  if (currentCpuMicros === null || baseline === undefined) {
    return null;
  }
  const windowMs = sampledAtMs - baseline.sampledAtMs;
  if (windowMs <= 0 || currentCpuMicros < baseline.cpuTimeMicros) {
    return null;
  }
  const cores = (currentCpuMicros - baseline.cpuTimeMicros) / (windowMs * 1000);
  return Number.isFinite(cores) && cores >= 0
    ? Math.round(cores * 100) / 100
    : null;
}

export function compareSessionResources(
  a: Pick<
    RemoteSessionResourceEntry,
    "running" | "memoryBytes" | "cpuCores" | "startedAt"
  >,
  b: Pick<
    RemoteSessionResourceEntry,
    "running" | "memoryBytes" | "cpuCores" | "startedAt"
  >,
): number {
  if (a.running !== b.running) {
    return a.running ? -1 : 1;
  }
  const memDiff = (b.memoryBytes ?? -1) - (a.memoryBytes ?? -1);
  if (memDiff !== 0) {
    return memDiff;
  }
  const cpuDiff = (b.cpuCores ?? -1) - (a.cpuCores ?? -1);
  if (cpuDiff !== 0) {
    return cpuDiff;
  }
  return b.startedAt - a.startedAt;
}

export class SessionResourceMonitor {
  readonly #sampler: MachinePresenceResourceSampler;
  readonly #listSessions: () => readonly MonitoredSessionInput[];
  readonly #platform: NodeJS.Platform;
  readonly #ownPid: number;
  readonly #now: () => number;
  readonly #maxSessions: number;
  readonly #readProcessTable: SessionResourceMonitorDeps["readProcessTable"];
  readonly #readDaemonCgroupPath: () => Promise<string | null> | string | null;
  readonly #readCgroupSession: (
    rootPid: number,
    daemonCgroupPath: string | null,
  ) => Promise<CgroupSessionReading | null> | CgroupSessionReading | null;
  readonly #readOwnMemoryBytes: () => number;
  readonly #readOwnCpuTimeMicros: () => number;

  readonly #sessionBaselines = new Map<string, CpuBaseline>();
  #daemonBaseline: CpuBaseline | null = null;
  #inFlight: Promise<RemoteMachineResourceSnapshot> | null = null;

  constructor(deps: SessionResourceMonitorDeps) {
    this.#sampler = deps.sampler;
    this.#listSessions = deps.listSessions;
    this.#platform = deps.platform ?? process.platform;
    this.#ownPid = deps.ownPid ?? process.pid;
    this.#now = deps.now ?? ((): number => Date.now());
    this.#maxSessions = deps.maxSessions ?? MAX_SESSION_RESOURCE_ROWS;
    this.#readProcessTable = deps.readProcessTable;
    this.#readDaemonCgroupPath =
      deps.readDaemonCgroupPath ??
      defaultReadDaemonCgroupPath.bind(null, this.#platform);
    this.#readCgroupSession = deps.readCgroupSession ?? readCgroupSessionUsage;
    this.#readOwnMemoryBytes =
      deps.readOwnMemoryBytes ?? ((): number => process.memoryUsage.rss());
    this.#readOwnCpuTimeMicros =
      deps.readOwnCpuTimeMicros ??
      ((): number => {
        const usage = process.cpuUsage();
        return usage.user + usage.system;
      });
  }

  /** Deduplicated on-demand snapshot of machine + active session resources. */
  async sample(): Promise<RemoteMachineResourceSnapshot> {
    if (this.#inFlight !== null) {
      return this.#inFlight;
    }
    const run = this.#sampleNow();
    this.#inFlight = run;
    try {
      return await run;
    } finally {
      if (this.#inFlight === run) {
        this.#inFlight = null;
      }
    }
  }

  async #sampleNow(): Promise<RemoteMachineResourceSnapshot> {
    const sampledAt = this.#now();
    const machine = await this.#sampler.warm();
    const logicalCores = Math.max(1, machine.cpu.logicalCores);
    const sessions = this.#listSessions();
    const warnings: string[] = [];

    // Prune baselines for sessions that are no longer live.
    const liveIds = new Set(sessions.map((one) => one.sessionId));
    for (const id of this.#sessionBaselines.keys()) {
      if (!liveIds.has(id)) {
        this.#sessionBaselines.delete(id);
      }
    }

    const needsProcessTable = sessions.some(
      (one) =>
        (one.rootPids !== undefined && one.rootPids.length > 0) ||
        one.shimPid !== undefined ||
        one.shimPpid !== undefined,
    );

    let processTable: ProcessTableSnapshot | null = null;
    let native: Map<string, NativeUsage> | null = null;
    if (
      needsProcessTable &&
      this.#platform === "linux" &&
      this.#readProcessTable === undefined
    ) {
      try {
        native = await nativeSessions(sessions, this.#ownPid);
      } catch {
        warnings.push("native_sysmon_unavailable");
      }
    }
    if (needsProcessTable && native === null) {
      try {
        processTable = await (this.#readProcessTable?.() ??
          readProcessTable(this.#platform));
        warnings.push(...processTable.warnings);
      } catch {
        warnings.push("process_table_unavailable");
      }
    }

    // Resolve root PIDs per session and detect any shared root PIDs.
    const resolvedRoots = new Map<string, number[]>();
    const rootPidOwners = new Map<number, number>();
    for (const session of sessions) {
      const roots: number[] = [];
      if (session.rootPids !== undefined) {
        for (const pid of session.rootPids) {
          if (pid > 1 && pid !== this.#ownPid && !roots.includes(pid)) {
            roots.push(pid);
          }
        }
      }
      const nativeRoot = native?.get(session.sessionId)?.root;
      if (roots.length === 0 && nativeRoot !== undefined && nativeRoot > 1) {
        roots.push(nativeRoot);
      }
      if (
        roots.length === 0 &&
        processTable !== null &&
        (session.shimPid !== undefined || session.shimPpid !== undefined)
      ) {
        const resolved = resolveSessionRootPid(
          processTable.entries,
          session.shimPid,
          session.shimPpid,
          this.#ownPid,
        );
        if (resolved !== null) {
          roots.push(resolved);
        }
      }
      if (roots.length > 0) {
        resolvedRoots.set(session.sessionId, roots);
        for (const pid of roots) {
          rootPidOwners.set(pid, (rootPidOwners.get(pid) ?? 0) + 1);
        }
      }
    }

    // On Linux, try exact cgroup v2 accounting first for sessions running in their own cgroup.
    const daemonCgroupPath =
      this.#platform === "linux" && resolvedRoots.size > 0
        ? await this.#readDaemonCgroupPath()
        : null;
    const cgroupReadings = new Map<string, CgroupSessionReading>();
    if (this.#platform === "linux") {
      const singleRootEntries = [...resolvedRoots.entries()].filter(
        ([, roots]) => roots.length === 1,
      );
      await mapBounded(
        singleRootEntries,
        OAR_FALLBACK_CONCURRENCY,
        async ([sessionId, roots]) => {
          const reading = await this.#readCgroupSession(
            roots[0]!,
            daemonCgroupPath,
          );
          if (reading !== null) {
            cgroupReadings.set(sessionId, reading);
          }
        },
      );
    }

    // Aggregate process tree usage for sessions with resolved roots not covered by cgroup.
    const treeRoots = [...resolvedRoots.entries()]
      .filter(([sessionId]) => !cgroupReadings.has(sessionId))
      .map(([sessionId, rootPids]) => ({ sessionId, rootPids }));
    const treeUsage =
      processTable !== null && treeRoots.length > 0
        ? aggregateProcessTreeUsage(processTable.entries, treeRoots)
        : new Map<
            string,
            { memoryBytes: number; cpuTimeMicros: number; processCount: number }
          >();

    const entries = await mapBounded(
      sessions,
      OAR_FALLBACK_CONCURRENCY,
      async (session): Promise<RemoteSessionResourceEntry> => {
        const roots = resolvedRoots.get(session.sessionId);
        const sharedRoot =
          session.shared === true ||
          (roots !== undefined &&
            roots.some((pid) => (rootPidOwners.get(pid) ?? 0) > 1));

        let memoryBytes: number | null = null;
        let cpuTimeMicros: number | null = null;
        let processCount: number | null = null;
        let memoryKind: SessionMemoryKind = "unavailable";
        let quality: SessionMeasurementQuality = "unavailable";
        let shared = sharedRoot;

        const cgroup = cgroupReadings.get(session.sessionId);
        const tree =
          native?.get(session.sessionId) ?? treeUsage.get(session.sessionId);

        if (cgroup !== undefined) {
          memoryBytes = cgroup.memoryBytes;
          cpuTimeMicros = cgroup.cpuTimeMicros;
          processCount = cgroup.processCount;
          memoryKind = "cgroup-current";
          quality = "exact-cgroup";
        } else if (
          tree !== undefined &&
          tree.processCount > 0 &&
          (native !== null || processTable !== null)
        ) {
          memoryBytes = tree.memoryBytes;
          cpuTimeMicros = tree.cpuTimeMicros;
          processCount = tree.processCount;
          memoryKind = processTable?.memoryKind ?? "rss-sum";
          quality = "estimated-tree";
        } else if (session.readOarResources !== undefined) {
          const oar = await withTimeout(
            session.readOarResources(),
            OAR_FALLBACK_TIMEOUT_MS,
          );
          if (oar !== null) {
            memoryBytes = oar.rss;
            processCount = oar.processes;
            memoryKind = "rss-sum";
            quality = "oar-rss";
            if (oar.scope === "shared_process") {
              shared = true;
            }
          }
        }

        const baseline = this.#sessionBaselines.get(session.sessionId);
        const cpuCores = computeCpuCores(cpuTimeMicros, baseline, sampledAt);
        if (cpuTimeMicros !== null) {
          this.#sessionBaselines.set(session.sessionId, {
            sampledAtMs: sampledAt,
            cpuTimeMicros,
          });
        } else {
          this.#sessionBaselines.delete(session.sessionId);
        }

        const cpuPercentOfMachine =
          cpuCores === null
            ? null
            : Math.min(
                100,
                Math.max(0, Math.round((cpuCores / logicalCores) * 100)),
              );

        return {
          sessionId: session.sessionId,
          hostId: session.hostId,
          runtimeId: session.runtimeId,
          cwd: session.cwd,
          running: session.running,
          startedAt: session.startedAt,
          memoryBytes,
          cpuCores,
          cpuPercentOfMachine,
          processCount,
          memoryKind,
          quality,
          ...(shared ? { shared: true } : {}),
        };
      },
    );

    entries.sort(compareSessionResources);
    const sessionsTruncated = entries.length > this.#maxSessions;
    const visible = entries.slice(0, this.#maxSessions);

    const ownCpuMicros = this.#readOwnCpuTimeMicros();
    const ownCpuCores = computeCpuCores(
      ownCpuMicros,
      this.#daemonBaseline ?? undefined,
      sampledAt,
    );
    this.#daemonBaseline = {
      sampledAtMs: sampledAt,
      cpuTimeMicros: ownCpuMicros,
    };

    return {
      sampledAt,
      platform: this.#platform,
      machine,
      daemon: {
        memoryBytes: this.#readOwnMemoryBytes(),
        cpuCores: ownCpuCores,
      },
      sessions: visible,
      sessionsTruncated,
      totalLiveSessions: sessions.length,
      warnings,
    };
  }
}
