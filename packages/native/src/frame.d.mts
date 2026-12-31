import type { Buffer } from "node:buffer";

export interface FrameWasmExports {
  readonly memory: { readonly buffer: ArrayBuffer };
  readonly blood_alloc: (length: number, align: number) => number;
  readonly yuki_frame_write: (
    ptr: number,
    len: number,
    type: number,
    id: number,
    ack: number,
    bodyLen: number,
  ) => number;
  readonly yuki_frame_read: (
    ptr: number,
    len: number,
    available: number,
    outPtr: number,
    outLen: number,
  ) => number;
}

export function createFrameRuntime(createInstance: () => FrameWasmExports): {
  readonly frameBytes: (
    type: number,
    id: number,
    ack: number,
    body: Buffer,
  ) => Buffer | undefined;
  readonly frameSize: (
    bytes: Buffer,
    offset: number,
    available: number,
    fields: Uint32Array,
  ) => number;
};

export function frameBytes(
  type: number,
  id: number,
  ack: number,
  body: Buffer,
): Buffer | undefined;
export function frameSize(
  bytes: Buffer,
  offset: number,
  available: number,
  fields: Uint32Array,
): number;
