/*
 * Shared JSON-RPC 2.0 stdio <-> HTTP framing, batch ID extraction, bounded line
 * buffering, and timeout-guarded HTTP forwarding used across local MCP shims
 * (`local-bridge.ts`, `local-shim.mjs`) and SSH remote MCP bridges
 * (`ssh/runtimes.ts`, `apps/remote/src/mcp-shim.ts`).
 */

/** Maximum byte length of a single newline-delimited JSON-RPC stdio line (64 MiB). */
export const MAX_STDIO_LINE_BYTES = 64 * 1024 * 1024;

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
    parsed = JSON.parse(line);
  } catch {
    return [];
  }
  const one = (value: unknown): (number | string)[] =>
    typeof value === "object" &&
    value !== null &&
    "id" in value &&
    (typeof (value as { id: unknown }).id === "number" ||
      typeof (value as { id: unknown }).id === "string")
      ? [(value as { id: number | string }).id]
      : [];
  return Array.isArray(parsed) ? parsed.flatMap(one) : one(parsed);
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

export interface BoundedLineReaderOptions {
  readonly maxLineBytes?: number | undefined;
  readonly onLine: (line: string) => void;
  readonly onOverflow: (byteLength: number) => void;
}

export interface BoundedLineReader {
  push(chunk: Buffer): void;
  flush(): void;
  reset(): void;
}

/**
 * Incremental UTF-8 newline splitter that accumulates chunks in linear time
 * without quadratic `Buffer.concat` per chunk and enforces a hard maximum line
 * byte budget to prevent OOM on unbounded single-line input.
 */
export function createBoundedLineReader(
  options: BoundedLineReaderOptions,
): BoundedLineReader {
  const maxBytes =
    options.maxLineBytes !== undefined && options.maxLineBytes > 0
      ? options.maxLineBytes
      : MAX_STDIO_LINE_BYTES;
  let parts: Buffer[] = [];
  let bufferedBytes = 0;
  let overflowed = false;

  const reset = (): void => {
    parts = [];
    bufferedBytes = 0;
  };

  const emitBufferLine = (buf: Buffer): boolean => {
    const end =
      buf.length > 0 && buf[buf.length - 1] === 0x0d
        ? buf.length - 1
        : buf.length;
    if (end > maxBytes) {
      overflowed = true;
      reset();
      options.onOverflow(end);
      return false;
    }
    if (end === 0) return true;
    const text = buf.subarray(0, end).toString("utf8");
    if (text.trim() !== "") {
      options.onLine(text);
    }
    return true;
  };

  return {
    push(chunk: Buffer): void {
      if (overflowed || chunk.length === 0) return;
      let offset = 0;
      while (offset < chunk.length) {
        const nl = chunk.indexOf(0x0a, offset);
        if (nl === -1) {
          const tail = chunk.subarray(offset);
          const nextBytes = bufferedBytes + tail.length;
          if (nextBytes > maxBytes) {
            overflowed = true;
            reset();
            options.onOverflow(nextBytes);
            return;
          }
          parts.push(tail);
          bufferedBytes = nextBytes;
          return;
        }
        const head = chunk.subarray(offset, nl);
        const lineByteLength = bufferedBytes + head.length;
        const effectiveLength =
          lineByteLength > 0 &&
          (head.length > 0
            ? head[head.length - 1] === 0x0d
            : (parts.at(-1)?.at(-1) ?? 0) === 0x0d)
            ? lineByteLength - 1
            : lineByteLength;
        if (effectiveLength > maxBytes) {
          overflowed = true;
          reset();
          options.onOverflow(effectiveLength);
          return;
        }
        const full =
          parts.length === 0 ? head : Buffer.concat([...parts, head]);
        reset();
        if (!emitBufferLine(full)) return;
        offset = nl + 1;
      }
    },

    flush(): void {
      if (overflowed || bufferedBytes === 0) {
        reset();
        return;
      }
      const full = parts.length === 1 ? parts[0]! : Buffer.concat(parts);
      reset();
      emitBufferLine(full);
    },

    reset(): void {
      overflowed = false;
      reset();
    },
  };
}

function isJsonRpcEnvelope(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.length > 0 && value.every((entry) => isJsonRpcEnvelope(entry));
  }
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { jsonrpc?: unknown }).jsonrpc === "2.0"
  );
}

function parseJsonRpcMessages(raw: string): string[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isJsonRpcEnvelope(parsed)) return null;
  return Array.isArray(parsed)
    ? parsed.map((item) => JSON.stringify(item))
    : [JSON.stringify(parsed)];
}

function extractSseDataPayloads(raw: string): string[] {
  const blocks = raw.split(/\r?\n\r?\n/);
  const payloads: string[] = [];
  for (const block of blocks) {
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    const joined = dataLines.join("\n").trim();
    if (joined !== "") payloads.push(joined);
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
    if (nextSession !== null) mcpSessionId = nextSession;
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
        if (parsed !== null) out.push(...parsed);
        else out.push(payload.replace(/\r?\n/g, ""));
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
      const warning = `the host's tool server answered ${String(response.status)}: ${text.replace(/\r?\n/g, " ").slice(0, 200)}`;
      return {
        mcpSessionId,
        lines: jsonRpcErrorLines(ids, errorCode, warning),
        ok: false,
        warning,
      };
    }
    return {
      mcpSessionId,
      lines: [text.replace(/\r?\n/g, "")],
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
