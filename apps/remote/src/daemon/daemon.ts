import type { WorkspaceOp } from "@yuki/reposcan/workspace-file";
/*
 * The daemon: one for each Unix user, listening on a Unix socket under the user's home
 * (`self.ts`, `paths()`), started by the host detached from the SSH session that started it, so
 * that it outlives every SSH connection. Every oar session it opens is its own, with the coding
 * CLI as a grandchild in a session of its own, and nothing in an SSH connection's death reaches
 * either: the host comes back on a new connection and attaches to the session where it left off.
 *
 * Each SSH connection is one relay (`relay.ts`) over stdio, which is one client of the socket.
 * A client sees a session through a cursor into the session's ring of records (`records.ts`):
 * `session.start` and `session.attach` set the cursor, and a pump writes the records after it
 * while the socket takes them (a write that would block waits for its drain) and while the
 * client's acknowledged window is open (`sent - ack < window`). Nothing is queued for a slow
 * client: it is held back and caught up from the ring, so the daemon's memory is the ring and
 * not a copy per client.
 *
 * The replies to a control are written after the records the control produced, so that the host
 * reads the request and the response in the stream before it reads the answer. Every frame's
 * `ack` is read before the frame is acted on, keepalives included: the host's ack travels on
 * whatever it sends next.
 *
 * One daemon for one user and one major version of the protocol (the host decides which build
 * runs, `hosts.ts` `deploy.ts`): a daemon already listening is left to it, a pid file that
 * names a living process is refused, and on the way out only what is its own is taken away.
 *
 * It exits when nothing is left to do: no session alive, nothing left unread, and no host
 * connected for `idleMs` (orca's quarter of an hour). A session still running with no host
 * connected is not idle: the work goes on until the session ends, as the user asked (a dropped
 * connection is not a stop), and the idle count starts after it.
 *
 * A session that is only open, waiting for an input, with no host connected for `unattendedMs`
 * (ten minutes) is let go: the host's own rule for an idle session (`apps/host/src/sessions/
 * index.ts`, `IDLE_MS`), kept here for a host that is not there to apply it (stopped, or with
 * its connection gone), where before the CLI waited for good and the daemon with it.
 *
 * What a session said that no host has read is kept for the host that comes back, and the daemon
 * with it: before, that was the idle CLI's doing, for as long as it stayed. A session is
 * forgotten, and the daemon may leave, only once all of it has been read.
 *
 * A bridge (the host's tools, `mcp-shim.ts`) is the session's, and not its MCP server process's:
 * a CLI starts such a server more than once in a session (a probe as the session opens, then the
 * one a turn speaks to), and a server that ends takes no bridge with it. What the CLI starts next
 * asks for the same id and is served on it, until the session's end closes it for good.
 */
import { createRemoteBrowsers } from "./browsers";
import { machineLibrary } from "./library";
import { createRemoteSchedules } from "./schedules";
import { bridgeLocalMcpServers } from "../../../host/src/mcp/local-bridge";
import { jsonRpcIdsOf } from "../../../host/src/mcp/jsonrpc-bridge";
import {
  applyProfileEnvOverlay,
  isValidProfileId,
  nativeUsage,
  isLeaderLaunch,
  ProfileRemovedError,
  ProfileStorageError,
  SessionWork,
  YUKI_MCP_BRIDGE_NAME,
  type ProfileEnvOverlay,
} from "@yuki/runtimes";
import { execFile } from "node:child_process";
import {
  appendFile,
  chmod,
  mkdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { basename, join } from "node:path";
import * as oar from "@botiverse/oar";
import * as kernel from "@botiverse/oar/kernel";
import type {
  ControlOutcome,
  GoalSetOptions,
  RawEvent,
  Session,
  SessionOptions,
} from "@botiverse/oar";
import {
  isIsolatedProfileRuntime,
  type MachinePlaceOp,
  type RustSessionActivation,
} from "@yuki/client-contracts";
import { layerfsSessionEnv } from "@yuki/reposcan";
import type { ProjectFilesOp } from "@yuki/reposcan/project-files";
import {
  resolveRustSessionEnv,
  rustAccelerationPromptNote,
} from "../rust-acceleration";
import {
  BROWSER_OPENED_NOTIFICATION,
  DAEMON_IDLE_MS,
  DEFAULT_JOURNAL_BYTES,
  DEFAULT_MCP_HOLD_MS,
  decodeAllFrames,
  encodeFrame,
  encodeJson,
  ErrorCode,
  errorMessage,
  FrameDecoder,
  FrameType,
  isJsonFrame,
  parseJson,
  UNATTENDED_SESSION_MS,
  VERSION_BUILD_RE,
  type JsonRpcMessage,
  type JsonRpcRequest,
  type MethodName,
  type NotificationName,
  type RemoteProfileRef,
  type SessionAlreadyExistsData,
  type WorktreeMethod,
} from "../protocol";
import { loginShellEnvironment, type LoginShellCapture } from "../login-env";
import {
  identity,
  isBundledBuild,
  logLine,
  ownProcess,
  type Paths,
  selfPath,
} from "../self";
import {
  badRequest,
  Refused,
  remoteError,
  shapeOf,
  type RefusalShape,
} from "./errors";
import { machineOptions } from "./permissions";
import {
  MachinePresenceResourceSampler,
  resourcesMeaningfullyChanged,
  SessionResourceMonitor,
} from "../monitor";
import { leftOut, Ring, sweepJournals } from "./records";
import { makeServices } from "./services";
import { Writer } from "./writer";

function parseRemoteProfileRef(raw: unknown): RemoteProfileRef | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw badRequest("Invalid profile reference");
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== "string" || !isValidProfileId(obj.id)) {
    throw badRequest("Invalid profile id");
  }
  return {
    id: obj.id,
    ...(typeof obj.sharedHostAssets === "boolean"
      ? { sharedHostAssets: obj.sharedHostAssets }
      : {}),
  };
}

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
  readonly mcpShim?: {
    readonly command: string;
    readonly args: (bridgeId: string, paths: Paths) => string[];
  };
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

/** Why a session the daemon let go is over, as the host that comes back reads it. */
const LET_GO = "let go: nothing under way with no host connected";

interface Entry {
  readonly work: SessionWork;
  readonly additionalDirectories: readonly string[];
  readonly rustSignature: string;
  readonly profileId: string | null;
  readonly restricted: boolean;
  /** A missing record invalidates replies for this reader until its next attach. */
  readonly gaps: WeakMap<Client, RefusalShape>;
  readonly sessionId: string;
  readonly hostId: string;
  readonly runtimeId: string;
  readonly session: Session;
  readonly startedAt: number;
  /** The directory it was asked to work in (the host's `options.cwd`), for `daemon.status`. */
  readonly cwd: string | null;
  readonly ops: Map<string, { fingerprint: string; result: unknown }>;
  /** The bridges the host asked for it (`mcp` of its `session.start`): the session's, closed with it. */
  readonly bridges: readonly string[];
  /** Per-session local credential-free stdio socket bridges for remote library MCP servers. */
  closeLocalMcp: (() => Promise<void>) | undefined;
  readonly ring: Ring;
  /** Unresolved `toApp` interactive requests (user questions / approvals) waiting for a host answer. */
  readonly pendingRequests: Map<string, RawEvent>;
  dead: boolean;
  diedAt: number | null;
  reason: string | null;
  unsubscribe: () => void;
  /** Since when it has been open with nothing under way and no host connected; null when it is not so now. */
  quietSince: number | null;
  /** Being let go by the daemon: not to be let go twice. */
  lettingGo: boolean;
  /** The last record a host was sent, or said it had read; what comes after it no host has read. */
  readTo: number;
}

/** What answers one method of the protocol: who asked, the request's id, and what it carried. */
type Handling = (
  client: Client,
  id: number,
  params: Record<string, unknown>,
) => void | Promise<void>;

interface Deferred {
  readonly sessionId: string;
  readonly targetSeq: number;
  readonly run: (gap?: RefusalShape) => void;
}

interface HeldMcp {
  readonly data: string;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly why: "disconnected" | "offline";
}

interface Bridge {
  readonly bridgeId: string;
  readonly name: string;
  readonly hostId: string;
  owner: Client | null;
  shim: Client | null;
  /** The latest shim went away before its host answered. An ordinary completed probe is fine. */
  lostPending: boolean;
  /** True once the current owner has registered its local bridge handlers and is ready to receive traffic. */
  claimed: boolean;
  /** Timestamp when the host disconnected; bounds the grace hold window across sequential calls. */
  disconnectedAt: number | null;
  /** Request ids forwarded to the host, mapped to their raw JSON-RPC line so they can be replayed if the host drops mid-call. */
  readonly pending: Map<number | string, string>;
  /** Requests held during the reconnect grace window (`mcpHoldMs`) waiting for a host to return. */
  readonly held: Map<number | string, HeldMcp>;
  /** Notifications (no JSON-RPC id) queued while the host is away. */
  readonly heldNotifications: string[];
}

interface Client {
  readonly id: number;
  kind: "host" | "shim";
  pid?: number;
  ppid?: number;
  readonly socket: Socket;
  readonly writer: Writer;
  /** sessionId to the last record seq sent. */
  readonly attached: Map<string, number>;
  readonly deferred: Deferred[];
  readonly bridges: Set<string>;
  readonly places: Set<string>;
  sentRecords: number;
  acked: number;
  closed: boolean;
  readonly connectedAt: number;
  framesIn: number;
  bytesIn: number;
}

/** A control's answer, as the host reads the same facts off the mirrored records. */
function outcomeOf(outcome: ControlOutcome): Record<string, unknown> {
  const { request: _request, response: _response, ...rest } = outcome;
  return rest;
}

/** Whether a process is there to be signalled (it is, or it is somebody else's: either way alive). */
function living(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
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
  if (fromProc !== null) return fromProc;
  return await new Promise<string | null>((resolve) => {
    execFile("ps", ["-p", String(pid), "-o", "command="], (error, stdout) => {
      resolve(error === null ? stdout.toString() : null);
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
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), 2_000);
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
      for (const frame of decodeAllFrames(decoder, chunk)) {
        if (frame.type !== FrameType.Regular) continue;
        try {
          const message = parseJson(frame.payload);
          if (
            !("method" in message) &&
            message.id === 1 &&
            message.result !== undefined
          )
            finish(message.result as Record<string, unknown>);
        } catch {
          // Not an answer.
        }
      }
    });
    socket.once("error", () => finish(null));
    socket.once("end", () => finish(null));
  });
  return await answer;
}

