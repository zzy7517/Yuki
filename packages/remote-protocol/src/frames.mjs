// Used by the TypeScript protocol and by the broker's standalone Node shim.
import { frameHeader, frameSize } from "@yuki/native";

export const HEADER = 13;
export const MAX_FRAME = 4 * 1024 * 1024;
export const MAX_RETAINED = MAX_FRAME + HEADER + 1024 * 1024;
export const FrameType = { Regular: 1, Handshake: 2, KeepAlive: 9 };

export function encodeFrame(type, id, ack, payload) {
  const body = typeof payload === "string" ? Buffer.from(payload) : payload;
  const header = frameHeader(type, id, ack, body.length);
  if (!header) {
    throw new Error(`frame too large: ${body.length} > ${MAX_FRAME}`);
  }
  return Buffer.concat([header, body]);
}

// Only the header crosses into Wasm. Grow geometrically on fragmented
// reads, and copy a payload once so the receiver can retain it independently.
export class FrameDecoder {
  #storage = Buffer.alloc(0);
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
    this.#storage = Buffer.alloc(0);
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
      const [type, id, ack] = this.#fields;
      const end = this.#start + size;
      const payload = Buffer.from(
        this.#storage.subarray(this.#start + HEADER, end),
      );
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
      this.#storage = Buffer.alloc(0);
      this.#start = 0;
      this.#end = 0;
    }
    return frames;
  }
}
