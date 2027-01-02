import { describe, it, expect } from "vitest";
import { createBoundedLineReader, jsonRpcIdsOf } from "../src/jsonrpc-bridge";

describe("bounded JSON-RPC input", () => {
  it("accepts a line exactly at the byte limit across every CRLF and UTF-8 split", () => {
    const line = JSON.stringify({ id: "消息" });
    const stream = Buffer.from([line, line, line].join("\r\n"));
    for (let split = 1; split < stream.length; split++) {
      const lines: string[] = [];
      const overflows: number[] = [];
      const reader = createBoundedLineReader({
        maxLineBytes: Buffer.byteLength(line),
        onLine: (value) => {
          lines.push(value);
        },
        onOverflow: (value) => {
          overflows.push(value);
        },
      });
      for (const chunk of [stream.subarray(0, split), stream.subarray(split)]) {
        reader.push(chunk);
      }
      reader.flush();
      expect(overflows).toEqual([]);
      expect(lines).toEqual([line, line, line]);
    }
  });

  it("counts an embedded carriage return, then remains stopped until reset", () => {
    const lines: string[] = [];
    const overflows: number[] = [];
    const reader = createBoundedLineReader({
      maxLineBytes: 4,
      onLine: (value) => {
        lines.push(value);
      },
      onOverflow: (size) => {
        overflows.push(size);
      },
    });
    reader.push(Buffer.from("1234\r"));
    expect(overflows).toEqual([]);
    reader.push(Buffer.from("x\n"));
    expect(overflows).toEqual([6]);
    reader.push(Buffer.from("ok\n"));
    reader.flush();
    expect(overflows).toEqual([6]);
    expect(lines).toEqual([]);
    reader.reset();
    reader.push(Buffer.from("ok\n"));
    expect(lines).toEqual(["ok"]);
  });

  it("enforces maxLineBytes and preserves a lone trailing CR at EOF on flush()", () => {
    // 4-byte limit + "1234\r" with EOF (no LF): actual line is 5 bytes > 4 -> overflow!
    const overLines: string[] = [];
    const overflows: number[] = [];
    const overReader = createBoundedLineReader({
      maxLineBytes: 4,
      onLine: (value) => {
        overLines.push(value);
      },
      onOverflow: (size) => {
        overflows.push(size);
      },
    });
    overReader.push(Buffer.from("1234\r"));
    overReader.flush();
    expect(overLines).toEqual([]);
    expect(overflows).toEqual([5]);

    // Within limit, a lone CR without LF at EOF is preserved rather than silently truncated.
    const okLines: string[] = [];
    const okReader = createBoundedLineReader({
      maxLineBytes: 10,
      onLine: (value) => {
        okLines.push(value);
      },
      onOverflow: () => {},
    });
    okReader.push(Buffer.from("abc\r"));
    okReader.flush();
    expect(okLines).toEqual(["abc\r"]);
  });

  it("keeps only string or numeric request IDs in a mixed batch", () => {
    expect(
      jsonRpcIdsOf(
        JSON.stringify([
          null,
          3,
          { id: true },
          { id: 0 },
          { id: "abc" },
          { method: "changed" },
        ]),
      ),
    ).toEqual([0, "abc"]);
    expect(jsonRpcIdsOf("{")).toEqual([]);
  });
});
