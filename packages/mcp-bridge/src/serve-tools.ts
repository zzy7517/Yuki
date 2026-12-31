/**
 * Local loopback HTTP Streamable MCP server for host-implemented tools.
 *
 * Serves MCP JSON-RPC 2.0 (`initialize`, `notifications/initialized`,
 * `notifications/cancelled`, `ping`, `tools/list`, `tools/call`) plus
 * server-to-client SSE (`GET` with `Accept: text/event-stream`) on `127.0.0.1`
 * guarded by a per-server random Bearer token and loopback `Origin` check.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";

export type McpServer =
  | {
      readonly name: string;
      readonly command: string;
      readonly args?: readonly string[];
      readonly env?: Readonly<Record<string, string>>;
    }
  | {
      readonly name: string;
      readonly type: "http";
      readonly url: string;
      readonly headers?: Readonly<Record<string, string>>;
      readonly origin?: "serveMcpTools";
    };

/** Content a host tool returns, in MCP's own shapes. */
export type HostToolContent =
  | {
      readonly type: "text";
      readonly text: string;
    }
  | {
      readonly type: "image";
      readonly data: string;
      readonly mimeType: string;
    };

/** A tool's answer: plain text, or MCP content with `isError` for a failed call the model should see. */
export type HostToolResult =
  | string
  | {
      readonly content: readonly HostToolContent[];
      readonly isError?: boolean;
    };

export interface HostTool {
  /** The tool name the model sees (`^[\w-]{1,64}$`); runtimes may prefix it with the server name. */
  readonly name: string;
  readonly description?: string;
  /** JSON Schema of the input, an object schema, given to the runtime unchanged. */
  readonly inputSchema: Readonly<Record<string, unknown>>;
  /** MCP tool annotations declared by the host and passed unchanged in `tools/list`. */
  readonly annotations?: {
    readonly title?: string;
    readonly readOnlyHint?: boolean;
    readonly destructiveHint?: boolean;
    readonly idempotentHint?: boolean;
    readonly openWorldHint?: boolean;
  };
  /**
   * Runs one call. `signal` aborts when the runtime cancels the call, drops
   * the request, or the server closes. A thrown error becomes an `isError`
   * result carrying the error's message.
   */
  readonly handler: (
    input: Readonly<Record<string, unknown>>,
    context: { readonly signal: AbortSignal },
  ) => HostToolResult | Promise<HostToolResult>;
}

export interface ServeMcpToolsOptions {
  /** The server name runtimes show and prefix tools with (`^[\w-]+$`, excluding reserved object accessor names). */
  readonly name: string;
  readonly tools: readonly HostTool[];
  /** Guidance across the tools, returned as the MCP `initialize` result's `instructions`. */
  readonly instructions?: string;
}

export interface ServedMcpTools {
  /** The MCP server entry: http on 127.0.0.1 with the bearer token in `headers`. */
  readonly server: Extract<McpServer, { readonly type: "http" }>;
  /**
   * Replace the served tools, under the same name rules, and send
   * `notifications/tools/list_changed` on every open SSE stream.
   */
  setTools(tools: readonly HostTool[]): void;
  /** Stops serving and aborts calls still running. */
  close(): Promise<void>;
}

const SERVER_NAME = /^[\w-]+$/u;
const TOOL_NAME = /^[\w-]{1,64}$/u;
const RESERVED_MCP_SERVER_NAMES = new Set([
  "__proto__",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
]);

/** Maximum HTTP JSON-RPC request body size (4 MiB). */
const MAX_BODY_BYTES = 4 * 1024 * 1024;
/** MCP Streamable HTTP session IDs contain visible ASCII only (0x21..0x7E). */
const VALID_SESSION_ID = /^[\u0021-\u007E]+$/u;
/** Protocol versions this server speaks; a client asking for another gets the latest. */
const PROTOCOL_VERSIONS: readonly string[] = [
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
];
/** Keep-alive interval for open SSE streams (avoids client idle timeouts). */
const KEEP_ALIVE_MS = 15_000;

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    out[key] = entry;
  }
  return out;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function checkName(name: string): void {
  if (!SERVER_NAME.test(name) || RESERVED_MCP_SERVER_NAMES.has(name)) {
    throw new Error(
      `serveMcpTools name ${JSON.stringify(name)} must match ${String(SERVER_NAME)} and not be one of ${JSON.stringify([...RESERVED_MCP_SERVER_NAMES])}`,
    );
  }
}

