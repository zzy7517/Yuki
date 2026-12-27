import { describe, expect, it } from "vitest";
import { runProgram } from "../src/run";

describe("runProgram", () => {
  it("caps verbose stderr to the trailing maxStderr bytes without killing a succeeding command", async () => {
    const res = await runProgram(
      process.execPath,
      [
        "-e",
        [
          "for (let i = 0; i < 400; i++) process.stderr.write(`ref-line-${String(i).padStart(4, '0')}-` + 'x'.repeat(80) + '\\n');",
          String.raw`process.stderr.write('TAIL_MARKER\n');`,
          "process.stdout.write('ok');",
        ].join(" "),
      ],
      { maxStderr: 1024, limitMs: 10_000 },
    );
    expect(res.code).toBe(0);
    expect(res.tooMuch).toBe(false);
    expect(res.stdout).toBe("ok");
    expect(Buffer.byteLength(res.stderr, "utf8")).toBeLessThanOrEqual(1024);
    expect(res.stderr).toContain("TAIL_MARKER");
  });

  it("preserves trailing fatal errors on non-zero exit when stderr exceeds maxStderr", async () => {
    const res = await runProgram(
      process.execPath,
      [
        "-e",
        [
          String.raw`process.stderr.write('noise\n'.repeat(500));`,
          String.raw`process.stderr.write('fatal: final error reason\n');`,
          "process.exit(128);",
        ].join(" "),
      ],
      { maxStderr: 512, limitMs: 10_000 },
    );
    expect(res.code).toBe(128);
    expect(res.tooMuch).toBe(false);
    expect(Buffer.byteLength(res.stderr, "utf8")).toBeLessThanOrEqual(512);
    expect(res.stderr).toContain("fatal: final error reason");
  });

  it("still stops the process and marks tooMuch when stdout exceeds maxStdout", async () => {
    const res = await runProgram(
      process.execPath,
      ["-e", "process.stdout.write('a'.repeat(4096));"],
      { maxStdout: 512, limitMs: 10_000 },
    );
    expect(res.tooMuch).toBe(true);
    expect(Buffer.byteLength(res.stdout, "utf8")).toBeLessThanOrEqual(512);
  });
});
