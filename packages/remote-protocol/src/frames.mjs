// Used by the TypeScript protocol and by the broker's standalone Node shim.
import { frameBytes, frameSize } from "@yuki/native/frame";

export const HEADER = 13;
export const MAX_FRAME = 4 * 1024 * 1024;
export const MAX_RETAINED = MAX_FRAME + HEADER + 1024 * 1024;
export const FrameType = { Regular: 1, Handshake: 2, KeepAlive: 9 };
const EMPTY_BUFFER = Buffer.alloc(0);

export function encodeFrame(type, id, ack, payload) {
  const body = typeof payload === "string" ? Buffer.from(payload) : payload;
  const bytes = frameBytes(type, id, ack, body);
  if (!bytes) {
    throw new Error(`frame too large: ${body.length} > ${MAX_FRAME}`);
  }
  return bytes;
}

// Only the header crosses into Wasm. Grow geometrically on fragmented
// reads, and copy a payload once so the receiver can retain it independently.
export class FrameDecoder {
  #storage = EMPTY_BUFFER;
  #start = 0;
  #end = 0;
  #fields = new Uint32Array(4);
  #paused = false;
  #pause;
  #resume;
  constructor(options = {}) {
    this.maxFramesPerTurn = options.maxFramesPerTurn ?? 256;
    this.#pause = options.pause;
    this.#resume = options.resume;
  }
  get buffered() {
    return this.#end - this.#start;
  }
  reset() {
    this.#storage = EMPTY_BUFFER;
    this.#start = 0;
    this.#end = 0;
    this.#paused = false;
  }
  feed(chunk) {
    const n = this.buffered + chunk.length;
    if (n > MAX_RETAINED) {
      throw new Error(`frame decoder retained-input limit exceeded: ${n}`);
    }
    if (this.buffered === 0) {
      this.#storage = chunk;
      this.#start = 0;
      this.#end = chunk.length;
    } else if (chunk.length > 0) {
      if (this.#end + chunk.length > this.#storage.length) {
        const next = Buffer.allocUnsafe(
          Math.min(MAX_RETAINED, Math.max(n, this.buffered * 2)),
        );
        this.#storage.copy(next, 0, this.#start, this.#end);
        this.#end = this.buffered;
        this.#start = 0;
        this.#storage = next;
      }
      this.#end += chunk.copy(this.#storage, this.#end);
    }
    return this.take();
  }
  flush() {
    const frames = this.take();
    if (this.#paused && !this.hasPending) {
      this.#paused = false;
      this.#resume?.();
    }
    return frames;
  }
  #next() {
    if (this.buffered < HEADER) {
      return 0;
    }
    const size = frameSize(
      this.#storage,
      this.#start,
      this.buffered,
      this.#fields,
    );
    if (size < 0) {
      throw new Error(`frame payload too large: ${this.#fields[3]}`);
    }
    return size;
  }
  get hasPending() {
    return this.#next() > 0;
  }
  take() {
    const frames = [];
    for (;;) {
      const size = this.#next();
      if (size === 0) {
        break;
      }
      const type = this.#fields[0];
      const id = this.#fields[1];
      const ack = this.#fields[2];
      const end = this.#start + size;
      const payloadLen = size - HEADER;
      const payload =
        payloadLen === 0 ? EMPTY_BUFFER : Buffer.allocUnsafe(payloadLen);
      if (payloadLen > 0) {
        this.#storage.copy(payload, 0, this.#start + HEADER, end);
      }
      this.#start = end;
      frames.push({ type, id, ack, payload });
      if (frames.length >= this.maxFramesPerTurn) {
        if (!this.#paused && this.hasPending) {
          this.#paused = true;
          this.#pause?.();
        }
        break;
      }
    }
    if (this.buffered === 0) {
      this.#storage = EMPTY_BUFFER;
      this.#start = 0;
      this.#end = 0;
    }
    return frames;
  }
}
