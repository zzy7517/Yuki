import type { Buffer } from "node:buffer";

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
