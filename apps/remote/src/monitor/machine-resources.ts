/**
 * Low-frequency, non-blocking machine resource sampler (`MachinePresenceResourceSampler`).
 *
 * `read()` is strictly synchronous and never blocks the host/daemon event loop:
 * - CPU utilization is derived from the delta between consecutive `os.cpus()` reads.
 * - Reclaim-aware memory (Linux `/proc/meminfo` + cgroup v2, macOS `vm_stat` + jetsam pressure)
 *   refreshes asynchronously in the background at most once per `memoryRefreshMs` (default 30s).
 * - Volume free/total disk space refreshes asynchronously at most once per `diskRefreshMs`
 *   (default 60s).
 * - Failed probes preserve the last valid cached reading rather than fabricating zeroes.
 */
import type {
  MachineDiskSnapshot,
  MachineResourcesView,
  MemoryPressureLevel,
} from "@yuki/client-contracts";
import { freemem, totalmem } from "node:os";
import process from "node:process";
import { nativeMachine } from "./native";
import {
  deriveMemoryPressureFromPercent,
  readDeviceCpuSample,
  readDiskSnapshot,
  readLoadAvg1m,
  readMemoryPressureReading,
  toDeviceCpuCores,
  type DeviceCpuTimeSample,
  type MemoryPressureReading,
} from "./system-probes";

export const DEFAULT_MEMORY_REFRESH_MS = 30_000;
export const DEFAULT_DISK_REFRESH_MS = 60_000;
export const DEFAULT_MIN_CPU_WINDOW_MS = 1000;

export interface MachineResourceSamplerDeps {
  readonly now?: () => number;
  readonly platform?: NodeJS.Platform;
  readonly diskPath?: string;
  readonly readCpu?: () => {
    sample: DeviceCpuTimeSample;
    logicalCores: number;
  };
  readonly readLoadAvg1m?: () => number | null;
  readonly readFallbackMemory?: () => {
    totalBytes: number;
    freeBytes: number;
  };
  readonly readMemoryPressure?: () => Promise<MemoryPressureReading>;
  readonly readDisk?: (path: string) => Promise<MachineDiskSnapshot | null>;
  readonly memoryRefreshMs?: number;
  readonly diskRefreshMs?: number;
  /** Minimum elapsed ms before advancing the CPU delta window (prevents jiffy quantization spikes). */
  readonly minCpuWindowMs?: number;
}

