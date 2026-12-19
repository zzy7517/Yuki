/**
 * One running MCP server. A stdio command is one process for every agent that shares it, started
 * in the host's directory (a direct command is not here: the session starts that one itself, in
 * its project). A URL is one client a row. Ten minutes after the last call, it is stopped; the
 * next call starts it again. Switching a server off, or deleting it, stops it at once.
 */
import { spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { homedir } from "node:os";
import { FrameReader, encodeFrame } from "./frame";
import { backendKey, type Catalog, type McpRow } from "./catalog";
import { type FetchLike, type OAuth } from "./oauth";
import { schemaOf } from "./names";

/**
 * Why a server could not do what was asked of it. The page says each in its own words, and a
 * check keeps the reason so it is asked again only when that may have changed.
 */
export type McpWhy =
  | "notfound"
  | "exited"
  | "timeout"
  | "http"
  | "refused"
  | "unreachable"
  | "protocol"
  | "auth"
  | "stopped";

/** A server that could not be asked or did not answer as an MCP server does. */
export class McpFailure extends Error {
  constructor(
    readonly why: McpWhy,
    message: string,
    readonly extra: {
      code?: number;
      step?: string;
      waited?: number;
      /** The last of what it wrote to its error stream. */
      tail?: string;
    } = {},
  ) {
    super(message);
    this.name = "McpFailure";
  }
}

/** A fetch that did not reach the server: said by what went wrong on the way. */
function networkFailure(error: unknown): McpFailure {
  const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  const text = error instanceof Error ? error.message : String(error);
  if (code === "ECONNREFUSED") {
    return new McpFailure("refused", "nothing is listening at that address", {
      tail: text,
    });
  }
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
    return new McpFailure("unreachable", "the address does not resolve", {
      tail: text,
    });
  }
  if ((error as NodeJS.ErrnoException | null)?.name === "TimeoutError") {
    return new McpFailure("timeout", "the server did not answer in time", {
      tail: text,
    });
  }
  return new McpFailure("unreachable", "the server could not be reached", {
    tail: text,
  });
}

/** How much of a server's error stream is kept, to say why it stopped. */
const TAIL = 2000;

/** The last lines of a server's error stream, without colour codes: at most three. */
function lastLines(tail: string | undefined): string | undefined {
  if (tail === undefined) {
    return undefined;
  }
  const plain = tail.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
  const lines = plain
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  return lines.length === 0 ? undefined : lines.slice(-3).join("\n");
}

/** What a server said of itself when it was started. */
export interface Hello {
  name: string | null;
  version: string | null;
  /** What it tells a model about itself; most servers say nothing. */
  instructions: string | null;
}

function helloOf(result: unknown): Hello {
  const hello = result as {
    serverInfo?: { name?: unknown; version?: unknown };
    instructions?: unknown;
  } | null;
  return {
    name:
      typeof hello?.serverInfo?.name === "string"
        ? hello.serverInfo.name
        : null,
    version:
      typeof hello?.serverInfo?.version === "string"
        ? hello.serverInfo.version
        : null,
    instructions:
      typeof hello?.instructions === "string" ? hello.instructions : null,
  };
}

/** The tools of one `tools/list` answer, each as far as it is one. */
function toolsOf(result: unknown): RemoteTool[] {
  const tools = (result as { tools?: unknown } | null)?.tools;
  if (!Array.isArray(tools)) {
    throw new McpFailure("protocol", "it did not answer with a list of tools");
  }
  return tools.flatMap((tool) =>
    typeof (tool as { name?: unknown })?.name === "string"
      ? [
          {
            name: (tool as { name: string }).name,
            description:
              typeof (tool as { description?: unknown }).description ===
              "string"
                ? (tool as { description: string }).description
                : "",
            inputSchema: schemaOf(
              (tool as { inputSchema?: unknown }).inputSchema,
            ),
          },
        ]
      : [],
  );
}

