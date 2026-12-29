/*
 * The host's end of the remote program (`apps/remote`): a client of its daemon over the kept
 * connection (`ssh/connection.ts`). One `ssh` over the master runs the relay (`node <relay>
 * connect`); its stdio is the daemon's socket. The relay prints the sentinel line first
 * (`@yuki/remote-protocol`), then frames both ways; this reads them as they come, answers the
 * daemon's keepalives and sends its own, and ends when nothing has come for `TIMEOUT_MS`.
 *
 * A request is a JSON-RPC message with the next id; its answer is the message of that id. The
 * daemon's refusals are its codes (`ErrorCode`), thrown here as `RemoteRefusal` for the caller to
 * put into words. Notifications are handed to whoever asked for them by name. `ack` on every frame
 * the host sends is how many session records it has taken: the daemon sends up to its window past
 * that (`apps/remote/src/daemon/daemon.ts`).
 *
 * The sessions the host has on a machine are remembered by the last record each was read to
 * (`RemoteSession`, the host's map, shared by every client of the machine): when the connection
 * goes and is made again, a new client attaches each of them from there (`session.attach`), and
 * what the daemon kept in between is replayed. The records themselves are the consumer's (the
 * remote runtime's): this only counts.
 *
 * It owns nothing on the machine: when the ssh under it ends, the daemon and every session stay.
 */
import type { Socket } from "node:net";
import { isRecord } from "@yuki/json";
import type { SshRemoteInfo } from "@yuki/client-contracts";
import {
  decodeAllFrames,
  encodeFrame,
  encodeJson,
  ErrorCode,
  FrameDecoder,
  FrameType,
  isJsonFrame,
  KEEPALIVE_MS,
  parseJson,
  PROTOCOL,
  SENTINEL_MS,
  SentinelReader,
  TIMEOUT_MS,
  type Attached,
  type ControlAnswers,
  type ControlCall,
  type ControlOp,
  type Hello,
  type JsonRpcMessage,
  type JsonRpcResponse,
  type MethodName,
  type ParamsOf,
  type ReplyOf,
  type Started,
} from "@yuki/remote-protocol";
import { Refusal } from "@yuki/host-core/wire";
import type { SshStream } from "./run";
import { isSessionRecord } from "./session-record";

/** A refusal as the daemon made it: its code, its sentence, what it kept of the matter. */
export class RemoteRefusal extends Refusal {
  readonly remoteCode: number;
  readonly data: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super("remote_refused", message, { detail: message.slice(0, 500), code });
    this.remoteCode = code;
    this.data = data;
  }
}

/**
 * The relay found no daemon on the machine's socket: it said `no-daemon` — the file is there, but
 * nothing listens on it. One a daemon that died left, or a restart of the machine: not a daemon to
 * leave the socket to, and not a fault of the host's.
 */
export class RemoteNoDaemon extends Error {
  /** What the relay said of it: `no-daemon`, and why nothing answered (`ECONNREFUSED`, `ENOENT`). */
  constructor(readonly said: string) {
    super(`the remote program found no daemon on its socket (${said})`);
    this.name = "RemoteNoDaemon";
  }
}

/** How a client ended, in a sentence for the Details, with what ssh said if it did. */
interface RemoteEnd {
  why: string;
  code: number | null;
  stderr: string;
}

/** A session as the host remembers it on a machine: where its stream was read to. */
export interface RemoteSession {
  readonly sessionId: string;
  readonly hostId: string;
  /** The last record the host took (-1 before the first). */
  lastSeq: number;
  dead: boolean;
  reason: string | null;
}

export interface RemoteOptions {
  /** The build the host expects to answer: the daemon's `sha256` must be it. */
  readonly sha256: string;
  /** How long the sentinel and the hello have; a test shortens them. */
  readonly sentinelMs?: number;
  readonly timeoutMs?: number;
  readonly keepaliveMs?: number;
  /** How long a request has unless the caller says. */
  readonly requestMs?: number;
}

export interface SocketRemoteOptions {
  /** Optional expected daemon `sha256` (omitted when connecting to a local SessionBroker). */
  readonly sha256?: string;
  readonly timeoutMs?: number;
  readonly keepaliveMs?: number;
  readonly requestMs?: number;
  readonly helloMs?: number;
}

