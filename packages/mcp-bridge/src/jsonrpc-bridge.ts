/*
 * Shared JSON-RPC 2.0 stdio <-> HTTP framing, batch ID extraction, bounded line
 * buffering, and timeout-guarded HTTP forwarding used across local MCP shims
 * (`local-bridge.ts`, `local-shim.mjs`) and SSH remote MCP bridges
 * (`ssh/runtimes.ts`, `apps/remote/src/mcp-shim.ts`).
 */

import { isList, isRecord, parseJson } from "@yuki/json";

export {
  MAX_STDIO_LINE_BYTES,
  createBoundedLineReader,
  type BoundedLineReaderOptions,
  type BoundedLineReader,
} from "./line-reader.mjs";

/** Default per-request HTTP timeout when forwarding MCP JSON-RPC to a local HTTP tool server (60s). */
export const DEFAULT_BRIDGE_FETCH_TIMEOUT_MS = 60_000;

/** Default JSON-RPC server error code emitted when a local MCP bridge cannot reach its backend. */
export const BRIDGE_JSONRPC_ERROR_CODE = -32_000;

/**
 * Extract every numeric or string JSON-RPC request `id` from a single JSON-RPC
 * message or a JSON-RPC 2.0 batch array, preserving order. Notifications (which
 * omit `id` or have non-string/number `id`) are skipped.
 */
export function jsonRpcIdsOf(line: string): (number | string)[] {
  let parsed: unknown;
  try {
    parsed = parseJson(line);
  } catch {
    return [];
  }
  const one = (value: unknown): (number | string)[] =>
    isRecord(value) &&
    (typeof value.id === "number" || typeof value.id === "string")
      ? [value.id]
      : [];
  return isList(parsed) ? parsed.flatMap((value) => one(value)) : one(parsed);
}

/**
 * Build one newline-free JSON-RPC 2.0 error response string for EVERY `id` in
 * `ids` so batch failures never leave `ids[1..N]` hanging indefinitely.
 */
export function jsonRpcErrorLines(
  ids: readonly (number | string)[],
  code: number,
  message: string,
): string[] {
  return ids.map((id) =>
    JSON.stringify({
      jsonrpc: "2.0",
      id,
      error: { code, message },
    }),
  );
}

function isJsonRpcEnvelope(value: unknown): boolean {
  if (isList(value)) {
    return value.length > 0 && value.every((entry) => isJsonRpcEnvelope(entry));
  }
  return isRecord(value) && value.jsonrpc === "2.0";
}

function parseJsonRpcMessages(raw: string): string[] | null {
  let parsed: unknown;
  try {
    parsed = parseJson(raw);
  } catch {
    return null;
  }
  if (!isJsonRpcEnvelope(parsed)) {
    return null;
  }
  return isList(parsed)
    ? parsed.map((item) => JSON.stringify(item))
    : [JSON.stringify(parsed)];
}

function extractSseDataPayloads(raw: string): string[] {
  const blocks = raw.split(/\r?\n\r?\n/u);
  const payloads: string[] = [];
  for (const block of blocks) {
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/u)) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    const joined = dataLines.join("\n").trim();
    if (joined !== "") {
      payloads.push(joined);
    }
  }
  return payloads;
}

export interface ForwardJsonRpcHttpOptions {
  readonly fetchImpl?: typeof fetch | undefined;
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly mcpSessionId: string | null;
  readonly line: string;
  readonly timeoutMs?: number | undefined;
  readonly errorCode?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface ForwardJsonRpcHttpResult {
  readonly mcpSessionId: string | null;
  readonly lines: string[];
  readonly ok?: boolean | undefined;
  readonly warning?: string | undefined;
}

/**
 * Forward one JSON-RPC line (single message or batch) over HTTP POST to an MCP
 * HTTP/SSE endpoint with timeout protection and full batch error recovery.
 */
export async function forwardJsonRpcOverHttp(
  options: ForwardJsonRpcHttpOptions,
): Promise<ForwardJsonRpcHttpResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const errorCode = options.errorCode ?? BRIDGE_JSONRPC_ERROR_CODE;
  const ids = jsonRpcIdsOf(options.line);
  const timeoutMs = options.timeoutMs;
  const signals: AbortSignal[] = [];
  if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    signals.push(AbortSignal.timeout(timeoutMs));
  }
  if (options.signal !== undefined) {
    signals.push(options.signal);
  }
  const signal =
    signals.length === 0
      ? undefined
      : signals.length === 1
        ? signals[0]
        : AbortSignal.any(signals);

  let mcpSessionId = options.mcpSessionId;
  try {
    const response = await fetchImpl(options.url, {
      method: "POST",
      headers: {
        ...(options.headers ?? {}),
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(mcpSessionId === null ? {} : { "mcp-session-id": mcpSessionId }),
      },
      body: options.line,
      ...(signal === undefined ? {} : { signal }),
    });
    const nextSession = response.headers.get("mcp-session-id");
    if (nextSession !== null) {
      mcpSessionId = nextSession;
    }
    if (response.status === 202) {
      return { mcpSessionId, lines: [], ok: response.ok };
    }
    const text = (await response.text()).trim();
    if (text === "") {
      const warning = `the host's tool server answered ${String(response.status)} with an empty body`;
      return {
        mcpSessionId,
        lines: jsonRpcErrorLines(ids, errorCode, warning),
        ok: false,
        warning,
      };
    }
    const contentType = (
      response.headers.get("content-type") ?? ""
    ).toLowerCase();
    if (contentType.includes("text/event-stream")) {
      const ssePayloads = extractSseDataPayloads(text);
      const out: string[] = [];
      for (const payload of ssePayloads) {
        const parsed = parseJsonRpcMessages(payload);
        if (parsed !== null) {
          out.push(...parsed);
        } else {
          out.push(payload.replaceAll(/\r?\n/gu, ""));
        }
      }
      if (out.length === 0) {
        const warning = `the host's tool server answered ${String(response.status)} with an empty event stream`;
        return {
          mcpSessionId,
          lines: jsonRpcErrorLines(ids, errorCode, warning),
          ok: false,
          warning,
        };
      }
      return { mcpSessionId, lines: out, ok: response.ok };
    }
    const parsed = parseJsonRpcMessages(text);
    if (parsed !== null) {
      return { mcpSessionId, lines: parsed, ok: response.ok };
    }
    if (!response.ok) {
      const warning = `the host's tool server answered ${String(response.status)}: ${text.replaceAll(/\r?\n/gu, " ").slice(0, 200)}`;
      return {
        mcpSessionId,
        lines: jsonRpcErrorLines(ids, errorCode, warning),
        ok: false,
        warning,
      };
    }
    return {
      mcpSessionId,
      lines: [text.replaceAll(/\r?\n/gu, "")],
      ok: response.ok,
    };
  } catch (error) {
    const isTimeout =
      error instanceof Error &&
      (error.name === "TimeoutError" ||
        (error.name === "AbortError" && options.signal?.aborted !== true));
    const detail = isTimeout
      ? `timed out after ${String(timeoutMs)} ms`
      : error instanceof Error
        ? error.message
        : String(error);
    const warning = `the host's tool server could not be reached: ${detail}`;
    return {
      mcpSessionId,
      lines: jsonRpcErrorLines(ids, errorCode, warning),
      warning,
    };
  }
}
