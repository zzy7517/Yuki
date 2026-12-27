/** JSON-RPC reply handling shared by command, HTTP and legacy SSE servers. */
import { isList, isRecord } from "@yuki/json";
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
export class McpError extends Error {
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
    this.name = "McpError";
  }
}

/** What a server said of itself when it was started. */
export interface Hello {
  name: string | null;
  version: string | null;
  /** What it tells a model about itself; most servers say nothing. */
  instructions: string | null;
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

export const CALL_MS = 50_000;
export const LIST_MS = 20_000;

/** The MCP version a server is asked for first; a server's own answer is what is sent after. */
export const PROTOCOL = "2025-03-26";

export type Rpc = Record<string, unknown>;

export function helloOf(result: unknown): Hello {
  const hello = isRecord(result) ? result : undefined;
  const info = isRecord(hello?.serverInfo) ? hello.serverInfo : undefined;
  return {
    name: typeof info?.name === "string" ? info.name : null,
    version: typeof info?.version === "string" ? info.version : null,
    instructions:
      typeof hello?.instructions === "string" ? hello.instructions : null,
  };
}

export function initializeParams(): Record<string, unknown> {
  return {
    protocolVersion: PROTOCOL,
    capabilities: {},
    clientInfo: { name: "yuki", version: "0.1.0" },
  };
}

export function protocolFailure(): McpError {
  return new McpError("protocol", "it answered, but not as an MCP server does");
}

export function resultOf(message: unknown): unknown {
  if (!isRecord(message)) {
    throw protocolFailure();
  }
  if (message.error !== undefined) {
    const error = message.error;
    throw new McpError(
      "protocol",
      isRecord(error) && typeof error.message === "string"
        ? error.message
        : "the MCP server refused",
    );
  }
  if (!("result" in message)) {
    throw protocolFailure();
  }
  return message.result;
}

export async function listTools(
  ask: (params: { cursor?: string }) => Promise<unknown>,
): Promise<RemoteTool[]> {
  const tools: RemoteTool[] = [];
  let cursor: string | undefined = undefined;
  // Five pages cap both transports, including a server looping over its cursor.
  for (let page = 0; page < 5; page++) {
    const result = await ask(cursor === undefined ? {} : { cursor });
    if (!isRecord(result) || !isList(result.tools)) {
      throw new McpError("protocol", "it did not answer with a list of tools");
    }
    for (const tool of result.tools) {
      if (!isRecord(tool) || typeof tool.name !== "string") {
        continue;
      }
      tools.push({
        name: tool.name,
        description:
          typeof tool.description === "string" ? tool.description : "",
        inputSchema: schemaOf(tool.inputSchema),
      });
    }
    if (typeof result.nextCursor !== "string") {
      break;
    }
    cursor = result.nextCursor;
  }
  return tools;
}
