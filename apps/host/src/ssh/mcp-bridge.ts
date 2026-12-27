import {
  DEFAULT_BRIDGE_FETCH_TIMEOUT_MS,
  forwardJsonRpcOverHttp,
  jsonRpcErrorLines,
  jsonRpcIdsOf,
} from "@yuki/mcp-bridge/jsonrpc";
import type { McpServer } from "@botiverse/oar";
import { createHash } from "node:crypto";
import { ErrorCode } from "@yuki/remote-protocol";
import { isList, isRecord, parseJson } from "@yuki/json";
import type { McpIdempotency } from "../mcp/idempotency";

/** The host's end of the tool bridge (`mcp-bridge.ts` of the verification report). */
export class McpBridge {
  readonly #served = new Map<
    string,
    {
      url: string;
      headers: Readonly<Record<string, string>>;
      mcpSessionId: string | null;
      shimEpoch: number;
    }
  >();
  readonly #fetch: typeof fetch;
  readonly #idempotency: McpIdempotency | undefined;
  readonly #inFlight = new Map<string, Promise<readonly string[]>>();
  #warn: (message: string) => void;
  /** How lines go out: over the machine's client of the moment. */
  #out: ((method: string, params: Record<string, unknown>) => void) | null =
    null;

  constructor(
    warn: (message: string) => void,
    fetchImpl: typeof fetch = fetch,
    idempotency?: McpIdempotency,
  ) {
    this.#warn = warn;
    this.#fetch = fetchImpl;
    this.#idempotency = idempotency;
  }

  /** The client the bridge's lines travel on from now on; null when the machine is not connected. */
  set out(out:
    | ((method: string, params: Record<string, unknown>) => void)
    | null) {
    this.#out = out;
  }

  /** The entry is the host's served tools (an http entry): it stays here and only its name crosses. */
  served(
    server: McpServer,
  ): { url: string; headers: Readonly<Record<string, string>> } | null {
    if (!("type" in server) || server.type !== "http") {
      return null;
    }
    return { url: server.url, headers: { ...(server.headers ?? {}) } };
  }

  /** A bridge the host is about to ask the machine for: answered from now on when the CLI there writes. */
  register(
    bridgeId: string,
    served: { url: string; headers: Readonly<Record<string, string>> },
  ): void {
    this.#served.set(bridgeId, { ...served, mcpSessionId: null, shimEpoch: 0 });
  }

  /** The host closes a bridge: its tools stopped being served. */
  close(
    bridgeId: string,
    reason = "the host stopped serving these tools",
  ): void {
    if (this.#served.delete(bridgeId)) {
      this.#out?.("mcp.close", { bridgeId, reason });
    }
  }

  /**
   * The machine says the CLI's MCP server process is gone. The bridge stays the session's: a CLI
   * starts such a server more than once in a session (a probe as it opens, then the one a turn
   * speaks to), and what the next one writes is served here again. The MCP session the old
   * process opened went with it, so the next line begins a new one.
   */
  shimGone(bridgeId: string): void {
    const entry = this.#served.get(bridgeId);
    if (entry !== undefined) {
      entry.mcpSessionId = null;
      entry.shimEpoch += 1;
    }
  }

  /** The host stops serving a bridge of its own accord: the session it was made for is over, or was never opened. */
  forget(bridgeId: string): void {
    this.#served.delete(bridgeId);
  }

