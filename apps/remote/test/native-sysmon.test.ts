import { nativeBinary } from "@yuki/native";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { describe, expect, it, vi } from "vitest";
import {
  MachinePresenceResourceSampler,
  readDeviceCpuSample,
  SessionResourceMonitor,
} from "../src/monitor";
import { nativeMachine, nativeSessions } from "../src/monitor/native";

const session = {
  sessionId: "session",
  runtimeId: "runtime",
  hostId: "host",
  running: true,
  startedAt: 1,
  cwd: null,
};

const linux = process.platform === "linux" && process.arch === "x64";

const native = linux && process.env.YUKI_TEST_NATIVE === "1";

describe.runIf(native)("yuki-sysmon", () => {
  it("matches Linux CPU units, logical cores and machine memory", async () => {
    expect(nativeBinary("sysmon")).toBeDefined();
    const before = readDeviceCpuSample();
    const counters = await nativeMachine();
    const after = readDeviceCpuSample();
    expect(counters?.cores).toBe(after.logicalCores);
    expect(counters?.total).toBeGreaterThanOrEqual(before.sample.totalMs);
    expect(counters?.total).toBeLessThanOrEqual(after.sample.totalMs);
    expect(counters?.busy).toBeGreaterThanOrEqual(before.sample.busyMs);
    expect(counters?.busy).toBeLessThanOrEqual(after.sample.busyMs);
    expect(counters?.memory).toBe(totalmem());
    expect(counters?.available).toBeGreaterThan(0);
  });

  it("accounts for a shell and child once and prefers dedicated cgroups", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "yuki-native-tree-"));
    const child = spawn(
      "/bin/sh",
      ["-c", "sleep 30 & echo $!; read line; kill $!; wait"],
      { cwd, env: { HOME: cwd, PATH: "/usr/bin:/bin" } },
    );
    const closed = once(child, "close");
    try {
      const chunks: unknown[] = await once(child.stdout, "data");
      const shimPid = Number(chunks[0]);
      const sessions = [{ ...session, shimPid }];
      const tree = await nativeSessions(sessions, process.pid);
      expect(tree?.get("session")).toMatchObject({
        processCount: 2,
        root: child.pid,
      });
      const sampler = new MachinePresenceResourceSampler();
      const deps = { sampler, listSessions: () => sessions };
      const monitor = new SessionResourceMonitor({
        ...deps,
        readCgroupSession: () => null,
      });
      const snapshot = await monitor.sample();
      expect(snapshot.warnings).toEqual([]);
      expect(snapshot.sessions[0]).toMatchObject({
        quality: "estimated-tree",
        processCount: 2,
        memoryKind: "rss-sum",
      });
      expect(snapshot.sessions[0]?.memoryBytes).toBeGreaterThan(0);
      const exact = new SessionResourceMonitor({
        ...deps,
        readCgroupSession: (pid) => {
          expect(pid).toBe(child.pid);
          return { memoryBytes: 4096, processCount: 3, cpuTimeMicros: 5 };
        },
      });
      const cgroup = await exact.sample();
      expect(cgroup.sessions[0]?.quality).toBe("exact-cgroup");
    } finally {
      child.stdin.end();
      await closed;
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

it.runIf(linux)("falls back to ps on invalid output and timeout", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "yuki-native-fallback-"));
  const file = join(cwd, "probe");
  const helpers = await import("@yuki/native");
  const binary = vi.spyOn(helpers, "nativeBinary").mockReturnValue(file);
  try {
    const monitor = new SessionResourceMonitor({
      sampler: new MachinePresenceResourceSampler(),
      ownPid: 2_147_483_647,
      listSessions: () => [{ ...session, rootPids: [process.pid] }],
      readCgroupSession: () => null,
    });
    writeFileSync(
      file,
      `#!/bin/sh
if [ "$1" = machine ]; then
  echo '{"busy":10,"total":50,"cores":1234,"memory":1024,"available":512}'
else
  echo '[{"root":0,"count":123,"rss":456,"micros":789}]'
fi
`,
      { mode: 0o700 },
    );
    const first = await monitor.sample();
    expect(first.machine.cpu.logicalCores).toBe(1234);
    expect(first.machine.memory.totalBytes).toBe(1024);
    expect(first.sessions[0]?.processCount).toBe(123);
    for (const command of ["echo '[{}]'", "exec /bin/sleep 10"]) {
      writeFileSync(file, `#!/bin/sh\n${command}\n`, { mode: 0o700 });
      const snapshot = await monitor.sample();
      expect(snapshot.warnings).toEqual(["native_sysmon_unavailable"]);
      expect(snapshot.sessions[0]?.quality).toBe("estimated-tree");
    }
  } finally {
    binary.mockRestore();
    rmSync(cwd, { recursive: true, force: true });
  }
});
