import { isRecord, parseJson } from "@yuki/json";
import {
  McpError,
  CALL_MS,
  LIST_MS,
  PROTOCOL,
  helloOf,
  initializeParams,
  resultOf,
  protocolFailure,
  listTools,
  type Backend,
  type RemoteTool,
  type Hello,
  type Rpc,
} from "./backend-protocol";
import { type McpRow } from "./catalog";

/** A fetch that did not reach the server: said by what went wrong on the way. */
function networkFailure(error: unknown): McpError {
  const code =
    isRecord(error) && isRecord(error.cause) ? error.cause.code : undefined;
  const text = error instanceof Error ? error.message : String(error);
  if (code === "ECONNREFUSED") {
    return new McpError("refused", "nothing is listening at that address", {
      tail: text,
    });
  }
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
    return new McpError("unreachable", "the address does not resolve", {
      tail: text,
    });
  }
  if (isRecord(error) && error.name === "TimeoutError") {
    return new McpError("timeout", "the server did not answer in time", {
      tail: text,
    });
  }
  return new McpError("unreachable", "the server could not be reached", {
    tail: text,
  });
}

interface SseLink {
  endpoint: string;
  /** The answer to request `id`, sent as `method`; rejected if none comes in time. */
  wait(id: number, method: string): Promise<Rpc>;
  stop(): void;
}

