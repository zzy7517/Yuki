/**
 * MCP stdio framing. Current servers send `Content-Length` (the SDK's framing); a few send one
 * JSON object a line. Both are read. What this process writes is `Content-Length`, which both
 * accept.
 *
 * Pure framing state transitions (`scanFrameChunk`) operate only on raw byte spans and fixed
 * numeric state (mirroring `native/core/mcp.blood` line/CRLF rules), while `FrameReader` owns
 * host-side body/line chunk storage, single final concatenation, UTF-8 decoding, and JSON parsing.
 */
import { parseJson } from "@yuki/json";

const BYTE_TAB = 9;
const BYTE_LF = 10;
const BYTE_CR = 13;
const BYTE_SPACE = 32;
const BYTE_DIGIT_0 = 48;
const BYTE_DIGIT_9 = 57;
const BYTE_COLON = 58;
const BYTE_UPPER_A = 65;
const BYTE_UPPER_Z = 90;
const BYTE_LBRACE = 123;

/** ASCII bytes of `"content-length"`. */
const CONTENT_LENGTH_BYTES: readonly number[] = [
  99, 111, 110, 116, 101, 110, 116, 45, 108, 101, 110, 103, 116, 104,
];

const HEADER_LINE_NAME = 0;
const HEADER_LINE_VALUE_WS = 1;
const HEADER_LINE_VALUE_DIGITS = 2;
const HEADER_LINE_VALUE_TRAIL_WS = 3;
const HEADER_LINE_VALUE_INVALID = 4;
const HEADER_LINE_OTHER = 5;

export type FrameScanMode = "idle" | "line" | "header" | "body";

/**
 * Pure numeric scanner state shared across chunks. Holds no Buffers or strings so Stage 2 Blood
 * migration can map it directly onto a fixed numeric state vector.
 */
export interface FrameScanState {
  mode: FrameScanMode;
  linePendingBytes: number;
  linePayloadLength: number;
  headerLineLen: number;
  headerPendingCr: boolean;
  headerLinePhase: number;
  headerNamePos: number;
  headerLineValue: number;
  headerHasContentLength: boolean;
  headerContentLength: number;
  headerMalformed: boolean;
  bodyExpected: number;
  bodyRemaining: number;
}

export type FrameScanEvent =
  | {
      readonly kind: "payload-slice";
      readonly start: number;
      readonly end: number;
    }
  | {
      readonly kind: "frame-complete";
      readonly byteLength: number;
    }
  | {
      readonly kind: "malformed-header";
    };

export function createFrameScanState(): FrameScanState {
  return {
    mode: "idle",
    linePendingBytes: 0,
    linePayloadLength: 0,
    headerLineLen: 0,
    headerPendingCr: false,
    headerLinePhase: HEADER_LINE_NAME,
    headerNamePos: 0,
    headerLineValue: 0,
    headerHasContentLength: false,
    headerContentLength: 0,
    headerMalformed: false,
    bodyExpected: 0,
    bodyRemaining: 0,
  };
}

function resetHeaderLine(state: FrameScanState): void {
  state.headerLineLen = 0;
  state.headerPendingCr = false;
  state.headerLinePhase = HEADER_LINE_NAME;
  state.headerNamePos = 0;
  state.headerLineValue = 0;
}

function resetHeaderBlock(state: FrameScanState): void {
  resetHeaderLine(state);
  state.headerHasContentLength = false;
  state.headerContentLength = 0;
  state.headerMalformed = false;
}

