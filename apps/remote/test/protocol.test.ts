/*
 * The framing of the host's connection to the remote program: a 13-byte header and a payload,
 * read as it comes, and the sentinel the relay prints first.
 */
import { REMOTE_MAX_FRAME_BYTES } from "@yuki/client-contracts";
import { describe, expect, it } from "vitest";
import {
  encodeFrame,
  encodeJson,
  ErrorCode,
  FrameDecoder,
  FrameType,
  HEADER,
  MAX_FRAME,
  MAX_PREAMBLE,
  MAX_RETAINED,
  parseJson,
  SENTINEL,
  SentinelReader,
  type JsonRpcMessage,
} from "../src/protocol";

const frame = (type: number, id: number, ack: number, text: string): Buffer =>
  encodeFrame(type, id, ack, text);

describe("frames", () => {
  it("are a 13-byte header and the payload: type, the sender's count, its ack, the length", () => {
    const bytes = frame(FrameType.Regular, 7, 42, "hello");
    expect(bytes.length).toBe(HEADER + 5);
    expect([...bytes.subarray(0, HEADER)]).toEqual([
      1, 0, 0, 0, 7, 0, 0, 0, 42, 0, 0, 0, 5,
    ]);
    expect(bytes.subarray(HEADER).toString()).toBe("hello");
  });

  it("are read as they come, however they are cut", () => {
    const decoder = new FrameDecoder();
    const first = frame(FrameType.Regular, 1, 0, "one");
    const second = frame(FrameType.KeepAlive, 2, 5, "");
    const third = frame(
      FrameType.Regular,
      3,
      1,
      '{"jsonrpc":"2.0","id":9,"result":{"ok":true}}',
    );
    const all = Buffer.concat([first, second, third]);
    const cut = Math.floor(first.length / 2);
    expect(decoder.feed(all.subarray(0, cut))).toEqual([]);
    const got = [
      ...decoder.feed(all.subarray(cut, first.length + second.length + 3)),
      ...decoder.feed(all.subarray(first.length + second.length + 3)),
    ];
    expect(got.map((one) => [one.type, one.id, one.ack])).toEqual([
      [FrameType.Regular, 1, 0],
      [FrameType.KeepAlive, 2, 5],
      [FrameType.Regular, 3, 1],
    ]);
    expect(got[2]?.payload.toString()).toContain('"ok":true');
    expect((parseJson(got[2]!.payload) as JsonRpcMessage).jsonrpc).toBe("2.0");
    expect(decoder.hasPending).toBe(false);
    expect(decoder.buffered).toBe(0);
  });

  it("are too large past the cap, on both ends", () => {
    expect(() =>
      encodeFrame(FrameType.Regular, 1, 0, "x".repeat(MAX_FRAME + 1)),
    ).toThrow(/too large/);
    const decoder = new FrameDecoder();
    const lying = Buffer.alloc(HEADER);
    lying[0] = 1;
    lying.writeUInt32BE(MAX_FRAME + 1, 9);
    expect(() => decoder.feed(lying)).toThrow(/too large/);
    // And what is held back for a paused reader is bounded: past what may be retained, the connection is bad.
    const held = new FrameDecoder({ maxFramesPerTurn: 1 });
    const first = frame(FrameType.Regular, 1, 0, "first");
    expect(
      held.feed(
        Buffer.concat([first, Buffer.alloc(MAX_RETAINED - first.length)]),
      ),
    ).toHaveLength(1);
    expect(held.buffered).toBe(MAX_RETAINED - first.length);
    expect(() => held.feed(Buffer.alloc(first.length + 1))).toThrow(/retained/);
  });

  it("are handed out a turn at a time, with a pause and a resume", () => {
    let paused = 0;
    let resumed = 0;
    const decoder = new FrameDecoder({
      maxFramesPerTurn: 2,
      pause: () => (paused += 1),
      resume: () => (resumed += 1),
    });
    const many = Buffer.concat([
      frame(1, 1, 0, "a"),
      frame(1, 2, 0, "b"),
      frame(1, 3, 0, "c"),
      frame(1, 4, 0, "d"),
    ]);
    const turn = decoder.feed(many);
    expect(turn.map((one) => one.id)).toEqual([1, 2]);
    expect(paused).toBe(1);
    expect(decoder.hasPending).toBe(true);
    // Nothing more comes in: what is held is flushed, and the source is let go of when drained.
    expect(decoder.flush().map((one) => one.id)).toEqual([3, 4]);
    expect(resumed).toBe(1);
    expect(decoder.hasPending).toBe(false);
  });

  it("carry one JSON-RPC message as the length says, and nothing past a null is read", () => {
    const bytes = encodeJson(
      { jsonrpc: "2.0", id: 3, method: "ping", params: {} },
      9,
      0,
    );
    const [one] = new FrameDecoder().feed(bytes);
    expect(parseJson(one!.payload)).toEqual({
      jsonrpc: "2.0",
      id: 3,
      method: "ping",
      params: {},
    });
    expect(() => parseJson(Buffer.from('{"jsonrpc":"1.0"}'))).toThrow(
      /not JSON-RPC/,
    );
  });

  it("have codes of their own from -32001", () => {
    expect(ErrorCode.gap).toBeLessThan(-32000);
    expect(Object.keys(ErrorCode)).toContain("busy");
  });
});

describe("the sentinel", () => {
  it("is found after the noise a login script prints, and what follows it is the stream", () => {
    const reader = new SentinelReader();
    const rest = frame(FrameType.Regular, 1, 0, "after");
    expect(
      reader.feed(Buffer.from("Welcome to the lab\nLast login: yesterday\n")),
    ).toMatchObject({ kind: "waiting" });
    expect(reader.feed(Buffer.concat([Buffer.from(SENTINEL), rest]))).toEqual({
      kind: "ready",
      rest,
      preamble: "Welcome to the lab\nLast login: yesterday\n",
    });
    expect(reader.done).toBe(true);
    // Past it, everything is the stream's.
    expect(reader.feed(Buffer.from("more"))).toMatchObject({
      kind: "ready",
      rest: Buffer.from("more"),
    });
  });

  it("is a refusal when the relay says so in its own words, and when nothing like it ever comes", () => {
    const reader = new SentinelReader();
    expect(
      reader.feed(
        Buffer.from("Welcome\nYUKI-REMOTE v1 REFUSED no-daemon ENOENT\n"),
      ),
    ).toEqual({
      kind: "refused",
      line: "no-daemon ENOENT",
      preamble: "Welcome\n",
    });
    expect(reader.done).toBe(true);
    // Noise without end, with or without newlines, is given up on past what may be read.
    const quiet = new SentinelReader();
    expect(quiet.feed(Buffer.alloc(MAX_PREAMBLE + 1, 65))).toMatchObject({
      kind: "refused",
    });
    const lines = new SentinelReader();
    expect(
      lines.feed(Buffer.from(`${"line\n".repeat(MAX_PREAMBLE / 5 + 1)}`)),
    ).toMatchObject({ kind: "refused" });
  });

  it("matches the client-contracts remote frame byte ceiling", () => {
    expect(MAX_FRAME).toBe(REMOTE_MAX_FRAME_BYTES);
  });
});