export class HttpBackend implements Backend {
  readonly #lifetime = new AbortController();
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
    private readonly fetchImpl: typeof fetch,
    private readonly onUnauthorized: () => void | Promise<void>,
  ) {}

  async list(): Promise<RemoteTool[]> {
    if (this.#tools !== undefined) {
      return this.#tools;
    }
    await this.#ensure();
    this.#tools = await this.#retrying(async () => {
      const tools = await listTools(async (params) => {
        const resolved = await this.#rpc("tools/list", params);
        return resolved;
      });
      return tools;
    });
    return this.#tools;
  }

  async hello(): Promise<Hello> {
    await this.#ensure();
    return this.#hello ?? { name: null, version: null, instructions: null };
  }

  async call(name: string, args: Record<string, unknown>): Promise<unknown> {
    await this.#ensure();
    return this.#retrying(async () => {
      const resolved = await this.#rpc("tools/call", { name, arguments: args });
      return resolved;
    });
  }

  stop(): void {
    this.#lifetime.abort();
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
        !(error instanceof McpError) ||
        error.extra.code !== 404 ||
        this.row().transport === "sse"
      ) {
        throw error;
      }
      this.#session = undefined;
      this.#initialized = false;
      await this.#ensure();
      return ask();
    }
  }

  async #ensure(): Promise<void> {
    if (this.#initialized) {
      return;
    }
    if (this.#starting !== undefined) {
      return this.#starting;
    }
    this.#starting = this.#start();
    try {
      await this.#starting;
    } finally {
      this.#starting = undefined;
    }
  }

  async #start(): Promise<void> {
    const result = await this.#rpc("initialize", initializeParams());
    if (isRecord(result) && typeof result.protocolVersion === "string") {
      this.#version = result.protocolVersion;
    }
    this.#hello = helloOf(result);
    await this.#rpc("notifications/initialized", undefined, true);
    this.#initialized = true;
  }

  #assertRunning(): void {
    if (this.#lifetime.signal.aborted) {
      throw new McpError("stopped", "the connection was closed");
    }
  }

  async #request(
    url: string,
    options: RequestInit,
    timeoutMs?: number,
  ): Promise<Response> {
    this.#assertRunning();
    const signal =
      timeoutMs === undefined
        ? this.#lifetime.signal
        : AbortSignal.any([
            this.#lifetime.signal,
            AbortSignal.timeout(timeoutMs),
          ]);
    const result = await this.fetchImpl(url, { ...options, signal });
    if (signal.aborted) {
      await result.body?.cancel().catch(() => {});
      this.#assertRunning();
      signal.throwIfAborted();
    }
    return result;
  }

  async #rpc(method: string, params: unknown, note = false): Promise<unknown> {
    const row = this.row();
    if (row.url === null) {
      throw new McpError("http", "the server has no URL");
    }
    if (row.transport === "sse") {
      return this.#sseRpc(row, method, params, note);
    }
    const id = note ? undefined : this.#next++;
    const res = await this.#post(row.url, method, params, id, "http");
    const session = res.headers.get("mcp-session-id");
    if (session !== null) {
      this.#session = session;
    }
    await this.#verifyPost(res, note);
    return note ? undefined : resultOf(await messageOf(res));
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
    this.#assertRunning();
    const id = this.#next++;
    // Observe an early failure even when the POST is still waiting. Its status takes precedence.
    const waiting = note ? undefined : observeReply(link.wait(id, method));
    const res = await this.#post(
      link.endpoint,
      method,
      params,
      note ? undefined : id,
      "sse",
    );
    await this.#verifyPost(res, note);
    const reply = await waiting;
    if (reply !== undefined && "error" in reply) {
      throw reply.error;
    }
    return reply === undefined ? undefined : resultOf(reply.message);
  }

  async #post(
    url: string,
    method: string,
    params: unknown,
    id: number | undefined,
    transport: "http" | "sse",
  ): Promise<Response> {
    try {
      const headers = await this.headers();
      const message =
        id === undefined
          ? { jsonrpc: "2.0", method }
          : { jsonrpc: "2.0", id, method, params };
      return await this.#request(
        url,
        {
          method: "POST",
          headers:
            transport === "sse"
              ? { ...headers, "content-type": "application/json" }
              : {
                  "content-type": "application/json",
                  accept: "application/json, text/event-stream",
                  "mcp-protocol-version": this.#version,
                  ...headers,
                  ...(this.#session === undefined
                    ? {}
                    : { "mcp-session-id": this.#session }),
                },
          body: JSON.stringify(message),
        },
        transport === "sse" ? CALL_MS : LIST_MS,
      );
    } catch (error) {
      this.#assertRunning();
      throw networkFailure(error);
    }
  }

  async #verifyPost(res: Response, note: boolean): Promise<void> {
    if (res.status === 401) {
      await this.onUnauthorized();
      throw new McpError("auth", "the server asked for a sign-in", {
        code: 401,
      });
    }
    if (!note && !res.ok) {
      throw new McpError("http", `the server answered ${res.status}`, {
        code: res.status,
      });
    }
  }

  async #sseOpen(row: McpRow): Promise<SseLink> {
    if (this.#sse !== undefined) {
      return this.#sse;
    }
    if (this.#sseOpening !== undefined) {
      return this.#sseOpening;
    }
    this.#sseOpening = this.#connectSse(row);
    try {
      return await this.#sseOpening;
    } finally {
      this.#sseOpening = undefined;
    }
  }

  async #connectSse(row: McpRow): Promise<SseLink> {
    if (row.url === null) {
      throw new McpError("http", "the server has no URL");
    }
    const headers = await this.headers();
    let opened: Response | undefined = undefined;
    try {
      opened = await this.#request(row.url, {
        method: "GET",
        headers: { ...headers, accept: "text/event-stream" },
      });
    } catch (error) {
      this.#assertRunning();
      throw networkFailure(error);
    }
    if (opened.status === 401) {
      await this.onUnauthorized();
      throw new McpError("auth", "the server asked for a sign-in", {
        code: 401,
      });
    }
    if (!opened.ok || opened.body === null) {
      throw new McpError("http", `the server answered ${opened.status}`, {
        code: opened.status,
      });
    }
    const reader: ReadableStreamDefaultReader<Uint8Array> =
      opened.body.getReader();
    const decoder = new TextDecoder();
    const waiters = new Map<number, SseWaiter>();
    const endpointReady = Promise.withResolvers<string>();
    const timer = setTimeout(() => {
      fail(
        new McpError("timeout", "the server did not say where to post", {
          step: "connect",
          waited: LIST_MS,
        }),
      );
    }, LIST_MS);
    timer.unref();
    let buf = "";
    const state = { stopped: false };
    const stop = (): void => {
      fail(new McpError("stopped", "the connection was closed"));
    };
    const fail = (error: Error): void => {
      if (state.stopped) {
        return;
      }
      state.stopped = true;
      clearTimeout(timer);
      this.#lifetime.signal.removeEventListener("abort", stop);
      void cancelReader(reader);
      this.#sse = undefined;
      endpointReady.reject(error);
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
            fail(new McpError("exited", "the server closed the connection"));
            return;
          }
          buf += decoder.decode(value, { stream: true });
          const taken = takeEvents(buf);
          buf = taken.rest;
          for (const event of taken.events) {
            if (event.event === "endpoint") {
              clearTimeout(timer);
              endpointReady.resolve(
                new URL(event.data.trim(), row.url ?? undefined).toString(),
              );
              continue;
            }
            deliverReply(event, waiters);
          }
        }
      } catch (error) {
        fail(
          state.stopped
            ? new McpError("stopped", "the connection was closed")
            : networkFailure(error),
        );
      }
    };
    this.#lifetime.signal.addEventListener("abort", stop, { once: true });
    if (this.#lifetime.signal.aborted) {
      stop();
    } else {
      void pump();
    }
    const endpoint = await endpointReady.promise;
    this.#assertRunning();
    if (state.stopped) {
      throw new McpError("exited", "the server closed the connection");
    }
    const link: SseLink = {
      endpoint,
      wait: async (id, method) => {
        const resolved = await new Promise<Rpc>((resolve, reject) => {
          const limit = setTimeout(() => {
            waiters.delete(id);
            reject(
              new McpError(
                "timeout",
                `no answer to ${method} in ${CALL_MS / 1000}s`,
                { step: method, waited: CALL_MS },
              ),
            );
          }, CALL_MS);
          limit.unref();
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
        });
        return resolved;
      },
      stop,
    };
    this.#sse = link;
    return link;
  }
}

