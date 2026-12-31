/*
 * The yard of the remote program's tests: the built bundle, a daemon started from it on a
 * scratch directory, and a client speaking the protocol to its socket.
 *
 * The daemon is the real program, built by `scripts/remote.mjs` as the host sends it (CommonJS,
 * minified), started as the host starts it: `node yuki-remote.cjs daemon --root <dir>`, in a
 * process group of its own so that a test stops it whole. Its coding CLI is the scripted one
 * (`fixtures/scripted-runtime.cjs`), given to the daemon with `--with-runtimes`: no real CLI is
 * ever run.
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  encodeJson,
  FrameDecoder,
  parseJson,
  type JsonRpcMessage,
  type JsonRpcResponse,
} from "@yuki/remote-protocol";

const here = fileURLToPath(new URL(".", import.meta.url));
export const app = join(here, "..");
export const root = join(app, "..", "..");

/** The bundled program and relay, built when they are not or when the sources changed since. */
export interface Built {
  readonly program: string;
  readonly relay: string;
  readonly sha256: string;
  readonly meta: {
    bytes: number;
    sha256: string;
    relay: { file: string; bytes: number; sha256: string };
    packages: { name: string; bytes: number }[];
    notices: {
      name: string;
      version: string;
      license: string;
      notice?: string;
    }[];
    version: string;
  };
}

let building: Promise<Built> | undefined;
export function built(): Promise<Built> {
  building ??= (async () => {
    // Built for every run: a second or two, and what is tested is what the host sends.
    await new Promise<void>((resolve, reject) => {
      execFile(
        process.execPath,
        [join(root, "scripts", "remote.mjs"), "build"],
        { cwd: root, maxBuffer: 16 * 1024 * 1024 },
        (error, _stdout, stderr) => {
          if (error !== null) {
            reject(new Error(`${error.message}\n${stderr.toString()}`));
          } else {
            resolve();
          }
        },
      );
    });
    const meta = JSON.parse(
      readFileSync(join(app, "dist", "yuki-remote.meta.json"), "utf8"),
    ) as Built["meta"];
    const program = join(app, "dist", "yuki-remote.cjs");
    return {
      program,
      relay: join(app, "dist", "yuki-remote-relay.cjs"),
      sha256: meta.sha256,
      meta,
    };
  })();
  return building;
}

export interface DaemonOptions {
  readonly idleMs?: number;
  /** After this long with no host connected, a session with nothing under way is let go (default ten minutes). */
  readonly unattendedMs?: number;
  readonly retainBytes?: number;
  readonly journalBytes?: number;
  readonly mcpHoldMs?: number;
  readonly ackWindow?: number;
  /** Capture the login shell's environment (off: the daemon starts without asking a shell). */
  readonly loginShell?: boolean;
  /** The scripted runtime, unless said no. */
  readonly scripted?: boolean;
  /** The daemon's root, when it is not a scratch directory of its own (a daemon already there). */
  readonly root?: string;
  /** Wait until this child's own PID is written to the pid file (false when testing a second daemon deferring to an existing listener). */
  readonly waitForTakeover?: boolean;
  readonly extraArgs?: readonly string[];
  /** More for the daemon's environment, as a machine of the lab's has what its login shell set. */
  readonly env?: NodeJS.ProcessEnv;
}

/** A daemon on a scratch directory, as the host starts one (and stopped by its process group). */
export interface Daemon {
  readonly dir: string;
  readonly paths: {
    root: string;
    socket: string;
    pidFile: string;
    logs: string;
  };
  readonly child: ChildProcess;
  /** Its exit status, once it has gone. */
  readonly exited: Promise<{ code: number | null; signal: string | null }>;
  log(): string;
  /** Stop it as a signal would, and wait. */
  stop(signal?: NodeJS.Signals): Promise<void>;
}

