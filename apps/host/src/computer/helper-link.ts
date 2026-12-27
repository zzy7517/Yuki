/**
 * The one way the host talks to its Computer Use helper: a Unix socket under the data directory,
 * a line of JSON each way, and a token the helper reads from a file before it listens. Nothing
 * else in the host starts, stops or writes to the helper; what goes on the wire is `protocol.ts`.
 *
 * What it keeps straight:
 *
 * - The helper is started when first needed and left to exit on its own when idle. The next call
 *   starts it again. Until the first start nothing is asked of it: its standing is `idle`, which
 *   says only that it is there. A connection that went away is never reused, and a request that
 *   was out when it went is a failure of that request, never something sent again here (what
 *   makes a replay safe is the caller's: `intents.ts`).
 * - One request at a time on the connection, as the protocol says, each with its own deadline.
 *   A reply that never comes is a failure (`helper_timeout`), one that is not the protocol's
 *   shape is refused (`helper_bad_reply`), and one the helper refused is a `HelperFailureError` with
 *   the helper's own code for the caller to pass on.
 * - Stopping is `shutdown` first, then a signal by pid, twice: the helper restores what it
 *   changed in other apps only on a clean exit, and only a signal ends a hung one.
 *
 * Where the helper is: in a packaged app, `Contents/Resources/computer-use/Yuki Computer Use.app`
 * beside the host's own runtime (`postmortem/003`: the packaged tree is one level short of the
 * checkout's, so the path is counted from this file's own directory); in development whatever
 * `YUKI_COMPUTER_USE_HELPER` names, an app bundle or an executable. Not found is `missing`, and
 * a helper of another protocol is `mismatch`: neither is started again until the host restarts.
 */