function feedHeaderLineByte(state: FrameScanState, byte: number): void {
  state.headerLineLen += 1;
  switch (state.headerLinePhase) {
    case HEADER_LINE_NAME: {
      if (state.headerNamePos < CONTENT_LENGTH_BYTES.length) {
        const lower =
          byte >= BYTE_UPPER_A && byte <= BYTE_UPPER_Z ? byte + 32 : byte;
        if (lower === CONTENT_LENGTH_BYTES[state.headerNamePos]) {
          state.headerNamePos += 1;
        } else {
          state.headerLinePhase = HEADER_LINE_OTHER;
        }
      } else if (byte === BYTE_COLON) {
        state.headerLinePhase = HEADER_LINE_VALUE_WS;
      } else {
        state.headerLinePhase = HEADER_LINE_OTHER;
      }
      return;
    }
    case HEADER_LINE_VALUE_WS: {
      if (byte === BYTE_SPACE || byte === BYTE_TAB) {
        return;
      }
      if (byte >= BYTE_DIGIT_0 && byte <= BYTE_DIGIT_9) {
        state.headerLineValue = byte - BYTE_DIGIT_0;
        state.headerLinePhase = HEADER_LINE_VALUE_DIGITS;
        return;
      }
      state.headerLinePhase = HEADER_LINE_VALUE_INVALID;
      return;
    }
    case HEADER_LINE_VALUE_DIGITS: {
      if (byte >= BYTE_DIGIT_0 && byte <= BYTE_DIGIT_9) {
        const next = state.headerLineValue * 10 + (byte - BYTE_DIGIT_0);
        if (next > Number.MAX_SAFE_INTEGER) {
          state.headerLinePhase = HEADER_LINE_VALUE_INVALID;
        } else {
          state.headerLineValue = next;
        }
        return;
      }
      if (byte === BYTE_SPACE || byte === BYTE_TAB) {
        state.headerLinePhase = HEADER_LINE_VALUE_TRAIL_WS;
        return;
      }
      state.headerLinePhase = HEADER_LINE_VALUE_INVALID;
      return;
    }
    case HEADER_LINE_VALUE_TRAIL_WS: {
      if (byte === BYTE_SPACE || byte === BYTE_TAB) {
        break;
      }
      state.headerLinePhase = HEADER_LINE_VALUE_INVALID;
      break;
    }
    case HEADER_LINE_VALUE_INVALID:
    case HEADER_LINE_OTHER: {
      break;
    }
    default: {
      break;
    }
  }
}

function finishHeaderLine(
  state: FrameScanState,
  onEvent: (event: FrameScanEvent) => void,
): void {
  state.headerPendingCr = false;
  if (state.headerLineLen === 0) {
    if (!state.headerMalformed && state.headerHasContentLength) {
      const expected = state.headerContentLength;
      resetHeaderBlock(state);
      if (expected === 0) {
        state.mode = "idle";
        onEvent({ kind: "frame-complete", byteLength: 0 });
      } else {
        state.mode = "body";
        state.bodyExpected = expected;
        state.bodyRemaining = expected;
      }
      return;
    }
    resetHeaderBlock(state);
    state.mode = "idle";
    onEvent({ kind: "malformed-header" });
    return;
  }

  if (
    state.headerLinePhase === HEADER_LINE_VALUE_DIGITS ||
    state.headerLinePhase === HEADER_LINE_VALUE_TRAIL_WS
  ) {
    if (
      state.headerHasContentLength &&
      state.headerContentLength !== state.headerLineValue
    ) {
      state.headerMalformed = true;
    } else {
      state.headerHasContentLength = true;
      state.headerContentLength = state.headerLineValue;
    }
  } else if (
    state.headerLinePhase === HEADER_LINE_VALUE_WS ||
    state.headerLinePhase === HEADER_LINE_VALUE_INVALID
  ) {
    state.headerMalformed = true;
  }
  resetHeaderLine(state);
}

/**
 * Pure chunk scanner: advances framing state across `chunk` and emits zero-copy byte spans
 * (`payload-slice`), completion notices (`frame-complete`), and `malformed-header` resets.
 *
 * Line-delimited and header lines follow postmortem 092 / `native/core/mcp.blood` CRLF rules:
 * only a single trailing CR immediately preceding LF is stripped, even when CR and LF arrive
 * in different chunks; embedded CR bytes remain part of the line.
 */
