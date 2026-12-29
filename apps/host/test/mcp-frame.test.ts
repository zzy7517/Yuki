import { afterEach, describe, expect, it, vi } from "vitest";
import { FrameReader, encodeFrame } from "@yuki/machine-library/mcp/frame";
import { scanMcpFrame, type McpFrameEvent } from "@yuki/native";

afterEach(() => {
  vi.restoreAllMocks();
});

function pushInChunks(
  reader: FrameReader,
  wire: Buffer,
  chunkSize: number,
): unknown[] {
  const out: unknown[] = [];
  for (let offset = 0; offset < wire.length; offset += chunkSize) {
    out.push(...reader.push(wire.subarray(offset, offset + chunkSize)));
  }
  return out;
}

describe("MCP FrameReader pure framing & postmortem 092 boundaries", () => {
  it("decodes multiple Content-Length, line-delimited, and mixed frames from a single chunk", () => {
    const reader = new FrameReader();
    const first = { jsonrpc: "2.0", id: 1, result: { ok: true } };
    const second = { jsonrpc: "2.0", id: 2, result: { mode: "line" } };
    const third = { jsonrpc: "2.0", id: 3, result: { items: [1, 2, 3] } };
    const fourth = { jsonrpc: "2.0", id: 4, result: { lf: true } };

    const thirdJson = JSON.stringify(third);
    const thirdBytes = Buffer.byteLength(thirdJson);
    const fourthJson = JSON.stringify(fourth);
    const fourthBytes = Buffer.byteLength(fourthJson);
    const stream = `  \r\n\t${encodeFrame(first)}\r\n${JSON.stringify(second)}\r\nContent-Type: application/vscode-jsonrpc; charset=utf-8\r\ncontent-length:   ${String(thirdBytes)}  \r\n\r\n${thirdJson}Content-Length:${String(fourthBytes)}\n\n${fourthJson}`;

    expect(reader.push(stream)).toEqual([first, second, third, fourth]);
    expect(reader.push(Buffer.alloc(0))).toEqual([]);
  });

  it("handles cross-chunk CRLF splits at every byte offset for both line-delimited and Content-Length frames", () => {
    const lineMsg = { jsonrpc: "2.0", id: 10, text: "消息-line" };
    const headedMsg = { jsonrpc: "2.0", id: 11, text: "消息-headed" };
    const mixedHeaderMsg = { jsonrpc: "2.0", id: 12, text: "mixed-eol" };
    const mixedBody = JSON.stringify(mixedHeaderMsg);

    const mixedBodyBytes = Buffer.byteLength(mixedBody);
    const stream = Buffer.concat([
      Buffer.from(`${JSON.stringify(lineMsg)}\r\n`, "utf8"),
      Buffer.from(encodeFrame(headedMsg), "utf8"),
      Buffer.from(
        `Content-Length: ${String(mixedBodyBytes)}\r\n\n${mixedBody}`,
        "utf8",
      ),
    ]);

    for (let split = 1; split < stream.length; split += 1) {
      const reader = new FrameReader();
      const got = [
        ...reader.push(stream.subarray(0, split)),
        ...reader.push(stream.subarray(split)),
      ];
      expect(got).toEqual([lineMsg, headedMsg, mixedHeaderMsg]);
    }

    // 1-byte chunks force splits inside header names, digits, CRLFCRLF, and multi-byte UTF-8.
    expect(pushInChunks(new FrameReader(), stream, 1)).toEqual([
      lineMsg,
      headedMsg,
      mixedHeaderMsg,
    ]);
  });

  it("strips only a single trailing CR before LF across chunks and preserves embedded CR in line payloads", () => {
    // Split right between CR and LF on a line-delimited message.
    const u32 = new Uint32Array(8);
    const f64 = new Float64Array(6);
    const events: McpFrameEvent[] = [];
    const partA = Buffer.from('{"id":1}\r', "utf8");
    const partB = Buffer.from("\n", "utf8");
    scanMcpFrame(partA, u32, f64, (event) => {
      events.push(event);
    });
    scanMcpFrame(partB, u32, f64, (event) => {
      events.push(event);
    });
    expect(events).toEqual([
      { kind: "payload-slice", start: 0, end: 9 },
      { kind: "frame-complete", byteLength: 8 },
    ]);

    // Embedded CR followed by another byte before LF is NOT stripped (postmortem 092).
    const embeddedU32 = new Uint32Array(8);
    const embeddedF64 = new Float64Array(6);
    const embeddedEvents: McpFrameEvent[] = [];
    scanMcpFrame(
      Buffer.from('{"a":"x\r', "utf8"),
      embeddedU32,
      embeddedF64,
      (event) => {
        embeddedEvents.push(event);
      },
    );
    scanMcpFrame(
      Buffer.from('y"}\r\n', "utf8"),
      embeddedU32,
      embeddedF64,
      (event) => {
        embeddedEvents.push(event);
      },
    );
    expect(embeddedEvents).toEqual([
      { kind: "payload-slice", start: 0, end: 8 },
      { kind: "payload-slice", start: 0, end: 4 },
      { kind: "frame-complete", byteLength: 11 },
    ]);

    // Double trailing CR (\r\r\n) strips only the final CR.
    const doubleCrU32 = new Uint32Array(8);
    const doubleCrF64 = new Float64Array(6);
    const doubleCrEvents: McpFrameEvent[] = [];
    scanMcpFrame(
      Buffer.from('{"id":1}\r\r', "utf8"),
      doubleCrU32,
      doubleCrF64,
      (event) => {
        doubleCrEvents.push(event);
      },
    );
    scanMcpFrame(
      Buffer.from("\n", "utf8"),
      doubleCrU32,
      doubleCrF64,
      (event) => {
        doubleCrEvents.push(event);
      },
    );
    expect(doubleCrEvents).toEqual([
      { kind: "payload-slice", start: 0, end: 10 },
      { kind: "frame-complete", byteLength: 9 },
    ]);
  });

  it("counts Content-Length strictly in UTF-8 bytes and decodes split multi-byte non-ASCII bodies", () => {
    const payload = {
      jsonrpc: "2.0",
      id: 42,
      result: {
        cjk: "中文内容测试",
        emoji: "🚀🧪雪",
        accented: "café naïve",
      },
    };
    const json = JSON.stringify(payload);
    // Ensure UTF-8 byte length differs materially from UTF-16 code unit length.
    expect(Buffer.byteLength(json, "utf8")).toBeGreaterThan(json.length);

    const headed = Buffer.from(encodeFrame(payload), "utf8");
    const lineDelimited = Buffer.from(`${json}\r\n`, "utf8");

    expect(pushInChunks(new FrameReader(), headed, 3)).toEqual([payload]);
    expect(pushInChunks(new FrameReader(), lineDelimited, 3)).toEqual([
      payload,
    ]);
  });

  it("discards malformed headers and recovers for valid frames in the same or next chunk", () => {
    const validAfter = { jsonrpc: "2.0", id: 99, ok: true };
    const validWire = encodeFrame(validAfter);

    const malformedHeaders = [
      "X-Noise: hello\r\n\r\n",
      "Content-Length: abc\r\n\r\n",
      "Content-Length: -5\r\n\r\n",
      "Content-Length: \r\n\r\n",
      "Content-Length: 12px\r\n\r\n",
      "X-Content-Length: 10\r\n\r\n",
      "Content-Length: 8\r\nContent-Length: 12\r\n\r\n",
      "Content-Length: 99999999999999999999999\r\n\r\n",
      "Content-Length: 10\r\r\n\r\n",
    ];

    for (const badHeader of malformedHeaders) {
      // Pure scanner explicitly signals malformed-header reset.
      const u32 = new Uint32Array(8);
      const f64 = new Float64Array(6);
      const events: McpFrameEvent[] = [];
      scanMcpFrame(Buffer.from(badHeader, "utf8"), u32, f64, (event) => {
        events.push(event);
      });
      expect(events).toEqual([{ kind: "malformed-header" }]);
      expect(u32[1]).toBe(0);

      // Same-chunk recovery: bad header followed immediately by valid frame.
      const sameChunkReader = new FrameReader();
      expect(sameChunkReader.push(badHeader + validWire)).toEqual([validAfter]);

      // Cross-chunk recovery: bad header alone returns [], next chunk decodes normally.
      const splitReader = new FrameReader();
      expect(splitReader.push(badHeader)).toEqual([]);
      expect(splitReader.push(validWire)).toEqual([validAfter]);
    }
  });

  it("propagates JSON SyntaxError on invalid bodies and retains trailing frames in the same chunk", () => {
    const reader = new FrameReader();
    expect(() => reader.push("Content-Length: 0\r\n\r\n")).toThrow(SyntaxError);
    expect(reader.push(encodeFrame({ id: 1 }))).toEqual([{ id: 1 }]);

    expect(() => reader.push('{"broken":\n')).toThrow(SyntaxError);
    expect(reader.push('{"recovered":true}\n')).toEqual([{ recovered: true }]);

    // Line-delimited multi-frame chunk: Frame 1 throws, Frame 2 stays buffered for the next push.
    const lineReader = new FrameReader();
    expect(() => lineReader.push('{"bad"\n{"good":1}\n')).toThrow(SyntaxError);
    expect(lineReader.push('{"rec":1}\n')).toEqual([{ good: 1 }, { rec: 1 }]);

    // Content-Length multi-frame chunk: Frame 1 throws, Frame 2 stays buffered and drains on empty or next push.
    const headedReader = new FrameReader();
    expect(() =>
      headedReader.push(
        'Content-Length: 5\r\n\r\n{bad}Content-Length: 8\r\n\r\n{"id":2}',
      ),
    ).toThrow(SyntaxError);
    expect(headedReader.push("")).toEqual([{ id: 2 }]);

    // Split trailing frame after throwing Frame 1 stays cleanly aligned across the next chunk.
    const splitReader = new FrameReader();
    expect(() =>
      splitReader.push(
        'Content-Length: 5\r\n\r\n{bad}Content-Length: 8\r\n\r\n{"id"',
      ),
    ).toThrow(SyntaxError);
    expect(splitReader.push(":2}")).toEqual([{ id: 2 }]);

    // Zero-length body followed by another frame in the same chunk retains the trailing frame.
    const zeroBodyReader = new FrameReader();
    expect(() =>
      zeroBodyReader.push('Content-Length: 0\r\n\r\n{"ok":1}\n'),
    ).toThrow(SyntaxError);
    expect(zeroBodyReader.push('{"rec":2}\n')).toEqual([{ ok: 1 }, { rec: 2 }]);

    // Two consecutive bad frames in one chunk still preserve the newly pushed chunk behind the tail.
    const doubleBadReader = new FrameReader();
    expect(() =>
      doubleBadReader.push('{"bad1"\n{"bad2"\n{"good":1}\n'),
    ).toThrow(SyntaxError);
    expect(() => doubleBadReader.push('{"next":2}\n')).toThrow(SyntaxError);
    expect(doubleBadReader.push("")).toEqual([{ good: 1 }, { next: 2 }]);
  });

  it("rejects corrupted non-finite, negative, or fractional body remaining state immediately", () => {
    for (const remaining of [
      Number.NaN,
      Number.NEGATIVE_INFINITY,
      Number.POSITIVE_INFINITY,
      -5,
      0.5,
    ]) {
      const su = new Uint32Array([0, 3, 0, 0, 0, 0, 0, 0]);
      const sf = new Float64Array([0, 0, 0, 0, 5, remaining]);
      expect(() => {
        scanMcpFrame(Buffer.from("hello"), su, sf, () => {});
      }).toThrow(RangeError);
    }
  });

  it("measures cumulative bytes copied for a 1 MiB message split into 4 KiB chunks (linear 1x copy, not quadratic)", () => {
    const bodyBytes = 1024 * 1024;
    const prefix = '{"jsonrpc":"2.0","id":1,"result":{"blob":"';
    const suffix = '"}}';
    const padLength =
      bodyBytes - Buffer.byteLength(prefix) - Buffer.byteLength(suffix);
    const payload = {
      jsonrpc: "2.0",
      id: 1,
      result: { blob: "a".repeat(padLength) },
    };
    expect(Buffer.byteLength(JSON.stringify(payload), "utf8")).toBe(bodyBytes);

    const wire = Buffer.from(encodeFrame(payload), "utf8");
    const chunkSize = 4096;

    const origConcat = Buffer.concat.bind(Buffer);
    let concatCalls = 0;
    let concatCopiedBytes = 0;
    vi.spyOn(Buffer, "concat").mockImplementation((list, totalLength) => {
      concatCalls += 1;
      const copied =
        totalLength ?? list.reduce((sum, item) => sum + item.length, 0);
      concatCopiedBytes += copied;
      return origConcat(list, totalLength);
    });

    const origAlloc = Buffer.alloc.bind(Buffer);
    let extraAllocBytes = 0;
    vi.spyOn(Buffer, "alloc").mockImplementation((size, fill, encoding) => {
      extraAllocBytes += size;
      return origAlloc(size, fill, encoding);
    });

    const origAllocUnsafe = Buffer.allocUnsafe.bind(Buffer);
    vi.spyOn(Buffer, "allocUnsafe").mockImplementation((size) => {
      extraAllocBytes += size;
      return origAllocUnsafe(size);
    });

    // 1) 1 MiB Content-Length frame split into 4 KiB chunks -> exactly 1 concat of 1 MiB.
    const headedReader = new FrameReader();
    const headedFrames = pushInChunks(headedReader, wire, chunkSize);
    expect(headedFrames).toEqual([payload]);
    expect(concatCalls).toBe(1);
    expect(concatCopiedBytes).toBe(bodyBytes);
    expect(extraAllocBytes).toBe(0);

    // 2) Single-chunk 1 MiB Content-Length frame -> zero copies (subarray view only).
    concatCalls = 0;
    concatCopiedBytes = 0;
    extraAllocBytes = 0;
    expect(new FrameReader().push(wire)).toEqual([payload]);
    expect(concatCalls).toBe(0);
    expect(concatCopiedBytes).toBe(0);
    expect(extraAllocBytes).toBe(0);

    // 3) 1 MiB line-delimited frame split into 4 KiB chunks -> exactly 1 concat of 1 MiB.
    const lineWire = Buffer.from(`${JSON.stringify(payload)}\r\n`, "utf8");
    concatCalls = 0;
    concatCopiedBytes = 0;
    extraAllocBytes = 0;
    expect(pushInChunks(new FrameReader(), lineWire, chunkSize)).toEqual([
      payload,
    ]);
    expect(concatCalls).toBe(1);
    expect(concatCopiedBytes).toBe(bodyBytes);
    expect(extraAllocBytes).toBe(0);
  });
});
