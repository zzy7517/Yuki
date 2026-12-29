/**
 * MCP stdio framing. Current servers send `Content-Length` (the SDK's framing); a few send one
 * JSON object a line. Both are read. What this process writes is `Content-Length`, which both
 * accept.
 *
 * Framing state transitions run in Blood (`native/core/mcp.blood` via `@yuki/native`); this
 * host class holds zero-copy `Buffer.subarray` slices, concatenates once per multi-chunk frame,
 * decodes UTF-8, and parses JSON.
 */
import { parseJson } from "@yuki/json";
import { scanMcpFrame } from "@yuki/native";

export function encodeFrame(message: unknown): string {
  const json = JSON.stringify(message);
  return `Content-Length: ${String(Buffer.byteLength(json))}\r\n\r\n${json}`;
}

/** Bytes in, JSON-RPC messages out, in the order they arrived. */
export class FrameReader {
  readonly #stateU32 = new Uint32Array(8);
  readonly #stateF64 = new Float64Array(6);
  #parts: Buffer[] = [];
  readonly #pending: Buffer[] = [];

  push(chunk: Buffer | string): unknown[] {
    const next = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    const out: unknown[] = [];

    if (this.#pending.length === 0) {
      if (next.length === 0) {
        return out;
      }
      this.#scan(next, out, false);
      return out;
    }

    if (next.length > 0) {
      this.#pending.push(next);
    }
    while (this.#pending.length > 0) {
      const head = this.#pending.shift();
      if (head !== undefined && head.length > 0) {
        this.#scan(head, out, true);
      }
    }
    return out;
  }

  #scan(buf: Buffer, out: unknown[], prependOnThrow: boolean): void {
    try {
      scanMcpFrame(buf, this.#stateU32, this.#stateF64, (event) => {
        switch (event.kind) {
          case "payload-slice": {
            this.#parts.push(buf.subarray(event.start, event.end));
            break;
          }
          case "frame-complete": {
            const parts = this.#parts;
            this.#parts = [];
            const body = this.#decodeParts(parts, event.byteLength);
            out.push(parseJson(body));
            break;
          }
          case "malformed-header": {
            this.#parts = [];
            break;
          }
        }
      });
    } catch (error) {
      const offset = this.#stateU32[0] ?? buf.length;
      if (offset < buf.length) {
        const tail = buf.subarray(offset);
        if (prependOnThrow) {
          this.#pending.unshift(tail);
        } else {
          this.#pending.push(tail);
        }
      }
      throw error;
    }
  }

  #decodeParts(parts: readonly Buffer[], byteLength: number): string {
    if (byteLength === 0 || parts.length === 0) {
      return "";
    }
    if (parts.length === 1) {
      const only = parts[0];
      return only === undefined ? "" : only.toString("utf8", 0, byteLength);
    }
    return Buffer.concat(parts, byteLength).toString("utf8");
  }
}