function checkTools(given: readonly HostTool[]): Map<string, HostTool> {
  const tools = new Map<string, HostTool>();
  for (const tool of given) {
    if (!TOOL_NAME.test(tool.name) || tools.has(tool.name)) {
      throw new Error(
        `serveMcpTools tool name ${JSON.stringify(tool.name)} must match ${String(TOOL_NAME)} and be unique`,
      );
    }
    tools.set(tool.name, tool);
  }
  return tools;
}

function listed(tool: HostTool): Record<string, unknown> {
  const entry: Record<string, unknown> = {
    name: tool.name,
    inputSchema: tool.inputSchema,
    ...(tool.annotations === undefined
      ? {}
      : { annotations: tool.annotations }),
  };
  if (tool.description !== undefined) {
    entry.description = tool.description;
  }
  return entry;
}

function formatToolResult(result: HostToolResult): {
  content: HostToolContent[];
  isError?: true;
} {
  if (typeof result === "string") {
    return { content: [{ type: "text", text: result }] };
  }
  return {
    content: [...result.content],
    ...(result.isError === true ? { isError: true } : {}),
  };
}

function sessionIdHeader(
  request: IncomingMessage,
): { ok: true; value: string | undefined } | { ok: false } {
  const header = request.headers["mcp-session-id"];
  if (header === undefined || header === "") {
    return { ok: true, value: undefined };
  }
  if (typeof header !== "string" || !VALID_SESSION_ID.test(header)) {
    return { ok: false };
  }
  return { ok: true, value: header };
}

function isAuthorized(request: IncomingMessage, expected: Buffer): boolean {
  const given = Buffer.from(request.headers.authorization ?? "");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** No Origin (a runtime's MCP client), or a loopback page's: refuse other origins (DNS rebinding). */
function isLocalOrigin(request: IncomingMessage): boolean {
  const { origin } = request.headers;
  if (origin === undefined) {
    return true;
  }
  try {
    return ["127.0.0.1", "localhost", "[::1]"].includes(
      new URL(origin).hostname,
    );
  } catch {
    return false;
  }
}

/** Read request body up to MAX_BODY_BYTES, draining past the cap before returning null. */
async function readBody(request: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buffer.length;
    if (size <= MAX_BODY_BYTES) {
      chunks.push(buffer);
    }
  }
  return size > MAX_BODY_BYTES ? null : Buffer.concat(chunks).toString("utf8");
}

function acceptsEventStream(request: IncomingMessage): boolean {
  return (request.headers.accept ?? "").includes("text/event-stream");
}

function rpcError(
  response: ServerResponse,
  code: number,
  message: string,
): void {
  response
    .writeHead(400, { "content-type": "application/json" })
    .end(
      JSON.stringify({ jsonrpc: "2.0", id: null, error: { code, message } }),
    );
}

function messagesOf(parsed: unknown): Record<string, unknown>[] | null {
  const list: unknown[] = Array.isArray(parsed) ? parsed : [parsed];
  const messages: Record<string, unknown>[] = [];
  for (const entry of list) {
    const message = asRecord(entry);
    if (message === null) {
      return null;
    }
    messages.push(message);
  }
  return messages.length > 0 ? messages : null;
}

async function listenLoopback(server: Server): Promise<number> {
  const { promise, resolve, reject } = Promise.withResolvers<number>();
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    if (address !== null && typeof address === "object") {
      resolve(address.port);
    } else {
      reject(new Error("serveMcpTools: no TCP port"));
    }
  });
  const port = await promise;
  return port;
}

function callKey(session: string, id: string | number): string {
  return JSON.stringify([session, id]);
}

interface EventStreams {
  open(response: ServerResponse, session: string | undefined): void;
  message(payload: Record<string, unknown>): void;
  endAll(): void;
}