interface SseWaiter {
  resolve: (value: Rpc) => void;
  reject: (error: Error) => void;
}

async function observeReply(
  waiting: Promise<Rpc>,
): Promise<{ message: Rpc } | { error: unknown }> {
  try {
    return { message: await waiting };
  } catch (error) {
    return { error };
  }
}

async function cancelReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<void> {
  try {
    await reader.cancel();
  } catch {
    // An already closed connection needs no further cleanup.
  }
}

function deliverReply(event: SseEvent, waiters: Map<number, SseWaiter>): void {
  if (!event.data.startsWith("{")) {
    return;
  }
  try {
    const message = parseJson(event.data);
    if (
      !isRecord(message) ||
      (typeof message.id !== "number" && typeof message.id !== "string")
    ) {
      return;
    }
    const id = Number(message.id);
    const waiter = waiters.get(id);
    if (waiter === undefined) {
      return;
    }
    waiters.delete(id);
    waiter.resolve(message);
  } catch {
    // A comment, or a line that is not the answer yet.
  }
}

interface SseEvent {
  event: string;
  data: string;
}

function takeEvents(buf: string): { events: SseEvent[]; rest: string } {
  const parts = buf.split(/\r?\n\r?\n/u);
  const rest = parts.pop() ?? "";
  const events = parts.flatMap((part) => {
    let event = "message";
    const data: string[] = [];
    for (const line of part.split(/\r?\n/u)) {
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

async function messageOf(res: Response): Promise<unknown> {
  try {
    if (
      res.headers.get("content-type")?.includes("text/event-stream") !== true
    ) {
      return parseJson(await res.text());
    }
    const events = takeEvents(`${await res.text()}\n\n`).events;
    // Notifications may precede the actual response.
    const last = events.findLast((event) => event.data.startsWith("{"));
    if (last === undefined) {
      throw protocolFailure();
    }
    return parseJson(last.data);
  } catch {
    throw protocolFailure();
  }
}
