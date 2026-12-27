/**
 * A plain Node module so the local shim can run under the selected executable
 * without loading a TypeScript runtime or importing credentials.
 */
const CR = 13;
const LF = 10;
export const MAX_STDIO_LINE_BYTES = 64 * 1024 * 1024;

/**
 * Decode UTF-8 only after all bytes of the line have arrived. Retain at most
 * one extra CR until the next byte distinguishes a CRLF from embedded data.
 * @param {import("./line-reader.d.mts").BoundedLineReaderOptions} options
 * @returns {import("./line-reader.d.mts").BoundedLineReader}
 */
export function createBoundedLineReader(options) {
  const maxBytes =
    options.maxLineBytes !== undefined && options.maxLineBytes > 0
      ? options.maxLineBytes
      : MAX_STDIO_LINE_BYTES;
  /** @type {Buffer[]} */
  let parts = [];
  let size = 0;
  let overflowed = false;
  const clear = () => {
    parts = [];
    size = 0;
  };
  const emit = () => {
    const data = parts.length === 1 ? parts[0] : Buffer.concat(parts, size);
    clear();
    if (data === undefined) {
      return;
    }
    const end = data.at(-1) === CR ? data.length - 1 : data.length;
    const line = data.toString("utf8", 0, end);
    if (line.trim() !== "") {
      options.onLine(line);
    }
  };
  return {
    push(chunk) {
      if (overflowed) {
        return;
      }
      let start = 0;
      while (start < chunk.length) {
        const newline = chunk.indexOf(LF, start);
        const bytes = chunk.subarray(
          start,
          newline === -1 ? chunk.length : newline,
        );
        if (bytes.length > 0) {
          const next = size + bytes.length;
          const payload = bytes.at(-1) === CR ? next - 1 : next;
          if (payload > maxBytes) {
            overflowed = true;
            clear();
            options.onOverflow(payload);
            return;
          }
          parts.push(bytes);
          size = next;
        }
        if (newline === -1) {
          return;
        }
        emit();
        start = newline + 1;
      }
    },
    flush() {
      if (!overflowed && size > 0) {
        emit();
      }
    },
    reset() {
      overflowed = false;
      clear();
    },
  };
}
