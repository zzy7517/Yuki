// The SSH relay imports only this codec. Lazily retire and recreate the
// freestanding wasm32 instance + scratch views on any escaping RuntimeError.
import { frame } from "./frame.gen.mjs";
import { factory } from "./wasm.mjs";

export function createFrameRuntime(createInstance) {
  let state = null;

  function ensureState() {
    if (state === null) {
      const api = createInstance();
      try {
        const ptr = api.blood_alloc(32, 16) >>> 0;
        if (!ptr) {
          throw new RangeError("Blood allocation failed");
        }
        state = {
          api,
          ptr,
          header: Buffer.from(api.memory.buffer, ptr, 13),
          words: new Uint32Array(api.memory.buffer, ptr + 16, 4),
        };
      } catch (error) {
        if (error instanceof WebAssembly.RuntimeError) {
          state = null;
        }
        throw error;
      }
    } else if (
      state.header.buffer !== state.api.memory.buffer ||
      !state.header.byteLength
    ) {
      state.header = Buffer.from(state.api.memory.buffer, state.ptr, 13);
      state.words = new Uint32Array(state.api.memory.buffer, state.ptr + 16, 4);
    }
    return state;
  }

  function frameBytes(type, id, ack, body) {
    if (body.length > 2 ** 32 - 1) {
      return;
    }
    const s = ensureState();
    let ok = 0;
    try {
      ok = s.api.yuki_frame_write(
        s.ptr,
        s.header.length,
        type,
        id,
        ack,
        body.length,
      );
    } catch (error) {
      if (error instanceof WebAssembly.RuntimeError) {
        state = null;
      }
      throw error;
    }
    if (!ok) {
      return;
    }
    const current = ensureState();
    return Buffer.concat([current.header, body]);
  }

  function frameSize(bytes, offset, available, fields) {
    const s = ensureState();
    bytes.copy(s.header, 0, offset, offset + s.header.length);
    let size = 0;
    try {
      size = s.api.yuki_frame_read(
        s.ptr,
        s.header.length,
        available,
        s.ptr + 16,
        s.words.length,
      );
    } catch (error) {
      if (error instanceof WebAssembly.RuntimeError) {
        state = null;
      }
      throw error;
    }
    const current = ensureState();
    fields.set(current.words);
    return size;
  }

  return { frameBytes, frameSize };
}

export const { frameBytes, frameSize } = createFrameRuntime(factory(frame));
