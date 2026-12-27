/**
 * MCP stdio framing. Current servers send `Content-Length` (the SDK's framing); a few send one
 * JSON object a line. Both are read. What this process writes is `Content-Length`, which both
 * accept.
 */

export function encodeFrame(message: unknown): string {
  const json = JSON.stringify(message);
  return `Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}`;
}

/** Bytes in, JSON-RPC messages out, in the order they arrived. */
export class FrameReader {
  #buf: Buffer<ArrayBufferLike> = Buffer.alloc(0);

  push(chunk: Buffer | string): unknown[] {
    const next = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    this.#buf =
      this.#buf.length === 0 ? next : Buffer.concat([this.#buf, next]);
    const out: unknown[] = [];
    for (;;) {
      const message = this.#take();
      if (message === undefined) {
        return out;
      }
      out.push(message);
    }
  }

  #take(): unknown | undefined {
    let start = 0;
    while (
      start < this.#buf.length &&
      (this.#buf[start] === 0x0a ||
        this.#buf[start] === 0x0d ||
        this.#buf[start] === 0x20 ||
        this.#buf[start] === 0x09)
    ) {
      start += 1;
    }
    if (start > 0) {
      this.#buf = this.#buf.subarray(start);
    }
    if (this.#buf.length === 0) {
      return undefined;
    }
    if (this.#buf[0] === "{".codePointAt(0)) {
      return this.#line();
    }
    return this.#headed();
  }

  #line(): unknown | undefined {
    const nl = this.#buf.indexOf(0x0a);
    if (nl === -1) {
      return undefined;
    }
    const line = this.#buf.subarray(0, nl).toString("utf8").replace(/\r$/u, "");
    this.#buf = this.#buf.subarray(nl + 1);
    return JSON.parse(line) as unknown;
  }

  #headed(): unknown | undefined {
    const crlf = this.#buf.indexOf("\r\n\r\n");
    const lf = this.#buf.indexOf("\n\n");
    const at = crlf >= 0 && (lf < 0 || crlf < lf) ? crlf : lf;
    if (at < 0) {
      return undefined;
    }
    const sep = at === crlf ? 4 : 2;
    const header = this.#buf.subarray(0, at).toString("utf8");
    const match = /content-length:\s*(\d+)/iu.exec(header);
    if (match === null) {
      this.#buf = this.#buf.subarray(at + sep);
      return undefined;
    }
    const length = Number(match[1]);
    const bodyAt = at + sep;
    if (this.#buf.length < bodyAt + length) {
      return undefined;
    }
    const body = this.#buf.subarray(bodyAt, bodyAt + length).toString("utf8");
    this.#buf = this.#buf.subarray(bodyAt + length);
    return JSON.parse(body) as unknown;
  }
}