export class MachinePresenceResourceSampler {
  readonly #now: () => number;
  readonly #diskPath: string | undefined;
  readonly #readCpu: () => {
    sample: DeviceCpuTimeSample;
    logicalCores: number;
  };
  readonly #readLoadAvg1m: () => number | null;
  readonly #readFallbackMemory: () => { totalBytes: number; freeBytes: number };
  readonly #readMemoryPressure: () => Promise<MemoryPressureReading>;
  readonly #readDisk: (path: string) => Promise<MachineDiskSnapshot | null>;
  readonly #memoryRefreshMs: number;
  readonly #diskRefreshMs: number;
  readonly #minCpuWindowMs: number;

  #freshCpu: {
    sample: DeviceCpuTimeSample;
    logicalCores: number;
    atMs: number;
  } | null = null;
  #cpuBaseline: { sample: DeviceCpuTimeSample; atMs: number } | null = null;
  #lastCpu: { usedCores: number | null; percent: number | null } = {
    usedCores: null,
    percent: null,
  };
  #cachedMemory: {
    reading: MemoryPressureReading;
    atMs: number;
  } | null = null;
  #memoryInFlight: Promise<void> | null = null;
  #cachedDisk: {
    snapshot: MachineDiskSnapshot;
    atMs: number;
  } | null = null;
  #diskInFlight: Promise<void> | null = null;

  constructor(deps: MachineResourceSamplerDeps = {}) {
    const platform = deps.platform ?? process.platform;
    this.#now = deps.now ?? ((): number => Date.now());
    this.#diskPath = deps.diskPath;
    this.#readCpu = deps.readCpu ?? readDeviceCpuSample;
    this.#readLoadAvg1m =
      deps.readLoadAvg1m ?? ((): number | null => readLoadAvg1m(platform));
    this.#readFallbackMemory =
      deps.readFallbackMemory ??
      ((): { totalBytes: number; freeBytes: number } => ({
        totalBytes: totalmem(),
        freeBytes: freemem(),
      }));
    this.#readMemoryPressure =
      deps.readMemoryPressure ??
      (async (): Promise<MemoryPressureReading> => {
        // Sample both counters on the asynchronous memory refresh. Synchronous
        // heartbeats between refreshes use the same units from os.cpus().
        const machine =
          platform === "linux" && deps.readCpu === undefined
            ? await nativeMachine().catch(() => null)
            : null;
        if (machine !== null) {
          this.#freshCpu = {
            sample: { busyMs: machine.busy, totalMs: machine.total },
            logicalCores: machine.cores,
            atMs: this.#now(),
          };
        }
        return readMemoryPressureReading(platform, machine);
      });
    this.#readDisk = deps.readDisk ?? readDiskSnapshot;
    this.#memoryRefreshMs = deps.memoryRefreshMs ?? DEFAULT_MEMORY_REFRESH_MS;
    this.#diskRefreshMs = deps.diskRefreshMs ?? DEFAULT_DISK_REFRESH_MS;
    this.#minCpuWindowMs = deps.minCpuWindowMs ?? DEFAULT_MIN_CPU_WINDOW_MS;
  }

  /**
   * Synchronous snapshot for heartbeats and status publishing.
   * Triggers throttled background memory/disk refreshes when caches expire.
   */
  read(): MachineResourcesView {
    const nowMs = this.#now();
    this.#maybeRefreshMemory(nowMs);
    this.#maybeRefreshDisk(nowMs);
    return this.#buildSnapshot(nowMs);
  }

  /**
   * Prime async memory & disk caches once (bounded, never throws) and return a fresh snapshot.
   * Useful at startup or for the first on-demand inspection.
   */
  async warm(): Promise<MachineResourcesView> {
    const nowMs = this.#now();
    this.#maybeRefreshMemory(nowMs);
    this.#maybeRefreshDisk(nowMs);
    await Promise.all([
      this.#memoryInFlight ?? Promise.resolve(),
      this.#diskInFlight ?? Promise.resolve(),
    ]);
    return this.#buildSnapshot(this.#now());
  }

  #buildSnapshot(nowMs: number): MachineResourcesView {
    const { sample, logicalCores } =
      this.#freshCpu !== null &&
      nowMs - this.#freshCpu.atMs < DEFAULT_MIN_CPU_WINDOW_MS
        ? this.#freshCpu
        : this.#readCpu();
    this.#freshCpu = null;
    if (this.#cpuBaseline === null) {
      this.#cpuBaseline = { sample, atMs: nowMs };
    } else if (nowMs - this.#cpuBaseline.atMs >= this.#minCpuWindowMs) {
      const usedCores = toDeviceCpuCores(
        sample,
        this.#cpuBaseline.sample,
        logicalCores,
      );
      this.#cpuBaseline = { sample, atMs: nowMs };
      if (usedCores !== null) {
        this.#lastCpu = {
          usedCores: Math.round(usedCores * 100) / 100,
          percent: Math.min(
            100,
            Math.max(0, Math.round((usedCores / logicalCores) * 100)),
          ),
        };
      }
    }
    const { usedCores, percent } = this.#lastCpu;
    const loadAvg1m = this.#readLoadAvg1m();

    let totalBytes: number;
    let availableBytes: number;
    let pressure: MemoryPressureLevel | null;
    if (this.#cachedMemory !== null) {
      totalBytes = Math.max(1, this.#cachedMemory.reading.effectiveTotalBytes);
      availableBytes = Math.min(
        totalBytes,
        Math.max(0, this.#cachedMemory.reading.availableBytes),
      );
      pressure = this.#cachedMemory.reading.pressure;
    } else {
      const fallback = this.#readFallbackMemory();
      totalBytes = Math.max(1, fallback.totalBytes);
      availableBytes = Math.min(totalBytes, Math.max(0, fallback.freeBytes));
      const fallbackPercent = Math.min(
        100,
        Math.max(
          0,
          Math.round(((totalBytes - availableBytes) / totalBytes) * 100),
        ),
      );
      pressure = deriveMemoryPressureFromPercent(fallbackPercent);
    }

    const usedBytes = Math.max(0, totalBytes - availableBytes);
    const usedPercent = Math.min(
      100,
      Math.max(0, Math.round((usedBytes / totalBytes) * 100)),
    );

    return {
      sampledAt: nowMs,
      cpu: {
        logicalCores,
        usedCores,
        percent,
        ...(loadAvg1m === null ? {} : { loadAvg1m }),
      },
      memory: {
        usedBytes,
        totalBytes,
        availableBytes,
        usedPercent,
        ...(pressure === null ? {} : { pressure }),
      },
      ...(this.#cachedDisk !== null ? { disk: this.#cachedDisk.snapshot } : {}),
    };
  }

  #maybeRefreshMemory(nowMs: number): void {
    if (this.#memoryInFlight !== null) {
      return;
    }
    if (
      this.#cachedMemory !== null &&
      nowMs - this.#cachedMemory.atMs < this.#memoryRefreshMs
    ) {
      return;
    }
    this.#memoryInFlight = this.#readMemoryPressure()
      .then((reading) => {
        if (
          Number.isFinite(reading.effectiveTotalBytes) &&
          reading.effectiveTotalBytes > 0 &&
          Number.isFinite(reading.availableBytes) &&
          reading.availableBytes >= 0
        ) {
          this.#cachedMemory = { reading, atMs: this.#now() };
        }
      })
      .catch(() => {
        // Keep previous valid cached reading on failure.
      })
      .finally(() => {
        this.#memoryInFlight = null;
      });
  }

  #maybeRefreshDisk(nowMs: number): void {
    if (this.#diskPath === undefined || this.#diskPath === "") {
      return;
    }
    if (this.#diskInFlight !== null) {
      return;
    }
    if (
      this.#cachedDisk !== null &&
      nowMs - this.#cachedDisk.atMs < this.#diskRefreshMs
    ) {
      return;
    }
    this.#diskInFlight = this.#readDisk(this.#diskPath)
      .then((snapshot) => {
        if (snapshot !== null) {
          this.#cachedDisk = { snapshot, atMs: this.#now() };
        }
      })
      .catch(() => {
        // Keep previous valid cached reading on failure.
      })
      .finally(() => {
        this.#diskInFlight = null;
      });
  }
}

/**
 * Determine whether two low-frequency machine snapshots differ meaningfully enough to push
 * a wire update, avoiding noisy churn on idle machines.
 */
export function resourcesMeaningfullyChanged(
  prev: MachineResourcesView | undefined,
  next: MachineResourcesView,
): boolean {
  if (prev === undefined) {
    return true;
  }
  if (prev.cpu.percent !== next.cpu.percent) {
    if (
      prev.cpu.percent === null ||
      next.cpu.percent === null ||
      Math.abs(prev.cpu.percent - next.cpu.percent) >= 2
    ) {
      return true;
    }
  }
  if (prev.memory.usedPercent !== next.memory.usedPercent) {
    return true;
  }
  if (prev.memory.pressure !== next.memory.pressure) {
    return true;
  }
  if ((prev.disk === undefined) !== (next.disk === undefined)) {
    return true;
  }
  if (
    prev.disk &&
    next.disk &&
    prev.disk.usedPercent !== next.disk.usedPercent
  ) {
    return true;
  }
  return next.sampledAt - prev.sampledAt >= 60_000;
}
