import { createPendingAttaches } from "../src/pending-attaches";
import { transport } from "@yuki/native/transport";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, test, vi } from "vitest";
import { OPEN, CLOSED } from "../src/socket";
import { RelayCloseCode } from "@yuki/relay-contract";
import { spliceSockets, type SpliceBudget } from "../src/splice";

// The socket adapter models ws, including its EventEmitter listener semantics.
// oxlint-disable-next-line unicorn/prefer-event-target
class FakeSocket extends EventEmitter {
  readyState: number = OPEN;
  bufferedAmount = 0;
  paused = false;
  closedWith: { code: number; reason: string } | undefined = undefined;
  readonly sent: Buffer[] = [];

  send(data: Buffer | string): void {
    if (typeof data === "string") {
      throw new TypeError("Expected binary");
    }
    this.sent.push(data);
    this.bufferedAmount += data.byteLength;
  }

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
  }

  close(code: number, reason: string): void {
    this.closedWith = { code, reason };
    this.readyState = CLOSED;
  }

  terminate(): void {
    this.readyState = CLOSED;
  }
}

afterEach(() => {
  vi.useRealTimers();
});

describe("spliceSockets backpressure and idle timer behavior", () => {
  test("does not run flushTimer while idle and stops timer once backlog drains", () => {
    vi.useFakeTimers();
    const client = new FakeSocket();
    const host = new FakeSocket();
    const budget: SpliceBudget = { usedBytes: 0, maxBytes: 1024 * 1024 };

    const handle = spliceSockets(client, host, {
      lowWaterBytes: 64,
      highWaterBytes: 256,
      maxQueueBytes: 4096,
      maxQueueFrames: 16,
      stallWindowMs: 1000,
      stallMinBytesPerSec: 128,
      budget,
    });

    // Idle splice starts no polling timer.
    expect(vi.getTimerCount()).toBe(0);

    // Small frame below highWater is forwarded immediately with no timer.
    client.emit("message", Buffer.alloc(64), true);
    expect(host.sent).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);

    // Simulate network drain before large burst.
    host.bufferedAmount = 0;

    // Frame pushing bufferedAmount >= highWater pauses source and starts flushTimer.
    client.emit("message", Buffer.alloc(300), true);
    expect(client.paused).toBe(true);
    expect(vi.getTimerCount()).toBe(1);

    // Drain below lowWater -> source resumes and idle flushTimer stops.
    host.bufferedAmount = 32;
    vi.advanceTimersByTime(25);
    expect(client.paused).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    handle.close();
  });

  test("tracks actual bufferedAmount drain for a single large frame without false 4429 kill", () => {
    vi.useFakeTimers();
    const client = new FakeSocket();
    const host = new FakeSocket();
    const budget: SpliceBudget = { usedBytes: 0, maxBytes: 10 * 1024 * 1024 };
    let closeReason: string | undefined = undefined;

    const handle = spliceSockets(client, host, {
      lowWaterBytes: 64 * 1024,
      highWaterBytes: 256 * 1024,
      maxQueueBytes: 4 * 1024 * 1024,
      maxQueueFrames: 64,
      stallWindowMs: 1000,
      stallMinBytesPerSec: 64 * 1024,
      budget,
      onClose: (reason) => {
        closeReason = reason;
      },
    });

    // Single 1 MiB frame sent directly via fast path (queue.length === 0).
    client.emit("message", Buffer.alloc(1024 * 1024), true);
    expect(client.paused).toBe(true);
    expect(host.bufferedAmount).toBe(1024 * 1024);

    // Drain at ~160 KiB/s (4 KiB per 25ms tick) over 2 seconds — well above 64 KiB/s threshold.
    for (let i = 0; i < 80; i += 1) {
      host.bufferedAmount = Math.max(0, host.bufferedAmount - 4096);
      vi.advanceTimersByTime(25);
    }

    expect(closeReason).toBeUndefined();
    expect(host.closedWith).toBeUndefined();
    expect(client.closedWith).toBeUndefined();

    handle.close();
  });

  test("closes wedged link with 4429 when bufferedAmount stops draining", () => {
    vi.useFakeTimers();
    const client = new FakeSocket();
    const host = new FakeSocket();
    const budget: SpliceBudget = { usedBytes: 0, maxBytes: 10 * 1024 * 1024 };
    let closeReason: string | undefined = undefined;

    spliceSockets(client, host, {
      lowWaterBytes: 64 * 1024,
      highWaterBytes: 256 * 1024,
      maxQueueBytes: 4 * 1024 * 1024,
      maxQueueFrames: 64,
      stallWindowMs: 1000,
      stallMinBytesPerSec: 64 * 1024,
      budget,
      onClose: (reason) => {
        closeReason = reason;
      },
    });

    client.emit("message", Buffer.alloc(512 * 1024), true);
    expect(client.paused).toBe(true);

    // No bytes drain over the full stall window.
    vi.advanceTimersByTime(1050);
    expect(closeReason).toBe("wedged_relay_link");
    expect(client.closedWith?.code).toBe(RelayCloseCode.OverloadedOrWedged);
    expect(host.closedWith?.code).toBe(RelayCloseCode.OverloadedOrWedged);
  });

  test("V-24: uncongested fast-path splice is not killed when another splice fills shared budget", () => {
    vi.useFakeTimers();
    const budget: SpliceBudget = { usedBytes: 0, maxBytes: 1024 };

    const clientA = new FakeSocket();
    const hostA = new FakeSocket();
    const handleA = spliceSockets(clientA, hostA, {
      lowWaterBytes: 64,
      highWaterBytes: 256,
      maxQueueBytes: 4096,
      maxQueueFrames: 16,
      budget,
    });

    const clientB = new FakeSocket();
    const hostB = new FakeSocket();
    let closeReasonB: string | undefined = undefined;
    const handleB = spliceSockets(clientB, hostB, {
      lowWaterBytes: 64,
      highWaterBytes: 256,
      maxQueueBytes: 4096,
      maxQueueFrames: 16,
      budget,
      onClose: (reason) => {
        closeReasonB = reason;
      },
    });

    // Fill shared budget completely via congested splice A's queue.
    hostA.bufferedAmount = 256;
    clientA.emit("message", Buffer.alloc(512), true);
    clientA.emit("message", Buffer.alloc(512), true);
    expect(budget.usedBytes).toBe(1024);

    // Uncongested splice B takes the zero-queue fast path and must NOT be killed!
    clientB.emit("message", Buffer.alloc(64), true);
    expect(hostB.sent).toHaveLength(1);
    expect(closeReasonB).toBeUndefined();
    expect(clientB.closedWith).toBeUndefined();

    handleA.close();
    handleB.close();
  });

  test("V-25: paused direction credits drain before fast-path send without false 4429 wedged kill", () => {
    vi.useFakeTimers();
    const client = new FakeSocket();
    const host = new FakeSocket();
    const budget: SpliceBudget = { usedBytes: 0, maxBytes: 1024 * 1024 };
    let closeReason: string | undefined = undefined;

    const handle = spliceSockets(client, host, {
      lowWaterBytes: 64,
      highWaterBytes: 256,
      maxQueueBytes: 4096,
      maxQueueFrames: 16,
      stallWindowMs: 1000,
      stallMinBytesPerSec: 128,
      budget,
      onClose: (reason) => {
        closeReason = reason;
      },
    });

    // Pause direction at highWater (256 bytes).
    client.emit("message", Buffer.alloc(256), true);
    expect(client.paused).toBe(true);

    // Over 1.2s, TCP drains 128B down to 128 (below highWater, above lowWater -> still paused),
    // and a fast-path 128B frame arrives before each flush tick, refilling bufferedAmount to 256.
    for (let i = 0; i < 6; i += 1) {
      host.bufferedAmount = 128;
      client.emit("message", Buffer.alloc(128), true);
      expect(host.bufferedAmount).toBe(256);
      vi.advanceTimersByTime(200);
    }

    expect(closeReason).toBeUndefined();
    expect(client.closedWith).toBeUndefined();
    expect(host.closedWith).toBeUndefined();

    handle.close();
  });

  test("preserves strict FIFO order and budget accounting across partial drains and queue compaction", () => {
    vi.useFakeTimers();
    const client = new FakeSocket();
    const host = new FakeSocket();
    const budget: SpliceBudget = { usedBytes: 0, maxBytes: 1_000_000 };

    const handle = spliceSockets(client, host, {
      lowWaterBytes: 128,
      highWaterBytes: 256,
      maxQueueBytes: 1_000_000,
      maxQueueFrames: 500,
      stallWindowMs: 10_000,
      stallMinBytesPerSec: 1,
      budget,
    });

    // Force all 200 frames into the queue.
    host.bufferedAmount = 512;
    for (let i = 0; i < 200; i += 1) {
      const buf = Buffer.alloc(4);
      buf.writeUInt32BE(i, 0);
      client.emit("message", buf, true);
    }
    expect(host.sent).toHaveLength(0);
    expect(budget.usedBytes).toBe(800);

    // Drain in chunks of 64 bytes (16 frames per tick) so queueHead passes compaction threshold (64).
    for (let tick = 0; tick < 8; tick += 1) {
      host.bufferedAmount = 192; // 64 bytes below highWater (256) -> 16 frames drain per tick
      vi.advanceTimersByTime(25);
    }
    expect(host.sent).toHaveLength(128);
    expect(budget.usedBytes).toBe(72 * 4);

    // Enqueue 100 more frames while partially drained, then drain all remaining frames.
    host.bufferedAmount = 512;
    for (let i = 200; i < 300; i += 1) {
      const buf = Buffer.alloc(4);
      buf.writeUInt32BE(i, 0);
      client.emit("message", buf, true);
    }
    expect(budget.usedBytes).toBe(172 * 4);

    while (host.sent.length < 300) {
      host.bufferedAmount = 0;
      vi.advanceTimersByTime(25);
    }
    expect(host.sent).toHaveLength(300);
    expect(budget.usedBytes).toBe(0);
    for (let i = 0; i < 300; i += 1) {
      expect(host.sent[i]?.readUInt32BE(0)).toBe(i);
    }

    handle.close();
  });
});

