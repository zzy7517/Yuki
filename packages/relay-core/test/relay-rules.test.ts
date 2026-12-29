import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, test, vi } from "vitest";
import { transport } from "@yuki/native/transport";
import { RelayCloseCode } from "@yuki/relay-contract";
import type { RelayDatabase } from "../src/ledger";
import { CLOSED, OPEN, type RawData, type RelaySocket } from "../src/socket";
import {
  resolveSpliceClose,
  spliceSockets,
  type SpliceBudget,
} from "../src/splice";
import {
  assertTransportGoldenVectors,
  runSharedEngineGoldenSuite,
  SPLICE_CLOSE_VECTORS,
  type EngineHarness,
  type MockPeer,
} from "./golden-vectors";

type Listener =
  | ["message", (data: RawData, binary: boolean) => void]
  | ["close", (code: number, reason: Buffer) => void]
  | ["error", () => void];

type OnceListener =
  | ["message", (data: RawData) => void]
  | ["close", () => void]
  | ["error", () => void];

class MemoryNodeSocket implements RelaySocket {
  readyState: number = OPEN;
  bufferedAmount = 0;
  paused = false;
  readonly sentText: string[] = [];
  readonly sentBinary: Buffer[] = [];
  closedWith: { readonly code: number; readonly reason: string } | undefined;
  readonly #messageListeners = new Set<{
    fn: (data: RawData, binary: boolean) => void;
    once: boolean;
  }>();
  readonly #closeListeners = new Set<{
    fn: (code: number, reason: Buffer) => void;
    once: boolean;
  }>();
  readonly #errorListeners = new Set<{ fn: () => void; once: boolean }>();
  readonly #closed = Promise.withResolvers<{
    readonly code: number;
    readonly reason: string;
  }>();
  readonly #textWaiters = new Set<{
    readonly index: number;
    readonly resolve: (text: string) => void;
  }>();

  get closed(): Promise<{ readonly code: number; readonly reason: string }> {
    return this.#closed.promise;
  }

  async waitForText(index: number): Promise<string> {
    const existing = this.sentText[index];
    if (existing !== undefined) {
      return existing;
    }
    const next = await new Promise<string>((resolve) => {
      this.#textWaiters.add({ index, resolve });
    });
    return next;
  }

  #pushText(text: string): void {
    const idx = this.sentText.length;
    this.sentText.push(text);
    for (const waiter of this.#textWaiters) {
      if (waiter.index === idx) {
        this.#textWaiters.delete(waiter);
        waiter.resolve(text);
      }
    }
  }

  on(...args: Listener): void {
    if (args[0] === "message") {
      this.#messageListeners.add({ fn: args[1], once: false });
    } else if (args[0] === "close") {
      this.#closeListeners.add({ fn: args[1], once: false });
    } else {
      this.#errorListeners.add({ fn: args[1], once: false });
    }
  }

  once(...args: OnceListener): void {
    if (args[0] === "message") {
      const fn = args[1];
      this.#messageListeners.add({
        fn: (data) => {
          fn(data);
        },
        once: true,
      });
    } else if (args[0] === "close") {
      const fn = args[1];
      this.#closeListeners.add({
        fn: () => {
          fn();
        },
        once: true,
      });
    } else {
      this.#errorListeners.add({ fn: args[1], once: true });
    }
  }

  send(data: string | Buffer, options?: { binary: boolean }): void {
    if (typeof data === "string") {
      this.#pushText(data);
      this.bufferedAmount += Buffer.byteLength(data, "utf8");
      return;
    }
    if (options?.binary === false) {
      this.#pushText(data.toString("utf8"));
    } else {
      this.sentBinary.push(data);
    }
    this.bufferedAmount += data.byteLength;
  }

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
  }

  close(code: number, reason: string): void {
    if (this.readyState === CLOSED) {
      return;
    }
    this.readyState = CLOSED;
    this.closedWith = { code, reason };
    this.#closed.resolve(this.closedWith);
    const buf = Buffer.from(reason, "utf8");
    for (const entry of this.#closeListeners) {
      if (entry.once) {
        this.#closeListeners.delete(entry);
      }
      entry.fn(code, buf);
    }
  }

  terminate(): void {
    this.close(1006, "terminated");
  }

  emitMessage(data: Buffer, binary: boolean): void {
    for (const entry of this.#messageListeners) {
      if (entry.once) {
        this.#messageListeners.delete(entry);
      }
      entry.fn(data, binary);
    }
  }
}

const nodeHarness: EngineHarness = {
  createDatabase(): RelayDatabase {
    const db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    return db;
  },
  createPeer(): MockPeer {
    const socket = new MemoryNodeSocket();
    return {
      socket,
      sentText: socket.sentText,
      sentBinary: socket.sentBinary,
      closed: socket.closed,
      waitForText: async (index: number) => {
        const text = await socket.waitForText(index);
        return text;
      },
      closedInfo: () => socket.closedWith,
      deliverText(text: string): void {
        socket.emitMessage(Buffer.from(text, "utf8"), false);
      },
      deliverBinary(data: Uint8Array): void {
        socket.emitMessage(Buffer.from(data), true);
      },
      drop(code = 1000, reason = "dropped"): void {
        socket.close(code, reason);
      },
    };
  },
};

afterEach(() => {
  vi.useRealTimers();
});

describe("Node transport Blood golden vectors", () => {
  test("matches every pure relay rule vector in Node Wasm", () => {
    assertTransportGoldenVectors(transport);
  });

  test("resolves splice host close reasons strictly from the auth allowlist", () => {
    for (const v of SPLICE_CLOSE_VECTORS) {
      expect(resolveSpliceClose(v.fromHost, v.code, v.reason)).toEqual(
        v.expected,
      );
    }
  });

  test("Node splice enforces queue byte/frame limits and highWater=0 equivalence", () => {
    vi.useFakeTimers();
    const budget: SpliceBudget = { usedBytes: 0, maxBytes: 1024 };
    const client = new MemoryNodeSocket();
    const host = new MemoryNodeSocket();
    let closedReason: string | undefined = undefined;

    spliceSockets(client, host, {
      lowWaterBytes: 0,
      highWaterBytes: 0,
      maxQueueBytes: 256,
      maxQueueFrames: 2,
      budget,
      onClose: (reason) => {
        closedReason = reason;
      },
    });

    // With highWater === 0, frames enqueue instead of bypassing yuki_relay_queue.
    client.emitMessage(Buffer.alloc(100), true);
    expect(host.sentBinary).toHaveLength(0);
    expect(budget.usedBytes).toBe(100);
    client.emitMessage(Buffer.alloc(100), true);
    expect(budget.usedBytes).toBe(200);
    // 3rd frame exceeds maxQueueFrames -> 4429 backpressure_limit and releases budget.
    client.emitMessage(Buffer.alloc(16), true);
    expect(closedReason).toBe("backpressure_limit");
    expect(client.closedWith?.code).toBe(RelayCloseCode.OverloadedOrWedged);
    expect(budget.usedBytes).toBe(0);
  });
});

runSharedEngineGoldenSuite("Node relay engine", nodeHarness);
