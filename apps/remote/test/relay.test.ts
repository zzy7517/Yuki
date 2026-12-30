/*
 * The relay (`relay.ts`), run as the host runs it: `node yuki-remote-relay.cjs connect`,
 * its stdin and stdout a pipe standing for the SSH channel, the daemon a socket of the test's
 * that says what it heard. It prints the sentinel once the daemon took the socket and copies
 * both ways; with no daemon it says so in the sentinel's place and goes.
 */
import { expectPresent } from "../../../test/expect-present";
import { spawn } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  encodeFrame,
  FrameDecoder,
  FrameType,
  parseJson,
  SENTINEL,
  SENTINEL_REFUSED,
  type Frame,
} from "@yuki/remote-protocol";
import { built, until } from "./yard";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A socket standing for the daemon: what it is sent, and a way to send back. */
async function fakeDaemon(): Promise<{
  socketPath: string;
  /** Everything the relay sent so far. */
  received(): Buffer;
  frames: Frame[];
  peers: Socket[];
  send(bytes: Buffer): void;
  close(): Promise<void>;
}> {
  const dir = mkdtempSync(join(tmpdir(), "yuki-relay-"));
  dirs.push(dir);
  const socketPath = join(dir, "run", "agent-1.sock");
  mkdirSync(join(dir, "run"), { recursive: true, mode: 0o700 });
  const chunks: Buffer[] = [];
  const state = { frames: [] as Frame[], peers: [] as Socket[] };
  const decoder = new FrameDecoder();
  const server: Server = createServer((socket) => {
    state.peers.push(socket);
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      state.frames.push(...decoder.feed(chunk), ...decoder.flush());
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(socketPath, resolve);
  });
  return {
    socketPath,
    received: () => Buffer.concat(chunks),
    frames: state.frames,
    peers: state.peers,
    send: (bytes) => {
      for (const peer of state.peers) {
        peer.write(bytes);
      }
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const peer of state.peers) {
          peer.destroy();
        }
        server.close(() => {
          resolve();
        });
      }),
  };
}

