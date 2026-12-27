import { isRecord, parseJson } from "@yuki/json";
import {
  McpFailure,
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
function networkFailure(error: unknown): McpFailure {
  const code =
    isRecord(error) && isRecord(error.cause) ? error.cause.code : undefined;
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
  if (isRecord(error) && error.name === "TimeoutError") {
    return new McpFailure("timeout", "the server did not answer in time", {
      tail: text,
    });
  }
  return new McpFailure("unreachable", "the server could not be reached", {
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
    private readonly onUnauthorized: () => void,
  ) {}

  async list(): Promise<RemoteTool[]> {
    if (this.#tools !== undefined) {
      return this.#tools;
    }
    await this.#ensure();
    this.#tools = await this.#retrying(() =>
      listTools((params) => this.#rpc("tools/list", params)),
    );
    return this.#tools;
  }

  async hello(): Promise<Hello> {
    await this.#ensure();
    return this.#hello ?? { name: null, version: null, instructions: null };
  }

  async call(name: string, args: Record<string, unknown>): Promise<unknown> {
    await this.#ensure();
    return this.#retrying(() =>
      this.#rpc("tools/call", { name, arguments: args }),
    );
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
        !(error instanceof McpFailure) ||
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
    const result = await this.#rpc("initialize", initializeParams());
    if (isRecord(result) && typeof result.protocolVersion === "string")
      this.#version = result.protocolVersion;
    this.#hello = helloOf(result);
    await this.#rpc("notifications/initialized", undefined, true);
    this.#initialized = true;
  }

  #assertRunning(): void {
    if (this.#lifetime.signal.aborted)
      throw new McpFailure("stopped", "the connection was closed");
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
      await result.body?.cancel().catch(() => undefined);
      this.#assertRunning();
      signal.throwIfAborted();
    }
    return result;
  }

  async #rpc(method: string, params: unknown, note = false): Promise<unknown> {
    const row = this.row();
    if (row.url === null) {
      throw new McpFailure("http", "the server has no URL");
    }
    if (row.transport === "sse") {
      return this.#sseRpc(row, method, params, note);
    }
    const id = note ? undefined : this.#next++;
    let res: Response;
    try {
      res = await this.#request(
        row.url,
        {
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
        },
        LIST_MS,
      );
    } catch (error) {
      this.#assertRunning();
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
    return resultOf(await messageOf(res));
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
    const waiting = note ? undefined : link.wait(id, method);
    // The POST may hang, or fail, before the answer is awaited: a refusal with nobody on it
    // would end the host.
    void waiting?.catch(() => undefined);
    let res: Response;
    try {
      res = await this.#request(
        link.endpoint,
        {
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
          // Given up when the answer's wait is, so no call that could be answered is cut short.
        },
        CALL_MS,
      );
    } catch (error) {
      this.#assertRunning();
      throw networkFailure(error);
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
    if (waiting === undefined) throw protocolFailure();
    return resultOf(await waiting);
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
      opened = await this.#request(row.url, {
        method: "GET",
        headers: { ...headers, accept: "text/event-stream" },
      });
    } catch (error) {
      this.#assertRunning();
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
        fail(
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
    const stop = (): void =>
      fail(new McpFailure("stopped", "the connection was closed"));
    const fail = (error: Error): void => {
      if (stopped) {
        return;
      }
      stopped = true;
      clearTimeout(timer);
      this.#lifetime.signal.removeEventListener("abort", stop);
      void reader.cancel().catch(() => undefined);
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
              const message = parseJson(event.data);
              if (
                !isRecord(message) ||
                (typeof message.id !== "number" &&
                  typeof message.id !== "string")
              ) {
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
    this.#lifetime.signal.addEventListener("abort", stop, { once: true });
    if (this.#lifetime.signal.aborted) stop();
    else void pump();
    const endpoint = await endpointReady;
    this.#assertRunning();
    if (stopped)
      throw new McpFailure("exited", "the server closed the connection");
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
      stop,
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
    if (!res.headers.get("content-type")?.includes("text/event-stream"))
      return parseJson(await res.text());
    const events = takeEvents((await res.text()) + "\n\n").events;
    // Notifications may precede the actual response.
    const last = events.findLast((event) => event.data.startsWith("{"));
    if (last === undefined) throw protocolFailure();
    return parseJson(last.data);
  } catch {
    throw protocolFailure();
  }
}
