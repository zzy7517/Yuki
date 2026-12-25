/**
 * Lightweight machine and active-session resource monitoring contracts.
 *
 * Layer 1 (`MachineResourcesView`): low-frequency CPU, reclaim-aware memory (with platform
 * pressure signal), and data/workspace volume disk snapshot attached to `MachineView` and
 * `SshHostView` while a machine is online.
 *
 * Layer 2 (`MachineResourcesResult`): on-demand machine + active session process-tree snapshot
 * returned by `machines.resources` for local and SSH machines.
 */

export type MemoryPressureLevel = "normal" | "warning" | "critical";

export interface MachineCpuSnapshot {
  /** Logical CPU core count (>= 1). */
  readonly logicalCores: number;
  /**
   * Used logical cores over the sampling window (e.g. 1.5 = 150% across cores; max ≈ `logicalCores`),
   * or null before two consecutive CPU time samples exist.
   */
  readonly usedCores: number | null;
  /** Whole-machine CPU utilization percentage (0..100), normalized by `logicalCores`. */
  readonly percent: number | null;
  /** 1-minute POSIX load average when available (null on Windows). */
  readonly loadAvg1m?: number | null;
}

export interface MachineMemorySnapshot {
  /** Used memory in bytes (`totalBytes - availableBytes`), reclaim-aware. */
  readonly usedBytes: number;
  /** Effective memory limit in bytes (`min(os.totalmem(), cgroup memory.max)`). */
  readonly totalBytes: number;
  /** Reclaim-aware available headroom in bytes. */
  readonly availableBytes: number;
  /** Used share of effective total (0..100). */
  readonly usedPercent: number;
  /** Platform memory pressure signal when available (macOS jetsam, Linux cgroup PSI/ratio). */
  readonly pressure?: MemoryPressureLevel | null;
}

export interface MachineDiskSnapshot {
  /** Available bytes for non-root users on the data/workspace volume (`bavail * bsize`). */
  readonly freeBytes: number;
  /** Total volume capacity in bytes (`blocks * bsize`). */
  readonly totalBytes: number;
  /** Used share of total volume capacity (0..100). */
  readonly usedPercent: number;
}

export interface MachineResourcesView {
  /** Epoch milliseconds when this snapshot was sampled. */
  readonly sampledAt: number;
  readonly cpu: MachineCpuSnapshot;
  readonly memory: MachineMemorySnapshot;
  /** Omitted or null when volume stats are unavailable or not yet sampled. */
  readonly disk?: MachineDiskSnapshot | null;
}

export type SessionMemoryKind =
  | "cgroup-current"
  | "physical-footprint-sum"
  | "rss-sum"
  | "working-set-sum"
  | "unavailable";

export type SessionMeasurementQuality =
  | "exact-cgroup"
  | "estimated-tree"
  | "oar-rss"
  | "unavailable";

export interface MachineSessionResourceView {
  readonly sessionId: string;
  readonly runtimeId: string;
  readonly agentId?: string | null;
  readonly agentName?: string | null;
  readonly taskId?: string | null;
  readonly taskNumber?: number | null;
  readonly taskTitle?: string | null;
  readonly conversationId?: string | null;
  readonly conversationTitle?: string | null;
  readonly cwd?: string | null;
  readonly running: boolean;
  readonly startedAt: number;
  /** Current resident / physical-footprint / cgroup memory in bytes, or null when unavailable. */
  readonly memoryBytes: number | null;
  /** Logical CPU cores consumed over the last sample window (1.0 = 100% of one core). */
  readonly cpuCores: number | null;
  /** Share of whole-machine CPU capacity (0..100). */
  readonly cpuPercentOfMachine: number | null;
  /** Number of processes attributed to this session's tree, or null when unavailable. */
  readonly processCount: number | null;
  readonly memoryKind: SessionMemoryKind;
  readonly quality: SessionMeasurementQuality;
  /** True when the runtime shares one OS process across multiple sessions. */
  readonly shared?: boolean;
}

export interface MachineResourcesResult {
  readonly machineId: string;
  readonly sampledAt: number;
  readonly platform: string | null;
  /** Fresh machine-level CPU / memory / disk snapshot, or null when offline/unsupported. */
  readonly machine: MachineResourcesView | null;
  /** Whether active session process-tree reporting is supported by this machine. */
  readonly sessionsSupported: boolean;
  /** Active sessions ordered by running state first, then memory descending, capped by the sampler. */
  readonly sessions: readonly MachineSessionResourceView[];
  readonly sessionsTruncated: boolean;
  readonly totalLiveSessions: number;
  readonly warnings: readonly string[];
}

export interface MachinesArgs {
  resources: { readonly machineId: string };
}

export interface MachinesResults {
  resources: MachineResourcesResult;
}