/** The relay's process, its stdio the channel; `more` is for the guard's times. */
async function relay(root: string, more: string[] = []) {
  const bundle = await built();
  const child = spawn(
    process.execPath,
    [bundle.relay, "connect", "--root", root, ...more],
    {
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  let out = Buffer.alloc(0);
  let err = "";
  child.stdout.on("data", (chunk: Buffer) => {
    out = Buffer.concat([out, chunk]);
  });
  child.stderr.on("data", (chunk: Buffer) => {
    err += chunk.toString("utf8");
  });
  const exit = new Promise<{ code: number | null; signal: string | null }>(
    (resolve) => {
      child.on("exit", (code, signal) => {
        resolve({ code, signal });
      });
    },
  );
  return { child, exit, out: () => out, err: () => err };
}

describe("the relay", { timeout: 60_000 }, () => {
  it("prints the sentinel once joined, says who it is to the daemon, and copies both ways", async () => {
    const daemon = await fakeDaemon();
    const run = await relay(join(daemon.socketPath, "..", ".."));
    await until(() => run.out().length >= SENTINEL.length, "the sentinel");
    // Pin the bytes the host receives even if the bundler builds the
    // sentinel from separate strings and the protocol version at runtime.
    expect(run.out()).toEqual(Buffer.from("YUKI-REMOTE v1 READY\n"));
    // First through: the relay's hello, as a handshake frame.
    await until(() => daemon.frames.length >= 1, "the relay's hello");
    const hello = parseJson(expectPresent(daemon.frames[0]).payload);
    expect(expectPresent(daemon.frames[0]).type).toBe(FrameType.Handshake);
    expect(hello).toMatchObject({
      method: "client.hello",
      params: { kind: "relay", pid: run.child.pid },
    });
    // The host's words reach the daemon, and the daemon's the host, bytes for bytes.
    const ask = encodeFrame(
      FrameType.Regular,
      1,
      0,
      '{"jsonrpc":"2.0","id":1,"method":"ping"}',
    );
    expectPresent(run.child.stdin).write(ask.subarray(0, 5));
    expectPresent(run.child.stdin).write(ask.subarray(5));
    const answer = encodeFrame(
      FrameType.Regular,
      1,
      0,
      '{"jsonrpc":"2.0","id":1,"result":{"pong":1}}',
    );
    daemon.send(answer);
    await until(
      () => run.out().length >= SENTINEL.length + answer.length,
      "the answer through",
    );
    const got = daemon.received();
    expect(got.subarray(got.length - ask.length)).toEqual(ask);
    expect(
      run.out().subarray(SENTINEL.length, SENTINEL.length + answer.length),
    ).toEqual(answer);
    expect(run.err()).toBe("");
    // The channel's end is the relay's: it goes, and tells the daemon by ending its side.
    expectPresent(run.child.stdin).end();
    const gone = await run.exit;
    expect(gone.code).toBe(0);
    await until(
      () => daemon.peers.every((peer) => peer.destroyed || peer.readableEnded),
      "the daemon's end to close",
    );
    await daemon.close();
  });

  it("closes the channel when the daemon does, and goes quietly", async () => {
    const daemon = await fakeDaemon();
    const run = await relay(join(daemon.socketPath, "..", ".."));
    await until(() => daemon.peers.length === 1, "the relay to join");
    expectPresent(daemon.peers[0]).end();
    const gone = await run.exit;
    expect(gone.code).toBe(0);
    expect(run.out().subarray(0, SENTINEL.length).toString()).toBe(SENTINEL);
    await daemon.close();
  });

  it("says in the sentinel's place that there is no daemon, and goes with 2", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-relay-"));
    dirs.push(dir);
    const run = await relay(dir);
    const gone = await run.exit;
    expect(gone.code).toBe(2);
    expect(run.out().toString()).toBe(`${SENTINEL_REFUSED} no-daemon ENOENT\n`);
    expect(run.err()).toBe("");
  });

  it("goes when the daemon's process is gone, though its socket is still open", async () => {
    // The ends the relay watches for never came: the daemon's process died without closing its
    // end of the socket. Its pid file names a process that is gone, and the guard ends the relay.
    const daemon = await fakeDaemon();
    const root = join(daemon.socketPath, "..", "..");
    const dead = spawn(process.execPath, ["-e", "process.exit(0)"]);
    await new Promise((resolve) => {
      dead.on("exit", resolve);
    });
    writeFileSync(
      join(root, "run", "agent-1.pid"),
      `${dead.pid} 1 ${"0".repeat(64)}\n`,
    );
    const run = await relay(root, ["--guard-ms", "50"]);
    await until(() => daemon.peers.length === 1, "the relay to join");
    const gone = await run.exit;
    expect(gone.code).toBe(1);
    expect(run.err()).toContain("the daemon is gone");
    await daemon.close();
  });

  it("goes when nothing is heard from the daemon for long enough, and stays while it speaks", async () => {
    const daemon = await fakeDaemon();
    const root = join(daemon.socketPath, "..", "..");
    // A daemon that says nothing: the relay takes silence for its being gone.
    const quiet = await relay(root, ["--guard-ms", "50", "--silent-ms", "300"]);
    await until(() => daemon.peers.length === 1, "the relay to join");
    const gone = await quiet.exit;
    expect(gone.code).toBe(1);
    expect(quiet.err()).toContain("nothing heard from the daemon");
    // A daemon that keeps speaking (its keepalive, every few seconds): the relay stays.
    const speaking = await relay(root, [
      "--guard-ms",
      "50",
      "--silent-ms",
      "300",
    ]);
    await until(() => daemon.peers.length === 2, "the second relay to join");
    const beat = encodeFrame(FrameType.KeepAlive, 1, 0, "");
    const pulse = setInterval(() => {
      expectPresent(daemon.peers[1]).write(beat);
    }, 100);
    await new Promise((resolve) => {
      setTimeout(resolve, 800);
    });
    clearInterval(pulse);
    expect(speaking.child.exitCode).toBeNull();
    expectPresent(speaking.child.stdin).end();
    const stayed = await speaking.exit;
    expect(stayed.code).toBe(0);
    await daemon.close();
  });

  it("is small: a few kilobytes, and carries no runtime bundle in it", async () => {
    const bundle = await built();
    const bytes = readFileSync(bundle.relay);
    expect(bytes.length).toBeLessThan(16 * 1024);
    expect(bytes.toString()).not.toContain("botiverse");
    expect(bundle.meta.relay.bytes).toBe(bytes.length);
    const program = readFileSync(bundle.program, "utf8");
    // The program names what it bundles, and prints the notices on request.
    expect(program).toContain("@yuki/runtimes");
    expect(bundle.meta.notices.map((one) => one.name)).toContain(
      "@yuki/runtimes",
    );
    expect(bundle.meta.notices.every((one) => one.license !== "UNKNOWN")).toBe(
      true,
    );
  });
});