import { execFileSync, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  openSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { connect, type Socket } from "node:net";
import { join, resolve } from "node:path";
import { guardProcessGroup, type ProcessGuard } from "@yuki/runtimes/process";
import { Refusal } from "@yuki/host-core/wire";
import {
  authLine,
  HELPER_MAX_LINE_BYTES,
  HELPER_PROTOCOL,
  HelperFailureError,
  isActionMethod,
  type HelperHandshake,
  type HelperLine,
  type HelperMethod,
  methodTimeoutMs,
  parseHandshake,
  parseHelperLine,
  type HelperPermissions,
  permissionsChangedOf,
  requestLine,
} from "./protocol";

/** The helper app's name in the bundle (`scripts/mac-computer-use.mjs`). */
export const HELPER_APP_NAME = "Yuki Computer Use.app";

/** The directory under the data directory that is the helper's and the host's alone. */
export const HELPER_DIR_NAME = "computer-use";

/** How the link waits, in milliseconds; a test shortens every one. */
export interface HelperTimings {
  /** How long to wait for the socket after a start. */
  readonly connectMs: number;
  /** How long `shutdown` has to be answered before the helper is signalled. */
  readonly shutdownMs: number;
  /** How long a signal has to work before the next one. */
  readonly graceMs: number;
  /** How often the socket is tried while waiting for it. */
  readonly retryMs: number;
  /** How long a request waits for its answer, and `state` for its own. */
  readonly requestMs: number;
  readonly stateMs: number;
}

export const HELPER_TIMINGS: HelperTimings = {
  connectMs: 10_000,
  shutdownMs: 3000,
  graceMs: 3000,
  retryMs: 200,
  requestMs: 30_000,
  stateMs: 45_000,
};

/** What the link needs of a process it started. */
export interface ChildLike {
  readonly pid?: number | undefined;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(
    event: "exit",
    listener: (code: number | null, signal: string | null) => void,
  ): unknown;
}

/**
 * How the link starts and signals processes, and waits. The machine's own, unless a test hands
 * in one that starts nothing and records what would have been.
 */
export interface HelperSystem {
  spawn(
    program: string,
    args: readonly string[],
    options: {
      readonly detached: boolean;
      /** A file the program's output goes to; `ignore` when there is none. */
      readonly logTo: string | undefined;
    },
  ): ChildLike;
  /** Signal a process; false when there was none to signal. */
  kill(pid: number, signal: "SIGTERM" | "SIGKILL"): boolean;
  /**
   * The pid of the helper listening on `socketPath`. One started with `open` is no child of this
   * process, so it is found by the socket path in its arguments, never by a name.
   */
  pidOf(socketPath: string): number | undefined;
  sleep(ms: number): Promise<void>;
}

/** The pid of the process whose arguments name this socket, read from the process table. */
function processTable(): string | undefined {
  try {
    return execFileSync("ps", ["-axwwo", "pid=,command="], {
      encoding: "utf8",
      timeout: 5000,
    });
  } catch {
    return undefined;
  }
}

function pidOfSocket(socketPath: string): number | undefined {
  const listed = processTable();
  if (listed === undefined) {
    return undefined;
  }
  // The path is one only this host writes, so it is in no other command line; `open` carries
  // the same arguments for the moment it takes to hand them over.
  const marker = `--socket ${socketPath}`;
  for (const line of listed.split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/u.exec(line);
    if (match === null || match[1] === undefined || match[2] === undefined) {
      continue;
    }
    const pid = Number(match[1]);
    if (
      Number.isInteger(pid) &&
      pid > 0 &&
      pid !== process.pid &&
      match[2].includes(marker) &&
      !/^\S*\/?open\s/u.test(match[2])
    ) {
      return pid;
    }
  }
  return undefined;
}

export const machineSystem: HelperSystem = {
  spawn: (program, args, options) =>
    spawn(program, [...args], {
      stdio: [
        "ignore",
        "ignore",
        options.logTo === undefined ? "ignore" : openSync(options.logTo, "a"),
      ],
      detached: options.detached,
    }),
  kill: (pid, signal) => {
    try {
      process.kill(pid, signal);
      return true;
    } catch {
      return false;
    }
  },
  pidOf: pidOfSocket,
  sleep: async (ms: number): Promise<void> => {
    const slept = Promise.withResolvers<void>();
    setTimeout(() => {
      slept.resolve();
    }, ms);
    await slept.promise;
  },
};

/** The byte that ends a line of the protocol. */
const LINE_END = "\n".codePointAt(0) ?? 10;

/** Where the helper is, as the link found it. */
export type HelperLocation =
  | { readonly kind: "missing" }
  | { readonly kind: "app"; readonly path: string }
  | { readonly kind: "executable"; readonly path: string };

/**
 * The helper app a packaged Yuki carries: from this file at
 * `<app>/Contents/Resources/host/runtime/src/computer`, four up is `Contents/Resources`, and the
 * helper is under its `computer-use/`. In a checkout the same count lands outside the tree, which
 * is right: a checkout has no packaged helper, and development names one itself.
 */
export function packagedHelperApp(moduleDir: string): string {
  return join(
    resolve(moduleDir, "..", "..", "..", ".."),
    "computer-use",
    HELPER_APP_NAME,
  );
}

function locate(options: HelperLinkOptions): HelperLocation {
  const path = options.packaged
    ? packagedHelperApp(options.moduleDir)
    : options.helper?.trim();
  if (path === undefined || path === "") {
    return { kind: "missing" };
  }
  try {
    const full = resolve(path);
    return statSync(full).isDirectory()
      ? { kind: "app", path: full }
      : { kind: "executable", path: full };
  } catch {
    return { kind: "missing" };
  }
}

export interface HelperLinkOptions {
  /** The data directory; everything of the helper's lives under its `computer-use/`. */
  readonly dataDir: string;
  /** Whether this is a packaged app (`YUKI_PACKAGED === "1"`). */
  readonly packaged: boolean;
  /** `YUKI_COMPUTER_USE_HELPER`: an app bundle or an executable, in development. */
  readonly helper: string | undefined;
  /** The directory of this file, from which the packaged helper is found. */
  readonly moduleDir: string;
  readonly warn: (message: string) => void;
  /** Told when the helper's standing moved. */
  readonly onStanding?: ((standing: HelperStanding) => void) | undefined;
  /** Told of every handshake that passed, for the caller to send what is its own to keep. */
  readonly onHandshake?:
    | ((handshake: HelperHandshake) => Promise<void>)
    | undefined;
  /** Told when the helper's permissions moved, as the helper says so itself. */
  readonly onPermissions?:
    | ((permissions: HelperPermissions) => void)
    | undefined;
  readonly timings?: Partial<HelperTimings> | undefined;
  readonly system?: HelperSystem | undefined;
}

/**
 * What the host knows of its helper's standing, as the status says it.
 *
 * - `idle`: it is there, and has not been started in this run of the host. Nothing is wrong.
 * - `ok`: it answered the handshake with a protocol this host understands. It stays so when the
 *   helper exits on its own; the next call starts one again.
 * - `missing`: this install ships no helper, or it is not where the host expects it.
 * - `mismatch`: the helper speaks a protocol this host cannot talk to (older or newer).
 * - `error`: it would not start, or it keeps failing.
 */
export type HelperStanding = "ok" | "idle" | "missing" | "mismatch" | "error";

interface Pending {
  settle(line: HelperLine): void;
  fail(error: Error): void;
}

interface Connection {
  readonly socket: Socket;
  readonly pending: Map<string, Pending>;
  /** Raw bytes of the line being read. */
  buffer: Buffer;
  /** Resolves when the helper on the other end has gone. */
  readonly gone: Promise<void>;
  readonly resolveGone: () => void;
  closed: boolean;
}

/** Where everything of the helper's is, under `<data dir>/computer-use/`. */
export interface HelperPaths {
  readonly dir: string;
  readonly socket: string;
  readonly tokenFile: string;
  readonly helperData: string;
  readonly log: string;
}

export function helperPaths(dataDir: string): HelperPaths {
  const dir = join(dataDir, HELPER_DIR_NAME);
  return {
    dir,
    socket: join(dir, "helper.sock"),
    tokenFile: join(dir, "helper.token"),
    helperData: join(dir, "helper"),
    log: join(dir, "helper.log"),
  };
}

/** The slot a line with no id of its own settles: the helper's answer to the token. */
const AUTH_SLOT = "";

const GONE_TEXT =
  "The helper went away before it answered; nothing was sent again. Tell the user that what you were doing did not go through.";

const MISMATCH_TEXT =
  "The Computer Use helper speaks a protocol this host cannot talk to. Tell the user the app needs updating.";

async function exited(child: ChildLike): Promise<number | null> {
  const ended = Promise.withResolvers<number | null>();
  child.on("error", () => {
    ended.resolve(null);
  });
  child.on("exit", (code) => {
    ended.resolve(code);
  });
  const code = await ended.promise;
  return code;
}

function isReply(
  line: HelperLine,
): line is Extract<HelperLine, { type: "reply" }> {
  return line.type === "reply";
}

/** Whether an answer could still come on a connection: the helper's end of it is not closed. */
function usable(conn: Connection): boolean {
  const { socket } = conn;
  return (
    !conn.closed && !socket.destroyed && socket.readable && socket.writable
  );
}

export class HelperLink {
  readonly #options: HelperLinkOptions;
  readonly #timings: HelperTimings;
  readonly #system: HelperSystem;
  readonly #paths: HelperPaths;
  readonly #location: HelperLocation;
  #token: string | undefined;
  #conn: Connection | undefined;
  #child: ChildLike | undefined;
  #guard: ProcessGuard | undefined;
  #childExit: Promise<number | null> | undefined;
  #childGone = false;
  #starting: Promise<HelperHandshake> | undefined;
  #queue: Promise<unknown> = Promise.resolve();
  #standing: HelperStanding;
  #handshake: HelperHandshake | undefined;
  /** The protocol a helper named in `ready`, kept when it was not this host's. */
  #protocol: number | undefined;
  #stopped = false;
  #stopping: Promise<void> | undefined;

  constructor(options: HelperLinkOptions) {
    this.#options = options;
    this.#timings = { ...HELPER_TIMINGS, ...options.timings };
    this.#system = options.system ?? machineSystem;
    this.#paths = helperPaths(options.dataDir);
    this.#location = locate(options);
    // Found is not spoken to: one that is there waits idle until something needs it.
    this.#standing = this.#location.kind === "missing" ? "missing" : "idle";
  }

  get standing(): HelperStanding {
    return this.#standing;
  }

  /** The last handshake, by whichever helper answered it; undefined until one did. */
  get handshake(): HelperHandshake | undefined {
    return this.#handshake;
  }

  /** The protocol number the helper named, in its handshake or in `ready` before it was refused. */
  get protocol(): number | undefined {
    return this.#handshake?.protocol ?? this.#protocol;
  }

  /** The directory the helper and the host share, with the user alone in it. */
  get dir(): string {
    return this.#paths.dir;
  }

  /**
   * Make sure a helper is at the other end, starting one when none is. The handshake is taken
   * here and the standing set here; what it throws is a `Refusal` naming which. Concurrent
   * callers share one start.
   */
  async ensure(): Promise<HelperHandshake> {
    const conn = this.#conn;
    if (conn !== undefined && usable(conn) && this.#handshake !== undefined) {
      return this.#handshake;
    }
    this.#starting ??= this.#start();
    const starting = this.#starting;
    try {
      return await starting;
    } finally {
      // The next caller starts its own, whatever came of this one.
      if (this.#starting === starting) {
        this.#starting = undefined;
      }
    }
  }

  /**
   * A request, answered with its result read by `parse`. Requests go one at a time; one that is
   * out when the connection goes fails, and nothing is sent twice for it.
   */
  async request<T>(
    method: HelperMethod,
    params: Record<string, unknown>,
    parse: (value: unknown) => T | undefined,
  ): Promise<T> {
    const run = async (): Promise<T> => {
      await this.ensure();
      // The helper may have gone (its idle exit) since the last answer, and the socket's end
      // not be reported yet. Nothing of this request is written on a socket that can no longer
      // read: it starts a helper instead, which is no resend.
      const conn = this.#conn;
      if (conn !== undefined && !usable(conn)) {
        this.#onClose(conn);
        await this.ensure();
      }
      try {
        return await this.#send(method, params, parse);
      } catch (error) {
        // A read that was out in the moment the helper went is asked once more on a new one: a
        // read changes nothing, so asking twice is safe. An action is never sent twice here.
        if (
          isActionMethod(method) ||
          !(error instanceof Refusal) ||
          error.problem.code !== "helper_gone"
        ) {
          throw error;
        }
        await this.ensure();
        const again = await this.#send(method, params, parse);
        return again;
      }
    };
    // One at a time: each waits for the one before, which fails on its own.
    const value = await this.#inTurn(run);
    return value;
  }

  /** Run `work` in its turn behind whatever is out on the wire: one request at a time, as the protocol says. */
  async #inTurn<T>(work: () => Promise<T>): Promise<T> {
    const before = this.#queue;
    const result = (async (): Promise<T> => {
      try {
        await before;
      } catch {
        // The one before failed to the one that asked; this one still goes.
      }
      const value = await work();
      return value;
    })();
    const settled = async (): Promise<void> => {
      try {
        await result;
      } catch {
        // Its failure went to the one who asked.
      }
    };
    this.#queue = settled();
    const value = await result;
    return value;
  }

  /**
   * A request on the connection as it stands, outside the queue and without starting anything:
   * for what the host sends while a handshake is still being taken. Fails when nothing is connected.
   */
  async send(
    method: HelperMethod,
    params: Record<string, unknown>,
  ): Promise<void> {
    const conn = this.#conn;
    if (conn === undefined || !usable(conn)) {
      throw new Refusal("helper_gone", GONE_TEXT);
    }
    await this.#say(conn, method, params);
  }

  /**
   * Tell the helper something the host decided on its own, in its turn behind whatever is out on
   * the wire, and without starting one for a word: the helper is told again at its next handshake
   * (`onHandshake`). Fails with `helper_gone` when nothing is connected, which is no failure of
   * the host's decision.
   */
  async tell(
    method: HelperMethod,
    params: Record<string, unknown>,
  ): Promise<void> {
    const told = async (): Promise<void> => {
      const conn = this.#conn;
      if (conn === undefined || !usable(conn)) {
        throw new Refusal("helper_gone", GONE_TEXT);
      }
      await this.#say(conn, method, params);
    };
    await this.#inTurn(told);
  }

  /** One line said on a connection, and its answer: one that is not a reply, or a refusal, fails. */
  async #say(
    conn: Connection,
    method: HelperMethod,
    params: Record<string, unknown>,
  ): Promise<void> {
    const line = await this.#exchange(
      conn,
      method,
      params,
      this.#timeoutOf(method),
    );
    if (!isReply(line)) {
      throw new HelperFailureError("helper_bad_reply", "not an answer");
    }
    if (!line.ok) {
      throw new HelperFailureError(line.error.code, line.error.message);
    }
  }

  /**
   * Stop the helper: `shutdown` first, then signals by pid, each with its grace. Bounded by
   * three timings in all, whatever the helper does.
   */
  async stop(): Promise<void> {
    // Asked of again, it is the same stop, never a second wait.
    this.#stopping ??= this.#stop();
    await this.#stopping;
  }

  async #stop(): Promise<void> {
    this.#stopped = true;
    // A start still under way is waited for: the helper it brings up is stopped here, cleanly,
    // and not left to its idle exit. The wait is bounded by the start's own connect time.
    const starting = this.#starting;
    if (starting !== undefined) {
      try {
        await starting;
      } catch {
        // It failed on its own; nothing came up.
      }
    }
    const conn = this.#conn;
    const child = this.#child;
    const guard = this.#guard;
    const childExit = this.#childExit;
    this.#conn = undefined;
    this.#child = undefined;
    this.#guard = undefined;
    this.#childExit = undefined;
    if (conn !== undefined) {
      // What waits on it is over with the host; the connection stays for the `shutdown`.
      for (const pending of conn.pending.values()) {
        pending.fail(
          new Refusal("helper_stopped", "The helper is being stopped."),
        );
      }
      conn.pending.clear();
      try {
        await this.#exchange(conn, "shutdown", {}, this.#timings.shutdownMs);
      } catch {
        // One that cannot be asked is signalled below all the same.
      }
    }
    const signals: Promise<unknown>[] = [];
    if (conn !== undefined) {
      signals.push(conn.gone);
    }
    if (childExit !== undefined) {
      signals.push(childExit);
    }
    const signalled = async (): Promise<boolean> => {
      await Promise.race(signals);
      return true;
    };
    const timedOut = async (): Promise<boolean> => {
      await this.#system.sleep(this.#timings.graceMs);
      return false;
    };
    const went = async (): Promise<boolean> => {
      if (signals.length === 0) {
        const out = await timedOut();
        return out;
      }
      const first = await Promise.race([signalled(), timedOut()]);
      return first;
    };
    const pid = (): number | undefined =>
      child?.pid ?? this.#system.pidOf(this.#paths.socket);
    if (!(await went())) {
      const term = pid();
      if (term !== undefined) {
        this.#system.kill(term, "SIGTERM");
      }
      if (!(await went())) {
        const kill = pid();
        if (kill !== undefined) {
          this.#system.kill(kill, "SIGKILL");
        }
      }
    }
    // The guard was for the host dying; it was stopped in order, so the guard has nothing to do.
    guard?.release();
    conn?.socket.destroy();
    try {
      unlinkSync(this.#paths.tokenFile);
    } catch {
      // Already gone.
    }
  }

  /* --------------------------------------------------------------- starting */

  /** The directory of the helper's, made with the user alone in it. */
  #prepare(): void {
    for (const dir of [this.#paths.dir, this.#paths.helperData]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      // Made before by another hand, it may be wider than the helper will accept.
      chmodSync(dir, 0o700);
    }
  }

  #setStanding(standing: HelperStanding): void {
    if (standing === this.#standing) {
      return;
    }
    this.#standing = standing;
    this.#options.onStanding?.(standing);
  }

  async #start(): Promise<HelperHandshake> {
    if (this.#stopped) {
      throw new Refusal("helper_stopped", "The helper is being stopped.");
    }
    if (this.#location.kind === "missing") {
      this.#setStanding("missing");
      throw new Refusal(
        "helper_missing",
        "This Yuki has no Computer Use helper. Tell the user the app needs updating.",
      );
    }
    // A helper of another protocol is not asked twice: the answer will not change before the app does.
    if (this.#standing === "mismatch") {
      throw new Refusal("helper_mismatch", MISMATCH_TEXT);
    }
    this.#prepare();
    this.#handshake = undefined;
    this.#protocol = undefined;
    this.#childGone = false;
    const token = randomBytes(32).toString("hex");
    this.#token = token;
    writeFileSync(this.#paths.tokenFile, `${token}\n`, { mode: 0o600 });
    chmodSync(this.#paths.tokenFile, 0o600);
    // The token never goes on a command line: the helper reads the file before it listens.
    const args = [
      "--socket",
      this.#paths.socket,
      "--token-file",
      this.#paths.tokenFile,
      "--data-dir",
      this.#paths.helperData,
    ];
    if (this.#location.kind === "executable") {
      // Spawned as it is: a development build, or a test's stand-in.
      const child = this.#system.spawn(this.#location.path, args, {
        detached: true,
        logTo: this.#paths.log,
      });
      this.#child = child;
      const exit = exited(child);
      this.#childExit = exit;
      // Only the child this start spawned says so: an earlier one's exit lands later.
      const noteGone = async (): Promise<void> => {
        await exit;
        if (this.#childExit === exit) {
          this.#childGone = true;
        }
      };
      void noteGone();
      if (child.pid !== undefined) {
        this.#guard = guardProcessGroup(child, {
          graceMs: this.#timings.graceMs,
        });
      }
    } else {
      // An app bundle is LaunchServices' to start: that is what makes it a process of its own
      // to the system's permissions, which the whole design rests on.
      const opener = this.#system.spawn(
        "/usr/bin/open",
        ["-g", "-n", "-a", this.#location.path, "--args", ...args],
        { detached: false, logTo: undefined },
      );
      const code = await exited(opener);
      if (code !== 0) {
        this.#setStanding("error");
        throw new Refusal(
          "helper_start_failed",
          `The Computer Use helper could not be started (open ended with ${code === null ? "a signal" : `code ${String(code)}`}). Tell the user.`,
        );
      }
    }
    const socket = await this.#awaitSocket();
    if (socket === undefined) {
      this.#setStanding("error");
      throw new Refusal(
        "helper_unreachable",
        "The Computer Use helper did not answer. Tell the user to check the helper in Settings.",
      );
    }
    const handshake = await this.#authenticate(socket);
    return handshake;
  }

  /** Try the socket until the helper listens or the time to wait is up. */
  async #awaitSocket(): Promise<Socket | undefined> {
    const deadline = Date.now() + this.#timings.connectMs;
    for (;;) {
      const socket = await this.#trySocket();
      if (socket !== null) {
        return socket;
      }
      // A spawned helper that already ended is not about to listen.
      if (this.#childGone || Date.now() >= deadline) {
        return undefined;
      }
      await this.#system.sleep(this.#timings.retryMs);
    }
  }

  async #trySocket(): Promise<Socket | null> {
    const tried = Promise.withResolvers<Socket | null>();
    const socket = connect(this.#paths.socket);
    const settle = (taken: boolean): void => {
      socket.removeAllListeners();
      if (taken) {
        tried.resolve(socket);
      } else {
        socket.destroy();
        tried.resolve(null);
      }
    };
    socket.once("connect", () => {
      settle(true);
    });
    socket.once("error", () => {
      settle(false);
    });
    const taken = await tried.promise;
    return taken;
  }

  /** The token, then `ready`, then the handshake that says which helper this is. */
  async #authenticate(socket: Socket): Promise<HelperHandshake> {
    const conn = this.#connection(socket);
    const token = this.#token;
    if (token === undefined) {
      throw new Error("no token was written");
    }
    const ready = await this.#awaitLine(
      conn,
      AUTH_SLOT,
      this.#timings.connectMs,
      (): void => {
        conn.socket.write(authLine(token));
      },
    );
    if (ready.type === "unauthorized") {
      this.#drop(conn, "error");
      throw new Refusal(
        "helper_unauthorized",
        "The Computer Use helper refused this host's token. Tell the user to restart Yuki.",
      );
    }
    if (ready.type !== "ready" || ready.protocol !== HELPER_PROTOCOL) {
      this.#protocol = ready.type === "ready" ? ready.protocol : undefined;
      this.#drop(conn, "mismatch");
      throw new Refusal("helper_mismatch", MISMATCH_TEXT);
    }
    const handshake = await this.#shakeHands(conn);
    this.#handshake = handshake;
    this.#setStanding("ok");
    this.#options.onPermissions?.(handshake.permissions);
    try {
      await this.#options.onHandshake?.(handshake);
    } catch (error) {
      this.#drop(conn, "error");
      throw error;
    }
    return handshake;
  }

  async #shakeHands(conn: Connection): Promise<HelperHandshake> {
    try {
      const handshake = await this.#send("handshake", {}, parseHandshake);
      if (handshake.protocol !== HELPER_PROTOCOL) {
        throw new Refusal("helper_mismatch", MISMATCH_TEXT);
      }
      return handshake;
    } catch (error) {
      this.#drop(
        conn,
        error instanceof Refusal && error.problem.code === "helper_mismatch"
          ? "mismatch"
          : "error",
      );
      throw error;
    }
  }

  #connection(socket: Socket): Connection {
    const gone = Promise.withResolvers<void>();
    const conn: Connection = {
      socket,
      pending: new Map(),
      buffer: Buffer.alloc(0),
      gone: gone.promise,
      resolveGone: gone.resolve,
      closed: false,
    };
    this.#conn = conn;
    socket.on("data", (chunk: Buffer) => {
      this.#onData(conn, chunk);
    });
    const closed = (): void => {
      this.#onClose(conn);
    };
    socket.on("error", closed);
    socket.on("close", closed);
    return conn;
  }

  /* -------------------------------------------------------------- requests */

  async #awaitLine(
    conn: Connection,
    id: string,
    ms: number,
    write: () => void,
  ): Promise<HelperLine> {
    const answered = Promise.withResolvers<HelperLine>();
    const timer = setTimeout(() => {
      conn.pending.delete(id);
      answered.reject(
        new Refusal(
          "helper_timeout",
          "The Computer Use helper did not answer in time. Tell the user; do not repeat the action.",
        ),
      );
    }, ms);
    timer.unref();
    conn.pending.set(id, {
      settle: (line) => {
        clearTimeout(timer);
        answered.resolve(line);
      },
      fail: (error) => {
        clearTimeout(timer);
        answered.reject(error);
      },
    });
    write();
    const line = await answered.promise;
    return line;
  }

  /** How long this method waits: the protocol's, unless a test shortened it. */
  #timeoutOf(method: HelperMethod): number {
    return methodTimeoutMs(method) === 45_000
      ? this.#timings.stateMs
      : this.#timings.requestMs;
  }

  /** One request on the wire and its line back; the deadline is the caller's. */
  async #exchange(
    conn: Connection,
    method: HelperMethod,
    params: Record<string, unknown>,
    ms: number,
  ): Promise<HelperLine> {
    const id = randomUUID();
    const line = await this.#awaitLine(conn, id, ms, () => {
      conn.socket.write(requestLine(id, method, params));
    });
    return line;
  }

  async #send<T>(
    method: HelperMethod,
    params: Record<string, unknown>,
    parse: (value: unknown) => T | undefined,
  ): Promise<T> {
    const conn = this.#conn;
    if (conn === undefined || !usable(conn)) {
      throw new Refusal("helper_gone", GONE_TEXT);
    }
    const line = await this.#exchange(
      conn,
      method,
      params,
      this.#timeoutOf(method),
    );
    if (!isReply(line)) {
      throw new Refusal(
        "helper_bad_reply",
        "The helper's answer was not one the host can read.",
      );
    }
    if (!line.ok) {
      throw new HelperFailureError(
        line.error.code,
        line.error.message,
        line.error.hint,
      );
    }
    const parsed = parse(line.result);
    if (parsed === undefined) {
      throw new Refusal(
        "helper_bad_reply",
        "The helper's answer was not the shape the protocol says.",
      );
    }
    return parsed;
  }

  /* ----------------------------------------------------------------- input */

  #onData(conn: Connection, chunk: Buffer): void {
    conn.buffer = Buffer.concat([conn.buffer, chunk]);
    for (;;) {
      const end = conn.buffer.indexOf(LINE_END);
      // Longer than any line of the protocol is a broken stream, not a long reply.
      if (end === -1) {
        if (conn.buffer.length > HELPER_MAX_LINE_BYTES) {
          this.#close(
            conn,
            new Refusal(
              "helper_bad_reply",
              "The helper sent a line the host cannot read.",
            ),
          );
        }
        return;
      }
      const line = conn.buffer.subarray(0, end).toString("utf8");
      conn.buffer = conn.buffer.subarray(end + 1);
      if (line.trim() !== "") {
        this.#onLine(conn, line);
      }
    }
  }

  #onLine(conn: Connection, line: string): void {
    const parsed = parseHelperLine(line);
    if (parsed === undefined) {
      this.#options.warn(
        "[computer-use] a line from the helper was not the protocol's; dropped",
      );
      return;
    }
    switch (parsed.type) {
      case "reply":
        conn.pending.get(parsed.id)?.settle(parsed);
        break;
      case "notification": {
        const permissions = permissionsChangedOf(parsed);
        if (permissions !== undefined) {
          this.#options.onPermissions?.(permissions);
        }
        break;
      }
      case "ready":
      case "unauthorized":
        conn.pending.get(AUTH_SLOT)?.settle(parsed);
        break;
      case "malformed":
        break;
    }
  }

  /** End the connection: what waits on it fails with `why`, and `gone` comes true. */
  #close(conn: Connection, why: Error): void {
    conn.closed = true;
    for (const pending of conn.pending.values()) {
      pending.fail(why);
    }
    conn.pending.clear();
    conn.resolveGone();
    conn.socket.destroy();
  }

  #onClose(conn: Connection): void {
    const current = this.#conn === conn;
    this.#close(conn, new Refusal("helper_gone", GONE_TEXT));
    // The helper's idle exit and its crash look the same from here; the next call starts one.
    if (current) {
      this.#conn = undefined;
    }
  }

  /** The connection is no good (wrong token, wrong protocol): end it and say the standing. */
  #drop(conn: Connection, standing: HelperStanding): void {
    this.#onClose(conn);
    this.#setStanding(standing);
  }
}