describe("pending attachment deadlines", () => {
  test("expires before a delayed timer and never claims a successor", () => {
    vi.useFakeTimers({ now: 1000 });
    try {
      const close = vi.fn<() => void>();
      const waiting = createPendingAttaches(100, close);
      const client = new FakeSocket();
      const fields = {
        connId: "connection",
        relayHostId: "host",
        connTicketHash: "hash",
        generation: 1,
        relayEpoch: 1,
        credentialKind: "invite",
      } as const;
      waiting.add({ ...fields, clientSocket: client });
      const expiresAt = waiting.get("connection")?.expiresAt;
      expect(expiresAt).toBe(1100);
      vi.setSystemTime(1100);
      expect(
        transport.yuki_relay_attach(Date.now(), expiresAt ?? 0, 1, 1, 1, 1, 1),
      ).toBe(1);
      const second = new FakeSocket();
      waiting.add({ ...fields, clientSocket: second });
      client.emit("close");
      expect(waiting.get("connection")?.clientSocket).toBe(second);
      vi.advanceTimersByTime(101);
      expect(close).toHaveBeenCalledExactlyOnceWith(
        second,
        RelayCloseCode.HostOffline,
        "attach-timeout",
      );
      expect(waiting.countForHost("host")).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

test("only explicit Host authentication failures reach the client across a splice", () => {
  for (const [code, reason, forward] of [
    [4401, "bad_device_signature", true],
    [4401, "device_revoked", true],
    [4401, "invalid_pair_nonce", true],
    [4401, "private detail", false],
    [4410, "ssh_unreachable", false],
  ] as const) {
    const client = new FakeSocket();
    const host = new FakeSocket();
    spliceSockets(client, host, { budget: { usedBytes: 0, maxBytes: 1024 } });
    host.emit("close", code, Buffer.from(reason));
    expect(client.closedWith).toEqual(
      forward
        ? { code, reason }
        : { code: RelayCloseCode.PeerGone, reason: "peer_closed" },
    );
  }
  const client = new FakeSocket();
  const host = new FakeSocket();
  spliceSockets(client, host, { budget: { usedBytes: 0, maxBytes: 1024 } });
  client.emit("close", 4401, Buffer.from("device_revoked"));
  expect(host.closedWith?.code).toBe(RelayCloseCode.PeerGone);
});