export async function startDaemon(
  options: DaemonOptions = {},
): Promise<Daemon> {
  const bundle = await built();
  const dir = mkdtempSync(join(tmpdir(), "yuki-remote-"));
  const paths = {
    root: options.root ?? join(dir, "root"),
    socket: "",
    pidFile: "",
    logs: "",
  };
  paths.socket = join(paths.root, "run", "agent-1.sock");
  paths.pidFile = join(paths.root, "run", "agent-1.pid");
  paths.logs = join(paths.root, "logs");
  const args = [
    bundle.program,
    "daemon",
    "--root",
    paths.root,
    "--idle-ms",
    String(options.idleMs ?? 60_000),
    ...(options.unattendedMs === undefined
      ? []
      : ["--unattended-ms", String(options.unattendedMs)]),
    ...(options.loginShell === true ? [] : ["--no-login-shell"]),
    ...(options.retainBytes === undefined
      ? []
      : ["--retain-bytes", String(options.retainBytes)]),
    ...(options.journalBytes === undefined
      ? []
      : ["--journal-bytes", String(options.journalBytes)]),
    ...(options.mcpHoldMs === undefined
      ? []
      : ["--mcp-hold-ms", String(options.mcpHoldMs)]),
    ...(options.ackWindow === undefined
      ? []
      : ["--ack-window", String(options.ackWindow)]),
    ...(options.scripted === false
      ? []
      : ["--with-runtimes", join(here, "fixtures", "scripted-runtime.cjs")]),
    ...(options.extraArgs ?? []),
  ];
  // As the host starts it: no SSH session's variables in what it was given (the test's own
  // terminal may be an SSH session), and one of its own, to see it reach a session.
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of Object.keys(env)) {
    if (name.startsWith("SSH_")) delete env[name];
  }
  const child = spawn(process.execPath, args, {
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
    env: {
      ...env,
      ...options.env,
      YUKI_DAEMON_MARKER: "the daemon's environment",
    },
  });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => {
    output += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk: Buffer) => {
    output += chunk.toString("utf8");
  });
  const exited = new Promise<{ code: number | null; signal: string | null }>(
    (resolve) => {
      child.on("exit", (code, signal) => {
        resolve({ code, signal });
      });
    },
  );
  const daemon: Daemon = {
    dir,
    paths,
    child,
    exited,
    log: () => {
      try {
        return `${readFileSync(join(paths.logs, "daemon.log"), "utf8")}${output}`;
      } catch {
        return output;
      }
    },
    async stop(signal = "SIGTERM") {
      if (child.exitCode !== null || child.signalCode !== null) {
        return;
      }
      kill();
      await exited;
      function kill(): void {
        if (child.pid === undefined) {
          return;
        }
        try {
          process.kill(-child.pid, signal);
        } catch {
          child.kill(signal);
        }
      }
    },
  };
  // The socket within ten seconds: the login shell, when it is captured, is the slow part.
  // Verify the pid file names this child (unless the caller expects it to defer to an existing
  // listener), so a stale socket and pre-written pid file cannot satisfy the wait prematurely.
  const ownsPid = (): boolean => {
    if (child.pid === undefined) {
      return false;
    }
    try {
      return readFileSync(paths.pidFile, "utf8").startsWith(`${child.pid} `);
    } catch {
      return false;
    }
  };
  const isListening = (): boolean => {
    if (child.pid === undefined) {
      return false;
    }
    return daemon.log().includes(`[daemon] listening {"pid":${child.pid},`);
  };
  const ready = (): boolean =>
    existsSync(paths.socket) &&
    (options.waitForTakeover === false
      ? existsSync(paths.pidFile)
      : ownsPid() && isListening());
  const end = Date.now() + 10_000;
  while (!ready()) {
    if (child.exitCode !== null) {
      throw new Error(
        `the daemon went at once (${child.exitCode}):\n${daemon.log()}`,
      );
    }
    if (Date.now() > end) {
      await daemon.stop("SIGKILL");
      throw new Error(`the daemon did not listen in time:\n${daemon.log()}`);
    }
    await sleep(20);
  }
  return daemon;
}

export const remove = (daemon: Daemon): void => {
  rmSync(daemon.dir, { recursive: true, force: true });
};

export type Note = { method: string; params: Record<string, unknown> };

/** A client of the daemon's socket: requests answered, notifications collected. */
export class Client {
  readonly socket: Socket;
  readonly notes: Note[] = [];
  /** Every `session.record` as it came, in order. */
  readonly records: {
    sessionId: string;
    seq: number;
    record: Record<string, unknown>;
  }[] = [];
  readonly closed: Promise<void>;
  #decoder = new FrameDecoder();
  #id = 0;
  #waiting = new Map<
    number,
    { resolve: (m: JsonRpcResponse) => void; reject: (e: Error) => void }
  >();
  #closed = false;

