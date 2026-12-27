import { execFile } from "node:child_process";
import {
  appendFile,
  chmod,
  mkdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { createConnection, type Server } from "node:net";
import { basename } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isRecord } from "@yuki/json";
import {
  DAEMON_IDLE_MS,
  DEFAULT_JOURNAL_BYTES,
  DEFAULT_MCP_HOLD_MS,
  decodeAllFrames,
  encodeJson,
  FrameDecoder,
  FrameType,
  parseJson,
  UNATTENDED_SESSION_MS,
  VERSION_BUILD_RE,
} from "@yuki/remote-protocol";
import type { LoginShellCapture } from "../login-env";
import { identity, logLine, ownProcess, type Paths } from "../self";
import type { DaemonLog } from "./daemon-state";
import type { McpShim } from "./mcp-bridges";
import { sweepJournals } from "./records";

/** How the daemon was told to run. */
export interface DaemonOptions {
  readonly paths: Paths;
  /** Exit when no session is alive and no host is connected for this long. Default a quarter of an hour. */
  readonly idleMs?: number;
  /**
   * With no host connected for this long, a session with nothing under way is let go, as the host
   * lets an idle one go. Default ten minutes.
   */
  readonly unattendedMs?: number;
  /** The bytes of records kept in hot memory per session. Default 32 MiB. */
  readonly retainBytes?: number;
  /** Disk WAL journal budget per session (0 disables disk journal). Defaults to 256 MiB unless `retainBytes` is explicitly overridden without `journalBytes`. */
  readonly journalBytes?: number;
  /** Grace window (ms) to hold MCP tool calls while the Yuki host is reconnecting/restarting. Default 25 s; 0 fails immediately. */
  readonly mcpHoldMs?: number;
  /** Runtime offering build flavor: `"remote"` omits Pi SDK; `"host"` includes all local runtimes (including Pi). */
  readonly build?: "host" | "remote";
  /** Optional build/generation fingerprint reported as `hello.sha256` (used by local dual-generation SessionBroker). */
  readonly fingerprint?: string;
  /** Optional pre-built runtime registry (used by local daemon tests with scripted runtimes). */
  readonly registry?: import("@yuki/runtimes").Registry;
  /** Custom stdio MCP shim launcher (used by local SessionBroker when running outside the bundled yuki-remote.cjs). */
  readonly mcpShim?: McpShim;
  /** Records in flight (`sent - ack`) a host may have before the pump waits for its ack. 0: no window. */
  readonly ackWindow?: number;
  /** Capture the login shell's environment for the CLIs (default on). */
  readonly loginShell?: boolean;
  readonly loginTimeoutMs?: number;
  /** Pre-captured login-shell environment supplied by the CLI entrypoint (`main.ts`). */
  readonly login?: LoginShellCapture;
  /** Where the log goes (default `<root>/logs/daemon.log`). */
  readonly logFile?: string;
  /** A module of runtimes to add to oar's own (a test's scripted CLI). */
  readonly withRuntimes?: string;
  /** Interval (ms) between periodic `.deps` TTL tidy sweeps (default 1 hour). */
  readonly depsTidyIntervalMs?: number;
  /** Idle timeout (ms) for managed Chromium with 0 live tabs (default 10 minutes). */
  readonly browserIdleMs?: number;
  /** Unattended timeout (ms) before reaping browser processes when no host/session is active. */
  readonly browserUnattendedMs?: number;
  /** Interval (ms) for low-frequency machine resource push notifications to connected hosts (default 15s; 0 disables). */
  readonly resourcePushMs?: number;
}

/** How the daemon ended. */
export interface DaemonEnd {
  readonly code: number;
  readonly why: string;
}

export interface DaemonInstance {
  readonly options: DaemonOptions;
  readonly at: Paths;
  readonly startedAt: number;
  readonly idleMs: number;
  readonly unattendedMs: number;
  readonly depsTidyIntervalMs: number;
  readonly retainBytes: number;
  readonly journalBytes: number;
  readonly mcpHoldMs: number;
  readonly ackWindow: number;
  readonly resourcePushMs: number;
  readonly log: DaemonLog;
  readonly writeLog: (...args: Parameters<DaemonLog>) => Promise<void>;
  readonly self: ReturnType<typeof identity>;
  readonly own: ReturnType<typeof ownProcess>;
  readonly pidText: string;
  readonly isNamedPipe: boolean;
}

