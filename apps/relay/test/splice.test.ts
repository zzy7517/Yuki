import { EventEmitter } from "node:events";
import { afterEach, describe, expect, test, vi } from "vitest";
import { WebSocket } from "ws";
import { RelayCloseCode } from "@yuki/relay-contract";
import { spliceSockets, type SpliceBudget } from "../src/splice";

class FakeSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  bufferedAmount = 0;
  paused = false;
  closedWith: { code: number; reason: string } | undefined;
  readonly sent: Buffer[] = [];

  send(data: Buffer): void {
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
    this.readyState = WebSocket.CLOSED;
  }

  terminate(): void {
    this.readyState = WebSocket.CLOSED;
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

    const handle = spliceSockets(
      client as unknown as WebSocket,
      host as unknown as WebSocket,
      {
        lowWaterBytes: 64,
        highWaterBytes: 256,
        maxQueueBytes: 4096,
        maxQueueFrames: 16,
        stallWindowMs: 1_000,
        stallMinBytesPerSec: 128,
        budget,
      },
    );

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
    let closeReason: string | undefined;

    const handle = spliceSockets(
      client as unknown as WebSocket,
      host as unknown as WebSocket,
      {
        lowWaterBytes: 64 * 1024,
        highWaterBytes: 256 * 1024,
        maxQueueBytes: 4 * 1024 * 1024,
        maxQueueFrames: 64,
        stallWindowMs: 1_000,
        stallMinBytesPerSec: 64 * 1024,
        budget,
        onClose: (reason) => {
          closeReason = reason;
        },
      },
    );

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
    let closeReason: string | undefined;

    spliceSockets(
      client as unknown as WebSocket,
      host as unknown as WebSocket,
      {
        lowWaterBytes: 64 * 1024,
        highWaterBytes: 256 * 1024,
        maxQueueBytes: 4 * 1024 * 1024,
        maxQueueFrames: 64,
        stallWindowMs: 1_000,
        stallMinBytesPerSec: 64 * 1024,
        budget,
        onClose: (reason) => {
          closeReason = reason;
        },
      },
    );

    client.emit("message", Buffer.alloc(512 * 1024), true);
    expect(client.paused).toBe(true);

    // No bytes drain over the full stall window.
    vi.advanceTimersByTime(1_050);
    expect(closeReason).toBe("wedged_relay_link");
    expect(client.closedWith?.code).toBe(RelayCloseCode.OverloadedOrWedged);
    expect(host.closedWith?.code).toBe(RelayCloseCode.OverloadedOrWedged);
  });
});
