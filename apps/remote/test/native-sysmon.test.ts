import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { describe, expect, it } from "vitest";
import {
  MachinePresenceResourceSampler,
  readProcessTable,
  resolveSessionRootPid,
  aggregateProcessTreeUsage,
  SessionResourceMonitor,
} from "../src/monitor";

const session = {
  sessionId: "session",
  runtimeId: "runtime",
  hostId: "host",
  running: true,
  startedAt: 1,
  cwd: null,
};

const linux = process.platform === "linux";

describe.runIf(linux)("portable Blood process accounting", () => {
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
it("excludes a reused parent and assigns a shared root only once", () => {
  const row = {
    pid: 40,
    parentPid: 1,
    processGroupId: null,
    startedAtMs: 100,
    cpuTimeMicros: 4,
    memoryBytes: 1024,
  };
  const entries = [row, { ...row, pid: 41, parentPid: 40, startedAtMs: 50 }];
  expect(resolveSessionRootPid(entries, 41, undefined, 9)).toBeNull();
  const result = aggregateProcessTreeUsage(entries, [
    { sessionId: "a", rootPids: [40] },
    { sessionId: "b", rootPids: [40] },
  ]);
  expect(result.get("a")?.processCount).toBe(1);
  expect(result.get("b")?.processCount).toBe(0);
});

// A fresh Windows VM may need to start CIM services. Exercise that first
// query separately, then run the unchanged five-second production probe.
it.runIf(process.platform === "win32")(
  "reads live counters on the first Windows CIM query",
  async () => {
    const snapshot = await readProcessTable("win32", {
      runProbe: async (command, args) =>
        execFileSync(command, args, {
          encoding: "utf8",
          windowsHide: true,
          timeout: 12_000,
          maxBuffer: 8 * 1024 * 1024,
        }),
    });
    const own = snapshot.entries.find((row) => row.pid === process.pid);
    expect(own?.parentPid).toBe(process.ppid);
    expect(own?.startedAtMs).toBeGreaterThan(0);
    expect(own?.cpuTimeMicros).toBeGreaterThanOrEqual(0);
    expect(own?.memoryBytes).toBeGreaterThan(0);
  },
);

it("reads the current process on the running system", async () => {
  const snapshot = await readProcessTable();
  const own = snapshot.entries.find((row) => row.pid === process.pid);
  expect(own?.memoryBytes).toBeGreaterThan(0);
  expect(own?.parentPid).toBe(process.ppid);
});
