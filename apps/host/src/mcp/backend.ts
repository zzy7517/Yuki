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
  kill(): void;
  onExit(cb: (code: number | null) => void): void;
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
    kill: () => {
      child.kill("SIGTERM");
    },
    onExit: (cb) => {
      child.once("exit", (code) => cb(code));
      child.once("error", () => cb(null));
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
  call(name: string, args: Record<string, unknown>): Promise<unknown>;
  stop(): void;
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

  constructor(private readonly child: McpChild) {
    child.stdout.on("data", (chunk: Buffer) => {
      let messages: unknown[];
      try {
        messages = this.#reader.push(chunk);
      } catch (error) {
        this.#fail(
          error instanceof Error
            ? error
            : new Error("the server's answer was not JSON"),
        );
        return;
      }
      for (const message of messages) this.#on(message as Rpc);
    });
    child.onExit(() => this.#fail(new Error("the MCP server stopped")));
  }

  async list(): Promise<RemoteTool[]> {
    if (this.#tools !== undefined) return this.#tools;
    await this.#request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "yuki", version: "0.1.0" },
    });
    this.#notify("notifications/initialized");
    const result = (await this.#request("tools/list", {})) as {
      tools?: { name?: string; description?: string; inputSchema?: unknown }[];
    };
    this.#tools = (result.tools ?? []).flatMap((tool) =>
      typeof tool.name === "string"
        ? [
            {
              name: tool.name,
              description:
                typeof tool.description === "string" ? tool.description : "",
              inputSchema: schemaOf(tool.inputSchema),
            },
          ]
        : [],
    );
    return this.#tools;
  }

  async call(name: string, args: Record<string, unknown>): Promise<unknown> {
    return await this.#request("tools/call", { name, arguments: args });
  }

  stop(): void {
    this.#dead = true;
    this.child.kill();
    this.#fail(new Error("the MCP server stopped"));
  }

  #notify(method: string): void {
    if (this.#dead) return;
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
    if (this.#dead) return Promise.reject(new Error("the MCP server stopped"));
    const id = this.#next++;
    const limit = method === "tools/list" ? LIST_MS : CALL_MS;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiters.delete(id);
        reject(new Error(`it didn't answer in ${limit / 1000}s`));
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
    if (message.id === undefined) return;
    const waiter = this.#waiters.get(Number(message.id));
    if (waiter === undefined) return;
    this.#waiters.delete(Number(message.id));
    if (message.error !== undefined)
      waiter.reject(
        new Error(message.error.message ?? "the MCP server refused"),
      );
    else waiter.resolve(message.result);
  }

  #fail(error: Error): void {
    this.#dead = true;
    for (const waiter of this.#waiters.values()) waiter.reject(error);
    this.#waiters.clear();
  }
}

interface SseLink {
  endpoint: string;
  wait(id: number): Promise<Rpc>;
  stop(): void;
}

class HttpBackend implements Backend {
  #session: string | undefined;
  #tools: RemoteTool[] | undefined;
  #initialized = false;
  #next = 1;
  #sse: SseLink | undefined;
  #sseOpening: Promise<SseLink> | undefined;

  constructor(
    private readonly row: () => McpRow,
    private readonly headers: () => Promise<Record<string, string>>,
    private readonly fetchImpl: FetchLike,
    private readonly onUnauthorized: () => void,
  ) {}

  async list(): Promise<RemoteTool[]> {
    if (this.#tools !== undefined) return this.#tools;
    await this.#ensure();
    const result = (await this.#rpc("tools/list", {})) as {
      tools?: { name?: string; description?: string; inputSchema?: unknown }[];
    };
    this.#tools = (result.tools ?? []).flatMap((tool) =>
      typeof tool.name === "string"
        ? [
            {
              name: tool.name,
              description:
                typeof tool.description === "string" ? tool.description : "",
              inputSchema: schemaOf(tool.inputSchema),
            },
          ]
        : [],
    );
    return this.#tools;
  }

  async call(name: string, args: Record<string, unknown>): Promise<unknown> {
    await this.#ensure();
    return await this.#rpc("tools/call", { name, arguments: args });
  }

  stop(): void {
    this.#sse?.stop();
    this.#sse = undefined;
    this.#session = undefined;
    this.#initialized = false;
    this.#tools = undefined;
  }

