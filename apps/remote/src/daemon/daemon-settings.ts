import { appendFile, chmod, mkdir } from "node:fs/promises";
import {
  DAEMON_IDLE_MS,
  DEFAULT_JOURNAL_BYTES,
  DEFAULT_MCP_HOLD_MS,
  UNATTENDED_SESSION_MS,
} from "@yuki/remote-protocol";
import type { Registry } from "@yuki/runtimes";
import type { LoginShellCapture } from "../login-env";
import { identity, logLine, ownProcess, type Paths } from "../self";
import type { DaemonLog } from "./daemon-state";
import type { McpShim } from "./mcp-bridges";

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
  readonly registry?: Registry;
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
  await chmod(at.run, 0o700).catch(() => {});
  const writeLog = async (
    scope: string,
    message: string,
    extra?: Record<string, unknown>,
  ): Promise<void> => {
    try {
      await appendFile(logFile, logLine(scope, message, extra));
    } catch {
      // A full log device must not interrupt session delivery or shutdown.
    }
  };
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
