/**
 * Cross-platform process-table reader for active session resource accounting.
 *
 * - Linux / POSIX: `ps -A -o pid=,ppid=,pgid=,rss=,time=,lstart=` (`LC_ALL=C`).
 * - macOS: runs `ps` plus `top -l 1 -s 0 -n <N> -stats pid,mem` to upgrade RSS to
 *   kernel physical footprint, gracefully falling back to RSS if `top` fails.
 * - Windows: returns an explicit unsupported warning without spawning expensive PowerShell
 *   probes; callers fall back cleanly to OAR's own session readings or unavailable state.
 */
import type { SessionMemoryKind } from "@yuki/client-contracts";
import { execFile } from "node:child_process";
import process from "node:process";

const PROCESS_TABLE_TIMEOUT_MS = 2000;
const MAX_PROCESS_TABLE_BYTES = 8 * 1024 * 1024;

export interface ProcessTableEntry {
  readonly pid: number;
  readonly parentPid: number;
  readonly processGroupId: number | null;
  readonly startedAtMs: number;
  readonly cpuTimeMicros: number;
  readonly memoryBytes: number;
}

export interface ProcessTableSnapshot {
  readonly sampledAtMs: number;
  readonly memoryKind: Exclude<
    SessionMemoryKind,
    "cgroup-current" | "unavailable"
  >;
  readonly entries: readonly ProcessTableEntry[];
  readonly warnings: readonly string[];
}

export interface ReadProcessTableDeps {
  readonly now?: () => number;
  readonly ownPid?: number;
  readonly runProbe?: (
    command: string,
    args: readonly string[],
  ) => Promise<string>;
}

export function parseNonNegativeInteger(
  value: string | undefined,
): number | null {
  if (value === undefined || !/^\d+$/u.test(value)) {
    return null;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * Parse POSIX `ps` cumulative CPU time (`MM:SS`, `HH:MM:SS`, `D-HH:MM:SS`, optional fractional seconds)
 * into microseconds.
 */
export function parseCpuTimeMicros(value: string | undefined): number | null {
  if (value === undefined || value === "") {
    return null;
  }
  const dayParts = value.split("-");
  if (dayParts.length > 2) {
    return null;
  }
  const days = dayParts.length === 2 ? Number(dayParts[0]) : 0;
  const clock = dayParts[dayParts.length - 1];
  if (clock === undefined || !Number.isFinite(days) || days < 0) {
    return null;
  }
  const fields = clock.split(":").map(Number);
  if (
    fields.some((field) => !Number.isFinite(field) || field < 0) ||
    fields.length < 2 ||
    fields.length > 3
  ) {
    return null;
  }
  const seconds = fields[fields.length - 1];
  const minutes = fields[fields.length - 2];
  const hours = fields.length === 3 ? fields[0] : 0;
  if (seconds === undefined || minutes === undefined || hours === undefined) {
    return null;
  }
  return Math.round(
    (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1_000_000,
  );
}

export function parsePosixPsOutput(stdout: string): ProcessTableEntry[] {
  const entries: ProcessTableEntry[] = [];
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trim();
    if (line === "") {
      continue;
    }
    const parts = line.split(/\s+/u);
    if (parts.length < 10) {
      continue;
    }
    const pid = parseNonNegativeInteger(parts[0]);
    const parentPid = parseNonNegativeInteger(parts[1]);
    const processGroupId = parseNonNegativeInteger(parts[2]);
    const rssKiB = parseNonNegativeInteger(parts[3]);
    const cpuTimeMicros = parseCpuTimeMicros(parts[4]);
    const startedAtMs = Date.parse(parts.slice(5).join(" "));
    if (
      pid === null ||
      parentPid === null ||
      processGroupId === null ||
      rssKiB === null ||
      cpuTimeMicros === null ||
      !Number.isFinite(startedAtMs)
    ) {
      continue;
    }
    entries.push({
      pid,
      parentPid,
      processGroupId,
      startedAtMs,
      cpuTimeMicros,
      memoryBytes: rssKiB * 1024,
    });
  }
  return entries;
}

function parseDarwinMemoryBytes(value: string | undefined): number | null {
  const match = /^(\d+(?:\.\d+)?)([BKMGT]?)$/iu.exec(value ?? "");
  if (match === null) {
    return null;
  }
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount < 0) {
    return null;
  }
  const unit = (match[2] ?? "").toUpperCase();
  const exponent =
    unit === "" || unit === "B" ? 0 : ["K", "M", "G", "T"].indexOf(unit) + 1;
  if (exponent < 1 && unit !== "" && unit !== "B") {
    return null;
  }
  return Math.round(amount * 1024 ** exponent);
}

export function parseDarwinTopMemory(stdout: string): Map<number, number> {
  const memoryByPid = new Map<number, number>();
  for (const rawLine of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+(?:\.\d+)?[BKMGT]?)[+-]?\s*$/iu.exec(
      rawLine,
    );
    if (match === null) {
      continue;
    }
    const pid = parseNonNegativeInteger(match[1]);
    const memoryBytes = parseDarwinMemoryBytes(match[2]);
    if (pid === null || memoryBytes === null) {
      continue;
    }
    memoryByPid.set(pid, memoryBytes);
  }
  return memoryByPid;
}

function defaultRunProbe(
  command: string,
  args: readonly string[],
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      [...args],
      {
        encoding: "utf8",
        timeout: PROCESS_TABLE_TIMEOUT_MS,
        maxBuffer: MAX_PROCESS_TABLE_BYTES,
        env: { ...process.env, LC_ALL: "C", LANG: "C" },
      },
      (error, stdout) => {
        if (error !== null) {
          reject(error);
          return;
        }
        resolve(stdout);
      },
    );
  });
}

export async function readProcessTable(
  platform: NodeJS.Platform = process.platform,
  deps: ReadProcessTableDeps = {},
): Promise<ProcessTableSnapshot> {
  const now = deps.now ?? ((): number => Date.now());
  if (platform === "win32") {
    return {
      sampledAtMs: now(),
      memoryKind: "working-set-sum",
      entries: [],
      warnings: ["process_table_unsupported"],
    };
  }

  const runProbe = deps.runProbe ?? defaultRunProbe;
  const sampledAtMs = now();
  const psStdout = await runProbe("ps", [
    "-A",
    "-o",
    "pid=,ppid=,pgid=,rss=,time=,lstart=",
  ]);
  const entries = parsePosixPsOutput(psStdout);

  if (platform !== "darwin") {
    return {
      sampledAtMs,
      memoryKind: "rss-sum",
      entries,
      warnings: [],
    };
  }

  const ownPid = deps.ownPid ?? process.pid;
  try {
    const topStdout = await runProbe("top", [
      "-l",
      "1",
      "-s",
      "0",
      "-n",
      String(Math.max(1, entries.length + 32)),
      "-stats",
      "pid,mem",
    ]);
    const footprintByPid = parseDarwinTopMemory(topStdout);
    if (!footprintByPid.has(ownPid)) {
      throw new Error("top did not return the current process footprint");
    }
    return {
      sampledAtMs,
      memoryKind: "physical-footprint-sum",
      entries: entries.map((entry) => ({
        ...entry,
        memoryBytes: footprintByPid.get(entry.pid) ?? entry.memoryBytes,
      })),
      warnings: [],
    };
  } catch {
    return {
      sampledAtMs,
      memoryKind: "rss-sum",
      entries,
      warnings: ["macos_footprint_unavailable"],
    };
  }
}
