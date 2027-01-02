/*
 * Cross-platform Blood Wasm sysmon contract tests (`native/core/sysmon.blood`).
 *
 * Directly exercises `@yuki/native` Wasm exports (`sessionCounters` in both
 * root-resolution and process-tree aggregation modes, `cpuCores`, and
 * `pressure`) on Linux, macOS, and Windows without OS-specific shell probes.
 */
import { describe, expect, it } from "vitest";
import { cpuCores, pressure, sessionCounters } from "../src/runtime.mjs";

interface ProcRow {
  readonly pid: number;
  readonly parentPid: number;
  readonly processGroupId: number;
  readonly startedAtMs: number;
  readonly cpuTimeMicros: number;
  readonly memoryBytes: number;
}

interface RootQuery {
  readonly shimPid?: number;
  readonly parentHint?: number;
}

interface AggregateQuery {
  readonly rootPids: readonly number[];
  readonly shimPid?: number;
  readonly parentHint?: number;
}

function encodeTable(
  rows: readonly ProcRow[],
  extraWords: number,
): BigUint64Array {
  const data = new BigUint64Array(1 + 6 * rows.length + extraWords);
  data[0] = BigInt(rows.length);
  let at = 1;
  for (const row of rows) {
    data[at++] = BigInt(row.pid);
    data[at++] = BigInt(row.parentPid);
    data[at++] = BigInt(row.processGroupId);
    data[at++] = BigInt(row.startedAtMs);
    data[at++] = BigInt(row.cpuTimeMicros);
    data[at++] = BigInt(row.memoryBytes);
  }
  return data;
}

function pidWord(pid: number | undefined): bigint {
  return pid !== undefined && Number.isSafeInteger(pid) && pid > 1
    ? BigInt(pid)
    : 0n;
}

function resolveSessionRoots(
  rows: readonly ProcRow[],
  queries: readonly RootQuery[],
  daemonPid: number,
): (number | null)[] {
  const extra = queries.length * 3;
  const data = encodeTable(rows, extra);
  let at = data.length - extra;
  for (const query of queries) {
    data[at++] = pidWord(query.shimPid);
    data[at++] = pidWord(query.parentHint);
    data[at++] = 0n;
  }
  const out = sessionCounters(data, daemonPid, queries.length);
  return queries.map((_, i) => {
    const root = Number(out[i * 4]);
    return root > 1 ? root : null;
  });
}

function aggregateSessions(
  rows: readonly ProcRow[],
  queries: readonly AggregateQuery[],
): {
  root: number;
  count: number;
  cpuTimeMicros: number;
  memoryBytes: number;
}[] {
  const extra = queries.reduce((sum, q) => sum + 3 + q.rootPids.length, 0);
  const data = encodeTable(rows, extra);
  let at = data.length - extra;
  for (const query of queries) {
    data[at++] = pidWord(query.shimPid);
    data[at++] = pidWord(query.parentHint);
    data[at++] = BigInt(query.rootPids.length);
    for (const pid of query.rootPids) {
      data[at++] = pidWord(pid);
    }
  }
  const out = sessionCounters(data, 0, queries.length);
  return queries.map((_, i) => ({
    root: Number(out[i * 4]),
    count: Number(out[i * 4 + 1]),
    cpuTimeMicros: Number(out[i * 4 + 2]),
    memoryBytes: Number(out[i * 4 + 3]),
  }));
}