function createEventStreams(): EventStreams {
  const openStreams = new Set<ServerResponse>();
  let keepAlive: ReturnType<typeof setInterval> | undefined = undefined;

  const write = (chunk: string): void => {
    for (const stream of openStreams) {
      if (!stream.writableEnded) {
        stream.write(chunk);
      }
    }
  };

  const forget = (stream: ServerResponse): void => {
    openStreams.delete(stream);
    if (openStreams.size === 0 && keepAlive !== undefined) {
      clearInterval(keepAlive);
      keepAlive = undefined;
    }
  };

  return {
    open(response: ServerResponse, session: string | undefined): void {
      response.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
        ...(session === undefined ? {} : { "mcp-session-id": session }),
      });
      response.flushHeaders();
      openStreams.add(response);
      keepAlive ??= setInterval(() => {
        write(": keep-alive\n\n");
      }, KEEP_ALIVE_MS).unref();
      response.on("error", () => {
        forget(response);
      });
      response.once("close", () => {
        forget(response);
      });
    },
    message(payload: Record<string, unknown>): void {
      write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
    },
    endAll(): void {
      for (const stream of openStreams) {
        forget(stream);
        stream.end();
      }
    },
  };
}

type RpcReply =
  | { readonly result: unknown }
  | { readonly error: { readonly code: number; readonly message: string } };

class ToolServer {
  readonly #name: string;
  readonly #instructions: string | undefined;
  #tools: Map<string, HostTool>;
  readonly #calls = new Map<string, AbortController>();
  readonly streams = createEventStreams();

  constructor(options: ServeMcpToolsOptions, tools: Map<string, HostTool>) {
    this.#name = options.name;
    this.#instructions = options.instructions;
    this.#tools = tools;
  }

  setTools(tools: Map<string, HostTool>): void {
    this.#tools = tools;
    this.streams.message({
      jsonrpc: "2.0",
      method: "notifications/tools/list_changed",
    });
  }

  async answer(
    message: Record<string, unknown>,
    origin: { readonly session: string; readonly dropped: AbortSignal },
  ): Promise<Record<string, unknown> | null> {
    const { id, method } = message;
    const params = asRecord(message.params) ?? {};
    if (typeof method !== "string") {
      return null;
    }
    if (typeof id !== "string" && typeof id !== "number") {
      const cancelled = params.requestId;
      if (
        method === "notifications/cancelled" &&
        (typeof cancelled === "string" || typeof cancelled === "number")
      ) {
        this.#calls.get(callKey(origin.session, cancelled))?.abort();
      }
      return null;
    }
    const reply = await this.#result(id, method, params, origin);
    return { jsonrpc: "2.0", id, ...reply };
  }

  abortAll(): void {
    for (const controller of this.#calls.values()) {
      controller.abort();
    }
    this.streams.endAll();
  }

