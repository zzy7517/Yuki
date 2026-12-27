import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  readCommandBytes,
  runCommand,
  streamCommandBytes,
} from "../src/commands";

describe("checkout commands", () => {
  let home = "";
  let env: NodeJS.ProcessEnv = {};

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "yuki-reposcan-command-"));
    env = { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home };
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("closes stdin, uses the supplied environment, and keeps complete exit diagnostics", async () => {
    const echo =
      "process.stdin.on('end',()=>process.stdout.write(process.env.HOME)).resume()";
    const options = { env, cwd: home, timeout: 5000 };
    const result = await runCommand(process.execPath, ["-e", echo], options);
    expect(result.stdout).toBe(home);
    const fail =
      "process.stderr.write('refused');process.stdout.write('partial');process.exitCode=1";
    await expect(
      runCommand(process.execPath, ["-e", fail], options),
    ).rejects.toMatchObject({
      code: 1,
      killed: false,
      stderr: "refused",
      stdout: "partial",
    });
  });

  const blob = ["-e", "process.stdout.write(Buffer.from([255,0,128]))"];

  it("keeps the same raw bytes for a buffered snapshot and a streamed blob", async () => {
    const expected = Buffer.from([255, 0, 128]);
    expect(
      await readCommandBytes(process.execPath, blob, { env, timeout: 5000 }),
    ).toEqual(expected);
    const chunks: Buffer[] = [];
    await streamCommandBytes(
      process.execPath,
      blob,
      { label: "blob", expectedSize: 3, timeoutMs: 5000, env },
      (chunk) => {
        chunks.push(chunk);
      },
    );
    expect(Buffer.concat(chunks)).toEqual(expected);
  });

  it.each([
    [2, "exceeded expected size"],
    [4, "size mismatch"],
  ] as const)(
    "rejects an incomplete or oversized stream of expected length %i",
    async (expectedSize, reason) => {
      await expect(
        streamCommandBytes(
          process.execPath,
          blob,
          { label: "blob", expectedSize, timeoutMs: 5000, env },
          () => undefined,
        ),
      ).rejects.toThrow(reason);
    },
  );

  it("rejects a stream when its consumer fails", async () => {
    await expect(
      streamCommandBytes(
        process.execPath,
        blob,
        { label: "blob", expectedSize: 3, timeoutMs: 5000, env },
        () => {
          throw new Error("cannot consume blob");
        },
      ),
    ).rejects.toThrow("cannot consume blob");
  });
});
