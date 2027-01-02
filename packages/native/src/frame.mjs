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
    const hdr = ensureState().header;
    const out = Buffer.allocUnsafe(13 + body.length);
    for (let i = 0; i < 13; i += 1) {
      out[i] = hdr[i];
    }
    if (body.length > 0) {
      body.copy(out, 13);
    }
    return out;
  }

  function frameSize(bytes, offset, available, fields) {
    if (
      !Number.isInteger(offset) ||
      !Number.isInteger(available) ||
      offset < 0 ||
      available < 0 ||
      offset > bytes.length ||
      available > bytes.length - offset ||
      available > 4_294_967_295 ||
      fields.length < 4
    ) {
      throw new RangeError("Invalid frame slice bounds");
    }
    if (available < 13) {
      fields[0] = 0;
      fields[1] = 0;
      fields[2] = 0;
      fields[3] = 0;
      return 0;
    }
    const s = ensureState();
    const hdr = s.header;
    for (let i = 0; i < 13; i += 1) {
      hdr[i] = bytes[offset + i];
    }
    let size = 0;
    try {
      size = s.api.yuki_frame_read(s.ptr, 13, available, s.ptr + 16, 4);
    } catch (error) {
      if (error instanceof WebAssembly.RuntimeError) {
        state = null;
      }
      throw error;
    }
    const words = ensureState().words;
    fields[0] = words[0];
    fields[1] = words[1];
    fields[2] = words[2];
    fields[3] = words[3];
    return size;
  }

  return { frameBytes, frameSize };
}

export const { frameBytes, frameSize } = createFrameRuntime(factory(frame));
