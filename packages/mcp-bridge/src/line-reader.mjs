import { readLines } from "@yuki/native";

export const MAX_STDIO_LINE_BYTES = 64 * 1024 * 1024;

/**
 * Blood owns framing and byte accounting. Keep input slices in Node until
 * the complete UTF-8 line is available, including a possibly split CRLF.
 * @param {import("./line-reader.d.mts").BoundedLineReaderOptions} options
 * @returns {import("./line-reader.d.mts").BoundedLineReader}
 */
export function createBoundedLineReader(options) {
  const limit =
    options.maxLineBytes !== undefined && options.maxLineBytes > 0
      ? options.maxLineBytes
      : MAX_STDIO_LINE_BYTES;
  const state = new Uint32Array(4);
  /** @type {Buffer[]} */
  let parts = [];
  let overflowed = false;
  /** @param {number} length */
  const emit = (length) => {
    const data = parts.length === 1 ? parts[0] : Buffer.concat(parts, length);
    parts = [];
    const line = data?.toString("utf8", 0, length);
    if (line !== undefined && line.trim() !== "") {
      options.onLine(line);
    }
  };
  const reset = () => {
    parts = [];
    state.fill(0);
    overflowed = false;
  };
  return {
    push(chunk) {
      if (overflowed) {
        return;
      }
      readLines(chunk, state, limit, (bytes, status, length) => {
        if (status < 0) {
          parts = [];
          overflowed = true;
          options.onOverflow(length);
          return;
        }
        if (bytes.length > 0) {
          parts.push(bytes);
        }
        if (status > 0) {
          emit(length);
        }
      });
    },
    flush() {
      if (!overflowed && parts.length > 0) {
        const size = state[1] ?? 0;
        state.fill(0);
        if (size > limit) {
          parts = [];
          overflowed = true;
          options.onOverflow(size);
          return;
        }
        emit(size);
      }
    },
    reset,
  };
}
