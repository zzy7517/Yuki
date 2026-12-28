/**
 * Cross-platform process-table reader for active session resource accounting.
 *
 * - Linux / POSIX: `ps -A -o pid=,ppid=,pgid=,rss=,time=,lstart=` (`LC_ALL=C`).
 * - macOS: runs `ps` plus `top -l 1 -s 0 -n <N> -stats pid,mem` to upgrade RSS to
 *   kernel physical footprint, gracefully falling back to RSS if `top` fails.
 * - Windows: a single bounded CIM snapshot on demand. Only numeric counters
 *   leave PowerShell, never command lines or environment variables.
 */
import type { SessionMemoryKind } from "@yuki/client-contracts";
import { execFile } from "node:child_process";
import process from "node:process";

// CIM cold starts can exceed the POSIX ps budget. Leave three seconds
// within the host's eight-second resource request for the remaining probes.
const PROCESS_TABLE_TIMEOUT_MS = process.platform === "win32" ? 5000 : 2000;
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
      !Number.isSafeInteger(cpuTimeMicros) ||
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
        windowsHide: true,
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

// Windows lacks POSIX process groups. Convert FILETIME durations from 100 ns
// units on the Windows side and transfer only whitespace-separated integers.
const windowsCounters = `
$ErrorActionPreference = 'Stop'
Get-CimInstance -Query "SELECT ProcessId,ParentProcessId,CreationDate,KernelModeTime,UserModeTime,WorkingSetSize FROM Win32_Process" | ForEach-Object {
  if ($null -ne $_.CreationDate -and $null -ne $_.KernelModeTime -and $null -ne $_.UserModeTime -and $null -ne $_.WorkingSetSize) {
    $started = ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()
    $micros = [Math]::Floor(($_.KernelModeTime + $_.UserModeTime) / 10)
    "$($_.ProcessId) $($_.ParentProcessId) $started $micros $($_.WorkingSetSize)"
  }
}
`;

function windowsEntries(raw: string): ProcessTableEntry[] {
  const entries: ProcessTableEntry[] = [];
  for (const line of raw.split("\n")) {
    const fields = line.trim().split(/\s+/u);
    if (fields.length !== 5) {
      continue;
    }
    const [pid, parentPid, startedAtMs, cpuTimeMicros, memoryBytes] =
      fields.map(Number);
    if (
      pid === undefined ||
      parentPid === undefined ||
      startedAtMs === undefined ||
      cpuTimeMicros === undefined ||
      memoryBytes === undefined ||
      ![pid, parentPid, startedAtMs, cpuTimeMicros, memoryBytes].every(
        (n) => Number.isSafeInteger(n) && n >= 0,
      )
    ) {
      continue;
    }
    entries.push({
      pid,
      parentPid,
      processGroupId: null,
      startedAtMs,
      cpuTimeMicros,
      memoryBytes,
    });
  }
  return entries;
}

export async function readProcessTable(
  platform: NodeJS.Platform = process.platform,
  deps: ReadProcessTableDeps = {},
): Promise<ProcessTableSnapshot> {
  const now = deps.now ?? ((): number => Date.now());
  const runProbe = deps.runProbe ?? defaultRunProbe;
  const sampledAtMs = now();
  if (platform === "win32") {
    const base = process.env.SystemRoot ?? String.raw`C:\Windows`;
    const stdout = await runProbe(
      String.raw`${base}\System32\WindowsPowerShell\v1.0\powershell.exe`,
      ["-NoProfile", "-NonInteractive", "-Command", windowsCounters],
    );
    const entries = windowsEntries(stdout);
    return {
      sampledAtMs,
      memoryKind: "working-set-sum",
      entries,
      warnings: entries.length === 0 ? ["process_table_unavailable"] : [],
    };
  }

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