export function scanFrameChunk(
  chunk: Uint8Array,
  state: FrameScanState,
  onEvent: (event: FrameScanEvent) => void,
): void {
  let cursor = 0;
  const length = chunk.length;

  while (cursor < length) {
    switch (state.mode) {
      case "idle": {
        while (cursor < length) {
          const byte = chunk[cursor];
          if (
            byte === BYTE_LF ||
            byte === BYTE_CR ||
            byte === BYTE_SPACE ||
            byte === BYTE_TAB
          ) {
            cursor += 1;
          } else {
            break;
          }
        }
        if (cursor >= length) {
          return;
        }
        if (chunk[cursor] === BYTE_LBRACE) {
          state.mode = "line";
          state.linePendingBytes = 0;
          state.linePayloadLength = 0;
        } else {
          state.mode = "header";
          resetHeaderBlock(state);
        }
        break;
      }

      case "line": {
        const start = cursor;
        let end = start;
        while (end < length && chunk[end] !== BYTE_LF) {
          end += 1;
        }
        const size = state.linePendingBytes + (end - start);
        let payloadLength = size;
        if (end === start && size > 0) {
          payloadLength = state.linePayloadLength;
        } else if (end > start && chunk[end - 1] === BYTE_CR) {
          payloadLength = size - 1;
        }
        if (end > start) {
          onEvent({ kind: "payload-slice", start, end });
        }
        if (end === length) {
          state.linePendingBytes = size;
          state.linePayloadLength = payloadLength;
          return;
        }
        cursor = end + 1;
        state.linePendingBytes = 0;
        state.linePayloadLength = 0;
        state.mode = "idle";
        onEvent({ kind: "frame-complete", byteLength: payloadLength });
        break;
      }

      case "header": {
        const byte = chunk[cursor];
        cursor += 1;
        if (byte === undefined) {
          return;
        }
        if (byte === BYTE_LF) {
          finishHeaderLine(state, onEvent);
        } else if (byte === BYTE_CR) {
          if (state.headerPendingCr) {
            feedHeaderLineByte(state, BYTE_CR);
          }
          state.headerPendingCr = true;
        } else {
          if (state.headerPendingCr) {
            state.headerPendingCr = false;
            feedHeaderLineByte(state, BYTE_CR);
          }
          feedHeaderLineByte(state, byte);
        }
        break;
      }

      case "body": {
        const available = length - cursor;
        const take =
          available < state.bodyRemaining ? available : state.bodyRemaining;
        const start = cursor;
        const end = start + take;
        cursor = end;
        state.bodyRemaining -= take;
        if (take > 0) {
          onEvent({ kind: "payload-slice", start, end });
        }
        if (state.bodyRemaining === 0) {
          const byteLength = state.bodyExpected;
          state.bodyExpected = 0;
          state.mode = "idle";
          onEvent({ kind: "frame-complete", byteLength });
        }
        break;
      }

      default: {
        return;
      }
    }
  }
}

export function encodeFrame(message: unknown): string {
  const json = JSON.stringify(message);
  return `Content-Length: ${String(Buffer.byteLength(json))}\r\n\r\n${json}`;
}

/** Bytes in, JSON-RPC messages out, in the order they arrived. */
export class FrameReader {
  readonly #state: FrameScanState = createFrameScanState();
  #parts: Buffer[] = [];

  push(chunk: Buffer | string): unknown[] {
    const next = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    if (next.length === 0) {
      return [];
    }
    const out: unknown[] = [];
    scanFrameChunk(next, this.#state, (event) => {
      switch (event.kind) {
        case "payload-slice": {
          this.#parts.push(next.subarray(event.start, event.end));
          return;
        }
        case "frame-complete": {
          const parts = this.#parts;
          this.#parts = [];
          const body = this.#decodeParts(parts, event.byteLength);
          out.push(parseJson(body));
          return;
        }
        case "malformed-header": {
          this.#parts = [];
          break;
        }
        default: {
          break;
        }
      }
    });
    return out;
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
