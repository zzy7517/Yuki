/*
 * Blood native remote stdio-bridge regression suite (`yuki-server remote-daemon --stdio-bridge`).
 *
 * Replaces the legacy `apps/remote/test/relay.test.ts` JS relay coverage:
 * 1. Connects over AF_UNIX, emits `YUKI-REMOTE v1 READY\n`, sends `client.hello`
 *    (`kind: "relay"`), and relays bidirectional framed JSON-RPC traffic verbatim.
 * 2. Refuses cleanly with `YUKI-REMOTE v1 REFUSED no-daemon ENOENT\n` (exit 2) when absent.
 * 3. Rejects oversized frames (> MAX_FRAME) when bridged to a real `yuki-server remote-daemon`.
 * 4. Enforces the silence watchdog (`--guard-ms` / `--silent-ms`) and stays alive on KeepAlive.
 *
 * Skips gracefully when `yuki-server` is not built locally unless `YUKI_REQUIRE_BLOOD_BIN=1`
 * or `YUKI_TEST_SERVER_BIN` is set. Uses temporary directories only; never touches `~/.yuki`.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  encodeFrame,
  FrameDecoder,
  FrameType,
  HEADER,
  MAX_FRAME,
  parseJson,
  SENTINEL,
  SENTINEL_REFUSED,
  type Frame,
} from "@yuki/remote-protocol";
import { expectPresent } from "../../../test/expect-present";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url)).replace(
  /\/$/u,
  "",
);
const bloodServerBin =
  process.env.YUKI_TEST_SERVER_BIN ??
  join(repoRoot, "native", "server", "dist", "yuki-server");
const requireBloodBin =
  process.env.YUKI_REQUIRE_BLOOD_BIN === "1" ||
  process.env.YUKI_TEST_SERVER_BIN !== undefined;
const hasBloodBin = process.platform !== "win32" && existsSync(bloodServerBin);

const dirs: string[] = [];
const children: ChildProcess[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function until(
  check: () => boolean,
  label: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${label}`);
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 15);
    });
  }
}

async function killChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => {
      resolve();
    });
  });
  child.kill("SIGTERM");
  await Promise.race([
    exited,
    new Promise<void>((resolve) => {
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
        resolve();
      }, 1500);
    }),
  ]);
}

afterEach(async () => {
  for (const child of children.splice(0)) {
    await killChild(child);
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface FakeDaemonHandle {
  readonly socketPath: string;
  readonly frames: Frame[];
  readonly peers: Socket[];
  received(): Buffer;
  send(bytes: Buffer): void;
  close(): Promise<void>;
}

async function fakeDaemon(): Promise<FakeDaemonHandle> {
  const dir = makeTempDir("yuki-blood-bridge-");
  const runDir = join(dir, "run");
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  const socketPath = join(runDir, "agent-1.sock");
  const chunks: Buffer[] = [];
  const frames: Frame[] = [];
  const peers: Socket[] = [];
  const decoder = new FrameDecoder();
  const server: Server = createServer((socket) => {
    peers.push(socket);
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      frames.push(...decoder.feed(chunk), ...decoder.flush());
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(socketPath, resolve);
  });
  return {
    socketPath,
    frames,
    peers,
    received: (): Buffer => Buffer.concat(chunks),
    send: (bytes: Buffer): void => {
      for (const peer of peers) {
        peer.write(bytes);
      }
    },
    close: async (): Promise<void> => {
      await new Promise<void>((resolve) => {
        for (const peer of peers) {
          peer.destroy();
        }
        server.close(() => {
          resolve();
        });
      });
    },
  };
}

interface BridgeProcessHandle {
  readonly child: ChildProcess;
  readonly exit: Promise<{ code: number | null; signal: string | null }>;
  out(): Buffer;
  err(): string;
}

function spawnBridge(
  socketPath: string,
  extraArgs: readonly string[] = [],
): BridgeProcessHandle {
  const child = spawn(
    bloodServerBin,
    ["remote-daemon", "--stdio-bridge", socketPath, ...extraArgs],
    {
      stdio: ["pipe", "pipe", "pipe"],
      env: { PATH: "/usr/bin:/bin", HOME: tmpdir() },
    },
  );
  children.push(child);
  let out = Buffer.alloc(0);
  let err = "";
  expectPresent(child.stdout).on("data", (chunk: Buffer) => {
    out = Buffer.concat([out, chunk]);
  });
  expectPresent(child.stderr).on("data", (chunk: Buffer) => {
    err += chunk.toString("utf8");
  });
  const exit = new Promise<{ code: number | null; signal: string | null }>(
    (resolve) => {
      child.once("exit", (code, signal) => {
        resolve({ code, signal });
      });
    },
  );
  return {
    child,
    exit,
    out: (): Buffer => out,
    err: (): string => err,
  };
}

describe("yuki-server remote-daemon --stdio-bridge", () => {
  if (requireBloodBin && !hasBloodBin) {
    it("requires compiled yuki-server binary when YUKI_REQUIRE_BLOOD_BIN=1", () => {
      throw new Error(
        `Missing compiled Blood server binary at ${bloodServerBin}`,
      );
    });
    return;
  }

  describe.runIf(hasBloodBin)(
    "live Blood stdio bridge",
    { timeout: 30_000 },
    () => {
      it("prints sentinel, sends relay client.hello handshake, and relays framed bytes both ways", async () => {
        const daemon = await fakeDaemon();
        const bridge = spawnBridge(daemon.socketPath);
        try {
          await until(
            () => bridge.out().length >= SENTINEL.length,
            "bridge READY sentinel",
          );
          expect(bridge.out().subarray(0, SENTINEL.length)).toEqual(
            Buffer.from(SENTINEL),
          );

          await until(() => daemon.frames.length > 0, "relay client.hello");
          const firstFrame = expectPresent(daemon.frames[0]);
          expect(firstFrame.type).toBe(FrameType.Handshake);
          expect(parseJson(firstFrame.payload)).toMatchObject({
            method: "client.hello",
            params: { kind: "relay", pid: bridge.child.pid },
          });

          const ask = encodeFrame(
            FrameType.Regular,
            1,
            0,
            '{"jsonrpc":"2.0","id":1,"method":"daemon.status","params":{}}',
          );
          const stdin = expectPresent(bridge.child.stdin);
          stdin.write(ask.subarray(0, 5));
          stdin.write(ask.subarray(5));

          const answer = encodeFrame(
            FrameType.Regular,
            1,
            1,
            '{"jsonrpc":"2.0","id":1,"result":{"ok":true}}',
          );
          daemon.send(answer);

          await until(
            () => bridge.out().length >= SENTINEL.length + answer.length,
            "daemon reply through bridge",
          );
          const received = daemon.received();
          expect(received.subarray(received.length - ask.length)).toEqual(ask);
          expect(
            bridge
              .out()
              .subarray(SENTINEL.length, SENTINEL.length + answer.length),
          ).toEqual(answer);
          expect(bridge.err()).toBe("");

          stdin.end();
          const gone = await bridge.exit;
          expect(gone.code).toBe(0);
        } finally {
          await daemon.close();
        }
      });

      it("prints REFUSED no-daemon ENOENT and exits 2 when socket does not exist", async () => {
        const dir = makeTempDir("yuki-blood-bridge-missing-");
        const missingSock = join(dir, "run", "agent-1.sock");
        const bridge = spawnBridge(missingSock);
        const gone = await bridge.exit;
        expect(gone.code).toBe(2);
        expect(bridge.out().toString("utf8")).toBe(
          `${SENTINEL_REFUSED} no-daemon ENOENT\n`,
        );
        expect(bridge.err()).toBe("");
      });

      it("rejects oversized frames past MAX_FRAME against a live remote-daemon", async () => {
        const root = makeTempDir("yuki-blood-bridge-oversize-");
        const sockPath = join(root, "run", "agent-1.sock");
        const daemon = spawn(
          bloodServerBin,
          [
            "remote-daemon",
            "--root",
            root,
            "--socket",
            sockPath,
            "--idle-ms",
            "60000",
          ],
          {
            stdio: ["ignore", "pipe", "pipe"],
            env: { PATH: "/usr/bin:/bin", HOME: root },
          },
        );
        children.push(daemon);
        await until(() => existsSync(sockPath), "remote-daemon socket");

        const bridge = spawnBridge(sockPath, ["--no-guard"]);
        await until(
          () => bridge.out().length >= SENTINEL.length,
          "bridge sentinel on live daemon",
        );

        // Write a 13-byte header claiming payload length = MAX_FRAME + 1.
        const lyingHeader = Buffer.alloc(HEADER);
        lyingHeader[0] = FrameType.Regular;
        lyingHeader.writeUInt32BE(2, 1);
        lyingHeader.writeUInt32BE(0, 5);
        lyingHeader.writeUInt32BE(MAX_FRAME + 1, 9);
        expectPresent(bridge.child.stdin).write(lyingHeader);

        // Daemon rejects the framing violation by closing the client socket, causing bridge to exit.
        const gone = await bridge.exit;
        expect(gone.code).toBe(0);
        // Daemon must survive the bad client without crashing and continue accepting new bridges.
        expect(daemon.exitCode).toBeNull();
        expect(daemon.signalCode).toBeNull();
        const secondBridge = spawnBridge(sockPath, ["--no-guard"]);
        await until(
          () => secondBridge.out().length >= SENTINEL.length,
          "second bridge sentinel after bad client rejection",
        );
        expect(secondBridge.out().subarray(0, SENTINEL.length)).toEqual(
          Buffer.from(SENTINEL),
        );
        expect(daemon.exitCode).toBeNull();
        expectPresent(secondBridge.child.stdin).end();
        const secondGone = await secondBridge.exit;
        expect(secondGone.code).toBe(0);
        await killChild(daemon);
      });

      it("exits when silent past --silent-ms and stays alive while receiving KeepAlive frames", async () => {
        const daemon = await fakeDaemon();
        try {
          const quiet = spawnBridge(daemon.socketPath, [
            "--guard-ms",
            "50",
            "--silent-ms",
            "250",
          ]);
          await until(() => daemon.peers.length === 1, "quiet bridge connect");
          const quietGone = await quiet.exit;
          expect(quietGone.code).toBe(1);
          expect(quiet.err()).toContain("nothing heard from the daemon");

          const speaking = spawnBridge(daemon.socketPath, [
            "--guard-ms",
            "50",
            "--silent-ms",
            "300",
          ]);
          await until(
            () => daemon.peers.length === 2,
            "speaking bridge connect",
          );
          const beat = encodeFrame(FrameType.KeepAlive, 1, 0, "");
          const peer = expectPresent(daemon.peers[1]);
          const pulse = setInterval(() => {
            peer.write(beat);
          }, 80);
          await new Promise((resolve) => {
            setTimeout(resolve, 600);
          });
          clearInterval(pulse);
          expect(speaking.child.exitCode).toBeNull();
          expectPresent(speaking.child.stdin).end();
          const stayed = await speaking.exit;
          expect(stayed.code).toBe(0);
        } finally {
          await daemon.close();
        }
      });
    },
  );
});