  async #result(
    id: string | number,
    method: string,
    params: Record<string, unknown>,
    origin: { readonly session: string; readonly dropped: AbortSignal },
  ): Promise<RpcReply> {
    switch (method) {
      case "initialize": {
        const requestedVersion = params.protocolVersion;
        const protocolVersion =
          typeof requestedVersion === "string" &&
          PROTOCOL_VERSIONS.includes(requestedVersion)
            ? requestedVersion
            : (PROTOCOL_VERSIONS[0] ?? "2025-06-18");
        return {
          result: {
            protocolVersion,
            capabilities: { tools: { listChanged: true } },
            serverInfo: { name: this.#name, version: "1.0.0" },
            ...(this.#instructions === undefined
              ? {}
              : { instructions: this.#instructions }),
          },
        };
      }
      case "ping":
        return { result: {} };
      case "tools/list":
        return {
          result: {
            tools: [...this.#tools.values()].map((tool) => listed(tool)),
          },
        };
      case "tools/call": {
        const reply = await this.#call(
          callKey(origin.session, id),
          params,
          origin.dropped,
        );
        return reply;
      }
      default:
        return {
          error: { code: -32_601, message: `method not found: ${method}` },
        };
    }
  }

  async #call(
    key: string,
    params: Record<string, unknown>,
    dropped: AbortSignal,
  ): Promise<RpcReply> {
    const tool =
      typeof params.name === "string"
        ? this.#tools.get(params.name)
        : undefined;
    if (tool === undefined) {
      return {
        error: {
          code: -32_602,
          message: `unknown tool: ${String(params.name)}`,
        },
      };
    }
    const input =
      params.arguments === undefined ? {} : asRecord(params.arguments);
    if (input === null) {
      return {
        error: { code: -32_602, message: "arguments must be an object" },
      };
    }
    const controller = new AbortController();
    const abort = (): void => {
      controller.abort();
    };
    dropped.addEventListener("abort", abort, { once: true });
    this.#calls.set(key, controller);
    try {
      const raw = await tool.handler(input, { signal: controller.signal });
      return { result: formatToolResult(raw) };
    } catch (error: unknown) {
      return {
        result: {
          content: [
            {
              type: "text",
              text: error instanceof Error ? error.message : String(error),
            },
          ],
          isError: true,
        },
      };
    } finally {
      if (this.#calls.get(key) === controller) {
        this.#calls.delete(key);
      }
      dropped.removeEventListener("abort", abort);
    }
  }
}

async function respond(
  tools: ToolServer,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const text = await readBody(request);
  if (text === null) {
    response.writeHead(413, { connection: "close" }).end();
    return;
  }
  const parsed = parseJson(text);
  const messages = messagesOf(parsed);
  if (messages === null) {
    rpcError(
      response,
      parsed === undefined ? -32_700 : -32_600,
      parsed === undefined ? "parse error" : "invalid request",
    );
    return;
  }
  const opened = messages.some((message) => message.method === "initialize")
    ? `yuki-host-tools-${randomBytes(12).toString("hex")}`
    : undefined;
  const header = sessionIdHeader(request);
  if (!header.ok) {
    rpcError(response, -32_600, "invalid mcp-session-id header");
    return;
  }
  const session = opened ?? header.value ?? "";
  const dropped = new AbortController();
  response.once("close", () => {
    if (!response.writableEnded) {
      dropped.abort();
    }
  });
  const answered = await Promise.all(
    messages.map(async (message) => {
      const reply = await tools.answer(message, {
        session,
        dropped: dropped.signal,
      });
      return reply;
    }),
  );
  const replies = answered.filter((reply) => reply !== null);
  if (replies.length === 0) {
    response.writeHead(202).end();
    return;
  }
  response
    .writeHead(200, {
      "content-type": "application/json",
      ...(session === "" ? {} : { "mcp-session-id": session }),
    })
    .end(JSON.stringify(Array.isArray(parsed) ? replies : replies[0]));
}

async function serveRequest(
  tools: ToolServer,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  try {
    await respond(tools, request, response);
  } catch {
    if (!response.headersSent) {
      response.writeHead(500).end();
    }
  }
}

/**
 * Serve host-implemented tools over local Streamable HTTP MCP on `127.0.0.1`.
 */
export async function serveMcpTools(
  options: ServeMcpToolsOptions,
): Promise<ServedMcpTools> {
  checkName(options.name);
  const tools = new ToolServer(options, checkTools(options.tools));
  const token = randomBytes(32).toString("base64url");
  const expected = Buffer.from(`Bearer ${token}`);
  const server = createServer((request, response) => {
    if (!isLocalOrigin(request)) {
      response.writeHead(403).end();
      return;
    }
    if (!isAuthorized(request, expected)) {
      response.writeHead(401).end();
      return;
    }
    if (request.method === "GET" && acceptsEventStream(request)) {
      const session = sessionIdHeader(request);
      if (!session.ok) {
        response.writeHead(400).end();
        return;
      }
      tools.streams.open(response, session.value);
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(405, { allow: "GET, POST" }).end();
      return;
    }
    void serveRequest(tools, request, response);
  });
  const port = await listenLoopback(server);
  let closing: Promise<void> | undefined = undefined;
  return {
    server: {
      name: options.name,
      type: "http",
      origin: "serveMcpTools",
      url: `http://127.0.0.1:${String(port)}/mcp`,
      headers: { Authorization: `Bearer ${token}` },
    },
    setTools(next: readonly HostTool[]): void {
      tools.setTools(checkTools(next));
    },
    async close(): Promise<void> {
      closing ??= (async (): Promise<void> => {
        tools.abortAll();
        const { promise, resolve } = Promise.withResolvers<void>();
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
        await promise;
      })();
      await closing;
    },
  };
}
