/**
 * Blood owns the PTY lifecycle.
 *
 * On Linux x64, when the compiled Blood `yuki-server` binary is present, formal Host terminals
 * run directly through `yuki-server pty-serve` (`blood-pty.ts`) with native `posix_openpt` /
 * `TIOCSWINSZ` and Postmortem 141 + 146 verified process-group reaping.
 *
 * On macOS/Windows (not yet verified for native Blood `pty-serve`) or when `YUKI_PTY_BACKEND=node`
 * is explicitly selected, the legacy `@lydell/node-pty` fallback is preserved.
 */
import { ptyStep } from "@yuki/native";
import { accessSync, constants } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { createRequire } from "node:module";
import { execFile } from "node:child_process";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import type { IPty, spawn as spawnPty } from "@lydell/node-pty";
import { openBloodPty, resolveBloodPtyBinary } from "./blood-pty";

export { bloodPtySupported, resolveBloodPtyBinary } from "./blood-pty";

export interface LivePty {
  write: (data: string) => void;
  resize: (cols: number, rows: number) => void;
  /** End the program. A second call does nothing. */
  kill: () => void;
}

export interface OpenPty {
  file: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  cols: number;
  rows: number;
  onData: (text: string) => void;
  /** The program has gone. `code` is its exit status, or null when there is none. */
  onExit: (code: number | null) => void;
}

type Spawn = typeof spawnPty;
function hasSpawn(lib: unknown): lib is { spawn: Spawn } {
  return (
    typeof lib === "object" &&
    lib !== null &&
    "spawn" in lib &&
    typeof lib.spawn === "function"
  );
}

let cachedLegacySpawn: Spawn | null | "unset" = "unset";
function loadLegacySpawn(): Spawn | undefined {
  if (cachedLegacySpawn !== "unset") {
    return cachedLegacySpawn ?? undefined;
  }
  try {
    const lib: unknown = createRequire(import.meta.url)("@lydell/node-pty");
    cachedLegacySpawn = hasSpawn(lib) ? lib.spawn : null;
  } catch {
    cachedLegacySpawn = null;
  }
  return cachedLegacySpawn ?? undefined;
}

// End jobs in other process groups too. A detached process has a different
// session. Match both PID and start time before escalating a signal.
async function sessionMembers(): Promise<
  Map<number, { session: string; start: string }>
> {
  const members = new Map<number, { session: string; start: string }>();
  try {
    const field = process.platform === "darwin" ? "tty" : "sid";
    const rows = await new Promise<string>((resolve) => {
      execFile(
        "ps",
        ["-A", "-o", `pid=,${field}=,lstart=`],
        {
          encoding: "utf8",
          timeout: 1000,
          maxBuffer: 8 * 1024 * 1024,
          env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
        },
        (error, stdout) => {
          resolve(error === null ? stdout : "");
        },
      );
    });
    for (const line of rows.split("\n")) {
      const [, pid, session, start] =
        /^\s*(\d+)\s+(\S+)\s+(.+)$/u.exec(line) ?? [];
      if (pid !== undefined && session !== undefined && start !== undefined) {
        members.set(Number(pid), { session, start });
      }
    }
  } catch {
    /* closing the PTY itself still sends the hangup */
  }
  return members;
}

function sendSignal(pid: number, name: NodeJS.Signals): void {
  try {
    process.kill(pid, name);
  } catch {
    /* already gone */
  }
}