export async function daemonInstance(
  options: DaemonOptions,
): Promise<DaemonInstance> {
  const startedAt = Date.now();
  const at = options.paths;
  const idleMs = options.idleMs ?? DAEMON_IDLE_MS;
  const unattendedMs = options.unattendedMs ?? UNATTENDED_SESSION_MS;
  const depsTidyIntervalMs = options.depsTidyIntervalMs ?? 60 * 60_000;
  const retainBytes = options.retainBytes ?? 32 * 1024 * 1024;
  const journalBytes =
    options.journalBytes ??
    (options.retainBytes !== undefined ? 0 : DEFAULT_JOURNAL_BYTES);
  const mcpHoldMs =
    options.mcpHoldMs !== undefined
      ? Math.max(0, options.mcpHoldMs)
      : Math.min(DEFAULT_MCP_HOLD_MS, unattendedMs);
  const ackWindow = options.ackWindow ?? 0;
  const resourcePushMs = options.resourcePushMs ?? 15_000;
  const logFile = options.logFile ?? `${at.logs}/daemon.log`;
  await mkdir(at.run, { recursive: true, mode: 0o700 });
  await mkdir(at.logs, { recursive: true, mode: 0o700 });
  await chmod(at.run, 0o700).catch(() => undefined);
  const sink = (line: string): Promise<void> =>
    appendFile(logFile, line).catch(() => undefined);
  const writeLog = (
    scope: string,
    message: string,
    extra?: Record<string, unknown>,
  ): Promise<void> => sink(logLine(scope, message, extra));
  const baseSelf = identity();
  const self =
    options.fingerprint !== undefined
      ? { ...baseSelf, sha256: options.fingerprint }
      : baseSelf;
  const own = ownProcess();
  const log: DaemonLog = (...args) => {
    void writeLog(...args);
  };
  log("daemon", "starting", {
    ...self,
    ...own,
    argv: process.argv.slice(2),
    idleMs,
    unattendedMs,
    ackWindow,
    retainBytes,
  });
  const isNamedPipe = at.socket.startsWith("\\\\.\\pipe\\");
  const started = Date.now();
  const pidText = `${process.pid} ${started} ${self.sha256}\n`;
  return {
    options,
    at,
    startedAt,
    idleMs,
    unattendedMs,
    depsTidyIntervalMs,
    retainBytes,
    journalBytes,
    mcpHoldMs,
    ackWindow,
    resourcePushMs,
    log,
    writeLog,
    self,
    own,
    pidText,
    isNamedPipe,
  };
}

/** Whether a process is there to be signalled (it is, or it is somebody else's: either way alive). */
function living(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isRecord(error) && error.code === "EPERM";
  }
}

/**
 * What the process of a pid was run as, where the system says (Linux, in `/proc`; elsewhere, as
 * macOS, with `ps`): its command line. Null where it does not say.
 */
async function commandLineOf(pid: number): Promise<string | null> {
  const fromProc = await readFile(`/proc/${pid}/cmdline`, "utf8").then(
    (text) => text.split("\0").join(" "),
    () => null,
  );
  if (fromProc !== null) {
    return fromProc;
  }
  return new Promise<string | null>((resolve) => {
    execFile("ps", ["-p", String(pid), "-o", "command="], (error, stdout) => {
      resolve(error === null ? stdout : null);
    });
  });
}

/** A build of this program where the host puts them on the machine (`versions/<hash>.cjs`). */
const A_BUILD = VERSION_BUILD_RE;
/** This process's own program file, as a daemon of this program is named in a command line. */
const OWN_FILE = basename(process.argv[1] ?? "");

/** Whether a command line is that of a daemon of this program: this build's file, or another build's. */
const ofThisProgram = (line: string): boolean =>
  A_BUILD.test(line) || (OWN_FILE !== "" && line.includes(OWN_FILE));

/** What another daemon on this socket says of itself, or null when there is none. */
async function whoIsThere(
  socketPath: string,
): Promise<Record<string, unknown> | null> {
  const socket = createConnection(socketPath);
  const answer = new Promise<Record<string, unknown> | null>((resolve) => {
    const decoder = new FrameDecoder();
    let done = false;
    const finish = (value: Record<string, unknown> | null): void => {
      if (done) {
        return;
      }
      done = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => {
      finish(null);
    }, 2000);
    socket.once("connect", () => {
      socket.write(
        encodeJson(
          { jsonrpc: "2.0", id: 1, method: "hello", params: {} },
          1,
          0,
        ),
      );
    });
    socket.on("data", (chunk: Buffer) => {
      let frames;
      try {
        frames = decodeAllFrames(decoder, chunk);
      } catch {
        finish(null);
        return;
      }
      for (const frame of frames) {
        if (frame.type !== FrameType.Regular) {
          continue;
        }
        try {
          const message = parseJson(frame.payload);
          if (
            !("method" in message) &&
            message.id === 1 &&
            isRecord(message.result)
          ) {
            finish(message.result);
          }
        } catch {
          // Not an answer.
        }
      }
    });
    socket.once("error", () => {
      finish(null);
    });
    socket.once("end", () => {
      finish(null);
    });
  });
  return answer;
}