/** How long a backend nobody calls is kept. The next call starts it again. */
export const IDLE_MS = 10 * 60 * 1000;

export interface Clock {
  wait(ms: number, fn: () => void): { cancel(): void };
}

export const systemClock: Clock = {
  wait(ms, fn) {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return { cancel: () => clearTimeout(timer) };
  },
};

export interface McpChild {
  stdin: Writable;
  stdout: Readable;
  /** What the server writes to its error stream: kept for why it stopped. */
  stderr?: Readable | undefined;
  kill(): void;
  /** `problem` is the system's code when it could not be started at all (`ENOENT`). */
  onExit(cb: (code: number | null, problem?: string) => void): void;
}

export interface SpawnSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
}

export type Spawner = (spec: SpawnSpec) => McpChild;

export function spawnProcess(spec: SpawnSpec): McpChild {
  const child = spawn(spec.command, spec.args, {
    cwd: spec.cwd,
    env: { ...process.env, ...spec.env },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  return {
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    kill: () => {
      child.kill("SIGTERM");
    },
    onExit: (cb) => {
      // One of the two: a process that could not start gives `error` and no `exit`.
      let said = false;
      child.once("error", (error) => {
        if (said) {
          return;
        }
        said = true;
        cb(null, (error as NodeJS.ErrnoException).code ?? "error");
      });
      child.once("exit", (code) => {
        if (said) {
          return;
        }
        said = true;
        cb(code);
      });
    },
  };
}

export interface RemoteTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface Backend {
  list(): Promise<RemoteTool[]>;
  /** What the server said of itself when it was started; starts it if it is not. */
  hello(): Promise<Hello>;
  call(name: string, args: Record<string, unknown>): Promise<unknown>;
  stop(): void;
  /** Called when the server goes away by itself (not by `stop`): the next call to it starts a new one. */
  onGone?(cb: () => void): void;
}

interface Rpc {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  result?: unknown;
  error?: { message?: string };
}

const CALL_MS = 50_000;
const LIST_MS = 20_000;

/** The MCP version a server is asked for first; a server's own answer is what is sent after. */
const PROTOCOL = "2025-03-26";

class StdioBackend implements Backend {
  readonly #reader = new FrameReader();
  readonly #waiters = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  #next = 1;
  #tools: RemoteTool[] | undefined;
  #queue: Promise<void> = Promise.resolve();
  #dead = false;
  #hello: Hello | undefined;
  #tail = "";
  #gone: (() => void) | undefined;

  constructor(
    private readonly child: McpChild,
    private readonly command: string,
  ) {
    child.stdout.on("data", (chunk: Buffer) => {
      let messages: unknown[];
      try {
        messages = this.#reader.push(chunk);
      } catch {
        this.#fail(
          new McpFailure("protocol", "the server's answer was not JSON"),
        );
        return;
      }
      for (const message of messages) {
        this.#on(message as Rpc);
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      this.#tail = (this.#tail + chunk.toString("utf8")).slice(-TAIL);
    });
    // A server that went away refuses what is written to it; its going away is what is said.
    child.stdin.on("error", () => undefined);
    child.onExit((code, problem) => {
      const exited = code ?? undefined;
      const tail = lastLines(this.#tail);
      this.#fail(
        problem === "ENOENT"
          ? new McpFailure("notfound", `${this.command} is not on the PATH`)
          : new McpFailure(
              "exited",
              code === null
                ? "the MCP server could not start"
                : "the MCP server stopped",
              {
                ...(exited !== undefined ? { code: exited } : {}),
                ...(tail !== undefined ? { tail } : {}),
              },
            ),
      );
    });
  }

  async list(): Promise<RemoteTool[]> {
    if (this.#tools !== undefined) {
      return this.#tools;
    }
    this.#hello = helloOf(
      await this.#request("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "yuki", version: "0.1.0" },
      }),
    );
    this.#notify("notifications/initialized");
    const tools: RemoteTool[] = [];
    let cursor: string | undefined;
    // A server with many tools lists them a page at a time (`nextCursor`); five pages is plenty.
    for (let page = 0; page < 5; page += 1) {
      const result = (await this.#request(
        "tools/list",
        cursor === undefined ? {} : { cursor },
      )) as {
        tools?: unknown;
        nextCursor?: unknown;
      };
      tools.push(...toolsOf(result));
      cursor =
        typeof result.nextCursor === "string" ? result.nextCursor : undefined;
      if (cursor === undefined) {
        break;
      }
    }
    this.#tools = tools;
    return this.#tools;
  }

  async hello(): Promise<Hello> {
    await this.list();
    return this.#hello ?? { name: null, version: null, instructions: null };
  }

  async call(name: string, args: Record<string, unknown>): Promise<unknown> {
    return await this.#request("tools/call", { name, arguments: args });
  }

  stop(): void {
    this.#dead = true;
    this.child.kill();
    this.#fail(new McpFailure("stopped", "the MCP server stopped"));
  }

  #notify(method: string): void {
    if (this.#dead) {
      return;
    }
    this.child.stdin.write(encodeFrame({ jsonrpc: "2.0", method }));
  }

  #request(method: string, params: unknown): Promise<unknown> {
    const run = this.#queue.then(() => this.#once(method, params));
    this.#queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  #once(method: string, params: unknown): Promise<unknown> {
    if (this.#dead) {
      return Promise.reject(
        new McpFailure("stopped", "the MCP server stopped"),
      );
    }
    const id = this.#next++;
    const limit = method === "tools/list" ? LIST_MS : CALL_MS;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiters.delete(id);
        reject(
          new McpFailure(
            "timeout",
            `no answer to ${method} in ${limit / 1000}s`,
            {
              step: method,
              waited: limit,
            },
          ),
        );
      }, limit);
      timer.unref?.();
      this.#waiters.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.child.stdin.write(
        encodeFrame({ jsonrpc: "2.0", id, method, params }),
      );
    });
  }

  #on(message: Rpc): void {
    if (message.id === undefined) {
      return;
    }
    const waiter = this.#waiters.get(Number(message.id));
    if (waiter === undefined) {
      return;
    }
    this.#waiters.delete(Number(message.id));
    if (message.error !== undefined) {
      waiter.reject(
        new McpFailure(
          "protocol",
          message.error.message ?? "the MCP server refused",
        ),
      );
    } else if (!("result" in message)) {
      waiter.reject(
        new McpFailure(
          "protocol",
          "it answered, but not as an MCP server does",
        ),
      );
    } else {
      waiter.resolve(message.result);
    }
  }

  /** The server is gone: nothing more is sent to it, and every request waiting is refused. */
  #fail(error: Error): void {
    const first = !this.#dead;
    this.#dead = true;
    for (const waiter of this.#waiters.values()) {
      waiter.reject(error);
    }
    this.#waiters.clear();
    // It went away by itself: the pool is told, so the next call starts it again.
    if (first && !(error instanceof McpFailure && error.why === "stopped")) {
      this.#gone?.();
    }
  }

  onGone(cb: () => void): void {
    this.#gone = cb;
  }
}

