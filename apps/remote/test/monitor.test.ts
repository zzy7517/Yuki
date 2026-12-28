import { expectPresent } from "../../../test/expect-present";
import { describe, expect, it } from "vitest";
import {
  aggregateProcessTreeUsage,
  computeCgroupReclaimableBytes,
  MachinePresenceResourceSampler,
  parseCgroupCpuUsageUsec,
  parseCgroupMemoryStat,
  parseCgroupPressureSomeAvg10,
  parseCpuTimeMicros,
  parseDarwinAvailableMemoryBytes,
  parseDarwinPressureLevel,
  parseDarwinTopMemory,
  parseLinuxMeminfoAvailableBytes,
  parsePosixPsOutput,
  readCgroupMemoryState,
  readCgroupSessionUsage,
  readProcessTable,
  resolveSessionRootPid,
  resourcesMeaningfullyChanged,
  SessionResourceMonitor,
  type ProcessTableEntry,
} from "../src/monitor";

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

const flushAsync = async (): Promise<void> => {
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
};

describe("MachinePresenceResourceSampler", () => {
  it("throttles memory (30s) and disk (60s) probes, dedupes in-flight reads, and computes CPU delta", async () => {
    let nowMs = 1000;
    let cpuTick = 0;
    const cpuSamples = [
      { sample: { busyMs: 1000, totalMs: 4000 }, logicalCores: 4 },
      { sample: { busyMs: 2000, totalMs: 6000 }, logicalCores: 4 }, // 1000/2000 = 50% -> 2.0 cores
      { sample: { busyMs: 2500, totalMs: 8000 }, logicalCores: 4 }, // 500/2000 = 25% -> 1.0 cores
    ];
    let memCalls = 0;
    let diskCalls = 0;
    const memoryProbe = Promise.withResolvers<void>();

    const sampler = new MachinePresenceResourceSampler({
      now: () => nowMs,
      platform: "linux",
      diskPath: "/var/yuki",
      memoryRefreshMs: 30_000,
      diskRefreshMs: 60_000,
      readCpu: () =>
        expectPresent(cpuSamples[Math.min(cpuTick++, cpuSamples.length - 1)]),
      readLoadAvg1m: () => 1.25,
      readFallbackMemory: () => ({
        totalBytes: 16 * GIB,
        freeBytes: 8 * GIB,
      }),
      readMemoryPressure: async () => {
        memCalls += 1;
        if (memCalls === 1) {
          await memoryProbe.promise;
        }
        return {
          effectiveTotalBytes: 16 * GIB,
          availableBytes: memCalls === 1 ? 10 * GIB : 2 * GIB,
          pressure: memCalls === 1 ? "normal" : "warning",
        };
      },
      readDisk: async () => {
        diskCalls += 1;
        return {
          freeBytes: diskCalls === 1 ? 120 * GIB : 40 * GIB,
          totalBytes: 500 * GIB,
          usedPercent: diskCalls === 1 ? 76 : 92,
        };
      },
    });

    // First synchronous read uses fallback memory and returns null CPU% while seeding baseline.
    const first = sampler.read();
    expect(first.cpu.percent).toBeNull();
    expect(first.cpu.usedCores).toBeNull();
    expect(first.cpu.logicalCores).toBe(4);
    expect(first.memory.usedBytes).toBe(8 * GIB);
    expect(first.disk).toBeUndefined();
    expect(memCalls).toBe(1);
    expect(diskCalls).toBe(1);

    // Concurrent read while memory probe is still in-flight must not start a second memory probe.
    nowMs += 5000;
    const second = sampler.read();
    expect(second.cpu.percent).toBe(50);
    expect(second.cpu.usedCores).toBe(2);
    expect(memCalls).toBe(1);
    expect(diskCalls).toBe(1);

    // Resolve first memory probe and let disk settle.
    memoryProbe.resolve();
    await flushAsync();

    // Still within 30s memory TTL and 60s disk TTL: cached values are served with zero new probes.
    nowMs += 10_000;
    const third = sampler.read();
    expect(third.cpu.percent).toBe(25);
    expect(third.memory.usedBytes).toBe(6 * GIB);
    expect(third.memory.pressure).toBe("normal");
    expect(third.disk?.freeBytes).toBe(120 * GIB);
    expect(memCalls).toBe(1);
    expect(diskCalls).toBe(1);

    // Advance past 30s memory TTL (still < 60s disk TTL): only memory refreshes.
    nowMs += 25_000;
    sampler.read();
    await flushAsync();
    expect(memCalls).toBe(2);
    expect(diskCalls).toBe(1);
    const fourth = sampler.read();
    expect(fourth.memory.usedBytes).toBe(14 * GIB);
    expect(fourth.memory.pressure).toBe("warning");
    expect(fourth.disk?.freeBytes).toBe(120 * GIB);

    // Advance past 60s disk TTL: disk refreshes too.
    nowMs += 30_000;
    sampler.read();
    await flushAsync();
    expect(diskCalls).toBe(2);
    const fifth = sampler.read();
    expect(fifth.disk?.freeBytes).toBe(40 * GIB);
    expect(fifth.disk?.usedPercent).toBe(92);
  });

  it("preserves last valid cached readings when subsequent memory/disk probes fail", async () => {
    let nowMs = 1000;
    let shouldFail = false;

    const sampler = new MachinePresenceResourceSampler({
      now: () => nowMs,
      diskPath: "/data",
      memoryRefreshMs: 10_000,
      diskRefreshMs: 10_000,
      readCpu: () => ({
        sample: { busyMs: 100, totalMs: 1000 },
        logicalCores: 2,
      }),
      readMemoryPressure: async () => {
        if (shouldFail) {
          throw new Error("probe boom");
        }
        return {
          effectiveTotalBytes: 8 * GIB,
          availableBytes: 5 * GIB,
          pressure: "normal",
        };
      },
      readDisk: async () => {
        if (shouldFail) {
          throw new Error("statfs failed");
        }
        return { freeBytes: 50 * GIB, totalBytes: 100 * GIB, usedPercent: 50 };
      },
    });

    const warmed = await sampler.warm();
    expect(warmed.memory.usedBytes).toBe(3 * GIB);
    expect(warmed.disk?.freeBytes).toBe(50 * GIB);

    shouldFail = true;
    nowMs += 20_000;
    const afterFailure = await sampler.warm();
    expect(afterFailure.memory.usedBytes).toBe(3 * GIB);
    expect(afterFailure.disk?.freeBytes).toBe(50 * GIB);
  });

  it("ignores rapid burst reads shorter than minCpuWindowMs to avoid CPU jiffy quantization spikes", () => {
    let nowMs = 1000;
    let busyMs = 1000;
    let totalMs = 4000;
    const sampler = new MachinePresenceResourceSampler({
      now: () => nowMs,
      minCpuWindowMs: 1000,
      readCpu: () => ({ sample: { busyMs, totalMs }, logicalCores: 4 }),
      readMemoryPressure: async () => ({
        effectiveTotalBytes: 16 * GIB,
        availableBytes: 8 * GIB,
        pressure: "normal",
      }),
    });

    expect(sampler.read().cpu.percent).toBeNull();
    // 50ms later with a tiny 100% spike -> ignored, baseline preserved.
    nowMs += 50;
    busyMs += 10;
    totalMs += 10;
    expect(sampler.read().cpu.percent).toBeNull();

    // Once >= 1000ms elapses from original baseline, full window computes accurately:
    // busyDelta = 500, totalDelta = 2000 -> 25% (1.0 core).
    nowMs += 1000;
    busyMs += 490;
    totalMs += 1990;
    const settled = sampler.read();
    expect(settled.cpu.percent).toBe(25);
    expect(settled.cpu.usedCores).toBe(1);

    // Another burst 100ms later retains 25% instead of collapsing window.
    nowMs += 100;
    busyMs += 20;
    totalMs += 20;
    expect(sampler.read().cpu.percent).toBe(25);
  });

  it("suppresses minor CPU jitter in resourcesMeaningfullyChanged", () => {
    const base = {
      sampledAt: 10_000,
      cpu: { logicalCores: 8, usedCores: 1.6, percent: 20 },
      memory: {
        usedBytes: 8 * GIB,
        totalBytes: 32 * GIB,
        availableBytes: 24 * GIB,
        usedPercent: 25,
        pressure: "normal" as const,
      },
      disk: { freeBytes: 200 * GIB, totalBytes: 500 * GIB, usedPercent: 60 },
    };
    expect(
      resourcesMeaningfullyChanged(base, {
        ...base,
        sampledAt: 25_000,
        cpu: { ...base.cpu, percent: 21 },
      }),
    ).toBe(false);
    expect(
      resourcesMeaningfullyChanged(base, {
        ...base,
        sampledAt: 25_000,
        cpu: { ...base.cpu, percent: 23 },
      }),
    ).toBe(true);
    expect(
      resourcesMeaningfullyChanged(base, {
        ...base,
        sampledAt: 75_000,
      }),
    ).toBe(true);
  });
});

