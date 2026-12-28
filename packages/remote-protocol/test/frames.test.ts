import { expect, it } from "vitest";
import { FrameDecoder, encodeFrame, MAX_FRAME, HEADER } from "../src/index";

it("keeps unsigned fields and exact framing at every byte split", () => {
  const first = encodeFrame(2, -1, 2 ** 31, "雪");
  const second = encodeFrame(9, 0, 0, "");
  const bytes = Buffer.concat([first, second]);
  for (let i = 0; i <= bytes.length; i++) {
    const reader = new FrameDecoder();
    const frames = [
      ...reader.feed(bytes.subarray(0, i)),
      ...reader.feed(bytes.subarray(i)),
    ];
    expect(frames).toEqual([
      { type: 2, id: 2 ** 32 - 1, ack: 2 ** 31, payload: Buffer.from("雪") },
      { type: 9, id: 0, ack: 0, payload: Buffer.alloc(0) },
    ]);
    expect(reader.buffered).toBe(0);
  }
});
it("never pauses a socket waiting for the rest of a payload", () => {
  let paused = false;
  const reader = new FrameDecoder({
    maxFramesPerTurn: 1,
    pause: () => {
      paused = true;
    },
    resume: () => {
      paused = false;
    },
  });
  const bytes = encodeFrame(1, 2, 3, "hello");
  reader.feed(Buffer.concat([bytes, bytes, bytes.subarray(0, HEADER)]));
  expect(paused).toBe(true);
  expect(reader.flush()).toHaveLength(1);
  expect(paused).toBe(false);
  expect(reader.feed(bytes.subarray(HEADER))).toHaveLength(1);
});
it("accepts fragmented payloads at the cap and rejects a corrupt length before the body", () => {
  const reader = new FrameDecoder();
  const bytes = encodeFrame(1, 1, 0, Buffer.alloc(MAX_FRAME, 42));
  for (let i = 0; i < MAX_FRAME; i += 4096) {
    reader.feed(bytes.subarray(i, i + 4096));
  }
  expect(reader.feed(bytes.subarray(MAX_FRAME))[0]?.payload.length).toBe(
    MAX_FRAME,
  );
  const header = Buffer.alloc(HEADER, 255);
  expect(() => reader.feed(header)).toThrow(/4294967295/u);
  reader.reset();
  expect(reader.buffered).toBe(0);
});