interface SseLink {
  endpoint: string;
  /** The answer to request `id`, sent as `method`; rejected if none comes in time. */
  wait(id: number, method: string): Promise<Rpc>;
  stop(): void;
}

class HttpBackend implements Backend {
  #session: string | undefined;
  #tools: RemoteTool[] | undefined;
  #initialized = false;
  #starting: Promise<void> | undefined;
  #next = 1;
  #hello: Hello | undefined;
  #version = PROTOCOL;
  #sse: SseLink | undefined;
  #sseOpening: Promise<SseLink> | undefined;

  constructor(
    private readonly row: () => McpRow,
    private readonly headers: () => Promise<Record<string, string>>,
    private readonly fetchImpl: FetchLike,
    private readonly onUnauthorized: () => void,
  ) {}

  async list(): Promise<RemoteTool[]> {
    if (this.#tools !== undefined) {
      return this.#tools;
    }
    await this.#ensure();
    this.#tools = await this.#retrying(() => this.#askTools());
    return this.#tools;
  }

  async hello(): Promise<Hello> {
    await this.#ensure();
    return this.#hello ?? { name: null, version: null, instructions: null };
  }

  async call(name: string, args: Record<string, unknown>): Promise<unknown> {
    await this.#ensure();
    return await this.#retrying(() =>
      this.#rpc("tools/call", { name, arguments: args }),
    );
  }

  stop(): void {
    this.#sse?.stop();
    this.#sse = undefined;
    this.#session = undefined;
    this.#initialized = false;
    this.#tools = undefined;
  }

  /**
   * A server that forgot this session answers 404 to a request under it (the spec's "session
   * terminated"). It is started again, once, and asked the same thing.
   */
  async #retrying<T>(ask: () => Promise<T>): Promise<T> {
    try {
      return await ask();
    } catch (error) {
      if (
        !(error instanceof McpFailure) ||
        error.extra.code !== 404 ||
        this.row().transport === "sse"
      ) {
        throw error;
      }
      this.#session = undefined;
      this.#initialized = false;
      await this.#ensure();
      return await ask();
    }
  }

  async #askTools(): Promise<RemoteTool[]> {
    const tools: RemoteTool[] = [];
    let cursor: string | undefined;
    // A server with many tools lists them a page at a time (`nextCursor`); five pages is plenty.
    for (let page = 0; page < 5; page += 1) {
      const result = (await this.#rpc(
        "tools/list",
        cursor === undefined ? {} : { cursor },
      )) as { nextCursor?: unknown };
      tools.push(...toolsOf(result));
      cursor =
        typeof result.nextCursor === "string" ? result.nextCursor : undefined;
      if (cursor === undefined) {
        break;
      }
    }
    return tools;
  }

  #ensure(): Promise<void> {
    if (this.#initialized) {
      return Promise.resolve();
    }
    if (this.#starting !== undefined) {
      return this.#starting;
    }
    this.#starting = this.#start().finally(() => {
      this.#starting = undefined;
    });
    return this.#starting;
  }

  async #start(): Promise<void> {
    const result = (await this.#rpc("initialize", {
      protocolVersion: PROTOCOL,
      capabilities: {},
      clientInfo: { name: "yuki", version: "0.1.0" },
    })) as { protocolVersion?: unknown } | null;
    // What the server speaks is what the rest of this session is sent in.
    if (typeof result?.protocolVersion === "string") {
      this.#version = result.protocolVersion;
    }
    this.#hello = helloOf(result);
    await this.#rpc("notifications/initialized", undefined, true);
    this.#initialized = true;
  }

  async #rpc(method: string, params: unknown, note = false): Promise<unknown> {
    const row = this.row();
    if (row.url === null) {
      throw new McpFailure("http", "the server has no URL");
    }
    if (row.transport === "sse") {
      return await this.#sseRpc(row, method, params, note);
    }
    const id = note ? undefined : this.#next++;
    let res: Response;
    try {
      res = await this.fetchImpl(row.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": this.#version,
          ...(await this.headers()),
          ...(this.#session === undefined
            ? {}
            : { "mcp-session-id": this.#session }),
        },
        body: JSON.stringify(
          note
            ? { jsonrpc: "2.0", method }
            : { jsonrpc: "2.0", id, method, params },
        ),
        signal: AbortSignal.timeout(LIST_MS),
      });
    } catch (error) {
      throw networkFailure(error);
    }
    const session = res.headers.get("mcp-session-id");
    if (session !== null) {
      this.#session = session;
    }
    if (res.status === 401) {
      this.onUnauthorized();
      throw new McpFailure("auth", "the server asked for a sign-in", {
        code: 401,
      });
    }
    if (note) {
      return undefined;
    }
    if (!res.ok) {
      throw new McpFailure("http", `the server answered ${res.status}`, {
        code: res.status,
      });
    }
    const message = await messageOf(res);
    if (message.error !== undefined) {
      throw new McpFailure(
        "protocol",
        message.error.message ?? "the MCP server refused",
      );
    }
    if (!("result" in message)) {
      throw new McpFailure(
        "protocol",
        "it answered, but not as an MCP server does",
      );
    }
    return message.result;
  }

  /**
   * The old SSE transport: one GET stays open. Its `endpoint` event is where a POST goes, and
   * the answer comes back on that GET, matched by id.
   */
  async #sseRpc(
    row: McpRow,
    method: string,
    params: unknown,
    note: boolean,
  ): Promise<unknown> {
    const link = await this.#sseOpen(row);
    const id = this.#next++;
    const waiting = note ? undefined : link.wait(id, method);
    let res: Response;
    try {
      res = await this.fetchImpl(link.endpoint, {
        method: "POST",
        headers: {
          ...(await this.headers()),
          "content-type": "application/json",
        },
        body: JSON.stringify(
          note
            ? { jsonrpc: "2.0", method }
            : { jsonrpc: "2.0", id, method, params },
        ),
      });
    } catch (error) {
      waiting?.catch(() => undefined);
      throw networkFailure(error);
    }
    if (res.status === 401) {
      this.onUnauthorized();
      waiting?.catch(() => undefined);
      throw new McpFailure("auth", "the server asked for a sign-in", {
        code: 401,
      });
    }
    if (note) {
      return undefined;
    }
    if (!res.ok) {
      waiting!.catch(() => undefined);
      throw new McpFailure("http", `the server answered ${res.status}`, {
        code: res.status,
      });
    }
    const answer = await waiting!;
    if (answer.error !== undefined) {
      throw new McpFailure(
        "protocol",
        answer.error.message ?? "the MCP server refused",
      );
    }
    return answer.result;
  }

  #sseOpen(row: McpRow): Promise<SseLink> {
    if (this.#sse !== undefined) {
      return Promise.resolve(this.#sse);
    }
    if (this.#sseOpening !== undefined) {
      return this.#sseOpening;
    }
    const opening = this.#connectSse(row).finally(() => {
      this.#sseOpening = undefined;
    });
    this.#sseOpening = opening;
    return opening;
  }

  async #connectSse(row: McpRow): Promise<SseLink> {
    if (row.url === null) {
      throw new McpFailure("http", "the server has no URL");
    }
    const headers = await this.headers();
    let opened: Response;
    try {
      opened = await this.fetchImpl(row.url, {
        method: "GET",
        headers: { ...headers, accept: "text/event-stream" },
      });
    } catch (error) {
      throw networkFailure(error);
    }
    if (opened.status === 401) {
      this.onUnauthorized();
      throw new McpFailure("auth", "the server asked for a sign-in", {
        code: 401,
      });
    }
    if (!opened.ok || opened.body === null) {
      throw new McpFailure("http", `the server answered ${opened.status}`, {
        code: opened.status,
      });
    }
    const reader = opened.body.getReader();
    const decoder = new TextDecoder();
    const waiters = new Map<
      number,
      { resolve: (value: Rpc) => void; reject: (error: Error) => void }
    >();
    let resolveEndpoint: ((url: string) => void) | undefined;
    let rejectEndpoint: ((error: Error) => void) | undefined;
    const endpointReady = new Promise<string>((resolve, reject) => {
      resolveEndpoint = resolve;
      rejectEndpoint = reject;
    });
    const timer = setTimeout(
      () =>
        rejectEndpoint?.(
          new McpFailure("timeout", "the server did not say where to post", {
            step: "connect",
            waited: LIST_MS,
          }),
        ),
      LIST_MS,
    );
    timer.unref?.();
    let buf = "";
    let stopped = false;
    const fail = (error: Error): void => {
      if (stopped) {
        return;
      }
      stopped = true;
      this.#sse = undefined;
      rejectEndpoint?.(error);
      for (const waiter of waiters.values()) {
        waiter.reject(error);
      }
      waiters.clear();
    };
    const pump = async (): Promise<void> => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            fail(new McpFailure("exited", "the server closed the connection"));
            return;
          }
          buf += decoder.decode(value, { stream: true });
          const taken = takeEvents(buf);
          buf = taken.rest;
          for (const event of taken.events) {
            if (event.event === "endpoint") {
              clearTimeout(timer);
              resolveEndpoint?.(
                new URL(event.data.trim(), row.url ?? undefined).toString(),
              );
              continue;
            }
            if (!event.data.startsWith("{")) {
              continue;
            }
            try {
              const message = JSON.parse(event.data) as Rpc;
              if (message.id === undefined) {
                continue;
              }
              const waiter = waiters.get(Number(message.id));
              if (waiter === undefined) {
                continue;
              }
              waiters.delete(Number(message.id));
              waiter.resolve(message);
            } catch {
              // A comment, or a line that is not the answer yet.
            }
          }
        }
      } catch (error) {
        fail(
          stopped
            ? new McpFailure("stopped", "the connection was closed")
            : networkFailure(error),
        );
      }
    };
    void pump();
    const endpoint = await endpointReady;
    const link: SseLink = {
      endpoint,
      wait: (id, method) =>
        new Promise((resolve, reject) => {
          const limit = setTimeout(() => {
            waiters.delete(id);
            reject(
              new McpFailure(
                "timeout",
                `no answer to ${method} in ${CALL_MS / 1000}s`,
                { step: method, waited: CALL_MS },
              ),
            );
          }, CALL_MS);
          limit.unref?.();
          waiters.set(id, {
            resolve: (value) => {
              clearTimeout(limit);
              resolve(value);
            },
            reject: (error) => {
              clearTimeout(limit);
              reject(error);
            },
          });
        }),
      stop: () => {
        stopped = true;
        void reader.cancel().catch(() => undefined);
      },
    };
    this.#sse = link;
    return link;
  }
}