/** The last few lines of what ssh said, for the Details. */
function lastLines(text: string): string {
  const said = text
    .trim()
    .split(/\r?\n/u)
    .filter(Boolean)
    .slice(-3)
    .join(" | ")
    .slice(0, 300);
  return said === "" ? "" : `: ${said}`;
}

interface Waiting {
  timer: ReturnType<typeof setTimeout>;
  resolve: (message: JsonRpcResponse) => void;
  reject: (error: Error) => void;
}

/** Minimal bidirectional framed transport shared by SSH relays and local broker sockets. */
type DaemonTransport = Pick<SshStream, "stdin" | "stdout" | "done" | "kill">;

/** The client of one daemon over one connection. */
export class RemoteProgram {
  /** Reconnected clients reuse a session map. Only a successful handshake
   * transfers its ownership, so stale frames cannot modify the new cursor. */
  static readonly #owners = new WeakMap<
    Map<string, RemoteSession>,
    RemoteProgram
  >();
  #hello: Hello | null = null;
  readonly #stream: DaemonTransport;
  readonly #timings: {
    timeoutMs: number;
    keepaliveMs: number;
    requestMs: number;
  };
  readonly #decoder = new FrameDecoder();
  readonly #sentinel = new SentinelReader();
  readonly #skipSentinel: boolean;
  /** The sentinel read: the bytes after it, or a refusal in its place. */
  readonly #ready = Promise.withResolvers<void>();
  #id = 0;
  readonly #waiting = new Map<number, Waiting>();
  readonly #handlers = new Map<
    string,
    Set<(params: Record<string, unknown>) => void>
  >();
  readonly #endHandlers = new Set<(end: RemoteEnd) => void>();
  #lastSeen = Date.now();
  #keepalive: ReturnType<typeof setInterval> | undefined;
  #applied = 0;
  /** The last record that came of each session, before the host attached to it (the start's own). */
  readonly #seen = new Map<string, number>();
  /** The sessions this client is attached to, and the last record each was read to. */
  readonly attached = new Map<string, number>();
  #ended: RemoteEnd | null = null;
  readonly ended: Promise<RemoteEnd>;
  readonly #sessions: Map<string, RemoteSession>;

  private constructor(
    stream: DaemonTransport,
    options: SocketRemoteOptions,
    sessions: Map<string, RemoteSession>,
    skipSentinel = false,
  ) {
    this.#stream = stream;
    this.#sessions = sessions;
    this.#skipSentinel = skipSentinel;
    this.#timings = {
      timeoutMs: options.timeoutMs ?? TIMEOUT_MS,
      keepaliveMs: options.keepaliveMs ?? KEEPALIVE_MS,
      requestMs: options.requestMs ?? 60_000,
    };
    this.ended = new Promise((resolve) => {
      this.#endHandlers.add(resolve);
    });
    this.on("session.record", (params) => {
      this.#applied += 1;
      if (
        typeof params.sessionId === "string" &&
        isSessionRecord(params.record) &&
        params.seq === params.record.seq
      ) {
        this.#took(params.sessionId, params.record.seq);
      }
    });
    this.on("session.closed", (params) => {
      if (!this.#current()) {
        return;
      }
      const sessionId = String(params.sessionId);
      this.attached.delete(sessionId);
      const session = this.#sessions.get(sessionId);
      if (session !== undefined) {
        session.dead = true;
        session.reason = String(params.reason ?? "closed");
      }
    });
    // Said in the Details: the record is nowhere on this side (a picture the agent read, a tool's
    // whole output), and the record in its place says only that it was left out.
    this.on("session.record_left_out", (params) => {
      const bytes = Number(params.bytes);
      this.#note(
        `a record of a session there (${String(params.kind)}) was too large to come over the connection${
          Number.isFinite(bytes) && bytes > 0
            ? ` (${(bytes / 1_048_576).toFixed(1)} MiB)`
            : ""
        }: it was left out on the machine`,
      );
    });
    this.on("session.gap", (params) => {
      if (!this.#current()) {
        return;
      }
      // What the host asks for is no longer kept: it is detached, and attaches again from what is.
      const sessionId = String(params.sessionId);
      this.attached.delete(sessionId);
      const session = this.#sessions.get(sessionId);
      const { earliestSeq } = params;
      if (
        session !== undefined &&
        typeof earliestSeq === "number" &&
        Number.isSafeInteger(earliestSeq) &&
        earliestSeq > 0
      ) {
        session.lastSeq = Math.max(session.lastSeq, earliestSeq - 1);
      }
    });
    this.on("daemon.stopping", (params) => {
      this.#end({
        why: `the remote program is stopping (${String(params.why ?? "asked to")})`,
        code: null,
        stderr: "",
      });
    });
  }

  #current(): boolean {
    return (
      this.#ended === null && RemoteProgram.#owners.get(this.#sessions) === this
    );
  }

  /** What the daemon said of itself; before the hello was answered there is none. */
  get hello(): Hello {
    const hello = this.#hello;
    if (hello === null) {
      throw new Error("the remote program has not said hello yet");
    }
    return hello;
  }

  /** What the page is shown of the program on the computer (`SshConnection.remote`). */
  get remote(): SshRemoteInfo {
    const hello = this.hello;
    return {
      version: hello.sha256,
      nodeVersion: hello.node,
      platform: hello.platform,
      arch: hello.arch,
      libc: hello.libc,
    };
  }

  /** The sessions of this machine as the host remembers them: the host's map, shared by every client of it. */
  get sessions(): ReadonlyMap<string, RemoteSession> {
    return this.#sessions;
  }

  /** The count of session records taken so far: the host's ack. */
  get applied(): number {
    return this.#applied;
  }

  /**
   * Start the client over `stream`, the relay's ssh: wait for the sentinel, say hello, and check
   * that the build which answered is the one expected. What is not, is refused in a sentence; the
   * ssh under it is stopped then.
   */
  static async open(
    stream: SshStream,
    options: RemoteOptions,
    sessions: Map<string, RemoteSession> = new Map(),
  ): Promise<RemoteProgram> {
    const client = new RemoteProgram(stream, options, sessions);
    const sentinelMs = options.sentinelMs ?? SENTINEL_MS;
    const timer = setTimeout(() => {
      client.#ready.reject(
        new RemoteRefusal(
          -1,
          "the remote program did not say it was ready in time",
        ),
      );
      client.#end({
        why: "nothing was heard from the remote program in time",
        code: null,
        stderr: "",
      });
    }, sentinelMs);
    timer.unref?.();
    // The ssh under it ended, however it did: the client is over, and nothing is waiting for the sentinel.
    void stream.done.then((run) => {
      client.#ready.reject(
        new RemoteRefusal(
          -1,
          `the relay ended before the remote program was ready (${run.code})${lastLines(run.stderr)}`,
        ),
      );
      client.#end({
        why: `the connection to the remote program ended (${run.code})${lastLines(run.stderr)}`,
        code: run.code,
        stderr: run.stderr,
      });
    });
    stream.stdin.on("error", () => {
      client.#ready.reject(
        new RemoteRefusal(-1, "the ssh under the remote program was closed"),
      );
      client.#end({
        why: "the ssh under the remote program was closed",
        code: null,
        stderr: "",
      });
    });
    stream.stdout.on("data", (chunk: Buffer) => {
      client.#read(chunk);
    });
    stream.stdout.on("end", () => {
      client.#ready.reject(
        new RemoteRefusal(
          -1,
          "the remote program closed its side before it was ready",
        ),
      );
      client.#end({
        why: "the remote program closed its side",
        code: null,
        stderr: "",
      });
    });
    stream.stdout.on("error", () => {
      client.#ready.reject(
        new RemoteRefusal(
          -1,
          "the connection to the remote program was closed",
        ),
      );
      client.#end({
        why: "the connection to the remote program was closed",
        code: null,
        stderr: "",
      });
    });
    let refused: unknown;
    await Promise.race([
      client.#ready.promise.catch((error: unknown) => {
        refused = error;
      }),
      client.ended.then(() => undefined),
    ]);
    if (refused !== undefined || client.#ended !== null) {
      stream.kill();
      throw (
        refused ??
        new RemoteRefusal(
          -1,
          `the remote program could not be joined: ${client.#ended?.why ?? ""}`,
        )
      );
    }
    clearTimeout(timer);
    let hello: Hello;
    try {
      hello = await client.request("hello", {}, sentinelMs);
    } catch (error) {
      client.close();
      throw error;
    }
    if (
      hello.protocol !== PROTOCOL ||
      typeof hello.sha256 !== "string" ||
      !/^[0-9a-f]{64}$/u.test(hello.sha256)
    ) {
      client.close();
      throw new RemoteRefusal(
        -1,
        "something answered on the host that is not Yuki's remote program",
        { hello },
      );
    }
    if (hello.sha256 !== options.sha256) {
      client.close();
      throw new RemoteRefusal(
        -1,
        `a different build of the remote program answered (${hello.sha256.slice(0, 12)} for ${options.sha256.slice(0, 12)})`,
        {
          sha256: hello.sha256,
        },
      );
    }
    client.#hello = hello;
    RemoteProgram.#owners.set(sessions, client);
    client.#keepalive = setInterval(() => {
      client.#tick();
    }, client.#timings.keepaliveMs);
    client.#keepalive.unref?.();
    return client;
  }

  /**
   * Connect directly to a local SessionBroker over a Unix domain socket or Windows named pipe
   * without SSH or the `relay` sentinel wrapper.
   */
  static async openSocket(
    socket: Socket,
    options: SocketRemoteOptions = {},
    sessions: Map<string, RemoteSession> = new Map(),
  ): Promise<RemoteProgram> {
    const done = new Promise<{ code: number; stdout: string; stderr: string }>(
      (resolve) => {
        let settled = false;
        const finish = (stderr = ""): void => {
          if (settled) {
            return;
          }
          settled = true;
          resolve({ code: 0, stdout: "", stderr });
        };
        socket.once("close", () => {
          finish();
        });
        socket.once("error", (error) => {
          finish(error.message);
        });
      },
    );
    const stream: DaemonTransport = {
      stdin: socket,
      stdout: socket,
      done,
      kill: () => {
        socket.destroy();
      },
    };
    const client = new RemoteProgram(stream, options, sessions, true);
    client.#ready.resolve();
    socket.on("data", (chunk: Buffer) => {
      client.#read(chunk);
    });
    socket.on("end", () => {
      client.#end({
        why: "the local session broker closed the socket",
        code: 0,
        stderr: "",
      });
    });
    socket.on("close", () => {
      client.#end({
        why: "the connection to the local session broker closed",
        code: 0,
        stderr: "",
      });
    });
    socket.on("error", (error) => {
      client.#end({
        why: `local session broker socket error: ${error.message}`,
        code: null,
        stderr: error.message,
      });
    });
    client.notify("client.hello", { kind: "local", pid: process.pid });
    const helloMs = options.helloMs ?? SENTINEL_MS;
    let hello: Hello;
    try {
      hello = await client.request("hello", {}, helloMs);
    } catch (error) {
      client.close();
      throw error;
    }
    if (hello.protocol !== PROTOCOL) {
      client.close();
      throw new RemoteRefusal(
        -1,
        `local session broker protocol mismatch (${String(hello.protocol)} != ${PROTOCOL})`,
        { hello },
      );
    }
    if (options.sha256 !== undefined && hello.sha256 !== options.sha256) {
      client.close();
      throw new RemoteRefusal(
        -1,
        `a different build of the daemon answered (${hello.sha256.slice(0, 12)} for ${options.sha256.slice(0, 12)})`,
        { sha256: hello.sha256 },
      );
    }
    client.#hello = hello;
    RemoteProgram.#owners.set(sessions, client);
    client.#keepalive = setInterval(() => {
      client.#tick();
    }, client.#timings.keepaliveMs);
    client.#keepalive.unref?.();
    return client;
  }

  /**
   * A request answered with its result, its name and shapes from the protocol's one catalog
   * (`@yuki/remote-protocol`, `Methods`); a refusal as the daemon made it; the end of the client
   * otherwise.
   */
  async request<M extends MethodName>(
    method: M,
    params: ParamsOf<M>,
    limitMs?: number,
  ): Promise<ReplyOf<M>> {
    return (await this.#ask(method, params, limitMs)) as ReplyOf<M>;
  }

  /** A control of a session there: what it answers is its op's own (`ControlAnswers`). */
  async control<O extends ControlOp>(
    call: ControlCall<O>,
    limitMs?: number,
  ): Promise<ControlAnswers[O]> {
    return (await this.#ask(
      "session.control",
      call,
      limitMs,
    )) as ControlAnswers[O];
  }

  /** Blood broker extensions are decoded by the session module, outside the daemon RPC schema. */
  async requestBlood(
    method: "session.control" | "session.commands" | "session.planRecovery",
    params: Record<string, unknown>,
    limitMs?: number,
  ): Promise<unknown> {
    const reply = await this.#ask(method, params, limitMs);
    return reply;
  }

  async #ask(
    method: string,
    params: object,
    limitMs?: number,
  ): Promise<unknown> {
    if (this.#ended !== null) {
      throw new RemoteRefusal(
        -1,
        `the remote program is not connected: ${this.#ended.why}`,
      );
    }
    const id = ++this.#id;
    const limit = limitMs ?? this.#timings.requestMs;
    const message = await new Promise<JsonRpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiting.delete(id);
        reject(
          new RemoteRefusal(-1, `${method} was not answered in ${limit} ms`),
        );
      }, limit);
      this.#waiting.set(id, { timer, resolve, reject });
      this.#write(
        encodeJson(
          { jsonrpc: "2.0", id, method, params: { ...params } },
          id,
          this.#applied,
        ),
      );
    });
    if (message.error !== undefined) {
      throw new RemoteRefusal(
        message.error.code,
        message.error.message,
        message.error.data,
      );
    }
    return message.result;
  }

  /** A notification: nothing is answered. */
  notify(method: string, params: Record<string, unknown> = {}): void {
    if (this.#ended !== null) {
      return;
    }
    this.#write(
      encodeJson({ jsonrpc: "2.0", method, params }, ++this.#id, this.#applied),
    );
  }

  /** Hand the notifications of a method to `handler`; what it returns stops that. */
  on(
    method: string,
    handler: (params: Record<string, unknown>) => void,
  ): () => void {
    const handlers = this.#handlers.get(method) ?? new Set();
    handlers.add(handler);
    this.#handlers.set(method, handlers);
    return () => {
      handlers.delete(handler);
    };
  }

  /** Told when the client ends, however it does. */
  onEnd(handler: (end: RemoteEnd) => void): () => void {
    this.#endHandlers.add(handler);
    return () => {
      this.#endHandlers.delete(handler);
    };
  }

  /** Open a session on the machine, reading its stream from the first record. */
  async startSession(
    params: ParamsOf<"session.start">,
    limitMs?: number,
  ): Promise<Started> {
    const opened = await this.request("session.start", params, limitMs);
    if (!this.#current()) {
      throw new RemoteRefusal(-1, "The session connection was replaced.");
    }
    // The records the start produced came before its answer: the stream was read to the last of them.
    const last = this.#seen.get(opened.sessionId) ?? -1;
    this.attached.set(opened.sessionId, last);
    this.#sessions.set(opened.sessionId, {
      sessionId: opened.sessionId,
      hostId: opened.hostId,
      lastSeq: last,
      dead: false,
      reason: null,
    });
    return opened;
  }

  /** Attach to a session again from where its stream was read to: what came since is replayed. */
  async attach(sessionId: string, limitMs?: number): Promise<Attached> {
    const session = this.#sessions.get(sessionId);
    const afterSeq = session?.lastSeq ?? -1;
    const attached = await this.request(
      "session.attach",
      { sessionId, afterSeq },
      limitMs,
    );
    if (!this.#current() || this.#sessions.get(sessionId) !== session) {
      throw new RemoteRefusal(-1, "The session connection was replaced.");
    }
    this.attached.set(sessionId, this.#cursor(sessionId));
    if (session !== undefined) {
      session.dead = attached.dead;
    }
    return attached;
  }

  /**
   * Hold a session of the machine that was opened or taken up through another way of this
   * client's (the thin runtime's, `ssh/runtimes.ts`): its records are counted from the last that
   * came, it is attached again after a reconnection, and its end is told as any session's is.
   */
  adopt(
    sessionId: string,
    hostId: string,
    dead = false,
    reason: string | null = null,
  ): void {
    if (!this.#current()) {
      return;
    }
    const last = this.#cursor(sessionId);
    this.attached.set(sessionId, last);
    this.#sessions.set(sessionId, {
      sessionId,
      hostId,
      lastSeq: last,
      dead,
      reason,
    });
  }

  /**
   * Forget a session of the machine: nothing is kept here of where its stream was read to, nor
   * that it is over. For a stream begun again under the same id, so that this one is counted
   * from its first record and a reconnection resumes it from where it stands (`ssh/runtimes.ts`).
   */
  forget(sessionId: string): void {
    this.#seen.delete(sessionId);
    this.attached.delete(sessionId);
    if (this.#current()) {
      this.#sessions.delete(sessionId);
    }
  }

  /** Whether anything is kept here of a session of the machine: where its stream was read to, or that it is over. */
  held(sessionId: string): boolean {
    return (
      this.#sessions.has(sessionId) ||
      this.#seen.has(sessionId) ||
      this.attached.has(sessionId)
    );
  }

  /** A known replay boundary lets the mirror recover instead of marking the session dead. */
  #reportGap(sessionId: string, error: unknown): boolean {
    if (
      !(error instanceof RemoteRefusal) ||
      error.remoteCode !== ErrorCode.gap ||
      !isRecord(error.data)
    ) {
      return false;
    }
    const { earliestSeq, lastSeq } = error.data;
    if (
      typeof earliestSeq !== "number" ||
      !Number.isSafeInteger(earliestSeq) ||
      earliestSeq <= 0
    ) {
      return false;
    }
    for (const handler of this.#handlers.get("session.gap") ?? []) {
      handler({ sessionId, earliestSeq, lastSeq });
    }
    return true;
  }

  /** Attach again every session of this machine that is not closed, as a new client does after the connection went. */
  async reattach(limitMs?: number): Promise<void> {
    const sessions = [...this.#sessions.values()];
    for (const session of sessions) {
      if (!this.#current()) {
        return;
      }
      if (this.#sessions.get(session.sessionId) !== session) {
        continue;
      }
      if (session.dead) {
        continue;
      }
      try {
        await this.attach(session.sessionId, limitMs);
      } catch (error) {
        if (!this.#current()) {
          return;
        }
        if (this.#sessions.get(session.sessionId) !== session) {
          continue;
        }
        if (this.#reportGap(session.sessionId, error)) {
          continue;
        }
        // Not known there any more (the daemon restarted, or forgot it), or what it kept is gone:
        // the host's record of the session is nothing now either way, and the consumer is told by the closed one.
        if (
          error instanceof RemoteRefusal &&
          (error.remoteCode === ErrorCode.gap ||
            error.remoteCode === ErrorCode.unknown_session)
        ) {
          session.dead = true;
          session.reason =
            error.remoteCode === ErrorCode.gap
              ? "what the daemon kept of it was lost"
              : "not known on the machine any more";
          for (const handler of this.#handlers.get("session.closed") ?? []) {
            handler({
              sessionId: session.sessionId,
              reason: session.reason,
              lastSeq: session.lastSeq,
            });
          }
          continue;
        }
        throw error;
      }
    }
  }

  /** Take the client down on purpose: the ssh under it is stopped, nothing on the machine is. */
  close(): void {
    this.#end({ why: "closed by the host", code: null, stderr: "" });
    this.#stream.kill();
  }

  /* ---------------------------------------------------------------- inside */

  #cursor(sessionId: string): number {
    return Math.max(
      this.#seen.get(sessionId) ?? -1,
      this.#sessions.get(sessionId)?.lastSeq ?? -1,
    );
  }

  #took(sessionId: string, seq: number): void {
    if (!this.#current() || !Number.isSafeInteger(seq) || seq < 0) {
      return;
    }
    const current = Math.max(this.#cursor(sessionId), seq);
    this.#seen.set(sessionId, current);
    if (this.attached.has(sessionId)) {
      this.attached.set(sessionId, current);
    }
    const session = this.#sessions.get(sessionId);
    if (session !== undefined) {
      session.lastSeq = current;
    }
  }

  #write(frame: Buffer): void {
    const { stdin, stdout } = this.#stream;
    if (stdin.writableEnded || stdin.destroyed) {
      return;
    }
    // Backpressure: while a write is waited for, nothing more is read of the daemon.
    if (!stdin.write(frame)) {
      stdout.pause();
      stdin.once("drain", () => {
        stdout.resume();
      });
    }
  }

  /** What came from the daemon: the sentinel first (unless direct socket), then frames. */
  #read(chunk: Buffer): void {
    if (this.#ended !== null) {
      return;
    }
    if (!this.#skipSentinel && !this.#sentinel.done) {
      const read = this.#sentinel.feed(chunk);
      if (read.kind === "waiting") {
        return;
      }
      if (read.kind === "refused") {
        const said =
          read.line === "" ? read.preamble.trim().slice(0, 200) : read.line;
        const refusal = read.line.startsWith("no-daemon")
          ? new RemoteNoDaemon(said)
          : new RemoteRefusal(
              -1,
              `the remote program refused the connection (${said})`,
            );
        this.#ready.reject(refusal);
        this.#end({
          why: refusal.message,
          code: null,
          stderr: "",
        });
        return;
      }
      if (read.preamble !== "") {
        this.#note(
          `before the remote program spoke, the host printed: ${read.preamble.trim().slice(0, 200)}`,
        );
      }
      this.#ready.resolve();
      chunk = read.rest;
      if (chunk.length === 0) {
        return;
      }
    }
    this.#feed(chunk);
  }

  #feed(chunk: Buffer): void {
    let frames;
    try {
      frames = decodeAllFrames(this.#decoder, chunk);
    } catch (error) {
      this.#end({
        why: `what the remote program sent could not be read: ${error instanceof Error ? error.message : String(error)}`,
        code: null,
        stderr: "",
      });
      this.#stream.kill();
      return;
    }
    this.#lastSeen = Date.now();
    for (const frame of frames) {
      if (frame.type === FrameType.KeepAlive) {
        continue;
      }
      if (!isJsonFrame(frame)) {
        continue;
      }
      let message: JsonRpcMessage;
      try {
        message = parseJson(frame.payload);
      } catch {
        continue;
      }
      if (!("method" in message)) {
        const waiting = this.#waiting.get(message.id);
        if (waiting === undefined) {
          continue;
        }
        clearTimeout(waiting.timer);
        this.#waiting.delete(message.id);
        waiting.resolve(message as JsonRpcResponse);
        continue;
      }
      const params = (message.params ?? {}) as Record<string, unknown>;
      for (const handler of this.#handlers.get(message.method) ?? []) {
        try {
          handler(params);
        } catch (error) {
          this.#note(
            `a handler of ${message.method} threw: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }
  }

  /** The daemon's keepalive answered by its own; nothing heard for too long, the client is over. */
  #tick(): void {
    if (this.#ended !== null) {
      return;
    }
    const silent = Date.now() - this.#lastSeen;
    if (silent > this.#timings.timeoutMs) {
      this.#note(
        `nothing heard from the remote program for ${Math.round(silent / 1000)} s`,
      );
      this.#end({
        why: "nothing was heard from the remote program in time",
        code: null,
        stderr: "",
      });
      this.#stream.kill();
      return;
    }
    this.#write(
      encodeFrame(FrameType.KeepAlive, ++this.#id, this.#applied, ""),
    );
  }

  /** A line for the Details of the host, as `host.note` tells it. */
  #note(line: string): void {
    for (const handler of this.#handlers.get("host.note") ?? []) {
      handler({ line });
    }
  }

  #end(end: RemoteEnd): void {
    if (this.#ended !== null) {
      return;
    }
    if (this.#current()) {
      RemoteProgram.#owners.delete(this.#sessions);
    }
    this.#ended = end;
    clearInterval(this.#keepalive);
    for (const { timer, reject } of this.#waiting.values()) {
      clearTimeout(timer);
      reject(
        new RemoteRefusal(
          -1,
          `the remote program is not connected: ${end.why}`,
        ),
      );
    }
    this.#waiting.clear();
    this.attached.clear();
    const told = [...this.#endHandlers];
    for (const handler of told) {
      handler(end);
    }
  }
}
