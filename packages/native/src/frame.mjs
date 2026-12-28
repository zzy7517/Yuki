// The SSH relay imports only this codec. Its two functions never allocate
// in Wasm, so this instance's scratch views stay valid for its lifetime.
import { frame } from "./frame.gen.mjs";
import { factory } from "./wasm.mjs";

const api = factory(frame)();
const ptr = api.blood_alloc(32, 16) >>> 0;
if (!ptr) {
  throw new RangeError("Blood allocation failed");
}
const header = Buffer.from(api.memory.buffer, ptr, 13);
const words = new Uint32Array(api.memory.buffer, ptr + 16, 4);

export function frameBytes(type, id, ack, body) {
  if (
    body.length > 2 ** 32 - 1 ||
    !api.yuki_frame_write(ptr, header.length, type, id, ack, body.length)
  ) {
    return;
  }
  return Buffer.concat([header, body]);
}

export function frameSize(bytes, offset, available, fields) {
  bytes.copy(header, 0, offset, offset + header.length);
  const size = api.yuki_frame_read(
    ptr,
    header.length,
    available,
    ptr + 16,
    words.length,
  );
  fields.set(words);
  return size;
}