  /** The CLI's MCP client wrote a line (through the daemon): post it to the host's tools; answer with a line. */
  async fromRemote(bridgeId: string, data: string): Promise<void> {
    const entry = this.#served.get(bridgeId);
    const ids = jsonRpcIdsOf(data);
    if (entry === undefined) {
      this.#answerError(
        bridgeId,
        ids,
        `no bridge ${bridgeId} on the host`,
        ErrorCode.unknown_bridge,
      );
      return;
    }
    const callKey = toolCallIdempotencyKey(bridgeId, entry.shimEpoch, data);
    if (callKey !== null) {
      const cached = this.#idempotency?.get(callKey);
      if (cached !== undefined) {
        this.#toRemote(bridgeId, cached);
        return;
      }
      const running = this.#inFlight.get(callKey);
      if (running !== undefined) {
        let lines: readonly string[];
        try {
          lines = await running;
        } catch (error) {
          this.#answerError(
            bridgeId,
            ids,
            error instanceof Error ? error.message : String(error),
            ErrorCode.bridge_disconnected,
          );
          return;
        }
        const after = this.#idempotency?.get(callKey);
        if (after !== undefined) {
          this.#toRemote(bridgeId, after);
        } else if (lines.length > 0) {
          for (const line of lines) {
            this.#toRemote(bridgeId, line);
          }
        } else {
          this.#answerError(
            bridgeId,
            ids,
            "in-flight tool call produced no response",
            ErrorCode.bridge_disconnected,
          );
        }
        return;
      }
    }
    const work = this.#forward(bridgeId, entry, data, callKey);
    if (callKey !== null) {
      this.#inFlight.set(callKey, work);
      try {
        await work;
      } finally {
        if (this.#inFlight.get(callKey) === work) {
          this.#inFlight.delete(callKey);
        }
      }
    } else {
      await work;
    }
  }

  async #forward(
    bridgeId: string,
    entry: {
      url: string;
      headers: Readonly<Record<string, string>>;
      mcpSessionId: string | null;
      shimEpoch: number;
    },
    data: string,
    callKey: string | null,
  ): Promise<readonly string[]> {
    const forwarded = await forwardJsonRpcOverHttp({
      fetchImpl: this.#fetch,
      url: entry.url,
      headers: entry.headers,
      mcpSessionId: entry.mcpSessionId,
      line: data,
      timeoutMs: DEFAULT_BRIDGE_FETCH_TIMEOUT_MS,
      errorCode: ErrorCode.bridge_disconnected,
    });
    entry.mcpSessionId = forwarded.mcpSessionId;
    if (forwarded.warning !== undefined) {
      this.#warn(`[ssh] bridge ${bridgeId.slice(0, 8)}: ${forwarded.warning}`);
    }
    const outLines = forwarded.lines.map((line) => `${line}\n`);
    const [singleLine] = outLines;
    if (
      callKey !== null &&
      forwarded.ok === true &&
      outLines.length === 1 &&
      singleLine !== undefined
    ) {
      this.#idempotency?.set(callKey, singleLine);
    }
    for (const line of outLines) {
      this.#toRemote(bridgeId, line);
    }
    return outLines;
  }

  #toRemote(bridgeId: string, data: string): void {
    this.#out?.("mcp.write", { bridgeId, data });
  }

  /** A failure the CLI's client must hear as a JSON-RPC error for every request id, never as silence. */
  #answerError(
    bridgeId: string,
    ids: readonly (number | string)[],
    message: string,
    code: number,
  ): void {
    this.#warn(`[ssh] bridge ${bridgeId.slice(0, 8)}: ${message}`);
    for (const line of jsonRpcErrorLines(ids, code, message)) {
      this.#toRemote(bridgeId, `${line}\n`);
    }
  }
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "undefined";
  }
  if (isList(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (!isRecord(value)) throw new TypeError("Expected a JSON object");
  const keys = Object.keys(value).toSorted();
  const parts: string[] = [];
  for (const key of keys) {
    const field = value[key];
    if (field === undefined) {
      continue;
    }
    parts.push(`${JSON.stringify(key)}:${canonicalJson(field)}`);
  }
  return `{${parts.join(",")}}`;
}

function toolCallIdempotencyKey(
  bridgeId: string,
  shimEpoch: number,
  line: string,
): string | null {
  let record: unknown = null;
  try {
    record = parseJson(line);
  } catch {
    return null;
  }
  if (!isRecord(record)) {
    return null;
  }
  if (record.method !== "tools/call") {
    return null;
  }
  if (typeof record.id !== "number" && typeof record.id !== "string") {
    return null;
  }
  const params = isRecord(record.params) ? record.params : undefined;
  const payload =
    params === undefined
      ? null
      : { name: params.name ?? null, arguments: params.arguments ?? null };
  const digest = createHash("sha256")
    .update(canonicalJson(payload))
    .digest("hex")
    .slice(0, 32);
  const idTag = `${typeof record.id === "number" ? "n" : "s"}:${String(record.id)}`;
  return `${bridgeId}:${shimEpoch}:${idTag}:${digest}`;
}