describe("OS parsers and platform probes", () => {
  it("parses Linux /proc/meminfo and cgroup v2 tightest ancestor limit + reclaimable memory", async () => {
    const meminfo = [
      "MemTotal:       32768000 kB",
      "MemFree:         2000000 kB",
      "MemAvailable:   16384000 kB",
    ].join("\n");
    expect(parseLinuxMeminfoAvailableBytes(meminfo)).toBe(16_384_000 * 1024);

    const stat = parseCgroupMemoryStat(
      [
        "inactive_file 4000000",
        "active_file 9000000",
        "slab_reclaimable 1000000",
        "file_dirty 500000",
        "file_writeback 100000",
      ].join("\n"),
    );
    // (4_000_000 - 600_000) + floor(1_000_000 / 2) = 3_900_000
    expect(computeCgroupReclaimableBytes(stat)).toBe(3_900_000);
    expect(
      parseCgroupPressureSomeAvg10(
        "some avg10=12.50 avg60=4.20 avg300=1.00 total=999\nfull avg10=0.00",
      ),
    ).toBe(12.5);

    const files: Record<string, string> = {
      "/proc/self/cgroup": "0::/user.slice/user-1000.slice/session.scope\n",
      "/sys/fs/cgroup/user.slice/user-1000.slice/session.scope/memory.max":
        "max\n",
      "/sys/fs/cgroup/user.slice/user-1000.slice/memory.max": String(16 * GIB),
      "/sys/fs/cgroup/user.slice/memory.max": String(24 * GIB),
      "/sys/fs/cgroup/user.slice/user-1000.slice/memory.current": String(
        10 * GIB,
      ),
      "/sys/fs/cgroup/user.slice/user-1000.slice/memory.stat":
        "inactive_file 2147483648\nslab_reclaimable 0\n",
      "/sys/fs/cgroup/user.slice/user-1000.slice/memory.pressure":
        "some avg10=6.25 avg60=2.00 avg300=0.50 total=100\n",
    };
    const cg = await readCgroupMemoryState({
      readText: (path) => files[path] ?? null,
    });
    expect(cg).not.toBeNull();
    expect(cg?.maxBytes).toBe(16 * GIB);
    expect(cg?.hardHeadroomBytes).toBe(6 * GIB);
    expect(cg?.reclaimableBytes).toBe(2 * GIB);
    expect(cg?.psiSomeAvg10).toBe(6.25);
  });

  it("parses macOS vm_stat and jetsam memory pressure level", () => {
    const vmStat = [
      "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
      "Pages free:                               10000.",
      "Pages active:                             50000.",
      "Pages inactive:                           20000.",
      "Pages speculative:                         2000.",
      "Pages purgeable:                           3000.",
      "File-backed pages:                        15000.",
    ].join("\n");
    // free(10000) + spec(2000) + purgeable(3000) + min(15000, 20000) = 30000 pages * 16384
    expect(parseDarwinAvailableMemoryBytes(vmStat)).toBe(30_000 * 16_384);
    expect(parseDarwinPressureLevel("1\n")).toBe("normal");
    expect(parseDarwinPressureLevel("2")).toBe("warning");
    expect(parseDarwinPressureLevel("4")).toBe("critical");
    expect(parseDarwinPressureLevel("99")).toBeNull();
  });

  it("parses POSIX ps output, macOS top memory, and degrades cleanly when macOS top fails", async () => {
    expect(parseCpuTimeMicros("01:30")).toBe(90 * 1_000_000);
    expect(parseCpuTimeMicros("02:01:05")).toBe((2 * 3600 + 65) * 1_000_000);
    expect(parseCpuTimeMicros("1-00:00:10")).toBe((86_400 + 10) * 1_000_000);

    const psOut = [
      "  100     1   100  40960 00:01:00 Mon Dec 25 10:00:00 2026",
      "  200   100   200 102400 00:02:30 Mon Dec 25 10:01:00 2026",
      "  201   200   200  51200 00:00:15 Mon Dec 25 10:01:05 2026",
    ].join("\n");
    const parsed = parsePosixPsOutput(psOut);
    expect(parsed).toHaveLength(3);
    expect(parsed[1]?.memoryBytes).toBe(102_400 * 1024);

    const topOut = [
      "PID    MEM",
      "100    32M+",
      "200    128M",
      "201    64M-",
    ].join("\n");
    const footprints = parseDarwinTopMemory(topOut);
    expect(footprints.get(200)).toBe(128 * MIB);
    expect(footprints.get(201)).toBe(64 * MIB);

    // macOS happy path upgrades RSS to physical footprint.
    const darwinOk = await readProcessTable("darwin", {
      now: () => 5000,
      ownPid: 100,
      runProbe: async (cmd) => (cmd === "ps" ? psOut : topOut),
    });
    expect(darwinOk.memoryKind).toBe("physical-footprint-sum");
    expect(darwinOk.warnings).toEqual([]);
    expect(darwinOk.entries.find((e) => e.pid === 200)?.memoryBytes).toBe(
      128 * MIB,
    );

    // macOS fallback to RSS when `top` fails.
    const darwinFallback = await readProcessTable("darwin", {
      now: () => 5000,
      ownPid: 100,
      runProbe: async (cmd) => {
        if (cmd === "ps") {
          return psOut;
        }
        throw new Error("top timed out");
      },
    });
    expect(darwinFallback.memoryKind).toBe("rss-sum");
    expect(darwinFallback.warnings).toEqual(["macos_footprint_unavailable"]);
    expect(darwinFallback.entries.find((e) => e.pid === 200)?.memoryBytes).toBe(
      102_400 * 1024,
    );
  });
  it("attributes Windows working sets and CPU without process groups", async () => {
    const win = await readProcessTable("win32", {
      now: () => 5000,
      runProbe: async (name, args) => {
        expect(name).toMatch(/powershell\.exe$/iu);
        expect(args).toContain("-NonInteractive");
        return "22 10 1000 450 8192\r\n23 22 2000 50 4096\r\ninvalid 22 0 1 0\r\n";
      },
    });
    expect(win.memoryKind).toBe("working-set-sum");
    expect(win.entries).toHaveLength(2);
    expect(win.warnings).toEqual([]);
    const usage = aggregateProcessTreeUsage(win.entries, [
      { sessionId: "task", rootPids: [22] },
    ]);
    expect(usage.get("task")).toEqual({
      memoryBytes: 12_288,
      cpuTimeMicros: 500,
      processCount: 2,
    });
  });
});