async function endSession(
  terminal: IPty,
  exited: () => boolean,
): Promise<void> {
  if (process.platform === "win32") {
    try {
      terminal.kill();
    } catch {
      /* Already closed */
    }
    return;
  }
  const members = await sessionMembers();
  if (exited()) {
    return;
  }
  const sid = members.get(terminal.pid)?.session;
  const jobs = [...members].filter(
    ([pid, row]) =>
      pid > 1 &&
      pid !== terminal.pid &&
      sid !== undefined &&
      row.session === sid &&
      sid !== members.get(process.pid)?.session &&
      !sid.includes("?") &&
      sid !== "0" &&
      sid !== "-" &&
      (process.platform === "darwin" || sid === String(terminal.pid)),
  );
  for (const [pid] of jobs) {
    sendSignal(pid, "SIGHUP");
  }
  try {
    terminal.kill();
  } catch {
    /* Already closed */
  }
  await delay(1000, undefined, { ref: false });
  if (exited() && jobs.length === 0) {
    return;
  }
  const current = await sessionMembers();
  for (const [pid, row] of jobs) {
    const entry = current.get(pid);
    if (entry?.session === row.session && entry.start === row.start) {
      sendSignal(pid, "SIGKILL");
    }
  }
  if (
    !exited() &&
    sid !== undefined &&
    current.get(terminal.pid)?.start === members.get(terminal.pid)?.start
  ) {
    sendSignal(terminal.pid, "SIGKILL");
  }
}

/** Legacy `@lydell/node-pty` fallback binding (macOS/Windows or when Blood binary is absent). */
export const legacyNodePty = {
  available(): boolean {
    return loadLegacySpawn() !== undefined;
  },
  open(input: OpenPty): LivePty {
    const spawn = loadLegacySpawn();
    if (spawn === undefined) {
      throw new Error("this machine has no PTY binding");
    }
    if (process.platform !== "win32" && input.file.includes("/")) {
      try {
        accessSync(resolvePath(input.cwd, input.file), constants.X_OK);
      } catch {
        queueMicrotask(() => {
          input.onData(`could not start ${input.file}\r\n`);
          input.onExit(127);
        });
        return {
          write: () => {},
          resize: () => {},
          kill: () => {},
        };
      }
    }
    const terminal = spawn(input.file, input.args, {
      cwd: input.cwd,
      env: input.env,
      name: input.env.TERM ?? "xterm-256color",
      cols: input.cols,
      rows: input.rows,
    });
    const state = new Uint32Array([0, 0, input.cols, input.rows]);
    terminal.onData(input.onData);
    terminal.onExit(({ exitCode, signal }) => {
      const alreadyExited = state[1] === 1;
      const result = ptyStep(state, 3, exitCode, signal ?? 0);
      if (!alreadyExited) {
        input.onExit(process.platform === "win32" ? result >>> 0 : result);
      }
    });
    return {
      write(data) {
        if (data !== "" && ptyStep(state, 0) === 0) {
          terminal.write(data);
        }
      },
      resize(cols, rows) {
        if (ptyStep(state, 1, cols, rows) === 0) {
          terminal.resize(cols, rows);
        }
      },
      kill() {
        if (ptyStep(state, 2) === 0) {
          void endSession(terminal, () => state[1] === 1);
        }
      },
    };
  },
};

function requestedPtyBackend(): "blood" | "node" | "auto" {
  const raw = process.env.YUKI_PTY_BACKEND?.trim().toLowerCase();
  if (raw === "blood" || raw === "node") {
    return raw;
  }
  return "auto";
}

/** Which PTY backend `openPty` will use on this machine right now. */
export function activePtyBackend(): "blood" | "node" | "none" {
  const mode = requestedPtyBackend();
  if (mode === "blood") {
    return resolveBloodPtyBinary() !== null ? "blood" : "none";
  }
  if (mode === "node") {
    return legacyNodePty.available() ? "node" : "none";
  }
  if (resolveBloodPtyBinary() !== null) {
    return "blood";
  }
  return legacyNodePty.available() ? "node" : "none";
}

export function ptyBackend(): boolean {
  return activePtyBackend() !== "none";
}

export function openPty(input: OpenPty): LivePty {
  const mode = requestedPtyBackend();
  if (mode === "blood") {
    return openBloodPty(input);
  }
  if (mode === "node") {
    return legacyNodePty.open(input);
  }
  const bloodBin = resolveBloodPtyBinary();
  if (bloodBin !== null) {
    return openBloodPty(input, { bin: bloodBin });
  }
  return legacyNodePty.open(input);
}
