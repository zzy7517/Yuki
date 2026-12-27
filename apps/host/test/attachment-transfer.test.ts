import { execFile } from "node:child_process";
import { putBytes, type LinkAccess } from "../src/ssh/transfer";
import { shellQuote, spawnSshStream } from "../src/ssh/run";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

async function command(script: string) {
  return new Promise<{ code: number; stdout: string; stderr: string }>(
    (resolve, reject) => {
      execFile("sh", ["-c", script], (error, stdout, stderr) => {
        if (error !== null) {
          reject(new Error(error.message, { cause: error }));
        } else {
          resolve({ code: 0, stdout, stderr });
        }
      });
    },
  );
}

describe("putting attachments on an SSH machine", () => {
  it("does not write a remote file that is already the same size", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-put-"));
    try {
      const file = join(dir, "shot.png");
      const bytes = Buffer.from("already-there");
      writeFileSync(file, bytes);
      let writes = 0;
      const link: LinkAccess = {
        command,
        async stream() {
          writes += 1;
          throw new Error("the file was written again");
        },
        deploying() {},
        note() {},
      };
      expect(await putBytes(link, shellQuote(file), bytes)).toBe(file);
      expect(writes).toBe(0);
      expect(readFileSync(file)).toEqual(bytes);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("waits no longer than a transfer's time for a machine that stops taking the file: the file is not handed over", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-put-"));
    // An ssh whose machine stopped taking the file: its stream never ends until it is stopped.
    const standing = spawnSshStream(process.execPath, [
      "-e",
      "setInterval(() => undefined, 1000)",
    ]);
    try {
      const file = join(dir, "shot.png");
      const link: LinkAccess = {
        command,
        stream: async () => standing,
        deploying() {},
        note() {},
        // The fifteen minutes a transfer has, short for the test.
        transferMs: 50,
      };
      const put = await Promise.race([
        putBytes(link, shellQuote(file), Buffer.from("going nowhere")),
        new Promise((resolve) => {
          setTimeout(() => {
            resolve("still waiting");
          }, 2000);
        }),
      ]);
      expect(put).toBeUndefined();
      expect(standing.ended()).toBe(true);
    } finally {
      if (!standing.ended()) {
        standing.kill();
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