describe("Process tree attribution and cgroup v2 per-session accounting", () => {
  const entries: ProcessTableEntry[] = [
    // Daemon process
    {
      pid: 100,
      parentPid: 1,
      processGroupId: 100,
      startedAtMs: 1000,
      cpuTimeMicros: 500_000,
      memoryBytes: 80 * MIB,
    },
    // Session A root CLI
    {
      pid: 200,
      parentPid: 100,
      processGroupId: 200,
      startedAtMs: 2000,
      cpuTimeMicros: 1_000_000,
      memoryBytes: 200 * MIB,
    },
    // Session A descendant (e.g. build tool)
    {
      pid: 201,
      parentPid: 200,
      processGroupId: 200,
      startedAtMs: 2100,
      cpuTimeMicros: 3_000_000,
      memoryBytes: 300 * MIB,
    },
    // Session A MCP shim
    {
      pid: 202,
      parentPid: 200,
      processGroupId: 200,
      startedAtMs: 2150,
      cpuTimeMicros: 100_000,
      memoryBytes: 20 * MIB,
    },
    // Orphaned process that claims parentPid=200 but started BEFORE pid 200 (PID reuse guard!)
    {
      pid: 250,
      parentPid: 200,
      processGroupId: 250,
      startedAtMs: 1500,
      cpuTimeMicros: 9_000_000,
      memoryBytes: 999 * MIB,
    },
    // Unrelated process
    {
      pid: 300,
      parentPid: 1,
      processGroupId: 300,
      startedAtMs: 2000,
      cpuTimeMicros: 2_000_000,
      memoryBytes: 400 * MIB,
    },
  ];

  it("resolves session root PID under daemon without attributing daemon itself", () => {
    expect(resolveSessionRootPid(entries, 202, 200, 100)).toBe(200);
    // If a shim was orphaned and reparented directly to daemon or init, return null.
    expect(resolveSessionRootPid(entries, 999, 100, 100)).toBeNull();
    expect(resolveSessionRootPid(entries, 999, 1, 100)).toBeNull();
  });

  it("aggregates process tree memory, CPU, and count while ignoring PID-reuse mismatches", () => {
    const agg = aggregateProcessTreeUsage(entries, [
      { sessionId: "s-a", rootPids: [200] },
    ]);
    const a = agg.get("s-a");
    expect(a).toEqual({
      memoryBytes: (200 + 300 + 20) * MIB,
      cpuTimeMicros: 4_100_000,
      processCount: 3,
    });
  });

  it("reads exact Linux cgroup v2 session usage only when distinct from daemon cgroup", async () => {
    expect(
      parseCgroupCpuUsageUsec("usage_usec 4500000\nuser_usec 3000000"),
    ).toBe(4_500_000);
    const fsMap: Record<string, string> = {
      "/proc/200/cgroup": "0::/yuki/sessions/s-a\n",
      "/sys/fs/cgroup/yuki/sessions/s-a/memory.current": String(512 * MIB),
      "/sys/fs/cgroup/yuki/sessions/s-a/cpu.stat": "usage_usec 2500000\n",
      "/sys/fs/cgroup/yuki/sessions/s-a/pids.current": "5\n",
      "/proc/300/cgroup": "0::/yuki/daemon\n",
    };
    const distinct = await readCgroupSessionUsage(200, "/yuki/daemon", {
      readText: (p) => fsMap[p] ?? null,
    });
    expect(distinct).toEqual({
      memoryBytes: 512 * MIB,
      cpuTimeMicros: 2_500_000,
      processCount: 5,
    });
    // Same cgroup as daemon must return null so it falls back to process-tree accounting.
    expect(
      await readCgroupSessionUsage(300, "/yuki/daemon", {
        readText: (p) => fsMap[p] ?? null,
      }),
    ).toBeNull();
  });
});