interface SseEvent {
  event: string;
  data: string;
}

function takeEvents(buf: string): { events: SseEvent[]; rest: string } {
  const parts = buf.split(/\r?\n\r?\n/);
  const rest = parts.pop() ?? "";
  const events = parts.flatMap((part) => {
    let event = "message";
    const data: string[] = [];
    for (const line of part.split(/\r?\n/)) {
      if (line.startsWith("event:")) {
        event = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        data.push(line.slice(5).trim());
      }
    }
    return data.length === 0 ? [] : [{ event, data: data.join("\n") }];
  });
  return { events, rest };
}

async function messageOf(res: Response): Promise<Rpc> {
  const type = res.headers.get("content-type") ?? "";
  const notMcp = (): McpFailure =>
    new McpFailure("protocol", "it answered, but not as an MCP server does");
  try {
    if (!type.includes("text/event-stream")) {
      return (await res.json()) as Rpc;
    }
    const text = await res.text();
    const events = takeEvents(`${text}\n\n`).events;
    // The answer is the last message on the stream: a server may send notifications first.
    const data = events
      .map((event) => event.data)
      .filter((item) => item.startsWith("{"))
      .pop();
    if (data === undefined) {
      throw notMcp();
    }
    return JSON.parse(data) as Rpc;
  } catch (error) {
    if (error instanceof McpFailure) {
      throw error;
    }
    throw notMcp();
  }
}