export async function runDaemon(options: DaemonOptions): Promise<DaemonEnd> {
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
  const mcpShim = options.mcpShim;
  const ackWindow = options.ackWindow ?? 0;
  const resourcePushMs = options.resourcePushMs ?? 15_000;
  const logFile = options.logFile ?? `${at.logs}/daemon.log`;
  await mkdir(at.run, { recursive: true, mode: 0o700 });
  await mkdir(at.logs, { recursive: true, mode: 0o700 });
  await chmod(at.run, 0o700).catch(() => undefined);
  sweepJournals(at.journal);
  const sink = (line: string): Promise<void> =>
    appendFile(logFile, line).catch(() => undefined);
  const log = (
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
  log("daemon", "starting", {
    ...self,
    ...own,
    argv: process.argv.slice(2),
    idleMs,
    unattendedMs,
    ackWindow,
    retainBytes,
  });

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
  const isNamedPipe = at.socket.startsWith("\\\\.\\pipe\\");
  if (!isNamedPipe) {
    await rm(at.socket, { force: true }).catch(() => undefined);
  }

  const started = Date.now();
  const pidText = `${process.pid} ${started} ${self.sha256}\n`;
  let stopping: "idle" | "signal" | "request" | null = null;
  const ended = Promise.withResolvers<DaemonEnd>();

  // The login shell's environment, once, for everything the daemon starts.
  const login: LoginShellCapture =
    options.login ??
    (options.loginShell === false
      ? {
          status: "fallback",
          shell: "",
          ms: 0,
          timedOut: false,
          changed: [],
          pathSegments: [],
          problem: "not asked",
          overlay: {},
          env: {},
        }
      : await loginShellEnvironment({
          timeoutMs: options.loginTimeoutMs ?? 5_000,
        }));
  log(
    "login-shell",
    login.status === "captured" ? "captured" : "fallback",
    login.problem === undefined
      ? {
          shell: login.shell,
          ms: login.ms,
          pathSegments: login.pathSegments.length,
          overlayNames: Object.keys(login.overlay),
        }
      : {
          shell: login.shell,
          ms: login.ms,
          timedOut: login.timedOut,
          problem: login.problem,
        },
  );
  const daemonBuild = options.build;
  const services = await makeServices({
    paths: at,
    login,
    withRuntimes: options.withRuntimes,
    build: daemonBuild,
    registry: options.registry,
    // What the dependencies of a worktree came to (`reposcan/deps.ts`): a line in the daemon's log
    // and nothing more, since a machine that cannot install them leaves the executor to it.
    warn: (message) => {
      void log("deps", message);
    },
    oar,
    kernel,
  });

  const library = machineLibrary(
    at.root,
    (message) => {
      void log("library", message);
    },
    services.env.HOME || undefined,
    services.env,
  );
  const remoteSchedules = createRemoteSchedules({
    root: at.root,
    registry: services.registry,
    profiles: services.profiles,
    login,
    log: (event, data) => {
      void log("schedules", event, data);
    },
    onRunUpdated: (run) => {
      for (const client of hostClients()) {
        notify(client, "schedules.runUpdated", { run });
      }
    },
  });
  await remoteSchedules.init();
  const entries = new Map<string, Entry>();
  const bridges = new Map<string, Bridge>();
  const clients = new Set<Client>();
  let nextClientId = 1;
  const clientById = (clientId: number): Client | undefined => {
    for (const client of clients) {
      if (client.id === clientId && !client.closed) {
        return client;
      }
    }
    return undefined;
  };
  const remoteBrowsers = createRemoteBrowsers({
    root: at.root,
    env: services.env,
    ...(options.browserIdleMs === undefined
      ? {}
      : { browserIdleTimeoutMs: options.browserIdleMs }),
    unattendedMs: options.browserUnattendedMs ?? unattendedMs,
    log: (scope, message, extra) => {
      void log(scope, message, extra);
    },
    isClientWritable: (clientId) => {
      const client = clientById(clientId);
      return client !== undefined && client.writer.writable;
    },
    onFrame: (clientId, frame) => {
      const client = clientById(clientId);
      if (client === undefined) {
        return;
      }
      notify(client, "browser.frame", frame);
    },
    onState: (state) => {
      for (const client of hostClients()) {
        notify(client, "browser.state", state);
      }
    },
    onSelectPopup: (popup) => {
      for (const client of hostClients()) {
        notify(client, "browser.selectPopup", popup);
      }
    },
    onDownload: (download) => {
      for (const client of hostClients()) {
        notify(client, "browser.download", download);
      }
    },
    onClosed: (closed) => {
      for (const client of hostClients()) {
        notify(client, "browser.closed", closed);
      }
    },
    onOpened: (opened) => {
      for (const client of hostClients()) {
        notify(client, BROWSER_OPENED_NOTIFICATION, opened);
      }
    },
  });
  let idleSince: number | null = null;
  let startingOrControlling = 0;
  let sweep: ReturnType<typeof setInterval> | undefined;
  let activeDepsTidy: Promise<void> | null = null;
  let lastDepsTidyAt = Date.now();
  const triggerDepsTidy = (now: number): void => {
    if (stopping !== null || activeDepsTidy !== null) return;
    lastDepsTidyAt = now;
    const job = services
      .evictKeptDeps(now)
      .catch(() => undefined)
      .finally(() => {
        if (activeDepsTidy === job) activeDepsTidy = null;
      });
    activeDepsTidy = job;
  };

  const hostClients = (): Client[] =>
    [...clients].filter((client) => client.kind === "host" && !client.closed);
  const liveSessions = (): Entry[] =>
    [...entries.values()].filter((entry) => !entry.dead);
  /** Whether a session said what no host has read yet: it is kept for the host that comes back. */
  const unread = (entry: Entry): boolean => entry.readTo < entry.ring.lastSeq;

  /* ---------------------------------------------------------------- per-client pump and replies */

  /** A record to a host as the frame that says it; one too large for a frame goes as one left out. */
  const frameOf = (sessionId: string, record: RawEvent): Buffer => {
    const frame = (kept: RawEvent): Buffer =>
      encodeJson(
        {
          jsonrpc: "2.0",
          method: "session.record",
          params: { sessionId, seq: kept.seq, record: kept },
        },
        nextId(),
        0,
      );
    try {
      return frame(record);
    } catch {
      // The ring takes no such record now; one kept before it did is passed on as left out, and
      // the pump goes on with what follows it, where before it stopped there for good.
      log("session", "a record too large for the connection was left out", {
        sessionId,
        seq: record.seq,
      });
      return frame(leftOut(record, 0));
    }
  };

  const pump = (client: Client): void => {
    if (client.closed) return;
    for (;;) {
      let progress = false;
      for (const [sessionId, sent] of client.attached) {
        const entry = entries.get(sessionId);
        if (entry === undefined) continue;
        if (!client.writer.writable) return;
        if (ackWindow > 0 && client.sentRecords - client.acked >= ackWindow)
          break;
        const next = sent + 1;
        if (next > entry.ring.lastSeq) continue;
        if (!entry.ring.has(sent)) {
          // The client fell behind what the ring keeps: it must attach again from further on.
          client.attached.delete(sessionId);
          const data = {
            sessionId,
            sentSeq: sent,
            earliestSeq: entry.ring.firstSeq,
            lastSeq: entry.ring.lastSeq,
          };
          const gap = {
            code: ErrorCode.gap,
            message:
              "The session advanced past the replay window. Attach again from the available records.",
            data,
          };
          entry.gaps.set(client, gap);
          notify(client, "session.gap", data);
          // Refuse pending replies before a new attach can clear the gap.
          for (const waiting of [...client.deferred]) {
            if (waiting.sessionId !== sessionId) continue;
            client.deferred.splice(client.deferred.indexOf(waiting), 1);
            waiting.run(gap);
          }
          continue;
        }
        const record = entry.ring.next(sent);
        if (record === undefined) continue;
        client.writer.write(frameOf(sessionId, record));
        client.attached.set(sessionId, record.seq);
        if (record.seq > entry.readTo) entry.readTo = record.seq;
        client.sentRecords += 1;
        progress = true;
      }
      // Replies wait for the records that precede them.
      for (const waiting of [...client.deferred]) {
        // A normal close removes the cursor only after sending the last record.
        const sent = client.attached.get(waiting.sessionId);
        if (sent !== undefined && sent < waiting.targetSeq) continue;
        client.deferred.splice(client.deferred.indexOf(waiting), 1);
        waiting.run();
        progress = true;
      }
      if (!progress) return;
    }
  };

  let frameCounter = 0;
  const nextId = (): number => {
    frameCounter = (frameCounter + 1) >>> 0;
    return frameCounter;
  };

  const respond = (client: Client, id: number, result: unknown): void => {
    client.writer.write(
      encodeJson({ jsonrpc: "2.0", id, result }, nextId(), 0),
    );
    pump(client);
  };
  const respondAfter = (
    client: Client,
    id: number,
    result: unknown,
    sessionId: string,
    targetSeq: number,
  ): void => {
    if (client.closed) return;
    const gap = entries.get(sessionId)?.gaps.get(client);
    if (gap) return reject(client, id, gap);
    const frame = encodeJson({ jsonrpc: "2.0", id, result }, nextId(), 0);
    const sent = client.attached.get(sessionId);
    if (sent === undefined || sent >= targetSeq) client.writer.write(frame);
    else
      client.deferred.push({
        sessionId,
        targetSeq,
        run: (missed) => {
          if (missed) reject(client, id, missed);
          else client.writer.write(frame);
        },
      });
    pump(client);
  };
  const reject = (client: Client, id: number, error: RefusalShape): void => {
    if (!client.closed)
      client.writer.write(
        encodeJson({ jsonrpc: "2.0", id, error }, nextId(), 0),
      );
  };
  const notify = (
    client: Client,
    method: string,
    params: Record<string, unknown>,
  ): void => {
    if (client.closed) return;
    client.writer.write(
      encodeJson({ jsonrpc: "2.0", method, params }, nextId(), 0),
    );
  };

  /* ---------------------------------------------------------------- sessions */

  const trackPendingRequest = (entry: Entry, record: RawEvent): void => {
    if (record.kind === "request" && record.direction === "toApp") {
      entry.pendingRequests.set(record.id, record);
      return;
    }
    if (record.kind === "response") {
      entry.pendingRequests.delete(record.requestId);
      return;
    }
    if (
      record.sessionId === entry.sessionId &&
      record.agentPath.length === 0 &&
      record.kind === "frame" &&
      record.body.events.some((event) => event.kind === "turn_ended")
    ) {
      entry.pendingRequests.clear();
    }
  };

  const observe = (entry: Entry): void => {
    entry.unsubscribe = entry.session.rawEvents((record) => {
      entry.work.seeRecord(record);
      trackPendingRequest(entry, record);
      entry.ring.push(record);
      const root =
        record.sessionId === entry.sessionId && record.agentPath.length === 0;
      if (
        root &&
        record.kind === "response" &&
        (record.body.kind === "exited" || record.body.kind === "released")
      )
        markDead(
          entry,
          record.body.kind === "exited"
            ? `exited: code ${String(record.body.code)}${record.body.reason === undefined ? "" : ` (${record.body.reason})`}`
            : "released",
        );
      for (const client of hostClients())
        if (client.attached.has(entry.sessionId)) pump(client);
    });
  };

  const clearHeldBridge = (bridge: Bridge): void => {
    for (const item of bridge.held.values()) clearTimeout(item.timer);
    bridge.held.clear();
    bridge.heldNotifications.length = 0;
  };

  const detachShim = (bridge: Bridge, reason: string): void => {
    bridge.lostPending = bridge.pending.size > 0 || bridge.held.size > 0;
    bridge.shim = null;
    bridge.pending.clear();
    clearHeldBridge(bridge);
    if (bridge.owner !== null && !bridge.owner.closed)
      notify(bridge.owner, "mcp.close", { bridgeId: bridge.bridgeId, reason });
  };

  /**
   * The session's end takes its bridges with it: the host that served the tools is told, and the
   * CLI's MCP server, when one is still there, is told too and goes. Nothing is served for a
   * session that can no longer run.
   */
  const endBridges = (entry: Entry, reason: string): void => {
    for (const bridgeId of entry.bridges) {
      const bridge = bridges.get(bridgeId);
      if (bridge === undefined) continue;
      const owner = bridge.owner;
      const shim = bridge.shim;
      bridge.owner = null;
      bridge.shim = null;
      bridge.claimed = false;
      bridge.pending.clear();
      clearHeldBridge(bridge);
      bridges.delete(bridgeId);
      owner?.bridges.delete(bridgeId);
      shim?.bridges.delete(bridgeId);
      if (owner !== null && !owner.closed)
        notify(owner, "mcp.close", { bridgeId, reason });
      if (shim !== null && !shim.closed)
        notify(shim, "mcp.close", { bridgeId, reason });
    }
    const closeLocal = entry.closeLocalMcp;
    entry.closeLocalMcp = undefined;
    if (closeLocal !== undefined) {
      void closeLocal().catch(() => undefined);
    }
  };

  const markDead = (entry: Entry, reason: string): void => {
    if (entry.dead) return;
    entry.dead = true;
    entry.diedAt = Date.now();
    entry.pendingRequests.clear();
    // One the daemon is letting go says so to the host that comes back, and not the signal its
    // going came by.
    entry.reason = entry.lettingGo ? LET_GO : reason;
    log("session", "closed", {
      sessionId: entry.sessionId,
      hostId: entry.hostId,
      reason: entry.reason,
      lastSeq: entry.ring.lastSeq,
      records: entry.ring.length,
    });
    endBridges(entry, entry.reason);
    for (const client of hostClients()) {
      if (!client.attached.has(entry.sessionId)) continue;
      const lastSeq = entry.ring.lastSeq;
      client.deferred.push({
        sessionId: entry.sessionId,
        targetSeq: lastSeq,
        run: (gap) => {
          if (gap) return;
          notify(client, "session.closed", {
            sessionId: entry.sessionId,
            reason: entry.reason,
            lastSeq,
          });
          client.attached.delete(entry.sessionId);
        },
      });
      pump(client);
    }
    idleSince = null;
  };

  const underWay = (entry: Entry): boolean => entry.work.busy(entry.session);

  const rootTurnRunning = (entry: Entry): boolean => {
    if (entry.dead) return false;
    try {
      const { value } = entry.session.status();
      return value.kind === "running" || value.pendingPrompt !== undefined;
    } catch {
      return false;
    }
  };

  /**
   * The daemon's own letting go of a session, for a host that is not connected to do it: the
   * host's rule for an idle one, with nothing under way in it (the sweep sees to that).
   */
  const letGo = async (entry: Entry): Promise<void> => {
    const sessionId = entry.sessionId;
    const said = entry.ring.lastSeq;
    entry.lettingGo = true;
    log(
      "session",
      "let go: open with nothing under way, and no host connected",
      {
        sessionId,
        hostId: entry.hostId,
        quietForMs: Date.now() - (entry.quietSince ?? Date.now()),
        unattendedMs,
      },
    );
    try {
      await entry.session.dispose();
    } catch (error) {
      log("session", "letting go threw", {
        sessionId,
        error: errorMessage(error),
      });
    }
    if (!entry.dead) markDead(entry, LET_GO);
    // Nothing of it was unread: the lines its going wrote are not held for a host, or the daemon
    // would stay for them. What it said before is held, as any session's is.
    if (entry.readTo >= said) entry.readTo = entry.ring.lastSeq;
  };

  /** Goal fields the host may set. Status and budget are omitted when absent. */
  const goalOptions = (raw: unknown): GoalSetOptions => {
    const options = (raw ?? {}) as Record<string, unknown>;
    const status =
      typeof options.status === "string" && options.status.trim() !== ""
        ? options.status.trim()
        : undefined;
    const budget = options.tokenBudget;
    const tokenBudget =
      typeof budget === "number" && Number.isInteger(budget) && budget > 0
        ? budget
        : undefined;
    return {
      objective: text(options, "objective"),
      ...(status === undefined ? {} : { status }),
      ...(tokenBudget === undefined ? {} : { tokenBudget }),
    };
  };

  const text = (params: Record<string, unknown>, name: string): string => {
    const value = params[name];
    if (typeof value !== "string" || value === "")
      throw badRequest(`${name} must be a word`);
    return value;
  };

  const pullRequestBinding = (params: Record<string, unknown>) => ({
    root: text(params, "root"),
    scope: text(params, "scope"),
    ...(params.canonicalKey === undefined
      ? {}
      : { canonicalKey: text(params, "canonicalKey") }),
    ...(params.remoteName === undefined
      ? {}
      : { remoteName: text(params, "remoteName") }),
  });

  const comparisonOptions = (params: Record<string, unknown>) => ({
    root: text(params, "root"),
    scope: text(params, "scope"),
    ...(params.remoteName === undefined
      ? {}
      : { remoteName: text(params, "remoteName") }),
    ...(params.base === undefined
      ? {}
      : { base: typeof params.base === "string" ? params.base : null }),
    ...(params.defaultBranch === undefined
      ? {}
      : {
          defaultBranch:
            typeof params.defaultBranch === "string"
              ? params.defaultBranch
              : null,
        }),
    ...(params.explicitBase === true ? { explicitBase: true } : {}),
    ...(params.savedComparison === undefined
      ? {}
      : {
          savedComparison:
            typeof params.savedComparison === "string"
              ? params.savedComparison
              : null,
        }),
  });

  const dictationInput = (
    raw: unknown,
  ): import("@yuki/client-contracts").DictationInput => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw))
      throw badRequest("input must be an object");
    const input = raw as Record<string, unknown>;
    if (input.kind === "sources") return { kind: "sources" };
    if (input.kind !== "transcribe")
      throw badRequest("input.kind must be sources or transcribe");
    const location = input.location;
    if (
      location !== "cloud" &&
      location !== "host-local" &&
      location !== "unknown"
    )
      throw badRequest("input.location must be cloud, host-local or unknown");
    return {
      kind: "transcribe",
      id: text(input, "id"),
      location,
      data: text(input, "data"),
    };
  };

  const rustAccelerationOf = (
    raw: unknown,
  ): { enabled?: boolean; includePromptHint?: boolean } | undefined => {
    if (raw === undefined) return undefined;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw))
      throw badRequest("rustAcceleration must be an object");
    const value = raw as Record<string, unknown>;
    if (value.enabled !== undefined && typeof value.enabled !== "boolean")
      throw badRequest("rustAcceleration.enabled must be a boolean");
    if (
      value.includePromptHint !== undefined &&
      typeof value.includePromptHint !== "boolean"
    )
      throw badRequest("rustAcceleration.includePromptHint must be a boolean");
    return {
      ...(value.enabled === undefined ? {} : { enabled: value.enabled }),
      ...(value.includePromptHint === undefined
        ? {}
        : { includePromptHint: value.includePromptHint }),
    };
  };

  /** Host ids currently in the middle of an async `session.start`, preventing TOCTOU duplicates. */
  const startingHostIds = new Set<string>();
  const MAX_REMEMBERED_OPS = 256;
  const rememberOp = (
    entry: Entry,
    operationId: string,
    fingerprint: string,
    result: unknown,
  ): void => {
    if (!entry.ops.has(operationId) && entry.ops.size >= MAX_REMEMBERED_OPS) {
      const oldest = entry.ops.keys().next().value;
      if (oldest !== undefined) entry.ops.delete(oldest);
    }
    entry.ops.set(operationId, { fingerprint, result });
  };

  const startSession = async (
    client: Client,
    params: Record<string, unknown>,
  ): Promise<{
    sessionId: string;
    targetSeq: number;
    reply: () => unknown;
  }> => {
    const hostId = text(params, "hostId");
    const runtimeId = text(params, "runtimeId");
    const existing = [...entries.values()].find(
      (entry) => entry.hostId === hostId && !entry.dead,
    );
    if (existing !== undefined) {
      throw new Refused(
        ErrorCode.already_exists,
        `a session for ${hostId} is already open`,
        {
          sessionId: existing.sessionId,
          restricted: existing.restricted,
          runtimeId: existing.runtimeId,
          cwd: existing.cwd,
          ...(existing.profileId === null
            ? {}
            : { profileId: existing.profileId }),
        } satisfies SessionAlreadyExistsData,
      );
    }
    if (startingHostIds.has(hostId))
      throw new Refused(
        ErrorCode.already_exists,
        `a session for ${hostId} is already starting`,
      );
    startingHostIds.add(hostId);
    try {
      const found = services.registry.get(runtimeId);
      if (found === undefined)
        throw new Refused(
          ErrorCode.unknown_runtime,
          `no runtime ${runtimeId} on this machine`,
          { runtimes: services.registry.list().map((each) => each.id) },
        );
      // The host's instance asked for a placement: the same choice is made here, on the real runtime.
      const placement = params.placement;
      const runtime =
        placement === undefined || placement === "auto"
          ? found
          : found.withPlacement(placement as "auto" | "shared" | "isolated");
      if (params.installation === undefined)
        throw badRequest("session.start needs the installation");
      const installation = params.installation as oar.AvailableInstallation;
      const refused =
        runtime.sessionCapabilities === undefined
          ? (runtime.refusedSessionOptions ?? {})
          : (oar.installedSessionCapabilities(runtime as never, installation)
              .refusedSessionOptions ?? {});
      const mcpTransports =
        runtime.sessionCapabilities?.(installation)?.mcpTransports;
      const supportsStdio =
        mcpTransports === undefined || mcpTransports.includes("stdio");
      const hasLoginOverlay = Object.keys(login.overlay).length > 0;
      const shimMaxLineBytes = login.overlay.YUKI_MCP_SHIM_MAX_LINE_BYTES;
      const shimEnv =
        shimMaxLineBytes !== undefined &&
        refused.mcpServerCredentials === undefined
          ? { YUKI_MCP_SHIM_MAX_LINE_BYTES: shimMaxLineBytes }
          : undefined;
      const given = (params.options ?? {}) as SessionOptions;
      const mcp = (params.mcp ?? []) as { name: string; bridgeId: string }[];
      // The host's tools come back over the bridge: a stdio MCP server the CLI starts.
      // It is told the root (or socket) of this daemon so it connects to the right listener.
      const bridged: import("@botiverse/oar").McpServer[] = mcp.map(
        (entry) => ({
          name: entry.name,
          command: mcpShim?.command ?? process.execPath,
          args:
            mcpShim !== undefined
              ? mcpShim.args(entry.bridgeId, at)
              : [
                  selfPath(),
                  "mcp",
                  "--bridge",
                  entry.bridgeId,
                  "--root",
                  at.root,
                ],
          ...(shimEnv === undefined ? {} : { env: shimEnv }),
        }),
      );
      let closeLocalMcp: (() => Promise<void>) | undefined;
      let handedOffLocalMcp = false;
      try {
        const isCredentialedStdio = (
          server: import("@botiverse/oar").McpServer,
        ): boolean =>
          "command" in server &&
          server.env !== undefined &&
          Object.keys(server.env).length > 0;
        const canBridgeLocalStdio =
          refused.mcpServers === undefined &&
          refused.mcpServerCredentials !== undefined &&
          supportsStdio;
        const toBridgeLocally: import("@botiverse/oar").McpServer[] = [];
        let effectiveGiven: SessionOptions = given;
        if (
          daemonBuild === "host" &&
          canBridgeLocalStdio &&
          !isLeaderLaunch(given) &&
          Array.isArray(given.mcpServers) &&
          given.mcpServers.some(isCredentialedStdio)
        ) {
          const keptServers: import("@botiverse/oar").McpServer[] = [];
          for (const server of given.mcpServers) {
            if (isCredentialedStdio(server)) {
              toBridgeLocally.push(
                hasLoginOverlay && "command" in server
                  ? {
                      ...server,
                      env: { ...login.overlay, ...(server.env ?? {}) },
                    }
                  : server,
              );
            } else {
              keptServers.push(server);
            }
          }
          const { mcpServers: _droppedMcp, ...restGiven } = given;
          effectiveGiven = {
            ...restGiven,
            ...(keptServers.length === 0 ? {} : { mcpServers: keptServers }),
          };
        }
        if (params.runtimeLibrary === true && !isLeaderLaunch(given)) {
          const rawCatalog = await library.servers(runtimeId);
          const catalog = hasLoginOverlay
            ? rawCatalog.map((server) =>
                "command" in server
                  ? {
                      ...server,
                      env: { ...login.overlay, ...(server.env ?? {}) },
                    }
                  : server,
              )
            : rawCatalog;
          if (catalog.length > 0 && canBridgeLocalStdio) {
            toBridgeLocally.push(...catalog);
          } else {
            bridged.push(...catalog);
          }
        }
        if (toBridgeLocally.length > 0) {
          const localBridged = await bridgeLocalMcpServers(
            toBridgeLocally,
            (message) => {
              void log("mcp", message);
            },
            isBundledBuild()
              ? {
                  shimArgs: (endpoint) => [
                    selfPath(),
                    "mcp",
                    "--local-socket",
                    endpoint,
                  ],
                }
              : {},
          );
          closeLocalMcp = localBridged.close;
          bridged.push(...localBridged.servers);
        }
        const uninjectedOptions: SessionOptions = machineOptions(
          effectiveGiven,
          bridged,
        );
        const layerEnv =
          refused.env === undefined &&
          typeof given.cwd === "string" &&
          given.cwd !== ""
            ? layerfsSessionEnv(given.cwd, {
                ...services.env,
                ...(uninjectedOptions.env ?? {}),
              })
            : undefined;
        const overlayEnvInjected =
          (hasLoginOverlay || layerEnv !== undefined) &&
          refused.env === undefined &&
          uninjectedOptions.env === undefined;
        const baseOptions: SessionOptions =
          (hasLoginOverlay || layerEnv !== undefined) &&
          refused.env === undefined
            ? {
                ...uninjectedOptions,
                env: {
                  ...(layerEnv ?? {}),
                  ...(hasLoginOverlay ? login.overlay : {}),
                  ...(uninjectedOptions.env ?? {}),
                },
              }
            : uninjectedOptions;
        let profileEnv: ProfileEnvOverlay | undefined;
        const requestedProfile = parseRemoteProfileRef(params.profile);
        if (requestedProfile !== undefined) {
          if (!isIsolatedProfileRuntime(runtimeId)) {
            throw badRequest(
              `Runtime ${runtimeId} does not support isolated account profiles`,
            );
          }
          if (refused.env !== undefined) {
            throw new Refused(
              ErrorCode.runtime_error,
              `Runtime ${runtimeId} cannot isolate account profile environment (${refused.env})`,
            );
          }
          try {
            const prepared = await services.profiles.prepare(
              runtimeId,
              requestedProfile.id,
              { sharedHostAssets: requestedProfile.sharedHostAssets === true },
            );
            profileEnv = prepared.env;
          } catch (error) {
            if (
              error instanceof ProfileStorageError ||
              error instanceof ProfileRemovedError
            ) {
              throw new Refused(ErrorCode.runtime_error, error.message);
            }
            throw error;
          }
        }
        const rustReq = rustAccelerationOf(params.rustAcceleration);
        let rustActivation: RustSessionActivation = { status: "off" };
        let options: SessionOptions = baseOptions;
        let rustEnvInjected = false;
        if (rustReq?.enabled === true) {
          if (refused.env !== undefined) {
            rustActivation = {
              status: "runtime_unsupported",
              reason: refused.env,
            };
          } else {
            const resolved = await resolveRustSessionEnv({
              toolRoot: at.rustCargoFork,
              env: services.env,
            });
            if (!resolved.ok) {
              rustActivation = {
                status: "missing",
                reason: resolved.reason,
              };
            } else {
              rustEnvInjected = true;
              rustActivation = {
                status: "active",
                version: resolved.version,
                binaryPath: resolved.binaryPath,
                pathShadowed: resolved.pathShadowed,
                loginShellCargoPath: resolved.loginShellCargoPath,
              };
              const note =
                rustReq.includePromptHint !== false &&
                refused.appendSystemPrompt === undefined &&
                (resolved.pathShadowed || runtimeId === "codex")
                  ? rustAccelerationPromptNote(
                      resolved.binaryPath,
                      resolved.pathShadowed,
                    )
                  : undefined;
              options = {
                ...baseOptions,
                env: {
                  ...(layerEnv ?? {}),
                  ...(hasLoginOverlay ? login.overlay : {}),
                  ...resolved.env,
                  ...(uninjectedOptions.env ?? {}),
                },
                ...(note === undefined
                  ? {}
                  : {
                      appendSystemPrompt: baseOptions.appendSystemPrompt
                        ? `${baseOptions.appendSystemPrompt}\n\n${note}`
                        : note,
                    }),
              };
            }
          }
        }
        if (profileEnv !== undefined) {
          options = {
            ...options,
            env: applyProfileEnvOverlay(options.env, profileEnv),
          };
        }
        // The bridges are the daemon's from here, before the CLI starts: its MCP server (this program)
        // may ask for its bridge while the session is still being opened, as one that is resumed waits
        // for the CLI's own readbacks, and a CLI that starts its servers first waits for theirs.
        for (const each of mcp) {
          bridges.set(each.bridgeId, {
            bridgeId: each.bridgeId,
            name: each.name,
            hostId,
            owner: client,
            shim: null,
            lostPending: false,
            claimed: true,
            disconnectedAt: null,
            pending: new Map(),
            held: new Map(),
            heldNotifications: [],
          });
          client.bridges.add(each.bridgeId);
        }
        const began = Date.now();
        let session: Session;
        try {
          try {
            session = await runtime.session(
              params.installation as never,
              options,
            );
          } catch (error) {
            if (
              profileEnv === undefined &&
              (rustEnvInjected || overlayEnvInjected) &&
              uninjectedOptions.env === undefined &&
              error instanceof oar.UnsupportedOptionError &&
              error.option === "env"
            ) {
              log(
                "session",
                "runtime refused env overlay; retrying without injected env",
                { hostId, runtimeId, message: error.message },
              );
              if (rustEnvInjected) {
                rustActivation = {
                  status: "runtime_unsupported",
                  reason: error.message,
                };
              }
              session = await runtime.session(
                params.installation as never,
                uninjectedOptions,
              );
            } else {
              throw error;
            }
          }
          // Antigravity can report a successful resume after abandoning MCP preload.
          // Only reject before publishing any records, when no prompt has been sent.
          if (
            runtimeId === "antigravity" &&
            isLeaderLaunch(given) &&
            mcp.some(
              ({ name, bridgeId }) =>
                name === YUKI_MCP_BRIDGE_NAME &&
                bridges.get(bridgeId)?.lostPending,
            )
          ) {
            await session.dispose();
            throw new Refused(
              ErrorCode.leader_mcp_preload,
              "Antigravity lost the Yuki MCP connection during startup. The message was not sent.",
            );
          }
        } catch (error) {
          // Nothing was opened for the bridges: a server that asked for one already is told so.
          for (const each of mcp) {
            const bridge = bridges.get(each.bridgeId);
            if (
              bridge !== undefined &&
              bridge.shim !== null &&
              !bridge.shim.closed
            )
              notify(bridge.shim, "mcp.close", {
                bridgeId: each.bridgeId,
                reason:
                  "the session this server was started for could not be opened",
              });
            bridges.delete(each.bridgeId);
            client.bridges.delete(each.bridgeId);
          }
          const shaped =
            error instanceof Refused ? error.shape : remoteError(error);
          log("session", "open failed", {
            hostId,
            runtimeId,
            ms: Date.now() - began,
            error: shaped.data,
            message: shaped.message,
          });
          throw new Refused(shaped.code, shaped.message, shaped.data);
        }
        const initial = session.records();
        // A record too large for the connection (a picture the agent read, a tool's whole output) is
        // left out in the ring; the host is told as it happens, and reads it of the record in its place.
        entries.get(session.id)?.ring.forget();
        const safeSessionDir = session.id.replace(/[^a-zA-Z0-9._-]/g, "_");
        const ring = new Ring(
          retainBytes,
          (seq, bytes, record) => {
            log(
              "session",
              "a record too large for the connection was left out",
              {
                sessionId: session.id,
                seq,
                bytes,
                kind: record.kind,
              },
            );
            for (const client of hostClients())
              if (client.attached.has(session.id))
                notify(client, "session.record_left_out", {
                  sessionId: session.id,
                  seq,
                  bytes,
                  kind: record.kind,
                });
          },
          journalBytes > 0
            ? { dir: join(at.journal, safeSessionDir), maxBytes: journalBytes }
            : undefined,
        );
        const work = new SessionWork(runtimeId);
        const pendingRequests = new Map<string, RawEvent>();
        for (const record of initial) {
          work.seeRecord(record);
          ring.push(record);
        }
        const entry: Entry = {
          work,
          restricted: isLeaderLaunch(given),
          additionalDirectories: given.additionalDirectories ?? [],
          rustSignature:
            typeof params.rustSignature === "string"
              ? params.rustSignature
              : "off",
          profileId:
            requestedProfile?.id ??
            (typeof params.profileId === "string" &&
            isValidProfileId(params.profileId)
              ? params.profileId
              : null),
          gaps: new WeakMap(),
          sessionId: session.id,
          hostId,
          runtimeId,
          session,
          startedAt: began,
          cwd: typeof given.cwd === "string" ? given.cwd : null,
          ops: new Map(),
          bridges: mcp.map((each) => each.bridgeId),
          closeLocalMcp,
          ring,
          pendingRequests,
          dead: false,
          diedAt: null,
          reason: null,
          unsubscribe: () => undefined,
          quietSince: null,
          lettingGo: false,
          readTo: -1,
        };
        for (const record of initial) trackPendingRequest(entry, record);
        handedOffLocalMcp = true;
        entries.set(entry.sessionId, entry);
        observe(entry);
        client.attached.set(entry.sessionId, -1);
        log("session", "opened", {
          sessionId: entry.sessionId,
          hostId,
          runtimeId,
          ms: Date.now() - began,
          records: ring.length,
          bridges: mcp.map((each) => each.name),
        });
        idleSince = null;
        const targetSeq = ring.lastSeq;
        return {
          sessionId: entry.sessionId,
          targetSeq,
          reply: () => {
            return {
              sessionId: entry.sessionId,
              hostId,
              runtimeId,
              capabilities: session.capabilities,
              placement: session.placement,
              members: membersOf(entry),
              lastSeq: entry.ring.lastSeq,
              rustAcceleration: rustActivation,
            };
          },
        };
      } finally {
        if (!handedOffLocalMcp && closeLocalMcp !== undefined) {
          await closeLocalMcp().catch(() => undefined);
        }
      }
    } finally {
      startingHostIds.delete(hostId);
    }
  };

  const control = async (
    entry: Entry,
    params: Record<string, unknown>,
  ): Promise<
    | { result: unknown; targetSeq: number }
    | {
        deferred: true;
        sessionId: string;
        targetSeq: number;
        reply: () => unknown;
      }
  > => {
    const op = text(params, "op");
    const args = (params.args ?? {}) as Record<string, unknown>;
    const operationId =
      typeof params.clientOperationId === "string"
        ? params.clientOperationId
        : undefined;
    const fingerprint =
      typeof params.payloadFingerprint === "string"
        ? params.payloadFingerprint
        : JSON.stringify({ op, args });
    if (operationId !== undefined) {
      const prior = entry.ops.get(operationId);
      if (prior !== undefined) {
        if (prior.fingerprint !== fingerprint)
          throw new Refused(
            ErrorCode.bad_request,
            `operation ${operationId} was asked with other arguments before`,
          );
        log("session", "control repeated", {
          sessionId: entry.sessionId,
          op,
          operationId,
          answered: "from the record",
        });
        return { result: prior.result, targetSeq: -1 };
      }
    }
    if (entry.dead)
      throw new Refused(
        ErrorCode.runtime_error,
        `session ${entry.sessionId} is closed (${entry.reason ?? "no reason"})`,
      );
    const session = entry.session;
    let result: Record<string, unknown>;
    let targetSeq = entry.ring.lastSeq;
    switch (op) {
      case "prompt":
      case "steer":
      case "queue": {
        const method = op as "prompt" | "steer" | "queue";
        const member = session[method];
        if (member === undefined)
          throw new Refused(
            ErrorCode.runtime_error,
            `this runtime cannot ${op}`,
          );
        const outcome = await member.call(
          session,
          String(args.input ?? ""),
          (args.options ?? {}) as never,
        );
        result = outcomeOf(outcome);
        targetSeq = outcome.response.seq;
        break;
      }
      case "withdraw":
      case "stopTask": {
        const member = session[op] as
          | ((value: never) => Promise<ControlOutcome>)
          | undefined;
        if (member === undefined)
          throw new Refused(
            ErrorCode.runtime_error,
            `this runtime cannot ${op}`,
          );
        const outcome = await member.call(session, args.value as never);
        result = outcomeOf(outcome);
        targetSeq = outcome.response.seq;
        break;
      }
      case "compact": {
        // Its outcome is its own type. The records it wrote are already on the ring; the host
        // folds those, and reads `kind` here for a compaction the stream had not ended yet.
        if (session.compact === undefined)
          throw new Refused(
            ErrorCode.runtime_error,
            "this runtime cannot compact",
          );
        const outcome = await session.compact();
        const seqs = [outcome.request.seq];
        if ("response" in outcome && outcome.response !== undefined)
          seqs.push(outcome.response.seq);
        if ("frame" in outcome && outcome.frame !== undefined)
          seqs.push(outcome.frame.seq);
        result = {
          kind: outcome.kind,
          ...("code" in outcome ? { code: outcome.code } : {}),
          ...("reason" in outcome ? { reason: outcome.reason } : {}),
        };
        targetSeq = Math.max(...seqs);
        break;
      }
      case "goalSet":
      case "goalRead":
      case "goalClear": {
        if (session.goal === undefined)
          throw new Refused(
            ErrorCode.runtime_error,
            "this runtime has no goals",
          );
        const outcome =
          op === "goalSet"
            ? await session.goal.set(goalOptions(args.options))
            : op === "goalRead"
              ? await session.goal.read()
              : await session.goal.clear();
        result = outcomeOf(outcome);
        targetSeq = outcome.response.seq;
        break;
      }
      case "answerQuestion": {
        // Its outcome is its own type: an answer names the response record; a decline leaves no record.
        if (session.answerQuestion === undefined)
          throw new Refused(
            ErrorCode.runtime_error,
            "this runtime cannot answerQuestion",
          );
        const outcome = await session.answerQuestion(
          String(args.requestId ?? ""),
          args.answer as never,
        );
        if (outcome.kind === "rejected") {
          const declined = { ...outcome };
          if (operationId !== undefined)
            rememberOp(entry, operationId, fingerprint, declined);
          return { result: declined, targetSeq: entry.ring.lastSeq };
        }
        result = { ...outcome };
        targetSeq = outcome.response.seq;
        break;
      }
      case "abort": {
        const outcome = await session.abort();
        result = outcomeOf(outcome);
        targetSeq = outcome.response.seq;
        break;
      }
      case "dispose": {
        const before = session.records().length;
        const said = entry.ring.lastSeq;
        await session.dispose();
        const produced = session.records().slice(before);
        const last = produced.findLast(
          (record) =>
            record.kind === "request" &&
            record.direction === "toRuntime" &&
            record.body.kind === "dispose",
        );
        const request =
          last !== undefined && last.kind === "request" ? last : undefined;
        const response =
          request === undefined
            ? undefined
            : produced.find(
                (record) =>
                  record.kind === "response" && record.requestId === request.id,
              );
        result = {
          kind: "accepted",
          ...(request === undefined ? {} : { requestId: request.id }),
          ...(response === undefined ? {} : { response: response.body }),
        };
        targetSeq = produced.at(-1)?.seq ?? entry.ring.lastSeq;
        if (!entry.dead) markDead(entry, "disposed");
        // The host asked for it: the lines its going wrote are not held for one to come and read.
        if (entry.readTo >= said) entry.readTo = entry.ring.lastSeq;
        break;
      }
      default:
        throw badRequest(`no control ${op}`);
    }
    if (operationId !== undefined)
      rememberOp(entry, operationId, fingerprint, result);
    return {
      deferred: true,
      sessionId: entry.sessionId,
      targetSeq,
      reply: () => result,
    };
  };

  /** Which of the optional members the session has. */
  const membersOf = (entry: Entry): Record<string, boolean> => {
    const session = entry.session;
    return {
      steer: session.steer !== undefined,
      withdraw: session.withdraw !== undefined,
      stopTask: session.stopTask !== undefined,
      compact: session.compact !== undefined,
      compactControl: session.compact !== undefined,
      answerQuestion: session.answerQuestion !== undefined,
      goal: session.goal !== undefined,
      goalControl: session.goal !== undefined,
      resources: session.resources !== undefined,
      contextBreakdown: session.contextBreakdown !== undefined,
      nativeSessionFile: session.nativeSessionFile !== undefined,
      lastModelRequest: session.lastModelRequest !== undefined,
    };
  };

  const members = async (entry: Entry): Promise<Record<string, unknown>> => {
    const session = entry.session;
    const safe = async <T>(
      read: () => Promise<T>,
    ): Promise<T | { error: string }> => {
      try {
        return await read();
      } catch (error) {
        return { error: errorMessage(error) };
      }
    };
    return {
      sessionId: entry.sessionId,
      hostId: entry.hostId,
      runtimeId: entry.runtimeId,
      dead: entry.dead,
      reason: entry.reason,
      firstSeq: entry.ring.firstSeq,
      lastSeq: entry.ring.lastSeq,
      capabilities: session.capabilities,
      placement: session.placement,
      resources:
        session.resources === undefined
          ? undefined
          : await safe(() => session.resources!()),
      nativeSessionFile:
        session.nativeSessionFile === undefined
          ? undefined
          : await safe(() => session.nativeSessionFile!()),
      model: session.model(),
      effort: session.effort(),
      usage: session.usage(),
      contextUsage: session.contextUsage(),
      status: session.status(),
    };
  };

  const status = (): Record<string, unknown> => ({
    ...self,
    own,
    uptimeMs: Date.now() - startedAt,
    idleMs,
    idleForMs: idleSince === null ? null : Date.now() - idleSince,
    unattendedMs,
    loginShell: {
      status: login.status,
      shell: login.shell,
      ms: login.ms,
      timedOut: login.timedOut,
      ...(login.problem === undefined ? {} : { problem: login.problem }),
      pathSegments: login.pathSegments.length,
      overlayNames: Object.keys(login.overlay),
    },
    sessions: [...entries.values()].map((entry) => ({
      sessionId: entry.sessionId,
      hostId: entry.hostId,
      runtimeId: entry.runtimeId,
      cwd: entry.cwd,
      live: !entry.dead,
      // A turn under way in it, as the runtime says (what a build is kept for, and what is never let go)…
      running: !entry.dead && underWay(entry),
      ...(!entry.dead && entry.work.hasTasks
        ? { nativeWork: true, restricted: entry.restricted }
        : {}),
      ...(!entry.dead && entry.pendingRequests.size > 0
        ? { pendingRequests: entry.pendingRequests.size }
        : {}),
      // …and whether it said what no host has read (kept for the host that comes back).
      unread: unread(entry),
      reason: entry.reason,
      startedAt: entry.startedAt,
      records: entry.ring.length,
      bytes: entry.ring.bytes,
      diskBytes: entry.ring.diskBytes,
      firstSeq: entry.ring.firstSeq,
      lastSeq: entry.ring.lastSeq,
      ageMs: Date.now() - entry.startedAt,
      operations: entry.ops.size,
    })),
    bridges: [...bridges.values()].map((bridge) => ({
      bridgeId: bridge.bridgeId,
      name: bridge.name,
      hostId: bridge.hostId,
      connected: bridge.owner !== null && !bridge.owner.closed,
      shim: bridge.shim !== null && !bridge.shim.closed,
      pending: bridge.pending.size,
      held: bridge.held.size,
    })),
    clients: [...clients].map((client) => ({
      id: client.id,
      kind: client.kind,
      ageMs: Date.now() - client.connectedAt,
      attached: [...client.attached.entries()],
      sentRecords: client.sentRecords,
      acked: client.acked,
      framesIn: client.framesIn,
      bytesIn: client.bytesIn,
      framesOut: client.writer.frames,
      bytesOut: client.writer.bytes,
      deferred: client.deferred.length,
    })),
    places: services.placesRunning(),
    browsers: remoteBrowsers.status(),
    runtimes: services.registry.list().map((runtime) => runtime.id),
    memory: process.memoryUsage(),
  });

  /* ---------------------------------------------------------------- messages */

  const requireEntry = (params: Record<string, unknown>): Entry => {
    const sessionId = text(params, "sessionId");
    const entry = entries.get(sessionId);
    if (entry === undefined)
      throw new Refused(
        ErrorCode.unknown_session,
        `session ${sessionId} is not known here any more`,
        { earliestSeq: null },
      );
    return entry;
  };

  const toShimError = (
    shim: Client,
    bridgeId: string,
    id: number | string | null,
    message: string,
  ): void => {
    notify(shim, "mcp.write", {
      bridgeId,
      data: JSON.stringify({
        jsonrpc: "2.0",
        id,
        error: { code: ErrorCode.bridge_disconnected, message },
      }),
    });
  };

  const bridgeOfflineMessage = (why: "disconnected" | "offline"): string =>
    why === "disconnected"
      ? "the Yuki host disconnected before answering; its tools cannot be reached"
      : "the Yuki host is not connected to this machine right now; its tools cannot be reached until it reconnects";

  const holdBridgeRequest = (
    bridge: Bridge,
    id: number | string,
    data: string,
    why: "disconnected" | "offline",
    allIds: readonly (number | string)[] = [id],
  ): void => {
    const existing = bridge.held.get(id);
    if (existing !== undefined) clearTimeout(existing.timer);
    if (bridge.disconnectedAt === null) bridge.disconnectedAt = Date.now();
    const remainingMs = Math.max(
      0,
      bridge.disconnectedAt + mcpHoldMs - Date.now(),
    );
    if (remainingMs <= 0) {
      if (bridge.shim !== null && !bridge.shim.closed) {
        for (const eachId of allIds) {
          toShimError(
            bridge.shim,
            bridge.bridgeId,
            eachId,
            bridgeOfflineMessage(why),
          );
        }
      }
      return;
    }
    const timer = setTimeout(() => {
      bridge.held.delete(id);
      if (bridge.shim !== null && !bridge.shim.closed) {
        for (const eachId of allIds) {
          toShimError(
            bridge.shim,
            bridge.bridgeId,
            eachId,
            bridgeOfflineMessage(why),
          );
        }
      }
    }, remainingMs);
    timer.unref?.();
    bridge.held.set(id, { data, timer, why });
  };

  const flushBridge = (bridge: Bridge): void => {
    const owner = bridge.owner;
    if (owner === null || owner.closed || !bridge.claimed) return;
    bridge.disconnectedAt = null;
    const notes = bridge.heldNotifications.splice(0);
    for (const data of notes) {
      notify(owner, "mcp.write", { bridgeId: bridge.bridgeId, data });
    }
    const held = [...bridge.held.entries()];
    bridge.held.clear();
    for (const [id, item] of held) {
      clearTimeout(item.timer);
      bridge.pending.set(id, item.data);
      notify(owner, "mcp.write", {
        bridgeId: bridge.bridgeId,
        data: item.data,
      });
    }
  };

  /**
   * What the daemon does for each notification of the host's (`Notifications`), by name: one it
   * does not know is a line in the log, as it always was.
   */
  const notified = {
    "client.hello": (client, params) => {
      if (typeof params.pid === "number" && Number.isInteger(params.pid)) {
        client.pid = params.pid;
      }
      if (typeof params.ppid === "number" && Number.isInteger(params.ppid)) {
        client.ppid = params.ppid;
      }
      void log("client", "hello", {
        client: client.id,
        kind: params.kind,
        pid: params.pid,
        ppid: params.ppid,
      });
    },
    "mcp.open": (client, params) => {
      const bridgeId = String(params.bridgeId ?? "");
      if (typeof params.pid === "number" && Number.isInteger(params.pid)) {
        client.pid = params.pid;
      }
      if (typeof params.ppid === "number" && Number.isInteger(params.ppid)) {
        client.ppid = params.ppid;
      }
      const bridge = bridges.get(bridgeId);
      if (bridge === undefined) {
        toShimError(
          client,
          bridgeId,
          null,
          `no bridge ${bridgeId}: the session it was made for is gone`,
        );
        log("mcp", "shim asked for an unknown bridge", {
          bridgeId,
          client: client.id,
        });
        return;
      }
      client.kind = "shim";
      bridge.shim = client;
      bridge.lostPending = false;
      // What the server before it was waiting on ended with it: the ids it knew are not the
      // ones this one will write.
      bridge.pending.clear();
      clearHeldBridge(bridge);
      client.bridges.add(bridgeId);
      log("mcp", "shim connected", {
        bridgeId,
        name: bridge.name,
        client: client.id,
        owner: bridge.owner?.id ?? null,
      });
    },
    "mcp.write": (client, params) => {
      const bridgeId = String(params.bridgeId ?? "");
      const bridge = bridges.get(bridgeId);
      const data = String(params.data ?? "");
      const ids = jsonRpcIdsOf(data);
      if (bridge === undefined) {
        if (client.kind === "shim") {
          for (const id of ids) {
            toShimError(client, bridgeId, id, `no bridge ${bridgeId}`);
          }
        }
        return;
      }
      if (client.kind === "shim") {
        if (bridge.owner === null || bridge.owner.closed || !bridge.claimed) {
          if (ids.length > 0) {
            holdBridgeRequest(bridge, ids[0]!, data, "offline", ids);
          } else if (mcpHoldMs > 0 && bridge.heldNotifications.length < 32) {
            bridge.heldNotifications.push(data);
          }
          return;
        }
        if (ids.length > 0) bridge.pending.set(ids[0]!, data);
        notify(bridge.owner, "mcp.write", { bridgeId, data });
        return;
      }
      // The host's answer: the bridge speaks over the connection that last wrote for it.
      if (bridge.owner !== client) {
        bridge.owner?.bridges.delete(bridgeId);
        bridge.owner = client;
      }
      bridge.claimed = true;
      client.bridges.add(bridgeId);
      for (const id of ids) bridge.pending.delete(id);
      if (bridge.shim === null || bridge.shim.closed) {
        notify(client, "mcp.close", {
          bridgeId,
          reason: "the CLI's MCP server process is gone",
        });
        return;
      }
      notify(bridge.shim, "mcp.write", { bridgeId, data });
    },
    "mcp.claim": (client, params) => {
      const sessionId = String(params.sessionId ?? "");
      const entry = entries.get(sessionId);
      if (entry === undefined) return;
      for (const bridgeId of entry.bridges) {
        const bridge = bridges.get(bridgeId);
        if (bridge === undefined) continue;
        bridge.owner?.bridges.delete(bridge.bridgeId);
        bridge.owner = client;
        bridge.claimed = true;
        client.bridges.add(bridge.bridgeId);
        flushBridge(bridge);
      }
    },
    "mcp.close": (client, params) => {
      const bridgeId = String(params.bridgeId ?? "");
      const bridge = bridges.get(bridgeId);
      if (bridge === undefined) return;
      if (client.kind === "shim") {
        // The CLI's MCP server process ended (stdin's end or its exit). The bridge stays the
        // session's: the CLI starts its server again (a probe, a later turn), and that one
        // asks for the same id and is served on it. Only the session's end closes it.
        client.bridges.delete(bridgeId);
        if (bridge.shim !== client) return;
        log("mcp", "shim closed", {
          bridgeId,
          pending: bridge.pending.size,
          held: bridge.held.size,
        });
        detachShim(
          bridge,
          String(params.reason ?? "the CLI closed its MCP server"),
        );
        return;
      }
      client.bridges.delete(bridgeId);
      if (bridge.owner !== null && bridge.owner !== client) return;
      bridge.owner = null;
      bridge.claimed = false;
      clearHeldBridge(bridge);
      if (bridge.shim !== null && !bridge.shim.closed)
        notify(bridge.shim, "mcp.close", {
          bridgeId,
          reason: String(params.reason ?? "closed by the host"),
        });
    },
    "places.cancel": (_client, params) => {
      services.cancelPlace(String(params.callId ?? ""));
    },
  } satisfies {
    readonly [M in NotificationName]: (
      client: Client,
      params: Record<string, unknown>,
    ) => void;
  };

  const onNotification = (
    client: Client,
    method: string,
    params: Record<string, unknown>,
  ): void => {
    if (!Object.hasOwn(notified, method)) {
      log("protocol", "unknown notification", { method, client: client.id });
      return;
    }
    notified[method as NotificationName](client, params);
  };

  /** A worktree method of the machine's, answered by the rules the host applies on its own machine too (`@yuki/reposcan`). */
  const worktrees =
    (method: WorktreeMethod): Handling =>
    async (client, id, params) => {
      respond(client, id, await services.worktree(method, params));
    };

  const machineSampler = new MachinePresenceResourceSampler({
    diskPath: at.root,
  });
  // Seed initial CPU baseline and kick off background memory/disk probes without blocking startup.
  let lastPushedResources = machineSampler.read();
  let lastResourcePushAt = Date.now();
  const resourceMonitor = new SessionResourceMonitor({
    sampler: machineSampler,
    listSessions: () =>
      liveSessions().map((entry) => {
        let shimPid: number | undefined;
        let shimPpid: number | undefined;
        for (const bridgeId of entry.bridges) {
          const shim = bridges.get(bridgeId)?.shim;
          if (shim !== null && shim !== undefined && !shim.closed) {
            if (shim.pid !== undefined) shimPid = shim.pid;
            if (shim.ppid !== undefined) shimPpid = shim.ppid;
            if (shimPid !== undefined || shimPpid !== undefined) break;
          }
        }
        return {
          sessionId: entry.sessionId,
          hostId: entry.hostId,
          runtimeId: entry.runtimeId,
          cwd: entry.cwd,
          running: underWay(entry),
          startedAt: entry.startedAt,
          shared: entry.session.placement === "shared",
          ...(shimPid === undefined ? {} : { shimPid }),
          ...(shimPpid === undefined ? {} : { shimPpid }),
          ...(entry.session.resources === undefined
            ? {}
            : { readOarResources: () => entry.session.resources!() }),
        };
      }),
  });

  /**
   * What the daemon does for each method of the protocol (`Methods`), by name: this is its
   * dispatch whole, and what it says it can do (`hello.capabilities`) — a method the catalog
   * names cannot be left out here, and one it has not is no method at all.
   *
   * What arrives is JSON, read as it arrives: `params` is whatever the frame carried, and each
   * handler takes of it what it needs as the protocol has always been read (`text`,
   * `directory`). What the daemon answers with is the catalog's (`ssh/remote.ts` reads it by it).
   */
  const handling: { readonly [M in MethodName]: Handling } = {
    hello: (client, id) =>
      respond(client, id, {
        ...self,
        own,
        capabilities: Object.keys(handling),
        runtimes: services.registry.list().map((runtime) => runtime.id),
        loginShell: {
          status: login.status,
          shell: login.shell,
          ms: login.ms,
          timedOut: login.timedOut,
          ...(login.problem === undefined ? {} : { problem: login.problem }),
          pathSegments: login.pathSegments.length,
        },
        idleMs,
        unattendedMs,
        retainBytes,
        home: services.env.HOME ?? process.env.HOME ?? "",
        resources: machineSampler.read(),
      }),
    ping: (client, id) =>
      respond(client, id, {
        pong: Date.now(),
        pid: process.pid,
        uptimeMs: Date.now() - startedAt,
      }),
    "daemon.status": (client, id) => respond(client, id, status()),
    "machine.resources": async (client, id) =>
      respond(client, id, await resourceMonitor.sample()),
    "daemon.stop": (client, id, params) => {
      const live = liveSessions();
      // Check again at the point of stopping. Work can start after daemon.status.
      if (
        params.ifIdle === true &&
        (startingOrControlling ||
          live.some(underWay) ||
          remoteSchedules.hasInFlightRuns() ||
          remoteBrowsers.hasLiveTabs() ||
          remoteBrowsers.hasInFlightCommands() ||
          [...entries.values()].some((entry) => entry.dead && unread(entry)))
      )
        throw new Refused(
          ErrorCode.busy,
          "Work started or a session has unread output.",
        );
      if (live.length > 0 && params.force !== true && params.ifIdle !== true)
        throw new Refused(
          ErrorCode.busy,
          `${live.length} session(s) still open`,
          { sessions: live.map((entry) => entry.sessionId) },
        );
      respond(client, id, { stopping: true, sessions: live.length });
      void shutdown("request", params.force === true && live.length > 0);
    },
    "runtime.inventory": async (client, id, params) =>
      respond(client, id, await services.inventory(text(params, "runtimeId"))),
    "runtime.commands": async (client, id, params) =>
      respond(
        client,
        id,
        await services.commands(
          text(params, "runtimeId"),
          params.installation,
          params.cwd,
        ),
      ),
    "runtime.skills": async (client, id, params) =>
      respond(
        client,
        id,
        await services.skills(
          text(params, "runtimeId"),
          params.installation,
          params.cwd,
        ),
      ),
    "runtime.mcpServers": async (client, id, params) =>
      respond(
        client,
        id,
        await services.mcpServers(
          text(params, "runtimeId"),
          params.installation,
          params.cwd,
        ),
      ),
    "runtime.dictation": async (client, id, params) => {
      const runtime = services.registry.get(text(params, "runtimeId"));
      if (!runtime) throw badRequest("Unknown runtime");
      const cwd = text(params, "cwd");
      const input = dictationInput(params.input);
      const { dictate } = await import("@yuki/runtimes");
      respond(client, id, await dictate(runtime, cwd, input));
    },
    "runtime.tools": async (client, id, params) =>
      respond(
        client,
        id,
        await services.tools(
          text(params, "runtimeId"),
          params.installation,
          params.cwd,
        ),
      ),
    "runtime.models": async (client, id, params) =>
      respond(
        client,
        id,
        await services.models(text(params, "runtimeId"), params.installation),
      ),
    "runtime.library": async (client, id, params) =>
      respond(
        client,
        id,
        await library.request(
          params as unknown as import("@yuki/client-contracts").LibraryRequest,
        ),
      ),
    "runtime.admin": async (client, id, params) =>
      respond(
        client,
        id,
        await services.admin(
          text(params, "runtimeId"),
          params.request,
          parseRemoteProfileRef(params.profile),
        ),
      ),
    "runtime.profilePrepare": async (client, id, params) =>
      respond(
        client,
        id,
        await services.profilePrepare(
          text(params, "runtimeId"),
          text(params, "profileId"),
          params.sharedHostAssets === true,
        ),
      ),
    "runtime.profileRemove": async (client, id, params) =>
      respond(
        client,
        id,
        await services.profileRemove(
          text(params, "runtimeId"),
          text(params, "profileId"),
          params.force === true,
        ),
      ),
    "runtime.magpieCards": async (client, id, params) =>
      respond(client, id, await services.magpieCards(params.enabled === true)),
    "runtime.accountUsage": async (client, id, params) =>
      respond(
        client,
        id,
        await services.accountUsage(
          text(params, "runtimeId"),
          params.timeoutMs,
          parseRemoteProfileRef(params.profile),
        ),
      ),
    "runtime.authStatus": async (client, id, params) =>
      respond(
        client,
        id,
        await services.authStatus(
          text(params, "runtimeId"),
          params.installation,
        ),
      ),
    "session.start": async (client, id, params) => {
      const opened = await startSession(client, params);
      respondAfter(
        client,
        id,
        opened.reply(),
        opened.sessionId,
        opened.targetSeq,
      );
    },
    "session.attach": async (client, id, params) => {
      const sessionId = text(params, "sessionId");
      const afterSeq = Number(params.afterSeq);
      // What is asked is checked before what it asks of: a malformed attach is nobody's.
      if (!Number.isInteger(afterSeq) || afterSeq < -1)
        throw badRequest(
          `afterSeq must be an integer of at least -1, not ${String(params.afterSeq)}`,
        );
      const entry = entries.get(sessionId);
      if (entry === undefined)
        throw new Refused(
          ErrorCode.unknown_session,
          `session ${sessionId} is not known here`,
          { sessionId, afterSeq, earliestSeq: null },
        );
      if (afterSeq > entry.ring.lastSeq)
        throw badRequest(
          `the host has records past the end (${afterSeq} > ${entry.ring.lastSeq})`,
        );
      if (!entry.ring.has(afterSeq)) {
        log("session", "gap", {
          sessionId,
          afterSeq,
          earliestSeq: entry.ring.firstSeq,
          lastSeq: entry.ring.lastSeq,
        });
        throw new Refused(
          ErrorCode.gap,
          `records ${afterSeq + 1}..${entry.ring.firstSeq - 1} of session ${sessionId} are no longer kept`,
          {
            sessionId,
            afterSeq,
            earliestSeq: entry.ring.firstSeq,
            lastSeq: entry.ring.lastSeq,
          },
        );
      }
      // The session's bridges speak over the newest connection that attached to it.
      const claimBridges = params.claimBridges === true;
      let tookOver = 0;
      const ownedBridges: Bridge[] = [];
      for (const bridge of bridges.values()) {
        if (bridge.hostId !== entry.hostId) continue;
        bridge.owner?.bridges.delete(bridge.bridgeId);
        bridge.owner = client;
        bridge.claimed = !claimBridges;
        client.bridges.add(bridge.bridgeId);
        ownedBridges.push(bridge);
        tookOver += 1;
      }
      entry.gaps.delete(client);
      client.attached.set(sessionId, afterSeq);
      if (afterSeq > entry.readTo) entry.readTo = afterSeq;
      const toSeq = entry.ring.lastSeq;
      const replayed = toSeq - afterSeq;
      log("session", "attached", {
        sessionId,
        hostId: entry.hostId,
        afterSeq,
        lastSeq: toSeq,
        replayed,
        dead: entry.dead,
        client: client.id,
        bridgesTakenOver: tookOver,
      });
      respondAfter(
        client,
        id,
        {
          sessionId,
          hostId: entry.hostId,
          runtimeId: entry.runtimeId,
          ...(entry.ring.firstSeq > 0
            ? { nativeWorkPrefix: entry.work.before(entry.ring.firstSeq) }
            : {}),
          additionalDirectories: entry.additionalDirectories,
          rustSignature: entry.rustSignature,
          ...(entry.profileId === null ? {} : { profileId: entry.profileId }),
          fromSeq: afterSeq,
          toSeq,
          replayed,
          dead: entry.dead,
          reason: entry.reason,
          running: rootTurnRunning(entry),
          capabilities: entry.session.capabilities,
          placement: entry.session.placement,
          // Which of the optional members it has, as the start said: a host that takes the
          // session up again (after its own restart) derives its face from this.
          members: membersOf(entry),
          // The host's tools the session was opened with, by bridge: a host that takes the
          // session up again serves them from its new self, or the CLI's calls go unanswered.
          bridges: [...bridges.values()]
            .filter((bridge) => bridge.hostId === entry.hostId)
            .map((bridge) => ({
              bridgeId: bridge.bridgeId,
              name: bridge.name,
            })),
          ...(entry.pendingRequests.size > 0
            ? { pendingRequests: [...entry.pendingRequests.values()] }
            : {}),
        },
        sessionId,
        toSeq,
      );
      if (!claimBridges) {
        for (const bridge of ownedBridges) flushBridge(bridge);
      }
    },
    "session.control": async (client, id, params) => {
      const entry = requireEntry(params);
      const gap = entry.gaps.get(client);
      if (gap) return reject(client, id, gap);
      const outcome = await control(entry, params);
      if ("deferred" in outcome) {
        const targetSeq = outcome.targetSeq;
        respondAfter(client, id, outcome.reply(), outcome.sessionId, targetSeq);
      } else respond(client, id, outcome.result);
    },
    "session.nativeUsage": async (client, id, params) => {
      const root = text(params, "sessionId");
      const entry = entries.get(root);
      const profileId =
        entry?.profileId ??
        (typeof params.profileId === "string" &&
        isValidProfileId(params.profileId)
          ? params.profileId
          : null);
      const codexHome =
        profileId !== null
          ? await services.profiles.existingHome("codex", profileId)
          : undefined;
      respond(
        client,
        id,
        await nativeUsage(
          entry?.runtimeId ?? "codex",
          root,
          entry?.session,
          codexHome ?? (services.env.CODEX_HOME || undefined),
        ),
      );
    },
    "session.members": async (client, id, params) =>
      respond(client, id, await members(requireEntry(params))),
    "session.contextBreakdown": async (client, id, params) => {
      const entry = requireEntry(params);
      if (entry.session.contextBreakdown === undefined) {
        respond(client, id, { breakdown: null });
        return;
      }
      try {
        const breakdown = await entry.session.contextBreakdown();
        respond(client, id, { breakdown });
      } catch (error) {
        const shaped = remoteError(error);
        throw new Refused(shaped.code, shaped.message, shaped.data);
      }
    },
    "session.records": (client, id, params) => {
      // The daemon's own copy of the stream, for the host to compare its mirror against.
      const entry = requireEntry(params);
      respond(client, id, {
        sessionId: entry.sessionId,
        records: entry.ring.all(),
      });
    },
    "places.serve": async (client, id, params) => {
      const callId = text(params, "callId");
      client.places.add(callId);
      try {
        const reply = await services.places(
          callId,
          params.op as MachinePlaceOp | ProjectFilesOp | WorkspaceOp,
          {
            emit: (event) => notify(client, "places.event", { callId, event }),
          },
        );
        respond(client, id, reply);
      } finally {
        client.places.delete(callId);
      }
    },
    "places.cancel": (client, id, params) =>
      respond(client, id, {
        cancelled: services.cancelPlace(text(params, "callId")),
      }),
    "project.workspace": async (client, id, params) =>
      respond(
        client,
        id,
        await services.projectWorkspace(
          text(params, "projectId"),
          params.directories,
        ),
      ),
    "repos.scan": async (client, id, params) =>
      respond(client, id, await services.reposScan(params.path)),
    "repos.root": async (client, id, params) =>
      respond(client, id, await services.reposRoot(params.path)),
    "git.run": async (client, id, params) =>
      respond(
        client,
        id,
        await services.git({
          args: (params.args ?? []) as string[],
          cwd: String(params.cwd ?? ""),
          ...(params.limitMs === undefined
            ? {}
            : { limitMs: Number(params.limitMs) }),
        }),
      ),
    "workspace.status": async (client, id, params) =>
      respond(
        client,
        id,
        await services.workspaceStatus({
          ...comparisonOptions(params),
          ...(params.refreshRemote === true ? { refreshRemote: true } : {}),
        }),
      ),
    "workspace.diff": async (client, id, params) =>
      respond(
        client,
        id,
        await services.workspaceDiff({
          ...comparisonOptions(params),
          path: text(params, "path"),
          ...(typeof params.from === "string" ? { from: params.from } : {}),
          ...(typeof params.committed === "string"
            ? { committed: params.committed }
            : {}),
        }),
      ),
    "workspace.diffBatch": async (client, id, params) => {
      const rawItems = Array.isArray(params.items) ? params.items : [];
      const items = rawItems.flatMap((one) => {
        if (typeof one !== "object" || one === null) return [];
        const record = one as Record<string, unknown>;
        if (typeof record.path !== "string") return [];
        return [
          {
            path: record.path,
            ...(typeof record.from === "string" || record.from === null
              ? { from: record.from }
              : {}),
          },
        ];
      });
      respond(
        client,
        id,
        await services.workspaceDiffBatch({
          ...comparisonOptions(params),
          items,
          ...(typeof params.committed === "string"
            ? { committed: params.committed }
            : {}),
        }),
      );
    },
    "workspace.pullRequest": async (client, id, params) =>
      respond(
        client,
        id,
        await services.workspacePullRequest({
          ...pullRequestBinding(params),
          ...(params.branch === undefined
            ? {}
            : {
                branch:
                  typeof params.branch === "string" || params.branch === null
                    ? params.branch
                    : null,
              }),
        }),
      ),
    "workspace.pullRequestDetails": async (client, id, params) =>
      respond(
        client,
        id,
        await services.workspacePullRequestDetails({
          ...pullRequestBinding(params),
          branch: text(params, "branch"),
        }),
      ),
    "worktree.create": worktrees("worktree.create"),
    "worktree.remove": worktrees("worktree.remove"),
    "worktree.layerGuide": worktrees("worktree.layerGuide"),
    "worktree.layerfs": worktrees("worktree.layerfs"),
    "worktree.captureSnapshot": worktrees("worktree.captureSnapshot"),
    "worktree.verifySnapshot": worktrees("worktree.verifySnapshot"),
    "worktree.layerLimit": worktrees("worktree.layerLimit"),
    "worktree.unmountLayer": worktrees("worktree.unmountLayer"),
    "worktree.checkpoint": worktrees("worktree.checkpoint"),
    "worktree.list": worktrees("worktree.list"),
    "worktree.inspect": worktrees("worktree.inspect"),
    "worktree.leftovers": worktrees("worktree.leftovers"),
    "worktree.removeDead": worktrees("worktree.removeDead"),
    "rust.status": async (client, id, params) =>
      respond(
        client,
        id,
        await services.rustStatus(params.checkLatest === true),
      ),
    "rust.install": async (client, id, params) =>
      respond(
        client,
        id,
        await services.rustInstall(
          typeof params.version === "string" ? params.version : undefined,
        ),
      ),
    "rust.update": async (client, id, params) =>
      respond(
        client,
        id,
        await services.rustUpdate(
          typeof params.version === "string" ? params.version : undefined,
        ),
      ),
    "rust.rollback": async (client, id, params) =>
      respond(
        client,
        id,
        await services.rustRollback(
          typeof params.version === "string" ? params.version : undefined,
        ),
      ),
    "rust.uninstall": async (client, id, params) =>
      respond(
        client,
        id,
        await services.rustUninstall(params.removeCache === true),
      ),
    "schedules.sync": async (client, id, params) =>
      respond(
        client,
        id,
        await remoteSchedules.sync(
          Array.isArray(params.schedules) ? params.schedules : [],
        ),
      ),
    "schedules.upsert": async (client, id, params) =>
      respond(
        client,
        id,
        await remoteSchedules.upsert(params.schedule as never),
      ),
    "schedules.delete": async (client, id, params) =>
      respond(client, id, await remoteSchedules.remove(text(params, "id"))),
    "schedules.runNow": async (client, id, params) =>
      respond(client, id, await remoteSchedules.runNow(text(params, "id"))),
    "schedules.pullRuns": async (client, id, params) =>
      respond(
        client,
        id,
        await remoteSchedules.pullRuns(
          Array.isArray(params.ackRunIds)
            ? params.ackRunIds.filter(
                (entry): entry is string => typeof entry === "string",
              )
            : undefined,
        ),
      ),
    "browser.probe": async (client, id, params) => {
      respond(client, id, await remoteBrowsers.probe(params));
    },
    "browser.open": async (client, id, params) => {
      respond(client, id, await remoteBrowsers.open(params));
    },
    "browser.close": async (client, id, params) => {
      respond(client, id, await remoteBrowsers.close(params));
    },
    "browser.command": async (client, id, params) => {
      respond(client, id, await remoteBrowsers.command(params));
    },
    "browser.streamAttach": async (client, id, params) => {
      respond(client, id, await remoteBrowsers.streamAttach(client.id, params));
    },
    "browser.streamDetach": async (client, id, params) => {
      respond(client, id, await remoteBrowsers.streamDetach(client.id, params));
    },
    "browser.streamAck": (client, id, params) => {
      respond(client, id, remoteBrowsers.streamAck(client.id, params));
    },
    "artifact.pullChunk": async (client, id, params) => {
      const rawStat = params.expectedStat;
      const expectedStat =
        typeof rawStat === "object" &&
        rawStat !== null &&
        typeof (rawStat as Record<string, unknown>).dev === "string" &&
        typeof (rawStat as Record<string, unknown>).ino === "string" &&
        typeof (rawStat as Record<string, unknown>).size === "number" &&
        typeof (rawStat as Record<string, unknown>).ctimeNs === "string"
          ? {
              dev: (rawStat as Record<string, string>).dev!,
              ino: (rawStat as Record<string, string>).ino!,
              size: (rawStat as Record<string, number>).size!,
              ctimeNs: (rawStat as Record<string, string>).ctimeNs!,
            }
          : undefined;
      respond(
        client,
        id,
        await services.artifactPullChunk({
          root: text(params, "root"),
          path: text(params, "path"),
          ...(typeof params.offset === "number"
            ? { offset: params.offset }
            : {}),
          ...(typeof params.limit === "number" ? { limit: params.limit } : {}),
          ...(expectedStat === undefined ? {} : { expectedStat }),
        }),
      );
    },
    "artifact.writeWorkspace": async (client, id, params) =>
      respond(
        client,
        id,
        await services.artifactWriteWorkspace({
          root: text(params, "root"),
          path: text(params, "path"),
          dataBase64: text(params, "dataBase64"),
          ...(params.overwrite === true ? { overwrite: true } : {}),
        }),
      ),
  };

  const onRequest = async (
    client: Client,
    request: JsonRpcRequest,
  ): Promise<void> => {
    const method = request.method;
    if (!Object.hasOwn(handling, method))
      throw badRequest(`no method ${method}`);
    const starting =
      method === "session.start" ||
      method === "session.control" ||
      method === "browser.open";
    if (starting && stopping !== null)
      throw new Refused(ErrorCode.busy, "Daemon is stopping.");
    if (starting) startingOrControlling++;
    try {
      await handling[method as MethodName](
        client,
        request.id,
        (request.params ?? {}) as Record<string, unknown>,
      );
    } finally {
      if (starting) startingOrControlling--;
    }
  };

  const handleMessage = async (
    client: Client,
    message: JsonRpcMessage,
  ): Promise<void> => {
    if (
      "method" in message &&
      message.method !== undefined &&
      !("id" in message)
    ) {
      onNotification(
        client,
        message.method,
        (message.params ?? {}) as Record<string, unknown>,
      );
      return;
    }
    if (!("method" in message)) return; // A response to a request of ours: this daemon makes none.
    const request = message as JsonRpcRequest;
    try {
      await onRequest(client, request);
    } catch (error) {
      const shaped = shapeOf(error);
      if (shaped.code !== ErrorCode.busy && request.method !== "ping") {
        const data = shaped.data;
        const said =
          typeof data === "object" &&
          data !== null &&
          "said" in data &&
          typeof data.said === "string" &&
          data.said !== ""
            ? data.said.slice(0, 500)
            : undefined;
        await log("protocol", `${request.method} refused`, {
          op: (request.params as Record<string, unknown> | undefined)?.op,
          code: shaped.code,
          message: shaped.message,
          ...(said === undefined ? {} : { said }),
        });
      }
      reject(client, request.id, shaped);
    }
  };

  /* ---------------------------------------------------------------- connections */

  const closeClient = (client: Client): void => {
    if (client.closed) return;
    client.closed = true;
    clients.delete(client);
    client.attached.clear();
    client.deferred.length = 0;
    if (client.kind === "shim") {
      for (const bridgeId of client.bridges) {
        const bridge = bridges.get(bridgeId);
        // A server the CLI started after this one speaks for the bridge now: this one's going
        // says nothing of it.
        if (bridge === undefined || bridge.shim !== client) continue;
        detachShim(bridge, "the CLI's MCP server process is gone");
      }
    } else {
      for (const bridgeId of client.bridges) {
        const bridge = bridges.get(bridgeId);
        // Another host connection took ownership of this bridge: this one's closing says nothing of it.
        if (bridge === undefined || bridge.owner !== client) continue;
        bridge.owner = null;
        bridge.claimed = false;
        bridge.disconnectedAt = Date.now();
        // Hold in-flight calls for the bounded reconnect window (`mcpHoldMs`) so a brief host
        // restart can replay them seamlessly; when `mcpHoldMs === 0` or the window expires, they
        // fail cleanly with `bridge_disconnected`.
        const pending = [...bridge.pending.entries()];
        bridge.pending.clear();
        if (bridge.shim !== null && !bridge.shim.closed) {
          for (const [reqId, data] of pending) {
            holdBridgeRequest(bridge, reqId, data, "disconnected");
          }
          // The shim stays: it is the CLI's MCP server, and the CLI's turn may outlive this connection.
          notify(bridge.shim, "mcp.hostLost", { bridgeId });
        }
      }
    }
    client.bridges.clear();
    for (const callId of client.places) services.cancelPlace(callId);
    client.places.clear();
    void remoteBrowsers.detachClient(client.id);
    log("client", "disconnected", {
      client: client.id,
      kind: client.kind,
      ageMs: Date.now() - client.connectedAt,
      sentRecords: client.sentRecords,
      acked: client.acked,
      framesIn: client.framesIn,
      bytesIn: client.bytesIn,
      framesOut: client.writer.frames,
      bytesOut: client.writer.bytes,
    });
  };

  /** Both counts start over, of the daemon's idling and of a session left open: a host came, or went. */
  const countAnew = (): void => {
    idleSince = null;
    for (const entry of entries.values()) entry.quietSince = null;
  };

  const server = createServer((socket) => {
    const client: Client = {
      id: nextClientId++,
      kind: "host",
      socket,
      writer: new Writer(socket),
      attached: new Map(),
      deferred: [],
      bridges: new Set(),
      places: new Set(),
      sentRecords: 0,
      acked: 0,
      closed: false,
      connectedAt: Date.now(),
      framesIn: 0,
      bytesIn: 0,
    };
    clients.add(client);
    const decoder = new FrameDecoder({ maxFramesPerTurn: 1024 });
    socket.on("data", (chunk: Buffer) => {
      client.bytesIn += chunk.length;
      let frames;
      try {
        frames = decodeAllFrames(decoder, chunk);
      } catch (error) {
        log("protocol", "bad input", {
          client: client.id,
          error: errorMessage(error),
        });
        socket.destroy();
        return;
      }
      for (const frame of frames) {
        client.framesIn += 1;
        // The host's ack travels on every frame it sends, keepalives included: read it first.
        if (frame.ack > client.acked) {
          client.acked = frame.ack;
          if (ackWindow > 0) pump(client);
        }
        if (frame.type === FrameType.KeepAlive) {
          // Answered at once: an idle connection must not look dead to the host's watch.
          client.writer.write(
            encodeFrame(FrameType.KeepAlive, nextId(), 0, ""),
          );
          continue;
        }
        if (!isJsonFrame(frame)) continue;
        let message: JsonRpcMessage;
        try {
          message = parseJson(frame.payload);
        } catch (error) {
          log("protocol", "undecodable frame", {
            client: client.id,
            error: errorMessage(error),
          });
          continue;
        }
        void handleMessage(client, message);
      }
    });
    socket.on("error", (error) =>
      log("client", "socket error", {
        client: client.id,
        error: error.message,
      }),
    );
    socket.on("end", () => socket.end());
    socket.on("close", () => {
      closeClient(client);
      countAnew();
    });
    // The socket taking frames again is what a held-back pump waits for; session records go first.
    client.writer.onWritable.add(() => {
      pump(client);
      remoteBrowsers.onClientWritable(client.id);
    });
    countAnew();
    log("client", "connected", { client: client.id });
  });

  /* ---------------------------------------------------------------- lifecycle */

  /** Only what is this daemon's: the pid file is compared before anything is taken away. */
  const takeAway = async (): Promise<void> => {
    const kept = await readFile(at.pidFile, "utf8").catch(() => "");
    if (kept !== pidText) return;
    await rm(at.pidFile, { force: true }).catch(() => undefined);
    if (!isNamedPipe) {
      await rm(at.socket, { force: true }).catch(() => undefined);
    }
  };

  const shutdown = async (why: string, force: boolean): Promise<void> => {
    if (stopping !== null) return;
    stopping =
      why === "idle" ? "idle" : why.startsWith("signal") ? "signal" : "request";
    log("daemon", "stopping", {
      why,
      forced: force,
      sessions: entries.size,
      live: liveSessions().length,
    });
    services.closeAdmin();
    await remoteSchedules.stop();
    await remoteBrowsers.closeAll("process_exited");
    if (activeDepsTidy !== null) await activeDepsTidy;
    await library.stop();
    // Every session is the daemon's: oar's dispose ends the CLI's process group.
    await Promise.allSettled(
      liveSessions().map((entry) => entry.session.dispose()),
    );
    for (const bridge of bridges.values()) clearHeldBridge(bridge);
    await Promise.allSettled(
      [...entries.values()].flatMap((entry) => {
        const fn = entry.closeLocalMcp;
        entry.closeLocalMcp = undefined;
        return fn === undefined ? [] : [fn()];
      }),
    );
    for (const entry of entries.values()) {
      entry.unsubscribe();
      entry.ring.forget();
    }
    for (const client of [...clients]) {
      notify(client, "daemon.stopping", { why });
      client.socket.end();
    }
    if (server.listening) server.close();
    await takeAway();
    // On the disk before the process goes.
    await log("daemon", "stopped", { why });
    ended.resolve({ code: 0, why });
  };

  // Install signal handlers before writing the pid file or binding the socket so a SIGTERM
  // arriving during startup still runs shutdown() and removes any files this daemon created.
  process.on("SIGHUP", () =>
    log(
      "signal",
      "SIGHUP received and ignored: sessions are owned here, not by a terminal",
    ),
  );
  for (const name of ["SIGTERM", "SIGINT"] as const) {
    process.on(name, () => {
      log("signal", `${name} received: stopping every session and exiting`);
      void shutdown(`signal ${name}`, false);
    });
  }

  // The pid file before the socket can be connected to: a relay reads it once, as it connects,
  // and ends when the process it names is gone; one a dead daemon left names that daemon still.
  await writeFile(at.pidFile, pidText, { mode: 0o600 });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(at.socket, () => resolve());
    });
  } catch (error) {
    // Not a daemon's word after all. The socket is left: a listen refused may have found one there.
    const kept = await readFile(at.pidFile, "utf8").catch(() => "");
    if (kept === pidText)
      await rm(at.pidFile, { force: true }).catch(() => undefined);
    throw error;
  }
  if (stopping !== null) {
    if (server.listening) server.close();
    await takeAway();
    return ended.promise;
  }
  if (!isNamedPipe) {
    await chmod(at.socket, 0o600).catch(() => undefined);
  }
  log("daemon", "listening", {
    socket: at.socket,
    pidFile: at.pidFile,
    startupMs: Date.now() - startedAt,
  });
  triggerDepsTidy(Date.now());

  sweep = setInterval(() => {
    const now = Date.now();
    if (stopping === null && now - lastDepsTidyAt >= depsTidyIntervalMs) {
      triggerDepsTidy(now);
    }
    for (const [sessionId, entry] of entries) {
      // Forgotten in time once all of it has been read; what no host has read is kept.
      if (
        entry.dead &&
        !unread(entry) &&
        entry.diedAt !== null &&
        now - entry.diedAt > Math.max(idleMs, 60_000)
      ) {
        entry.ring.forget();
        entries.delete(sessionId);
        log("session", "forgotten", { sessionId, records: entry.ring.length });
      }
    }
    // Open with nothing under way and no host connected: let go after `unattendedMs`, as the host
    // lets an idle one go. With a host connected, or with work under way, the count is not kept.
    if (stopping === null) {
      const attended = hostClients().length > 0;
      for (const entry of entries.values()) {
        if (entry.dead || entry.lettingGo) continue;
        if (attended || underWay(entry)) {
          entry.quietSince = null;
          continue;
        }
        if (entry.quietSince === null) entry.quietSince = now;
        else if (now - entry.quietSince >= unattendedMs) void letGo(entry);
      }
    }
    void remoteSchedules.tick(now);
    void remoteBrowsers.tick(
      now,
      hostClients().length > 0 || liveSessions().length > 0,
    );
    if (
      stopping === null &&
      resourcePushMs > 0 &&
      now - lastResourcePushAt >= resourcePushMs
    ) {
      const hosts = hostClients();
      if (hosts.length > 0) {
        const snapshot = machineSampler.read();
        if (resourcesMeaningfullyChanged(lastPushedResources, snapshot)) {
          lastPushedResources = snapshot;
          for (const hostClient of hosts) {
            if (!hostClient.closed && hostClient.writer.writable) {
              notify(
                hostClient,
                "machine.resources",
                snapshot as unknown as Record<string, unknown>,
              );
            }
          }
        }
      }
      lastResourcePushAt = now;
    }
    const busy =
      liveSessions().length > 0 ||
      hostClients().length > 0 ||
      remoteSchedules.hasActiveWork() ||
      remoteBrowsers.hasLiveTabs() ||
      remoteBrowsers.hasInFlightCommands() ||
      [...entries.values()].some(unread);
    if (busy) idleSince = null;
    else if (idleSince === null) idleSince = now;
    else if (now - idleSince >= idleMs && stopping === null)
      void shutdown("idle", false);
  }, 1_000);
  sweep.unref?.();

  process.on("exit", () => {
    sink(logLine("daemon", "exit", { code: process.exitCode }));
    // Too late for the file system to be awaited: the files are taken away by the path that ends the daemon.
  });

  return await ended.promise.finally(() => {
    if (sweep !== undefined) clearInterval(sweep);
  });
}