  async #ensure(): Promise<void> {
    if (this.#initialized) return;
    await this.#rpc("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "yuki", version: "0.1.0" },
    });
    await this.#rpc("notifications/initialized", undefined, true);
    this.#initialized = true;
  }

  async #rpc(method: string, params: unknown, note = false): Promise<unknown> {
    const row = this.row();
    if (row.url === null) throw new Error("the server has no URL");
    if (row.transport === "sse")
      return await this.#sseRpc(row, method, params, note);
    const id = note ? undefined : this.#next++;
    const res = await this.fetchImpl(row.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-03-26",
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
    });
    const session = res.headers.get("mcp-session-id");
    if (session !== null) this.#session = session;
    if (res.status === 401) {
      this.onUnauthorized();
      throw new Error("this server needs a sign-in");
    }
    if (note) return undefined;
    if (!res.ok) throw new Error(`the server answered ${res.status}`);
    const message = await messageOf(res);
    if (message.error !== undefined)
      throw new Error(message.error.message ?? "the MCP server refused");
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
    const waiting = note ? undefined : link.wait(id);
    const res = await this.fetchImpl(link.endpoint, {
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
    if (res.status === 401) {
      this.onUnauthorized();
      throw new Error("this server needs a sign-in");
    }
    if (note) return undefined;
    const answer = await waiting!;
    if (answer.error !== undefined)
      throw new Error(answer.error.message ?? "the MCP server refused");
    return answer.result;
  }

  #sseOpen(row: McpRow): Promise<SseLink> {
    if (this.#sse !== undefined) return Promise.resolve(this.#sse);
    if (this.#sseOpening !== undefined) return this.#sseOpening;
    const opening = this.#connectSse(row).finally(() => {
      this.#sseOpening = undefined;
    });
    this.#sseOpening = opening;
    return opening;
  }

  async #connectSse(row: McpRow): Promise<SseLink> {
    if (row.url === null) throw new Error("the server has no URL");
    const headers = await this.headers();
    const opened = await this.fetchImpl(row.url, {
      method: "GET",
      headers: { ...headers, accept: "text/event-stream" },
    });
    if (opened.status === 401) {
      this.onUnauthorized();
      throw new Error("this server needs a sign-in");
    }
    if (!opened.ok || opened.body === null)
      throw new Error(`the server answered ${opened.status}`);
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
      () => rejectEndpoint?.(new Error("the server did not say where to post")),
      LIST_MS,
    );
    timer.unref?.();
    let buf = "";
    let stopped = false;
    const fail = (error: Error): void => {
      if (stopped) return;
      stopped = true;
      this.#sse = undefined;
      rejectEndpoint?.(error);
      for (const waiter of waiters.values()) waiter.reject(error);
      waiters.clear();
    };
    const pump = async (): Promise<void> => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            fail(new Error("the server closed"));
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
            if (!event.data.startsWith("{")) continue;
            try {
              const message = JSON.parse(event.data) as Rpc;
              if (message.id === undefined) continue;
              const waiter = waiters.get(Number(message.id));
              if (waiter === undefined) continue;
              waiters.delete(Number(message.id));
              waiter.resolve(message);
            } catch {
              // A comment, or a line that is not the answer yet.
            }
          }
        }
      } catch (error) {
        fail(error instanceof Error ? error : new Error("the server closed"));
      }
    };
    void pump();
    const endpoint = await endpointReady;
    const link: SseLink = {
      endpoint,
      wait: (id) =>
        new Promise((resolve, reject) => {
          const limit = setTimeout(() => {
            waiters.delete(id);
            reject(new Error(`it didn't answer in ${CALL_MS / 1000}s`));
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
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).trim());
    }
    return data.length === 0 ? [] : [{ event, data: data.join("\n") }];
  });
  return { events, rest };
}

async function messageOf(res: Response): Promise<Rpc> {
  const type = res.headers.get("content-type") ?? "";
  if (!type.includes("text/event-stream")) return (await res.json()) as Rpc;
  const text = await res.text();
  const events = takeEvents(`${text}\n\n`).events;
  const data = events.find((event) => event.data.startsWith("{"))?.data;
  if (data === undefined) throw new Error("the server's answer was empty");
  return JSON.parse(data) as Rpc;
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
      if (live.alive) live.arm();
    }
  }

  /** Stop every backend whose key is not in `keys` (switched off, deleted, or edited). */
  retain(keys: ReadonlySet<string>): void {
    for (const [key, live] of this.#live) {
      if (!keys.has(key)) live.stop();
    }
  }

  stopAll(): void {
    for (const live of this.#live.values()) live.stop();
    this.#live.clear();
  }

  async #hold(key: string, row: McpRow): Promise<Live> {
    const existing = this.#live.get(key);
    if (existing?.alive) return existing;
    const pending = this.#opening.get(key);
    if (pending !== undefined) return pending;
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
    live.cancel = () => {
      timer?.cancel();
      timer = undefined;
    };
    live.arm = () => {
      timer?.cancel();
      timer = this.options.clock.wait(this.options.idleMs, () => live.stop());
    };
    live.stop = () => {
      if (!live.alive) return;
      live.alive = false;
      timer?.cancel();
      backend.stop();
      if (this.#live.get(key) === live) this.#live.delete(key);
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
      if (row.command === null)
        throw new Error("a command server needs a command");
      const child = this.options.spawn({
        command: row.command,
        args: row.args,
        env: row.env,
        cwd: this.options.cwd,
      });
      return new StdioBackend(child);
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
        if (token !== null) headers.authorization = `Bearer ${token}`;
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