interface Live {
  backend: Backend;
  alive: boolean;
  cancel: () => void;
  arm: () => void;
  stop: () => void;
}

/**
 * The backends the router is holding. `use` starts one when the call needs it and resets its
 * idle clock. `retain` stops any whose server is no longer on.
 */
export class BackendPool {
  readonly #live = new Map<string, Live>();
  readonly #opening = new Map<string, Promise<Live>>();

  constructor(
    private readonly options: {
      catalog: Catalog;
      oauth: OAuth;
      spawn: Spawner;
      fetch: FetchLike;
      clock: Clock;
      idleMs: number;
      cwd: string;
    },
  ) {}

  async use<T>(row: McpRow, run: (backend: Backend) => Promise<T>): Promise<T> {
    const key = backendKey(row);
    const live = await this.#hold(key, row);
    live.cancel();
    try {
      return await run(live.backend);
    } finally {
      if (live.alive) {
        live.arm();
      }
    }
  }

  /** Whether this row's server is held now: started, and not yet stopped for being idle. */
  held(row: McpRow): boolean {
    return this.#live.get(backendKey(row))?.alive === true;
  }

  /** Stop this row's server where it is held. The next call to it starts it again. */
  drop(row: McpRow): void {
    this.#live.get(backendKey(row))?.stop();
  }

