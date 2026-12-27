import { expectPresent } from "../../../test/expect-present";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { depsRoot } from "@yuki/reposcan";
import { runDaemon } from "../src/daemon/daemon";
import {
  decodeAllFrames,
  encodeJson,
  FrameDecoder,
  FrameType,
  parseJson,
} from "@yuki/remote-protocol";
import { paths } from "../src/self";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("remote daemon DepsTidy integration", () => {
  it("automatically evicts kept .deps entries older than 30 days while keeping fresh entries", async () => {
    const root = mkdtempSync(join(tmpdir(), "yuki-remote-depstidy-"));
    dirs.push(root);
    const at = paths(root);
    const cache = depsRoot(at.worktrees);

    const staleDir = join(cache, "proj-1", "stale-key");
    const freshDir = join(cache, "proj-1", "fresh-key");
    mkdirSync(staleDir, { recursive: true });
    mkdirSync(freshDir, { recursive: true });
    writeFileSync(join(staleDir, ".yuki-deps.json"), "{}\n");
    writeFileSync(join(freshDir, ".yuki-deps.json"), "{}\n");

    const eightyDaysAgo = new Date(Date.now() - 80 * 24 * 60 * 60 * 1000);
    utimesSync(join(staleDir, ".yuki-deps.json"), eightyDaysAgo, eightyDaysAgo);

    const daemonPromise = runDaemon({
      paths: at,
      loginShell: false,
      idleMs: 60_000,
      depsTidyIntervalMs: 50,
    });

    let socket: ReturnType<typeof createConnection> | undefined;
    for (let i = 0; i < 40; i += 1) {
      try {
        socket = await new Promise((resolve, reject) => {
          const s = createConnection(at.socket);
          s.once("connect", () => {
            resolve(s);
          });
          s.once("error", reject);
        });
        break;
      } catch {
        await new Promise((resolve) => {
          setTimeout(resolve, 25);
        });
      }
    }
    expect(socket).toBeDefined();

    try {
      for (let i = 0; i < 40 && existsSync(staleDir); i += 1) {
        await new Promise((resolve) => {
          setTimeout(resolve, 25);
        });
      }
      expect(existsSync(staleDir)).toBe(false);
      expect(existsSync(freshDir)).toBe(true);

      const decoder = new FrameDecoder();
      const stopped = new Promise<void>((resolve) => {
        expectPresent(socket).on("data", (chunk: Buffer) => {
          for (const frame of decodeAllFrames(decoder, chunk)) {
            if (frame.type !== FrameType.Regular) {
              continue;
            }
            const msg = parseJson(frame.payload);
            if (!("method" in msg) && msg.id === 1) {
              resolve();
            }
          }
        });
      });
      expectPresent(socket).write(
        encodeJson(
          {
            jsonrpc: "2.0",
            id: 1,
            method: "daemon.stop",
            params: { force: true },
          },
          1,
          0,
        ),
      );
      await stopped;
    } finally {
      socket?.destroy();
      await daemonPromise;
    }
  });
});
