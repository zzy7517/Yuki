import type { Buffer } from "node:buffer";

export declare const HEADER: 13;
export declare const MAX_FRAME: number;
export declare const MAX_RETAINED: number;
export declare const FrameType: {
  readonly Regular: 1;
  readonly Handshake: 2;
  readonly KeepAlive: 9;
};
export function encodeFrame(
  type: number,
  id: number,
  ack: number,
  payload: Buffer | string,
): Buffer;
export interface Frame {
  readonly type: number;
  readonly id: number;
  readonly ack: number;
  readonly payload: Buffer;
}

interface FrameDecoderOptions {
  /** Called when the decoder has more complete frames than it hands out in one feed(). */
  pause?: () => void;
  resume?: () => void;
  /** Complete frames handed out per feed() before pausing, so one connection cannot monopolize the loop. */
  maxFramesPerTurn?: number;
}

/**
 * Incremental reader of the framing. Synchronous: `feed()` returns every complete frame in
 * order. Past `maxFramesPerTurn` the frames left stay buffered and `pause()` is called once;
 * the caller goes on with `flush()`, which hands out the rest and calls `resume()` when drained.
 * A frame announcing more than `MAX_FRAME` bytes, or more than `MAX_RETAINED` bytes held, is an
 * error: the connection is not usable and must be reopened.
 */
export class FrameDecoder {
  readonly maxFramesPerTurn: number;
  constructor(options?: FrameDecoderOptions);
  get buffered(): number;
  reset(): void;
  feed(chunk: Buffer): Frame[];
  flush(): Frame[];
  get hasPending(): boolean;
  take(): Frame[];
}