  /** Stop every backend whose key is not in `keys` (switched off, deleted, or edited). */
  retain(keys: ReadonlySet<string>): void {
    for (const [key, live] of this.#live) {
      if (!keys.has(key)) {
        live.stop();
      }
    }
  }

  stopAll(): void {
    for (const live of this.#live.values()) {
      live.stop();
    }
    this.#live.clear();
  }

  async #hold(key: string, row: McpRow): Promise<Live> {
    const existing = this.#live.get(key);
    if (existing?.alive) {
      return existing;
    }
    const pending = this.#opening.get(key);
    if (pending !== undefined) {
      return pending;
    }
    const opening = this.#open(key, row).finally(() =>
      this.#opening.delete(key),
    );
    this.#opening.set(key, opening);
    return opening;
  }

  async #open(key: string, row: McpRow): Promise<Live> {
    const backend = this.#backend(row);
    const live: Live = {
      backend,
      alive: true,
      cancel: () => undefined,
      arm: () => undefined,
      stop: () => undefined,
    };
    let timer: { cancel(): void } | undefined;
    // A server that goes away by itself is let go of at once: were it kept until idle, every
    // call to it until then would fail, and a server that died is started again by the next call.
    backend.onGone?.(() => {
      if (!live.alive) {
        return;
      }
      live.alive = false;
      timer?.cancel();
      if (this.#live.get(key) === live) {
        this.#live.delete(key);
      }
    });
    live.cancel = (): void => {
      timer?.cancel();
      timer = undefined;
    };
    live.arm = (): void => {
      timer?.cancel();
      timer = this.options.clock.wait(this.options.idleMs, () => live.stop());
    };
    live.stop = (): void => {
      if (!live.alive) {
        return;
      }
      live.alive = false;
      timer?.cancel();
      backend.stop();
      if (this.#live.get(key) === live) {
        this.#live.delete(key);
      }
    };
    if (row.transport === "stdio") {
      // Initialize now, so a command that cannot start fails this call and not a later one.
      try {
        await backend.list();
      } catch (error) {
        backend.stop();
        throw error;
      }
    }
    this.#live.set(key, live);
    live.arm();
    return live;
  }

  #backend(row: McpRow): Backend {
    if (row.transport === "stdio") {
      if (row.command === null) {
        throw new Error("a command server needs a command");
      }
      const child = this.options.spawn({
        command: row.command,
        args: row.args,
        env: row.env,
        cwd: this.options.cwd,
      });
      return new StdioBackend(child, row.command);
    }
    return new HttpBackend(
      () => this.options.catalog.require(row.id),
      async () => {
        const current = this.options.catalog.require(row.id);
        const headers = { ...current.headers };
        const token = await this.options.oauth.token(
          this.options.catalog,
          current,
        );
        if (token !== null) {
          headers.authorization = `Bearer ${token}`;
        }
        return headers;
      },
      this.options.fetch,
      () => this.options.oauth.rejected(this.options.catalog, row.id),
    );
  }
}

export function poolCwd(): string {
  return homedir();
}
