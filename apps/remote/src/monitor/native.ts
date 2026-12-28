import { isList, isRecord, parseJson } from "@yuki/json";
import { nativeBinary } from "@yuki/native";
import { execFile } from "node:child_process";
import type { ProcessTreeAggregate } from "./process-tree";
import type { MonitoredSessionInput } from "./session-monitor";

async function probe(binary: string, args: string[]): Promise<unknown> {
  const stdout = await new Promise<string>((resolve, reject) => {
    execFile(
      binary,
      args,
      {
        encoding: "utf8",
        timeout: 1500,
        killSignal: "SIGKILL",
        maxBuffer: 1024 * 1024,
        env: {},
      },
      (error, output) => {
        if (error === null) {
          resolve(output);
        } else {
          reject(new Error("sysmon probe failed", { cause: error }));
        }
      },
    );
  });
  return parseJson(stdout);
}

function counter(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

interface Machine {
  readonly busy: number;
  readonly total: number;
  readonly cores: number;
  readonly available: number;
  readonly memory: number;
}

export async function nativeMachine(): Promise<Machine | null> {
  const binary = nativeBinary("sysmon");
  if (binary === undefined) {
    return null;
  }
  const row = await probe(binary, ["machine"]);
  if (
    !isRecord(row) ||
    !counter(row.busy) ||
    !counter(row.total) ||
    row.total === 0 ||
    row.busy > row.total ||
    !counter(row.cores) ||
    row.cores === 0 ||
    !counter(row.memory) ||
    row.memory === 0 ||
    !counter(row.available) ||
    row.available > row.memory
  ) {
    throw new Error("invalid native machine counters");
  }
  return {
    busy: row.busy,
    total: row.total,
    cores: row.cores,
    memory: row.memory,
    available: row.available,
  };
}

export interface NativeUsage extends ProcessTreeAggregate {
  readonly root: number;
}

export async function nativeSessions(
  sessions: readonly MonitoredSessionInput[],
  daemon: number,
): Promise<Map<string, NativeUsage> | null> {
  const binary = nativeBinary("sysmon");
  if (binary === undefined) {
    return null;
  }
  // Send only numeric hints. Neither session IDs nor paths leave this process.
  const queries = sessions.map(({ rootPids, shimPid, shimPpid }) => ({
    roots: (rootPids ?? []).filter((pid) => pid > 1 && pid !== daemon),
    shim: shimPid ?? 0,
    parent: shimPpid ?? 0,
  }));
  const rows = await probe(binary, [
    "sessions",
    String(daemon),
    JSON.stringify(queries),
  ]);
  if (!isList(rows) || rows.length !== sessions.length) {
    throw new Error("invalid native session count");
  }
  const usage = new Map<string, NativeUsage>();
  for (const [index, session] of sessions.entries()) {
    const row = rows[index];
    if (
      !isRecord(row) ||
      !counter(row.root) ||
      row.root === 1 ||
      row.root === daemon ||
      !counter(row.rss) ||
      !counter(row.micros) ||
      !counter(row.count)
    ) {
      throw new Error("invalid native session counters");
    }
    usage.set(session.sessionId, {
      root: row.root,
      memoryBytes: row.rss,
      cpuTimeMicros: row.micros,
      processCount: row.count,
    });
  }
  return usage;
}