describe("sysmon Wasm sessionCounters", () => {
  const entries: readonly ProcRow[] = [
    // Daemon process
    {
      pid: 100,
      parentPid: 1,
      processGroupId: 100,
      startedAtMs: 1000,
      cpuTimeMicros: 500,
      memoryBytes: 80,
    },
    // Session A root CLI
    {
      pid: 200,
      parentPid: 100,
      processGroupId: 200,
      startedAtMs: 2000,
      cpuTimeMicros: 1000,
      memoryBytes: 200,
    },
    // Session A child worker
    {
      pid: 201,
      parentPid: 200,
      processGroupId: 200,
      startedAtMs: 2100,
      cpuTimeMicros: 3000,
      memoryBytes: 300,
    },
    // Session A MCP shim under child
    {
      pid: 202,
      parentPid: 201,
      processGroupId: 200,
      startedAtMs: 2150,
      cpuTimeMicros: 100,
      memoryBytes: 20,
    },
    // Reparented to init (pid 1) but still in Session A's process group
    {
      pid: 203,
      parentPid: 1,
      processGroupId: 200,
      startedAtMs: 2200,
      cpuTimeMicros: 50,
      memoryBytes: 40,
    },
    // PID-reuse imposter: claims parentPid=200 but started BEFORE pid 200
    {
      pid: 250,
      parentPid: 200,
      processGroupId: 250,
      startedAtMs: 1500,
      cpuTimeMicros: 9000,
      memoryBytes: 999,
    },
    // Cyclic parent links (must terminate without looping)
    {
      pid: 310,
      parentPid: 311,
      processGroupId: 310,
      startedAtMs: 3000,
      cpuTimeMicros: 10,
      memoryBytes: 10,
    },
    {
      pid: 311,
      parentPid: 310,
      processGroupId: 311,
      startedAtMs: 3000,
      cpuTimeMicros: 20,
      memoryBytes: 20,
    },
  ];

  it("resolves session roots under the daemon while blocking daemon, init, and reused parents", () => {
    const roots = resolveSessionRoots(
      entries,
      [
        // Walk from deep shim pid=202 -> 201 -> 200 (child of daemon 100)
        { shimPid: 202 },
        // Explicit parentHint=201 walks to 200
        { shimPid: 202, parentHint: 201 },
        // Reused parent: pid 250 started before parent 200 -> rejected
        { shimPid: 250 },
        // Orphaned shim reparented directly to daemon or init -> rejected
        { shimPid: 999, parentHint: 100 },
        { shimPid: 999, parentHint: 1 },
        // Cycle does not hang and stops deterministically
        { shimPid: 310 },
      ],
      100,
    );

    expect(roots[0]).toBe(200);
    expect(roots[1]).toBe(200);
    expect(roots[2]).toBeNull();
    expect(roots[3]).toBeNull();
    expect(roots[4]).toBeNull();
    expect(roots[5]).toBe(310);
  });

  it("aggregates process trees by root PID, process group, and ancestor chain with shared-root dedup", () => {
    const stats = aggregateSessions(entries, [
      // Session 1 claims root 200: owns 200, 201, 202 (ancestry), 203 (pgrp=200); excludes 250 (PID reuse)
      { rootPids: [200] },
      // Session 2 shares root 200: already claimed by Session 1, so zero double counting
      { rootPids: [200] },
      // Session 3 claims cyclic pair via root 310 (311's parent is 310 with equal startedAtMs)
      { rootPids: [310] },
    ]);

    expect(stats[0]).toEqual({
      root: 0,
      count: 4,
      cpuTimeMicros: 4150,
      memoryBytes: 560,
    });
    expect(stats[1]).toEqual({
      root: 0,
      count: 0,
      cpuTimeMicros: 0,
      memoryBytes: 0,
    });
    expect(stats[2]).toEqual({
      root: 0,
      count: 2,
      cpuTimeMicros: 30,
      memoryBytes: 30,
    });
  });

  it("excludes reused parents when resolving a single shared root", () => {
    const small: readonly ProcRow[] = [
      {
        pid: 40,
        parentPid: 1,
        processGroupId: 0,
        startedAtMs: 100,
        cpuTimeMicros: 4,
        memoryBytes: 1024,
      },
      {
        pid: 41,
        parentPid: 40,
        processGroupId: 0,
        startedAtMs: 50,
        cpuTimeMicros: 4,
        memoryBytes: 1024,
      },
    ];
    expect(resolveSessionRoots(small, [{ shimPid: 41 }], 9)).toEqual([null]);
    const agg = aggregateSessions(small, [
      { rootPids: [40] },
      { rootPids: [40] },
    ]);
    expect(agg[0]?.count).toBe(1);
    expect(agg[1]?.count).toBe(0);
  });

  it("zeroes unused output words and fails closed on empty or truncated buffers without trapping", () => {
    // First populate the pooled Wasm heap with non-zero bytes.
    const dirty = aggregateSessions(entries, [{ rootPids: [200] }]);
    expect(dirty[0]?.cpuTimeMicros).toBe(4150);

    // Root-resolution mode (daemon > 0) must zero out[j*4+1..3] deterministically.
    const data = encodeTable(entries, 3);
    data[data.length - 3] = 202n;
    data[data.length - 2] = 0n;
    data[data.length - 1] = 0n;
    const rawOut = sessionCounters(data, 100, 1);
    expect([...rawOut]).toEqual([200n, 0n, 0n, 0n]);

    // Empty data, overflowing row count, and truncated query root list must not trap.
    expect([...sessionCounters(new BigUint64Array(0), 0, 1)]).toEqual([
      0n,
      0n,
      0n,
      0n,
    ]);
    expect([...sessionCounters(new BigUint64Array([999_999n]), 0, 1)]).toEqual([
      0n,
      0n,
      0n,
      0n,
    ]);
    // 0 rows, query claims 10 explicit roots but none follow.
    expect([
      ...sessionCounters(new BigUint64Array([0n, 200n, 0n, 10n]), 0, 1),
    ]).toEqual([0n, 0n, 0n, 0n]);
  });
});

describe("sysmon Wasm cpuCores", () => {
  it("computes core usage with clamping and returns null on invalid windows", () => {
    expect(cpuCores(500, 2000, 4)).toBe(1);
    expect(cpuCores(1000, 2000, 4)).toBe(2);
    expect(cpuCores(0, 1000, 8)).toBe(0);
    // Clamps busy > total to 100% of logical cores
    expect(cpuCores(3000, 2000, 4)).toBe(4);
    // Logical core count floor is 1
    expect(cpuCores(500, 1000, 0)).toBe(0.5);
    // Invalid negative busy, non-positive total, or non-finite inputs return null
    expect(cpuCores(-1, 1000, 4)).toBeNull();
    expect(cpuCores(100, 0, 4)).toBeNull();
    expect(cpuCores(100, -5, 4)).toBeNull();
    expect(cpuCores(Number.NaN, 1000, 4)).toBeNull();
    expect(cpuCores(100, Number.NaN, 4)).toBeNull();
    expect(
      cpuCores(Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, 4),
    ).toBeNull();
    expect(cpuCores(0, 1000, Number.POSITIVE_INFINITY)).toBe(0);
    expect(cpuCores(500, 1000, Number.NaN)).toBe(0.5);
  });
});

describe("sysmon Wasm pressure", () => {
  it("classifies memory and PSI stall thresholds accurately", () => {
    expect(pressure(0, 0)).toBe(0);
    expect(pressure(84.9, 4.9)).toBe(0);
    expect(pressure(85, 0)).toBe(1);
    expect(pressure(0, 5)).toBe(1);
    expect(pressure(94.9, 24.9)).toBe(1);
    expect(pressure(95, 0)).toBe(2);
    expect(pressure(0, 25)).toBe(2);
    expect(pressure(100, 50)).toBe(2);
  });
});