describe("SessionResourceMonitor", () => {
  it("combines cgroup, process-tree, OAR fallback, CPU deltas, sorting, and truncation", async () => {
    let nowMs = 10_000;
    let sampleCount = 0;

    const sampler = new MachinePresenceResourceSampler({
      now: () => nowMs,
      readCpu: () => ({
        sample: { busyMs: nowMs, totalMs: nowMs * 4 },
        logicalCores: 4,
      }),
      readMemoryPressure: async () => ({
        effectiveTotalBytes: 32 * GIB,
        availableBytes: 20 * GIB,
        pressure: "normal",
      }),
    });

    const monitor = new SessionResourceMonitor({
      sampler,
      platform: "linux",
      ownPid: 100,
      now: () => nowMs,
      maxSessions: 3,
      readDaemonCgroupPath: () => "/yuki/daemon",
      readProcessTable: async () => {
        sampleCount += 1;
        return {
          sampledAtMs: nowMs,
          memoryKind: "rss-sum",
          warnings: [],
          entries: [
            {
              pid: 200,
              parentPid: 100,
              processGroupId: 200,
              startedAtMs: 1000,
              // +4_000_000 us over 2_000 ms window = 2.0 cores (50% of 4-core machine)
              cpuTimeMicros: sampleCount === 1 ? 1_000_000 : 5_000_000,
              memoryBytes: 600 * MIB,
            },
            {
              pid: 201,
              parentPid: 200,
              processGroupId: 200,
              startedAtMs: 1100,
              cpuTimeMicros: 0,
              memoryBytes: 100 * MIB,
            },
          ],
        };
      },
      readCgroupSession: (rootPid) =>
        rootPid === 300
          ? {
              memoryBytes: 900 * MIB,
              cpuTimeMicros: sampleCount === 1 ? 2_000_000 : 4_000_000, // +2s over 2s = 1.0 core (25%)
              processCount: 4,
            }
          : null,
      listSessions: () => [
        // Idle session with huge memory still sorts AFTER running sessions.
        {
          sessionId: "s-idle",
          hostId: "h-idle",
          runtimeId: "codex",
          cwd: "/repo",
          running: false,
          startedAt: 1000,
          readOarResources: async () => ({
            rss: 1200 * MIB,
            processes: 2,
          }),
        },
        // Running cgroup-v2 session
        {
          sessionId: "s-cgroup",
          hostId: "h-cgroup",
          runtimeId: "claude",
          cwd: "/repo",
          running: true,
          startedAt: 2000,
          rootPids: [300],
        },
        // Running process-tree session (traced via shim ppid)
        {
          sessionId: "s-tree",
          hostId: "h-tree",
          runtimeId: "codex",
          cwd: "/repo",
          running: true,
          startedAt: 3000,
          shimPid: 201,
          shimPpid: 200,
        },
        // Running session whose OAR fallback fails -> degrades gracefully to unavailable
        {
          sessionId: "s-unavailable",
          hostId: "h-unavailable",
          runtimeId: "pi",
          cwd: "/repo",
          running: true,
          startedAt: 4000,
          readOarResources: async () => {
            throw new Error("no resources");
          },
        },
      ],
    });

    // Sample #1: CPU deltas are null (no previous baseline), memory & process counts populated.
    const first = await monitor.sample();
    expect(first.totalLiveSessions).toBe(4);
    expect(first.sessionsTruncated).toBe(true);
    expect(first.sessions).toHaveLength(3);
    expect(first.sessions.map((s) => s.sessionId)).toEqual([
      "s-cgroup",
      "s-tree",
      "s-unavailable",
    ]);
    expect(first.sessions[0]?.quality).toBe("exact-cgroup");
    expect(first.sessions[0]?.memoryBytes).toBe(900 * MIB);
    expect(first.sessions[0]?.cpuCores).toBeNull();
    expect(first.sessions[1]?.quality).toBe("estimated-tree");
    expect(first.sessions[1]?.memoryBytes).toBe(700 * MIB);
    expect(first.sessions[1]?.processCount).toBe(2);
    expect(first.sessions[2]?.quality).toBe("unavailable");
    expect(first.sessions[2]?.memoryBytes).toBeNull();

    // Sample #2 after 2000ms: CPU deltas populate accurately.
    nowMs += 2000;
    const second = await monitor.sample();
    expect(second.sessions[0]?.cpuCores).toBe(1);
    expect(second.sessions[0]?.cpuPercentOfMachine).toBe(25);
    expect(second.sessions[1]?.cpuCores).toBe(2);
    expect(second.sessions[1]?.cpuPercentOfMachine).toBe(50);
  });

  it("falls back cleanly to OAR RSS when process table probe throws", async () => {
    const sampler = new MachinePresenceResourceSampler({
      readCpu: () => ({
        sample: { busyMs: 100, totalMs: 1000 },
        logicalCores: 2,
      }),
      readMemoryPressure: async () => ({
        effectiveTotalBytes: 8 * GIB,
        availableBytes: 4 * GIB,
        pressure: "normal",
      }),
    });

    const monitor = new SessionResourceMonitor({
      sampler,
      platform: "linux",
      readProcessTable: async () => {
        throw new Error("ps blocked");
      },
      listSessions: () => [
        {
          sessionId: "s-1",
          hostId: "h-1",
          runtimeId: "codex",
          cwd: "/repo",
          running: true,
          startedAt: 1000,
          rootPids: [444],
          readOarResources: async () => ({
            rss: 256 * MIB,
            processes: 3,
            scope: "shared_process",
          }),
        },
      ],
    });

    const snap = await monitor.sample();
    expect(snap.warnings).toContain("process_table_unavailable");
    expect(snap.sessions).toHaveLength(1);
    expect(snap.sessions[0]).toMatchObject({
      sessionId: "s-1",
      memoryBytes: 256 * MIB,
      processCount: 3,
      memoryKind: "rss-sum",
      quality: "oar-rss",
      shared: true,
    });
  });
});