  private constructor(socket: Socket) {
    this.socket = socket;
    this.closed = new Promise((resolve) => {
      socket.on("close", () => {
        this.#closed = true;
        resolve();
      });
    });
    socket.on("error", () => undefined);
    socket.on("data", (chunk: Buffer) => {
      let frames;
      try {
        frames = [...this.#decoder.feed(chunk)];
        while (this.#decoder.hasPending) {
          frames.push(...this.#decoder.flush());
        }
      } catch {
        socket.destroy();
        return;
      }
      for (const frame of frames) {
        if (frame.type !== 1 && frame.type !== 2) {
          continue;
        }
        let message: JsonRpcMessage;
        try {
          message = parseJson(frame.payload);
        } catch {
          continue;
        }
        if ("method" in message) {
          const params = (message.params ?? {}) as Record<string, unknown>;
          this.notes.push({ method: message.method, params });
          if (message.method === "session.record") {
            this.records.push({
              sessionId: String(params.sessionId),
              seq: Number(params.seq),
              record: params.record as Record<string, unknown>,
            });
          }
          continue;
        }
        // What has no method is the answer to a request of ours.
        this.#waiting.get(message.id)?.resolve(message as JsonRpcResponse);
      }
    });
    socket.on("end", () => {
      socket.end();
    });
  }

  static async open(socketPath: string): Promise<Client> {
    const socket = createConnection(socketPath);
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", () => {
        resolve();
      });
      socket.once("error", reject);
    });
    return new Client(socket);
  }

  get gone(): boolean {
    return this.#closed;
  }

  /** The last seq of a session this client has been sent. */
  lastSeq(sessionId: string): number {
    let last = -1;
    for (const one of this.records) {
      if (one.sessionId === sessionId && one.seq > last) last = one.seq;
    }
    return last;
  }

  request(
    method: string,
    params: Record<string, unknown> = {},
    limitMs = 15_000,
  ): Promise<JsonRpcResponse> {
    if (this.#closed) {
      return Promise.reject(new Error("the connection is closed"));
    }
    const id = ++this.#id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiting.delete(id);
        reject(new Error(`${method} was not answered in ${limitMs} ms`));
      }, limitMs);
      this.#waiting.set(id, {
        resolve: (message) => {
          clearTimeout(timer);
          resolve(message);
        },
        reject,
      });
      this.socket.write(
        encodeJson(
          { jsonrpc: "2.0", id, method, params },
          id,
          this.records.length,
        ),
      );
    });
  }

  /** The answer's `result`, or what was refused, as the daemon said it. */
  async ask<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    limitMs?: number,
  ): Promise<T> {
    const message = await this.request(method, params, limitMs);
    if (message.error !== undefined) {
      throw Object.assign(new Error(message.error.message), {
        code: message.error.code,
        data: message.error.data,
      });
    }
    return message.result as T;
  }

  /** The refusal, checked for its code when one is given: what the host will read. */
  async refuse(
    method: string,
    params: Record<string, unknown> = {},
    code?: number,
  ): Promise<{ code: number; message: string; data?: unknown }> {
    const message = await this.request(method, params);
    if (message.error === undefined) {
      throw new Error(
        `${method} was answered, not refused: ${JSON.stringify(message.result).slice(0, 200)}`,
      );
    }
    if (code !== undefined && message.error.code !== code) {
      throw new Error(
        `${method} was refused with ${message.error.code} (${message.error.message}), not ${code}`,
      );
    }
    return message.error;
  }

  end(): void {
    this.socket.end();
  }

  /** Drop the connection as a lost one: nothing said on the way out. */
  drop(): void {
    this.socket.destroy();
  }
}

/** Until a condition holds, polling; a failure says what was waited for. */
export async function until(
  ready: () => boolean | Promise<boolean>,
  what: string,
  ms = 15_000,
): Promise<void> {
  const end = Date.now() + ms;
  while (!(await ready())) {
    if (Date.now() > end) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await sleep(15);
  }
}

export const installed = {
  kind: "available",
  via: "executable",
  command: process.execPath,
  version: "0.0.0-test",
};

/** The events of a session's records, flattened: what the tests read the stream by. */
export function eventsOf(
  client: Client,
  sessionId: string,
): { kind: string; [key: string]: unknown }[] {
  return client.records
    .filter((one) => one.sessionId === sessionId)
    .flatMap(
      (one) =>
        ((one.record.body as { events?: { kind: string }[] } | undefined)
          ?.events ?? []) as { kind: string }[],
    );
}