async function checkAddress(
  instance: DaemonInstance,
): Promise<DaemonEnd | undefined> {
  const { at, isNamedPipe, writeLog: log } = instance;
  // One daemon for a user and a protocol: one that is already listening is left to it.
  const other = await whoIsThere(at.socket);
  if (other !== null) {
    await log(
      "daemon",
      "another daemon is listening on this socket: leaving it to it",
      {
        pid: other.pid,
        sha256: other.sha256,
      },
    );
    return { code: 0, why: "another daemon is listening" };
  }
  const pidKept = await readFile(at.pidFile, "utf8").catch(() => "");
  const [pidWord] = pidKept.split(" ");
  const pid = Number(pidWord);
  if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && living(pid)) {
    // After a restart of the machine the number may be another process's: the file is then one a
    // daemon that died left, and is no daemon's word to leave the socket to. It is refused only
    // where the process is a daemon of this program, or where the system does not say what it is.
    const run = await commandLineOf(pid);
    if (run === null || ofThisProgram(run)) {
      await log(
        "daemon",
        "refusing to start: the pid file names a living process",
        { pidFile: at.pidFile, pid },
      );
      return { code: 3, why: `the pid file names a living process (${pid})` };
    }
    await log(
      "daemon",
      "the pid file names a process that is no daemon of this program: one left behind, and replaced",
      { pidFile: at.pidFile, pid, run: run.slice(0, 200) },
    );
  }
  // A socket file left by a daemon that died: nothing answers on it (named pipes on Windows are not filesystem paths).
  if (!isNamedPipe) {
    await rm(at.socket, { force: true }).catch(() => undefined);
  }
  return undefined;
}

/**
 * Nobody can take another daemon's files between checking its PID and listening.
 * This empty, per-socket SQLite file only supplies an OS lock. It has no tables or
 * application state, and a crash releases it without leaving a stale lock to steal.
 */
export async function startExclusive(
  instance: DaemonInstance,
  start: () => Promise<{ ended: Promise<DaemonEnd> }>,
): Promise<DaemonEnd | { ended: Promise<DaemonEnd> }> {
  const lock = new DatabaseSync(instance.at.pidFile + ".startup");
  try {
    try {
      lock.exec("BEGIN EXCLUSIVE");
    } catch (error) {
      if (!isRecord(error) || error.errcode !== 5) {
        throw error;
      }
      const why = "another daemon is starting";
      await instance.writeLog("daemon", why);
      return { code: 0, why };
    }
    const unavailable = await checkAddress(instance);
    if (unavailable) {
      return unavailable;
    }
    const running = await start();
    return running;
  } finally {
    lock.close();
  }
}

export async function takeAway(instance: DaemonInstance): Promise<void> {
  const { at, pidText, isNamedPipe } = instance;
  const kept = await readFile(at.pidFile, "utf8").catch(() => "");
  if (kept !== pidText) {
    return;
  }
  await rm(at.pidFile, { force: true }).catch(() => undefined);
  if (!isNamedPipe) {
    await rm(at.socket, { force: true }).catch(() => undefined);
  }
}

export async function listen(
  instance: DaemonInstance,
  server: Server,
): Promise<void> {
  const { at, pidText, isNamedPipe, log, startedAt } = instance;
  // The pid file before the socket can be connected to: a relay reads it once, as it connects,
  // and ends when the process it names is gone; one a dead daemon left names that daemon still.
  await writeFile(at.pidFile, pidText, { mode: 0o600 });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(at.socket, () => {
        resolve();
      });
    });
  } catch (error) {
    // Not a daemon's word after all. The socket is left: a listen refused may have found one there.
    const kept = await readFile(at.pidFile, "utf8").catch(() => "");
    if (kept === pidText) {
      await rm(at.pidFile, { force: true }).catch(() => undefined);
    }
    throw error;
  }
  // No other daemon can still own these journals. This runs before an accepted
  // connection can create the first journal of our generation.
  sweepJournals(at.journal);
  if (!isNamedPipe) {
    await chmod(at.socket, 0o600).catch(() => undefined);
  }
  log("daemon", "listening", {
    socket: at.socket,
    pidFile: at.pidFile,
    startupMs: Date.now() - startedAt,
  });
}
