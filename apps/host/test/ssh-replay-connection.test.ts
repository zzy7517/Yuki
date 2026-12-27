import { Socket } from "node:net";
import {
  decodeAllFrames,
  encodeJson,
  ErrorCode,
  FrameDecoder,
  isJsonFrame,
  parseJson,
  PROTOCOL,
  type JsonRpcMessage,
  type JsonRpcRequest,
} from "@yuki/remote-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RemoteProgram, type RemoteSession } from "../src/ssh/remote";
import { RemoteRuntimes } from "../src/ssh/runtimes";

/** Drive real framed requests in memory and choose exactly when each reply arrives. */
class Peer {
  readonly #socket = new Socket();
  readonly #decoder = new FrameDecoder();
  readonly calls: JsonRpcRequest[] = [];

  constructor() {
    vi.spyOn(this.#socket, "write").mockImplementation(
      (chunk: unknown): boolean => {
        if (!Buffer.isBuffer(chunk)) {
          throw new TypeError("Expected a framed request");
        }
        for (const frame of decodeAllFrames(this.#decoder, chunk)) {
          if (!isJsonFrame(frame)) {
            continue;
          }
          const message = parseJson(frame.payload);
          if (!("method" in message && "id" in message)) {
            continue;
          }
          if (message.method === "hello") {
            this.send({
              jsonrpc: "2.0",
              id: message.id,
              result: {
                protocol: PROTOCOL,
                runtimes: ["demo"],
                capabilities: [],
              },
            });
          } else {
            this.calls.push(message);
          }
        }
        return true;
      },
    );
  }

  async join(
    remote: RemoteRuntimes,
    sessions: Map<string, RemoteSession>,
  ): Promise<RemoteProgram> {
    const program = await RemoteProgram.openSocket(this.#socket, {}, sessions);
    remote.joinedBy(program);
    return program;
  }

  send(message: JsonRpcMessage): void {
    this.#socket.emit("data", encodeJson(message, 0, 0));
  }

  take(): number {
    const call = this.calls.shift();
    if (call?.method !== "session.attach") {
      throw new Error("Expected an attach request");
    }
    return call.id;
  }

  attached(id: number, toSeq = -1): void {
    this.send({
      jsonrpc: "2.0",
      id,
      result: {
        hostId: "host",
        sessionId: "s",
        runtimeId: "demo",
        members: {},
        capabilities: {},
        placement: "shared",
        fromSeq: -1,
        toSeq,
        replayed: 0,
        dead: false,
        reason: null,
        bridges: [],
      },
    });
  }

  failed(id: number, code: number = ErrorCode.unknown_session): void {
    this.send({
      jsonrpc: "2.0",
      id,
      error: { code, message: "lost", data: { earliestSeq: 8 } },
    });
  }

  event(seq: number): void {
    const record = {
      sessionId: "s",
      seq,
      agentPath: [],
      receivedAt: 1,
      kind: "frame",
      body: { type: "demo", native: {}, events: [] },
    };
    this.send({
      jsonrpc: "2.0",
      method: "session.record",
      params: { sessionId: "s", seq, record },
    });
  }

  gap(earliestSeq: number): void {
    this.send({
      jsonrpc: "2.0",
      method: "session.gap",
      params: { sessionId: "s", earliestSeq },
    });
  }
}

describe("SSH replay is scoped to the active connection and attach", () => {
  const programs = new Set<RemoteProgram>();
  afterEach(() => {
    for (const program of programs) {
      program.close();
    }
    programs.clear();
    vi.restoreAllMocks();
  });

  it.each(["error", "success", "gap"])(
    "ignores late %s from the previous connection",
    async (reply) => {
      const remote = new RemoteRuntimes("m", { warn: () => undefined });
      const sessions = new Map<string, RemoteSession>();
      const old = new Peer();
      programs.add(await old.join(remote, sessions));
      const first = expect(remote.resume("s")).rejects.toBeInstanceOf(Error);
      const pending = old.take();

      const current = new Peer();
      programs.add(await current.join(remote, sessions));
      const second = remote.resume("s");
      current.event(0);
      current.attached(current.take(), 0);
      await second;
      const latest = remote.mirrorOf("s");

      if (reply === "success") {
        old.attached(pending);
      } else {
        old.failed(
          pending,
          reply === "gap" ? ErrorCode.gap : ErrorCode.unknown_session,
        );
      }
      if (reply === "gap") {
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
        if (current.calls.length > 0) {
          current.attached(current.take());
        }
      }
      await first;
      expect(remote.mirrorOf("s")).toBe(latest);
      expect(sessions.get("s")?.lastSeq).toBe(0);
      expect(current.calls).toEqual([]);
      old.send({
        jsonrpc: "2.0",
        method: "session.closed",
        params: { sessionId: "s", reason: "old" },
      });
      expect(sessions.get("s")?.dead).toBe(false);
      current.event(1);
      expect(latest?.lastSeq).toBe(1);
    },
  );

  it("preserves runtime getters on a session bound to a deterministic host id", async () => {
    const remote = new RemoteRuntimes("m", { warn: () => undefined });
    const peer = new Peer();
    programs.add(await peer.join(remote, new Map()));
    const runtime = remote.get("demo")?.forHostId("child");
    expect(runtime?.brand.name).toBe("demo");
    expect(runtime?.minVersion).toBeUndefined();
    expect(runtime?.verifiedPlatforms).toBeUndefined();
  });

  it("cancels a stalled replay upon disconnect without publishing the partial session", async () => {
    const remote = new RemoteRuntimes("m", { warn: () => undefined });
    const peer = new Peer();
    const program = await peer.join(remote, new Map());
    programs.add(program);
    const session = expect(remote.resume("s")).rejects.toBeInstanceOf(Error);
    peer.attached(peer.take(), 4);
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(program.sessions.has("s")).toBe(false);
    program.close();
    await session;
    expect(program.sessions.has("s")).toBe(false);
  });

  it("does not rewind the shared replay cursor on duplicate early records", async () => {
    const remote = new RemoteRuntimes("m", { warn: () => undefined });
    const sessions = new Map<string, RemoteSession>();
    const peer = new Peer();
    const program = await peer.join(remote, sessions);
    programs.add(program);
    const resume = remote.resume("s");
    peer.event(0);
    peer.event(1);
    peer.attached(peer.take(), 1);
    await resume;
    peer.event(0);
    expect(sessions.get("s")?.lastSeq).toBe(1);
    expect(program.attached.get("s")).toBe(1);
    const attaching = program.attach("s");
    peer.event(2);
    peer.attached(peer.take(), 2);
    await attaching;
    expect(program.attached.get("s")).toBe(2);
    expect(sessions.get("s")?.lastSeq).toBe(2);
  });

  it("keeps a repaired live stream after an earlier overlapping gap request fails", async () => {
    const remote = new RemoteRuntimes("m", { warn: () => undefined });
    const peer = new Peer();
    programs.add(await peer.join(remote, new Map()));
    const mirror = remote.hold("s");
    peer.gap(10);
    const first = peer.take();
    peer.gap(20);
    const second = peer.take();
    peer.event(20);
    peer.attached(second, 20);
    peer.failed(first);
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(mirror.lastSeq).toBe(20);
    expect(mirror.closed).toBeNull();
  });
});
