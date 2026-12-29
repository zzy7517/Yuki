import { DatabaseSync } from "node:sqlite";
import { inflateRawSync } from "node:zlib";
import type {
  CloseEvent as CfCloseEvent,
  Event as CfEvent,
  EventListenerOrEventListenerObject,
  MessageEvent as CfMessageEvent,
  WebAssembly as WorkerWasm,
  WebSocket as CfWebSocket,
  WebSocketEventMap,
} from "@cloudflare/workers-types/latest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { transport } from "@yuki/native/transport";
import { transport as encodedTransport } from "../../../packages/native/src/transport.gen.mjs";
import { RELAY_LIMITS, RelayCloseCode } from "@yuki/relay-contract";
import type { RelayDatabase } from "@yuki/relay-core";
import {
  assertTransportGoldenVectors,
  runSharedEngineGoldenSuite,
  type EngineHarness,
  type MockPeer,
  type TransportApi,
} from "../../../packages/relay-core/test/golden-vectors";
import { WorkerSocket } from "../src/socket";
import { relayRoute } from "../src/worker";

const hostId = "x7YSja_DgqVk1-Uf";
const connId = `${hostId}.0123456789abcdef`;

declare const WebAssembly: {
  readonly Module: {
    new (bytes: Uint8Array): WorkerWasm.Module;
    imports(moduleObject: WorkerWasm.Module): readonly unknown[];
  };
  readonly Instance: new (
    moduleObject: WorkerWasm.Module,
  ) => WorkerWasm.Instance;
};

function isNumericExport(
  value: unknown,
): value is (...args: number[]) => number {
  return typeof value === "function";
}

function isInitializer(value: unknown): value is () => void {
  return typeof value === "function";
}

function pickExport(
  exports: WorkerWasm.Exports,
  name: keyof TransportApi,
): (...args: number[]) => number {
  const candidate = exports[name];
  if (!isNumericExport(candidate)) {
    throw new TypeError(`Missing Wasm export ${name}`);
  }
  return candidate;
}

function loadWorkerWasmTransport(): TransportApi {
  const bytes = inflateRawSync(Buffer.from(encodedTransport, "base64"));
  const compiled = new WebAssembly.Module(bytes);
  expect(WebAssembly.Module.imports(compiled)).toEqual([]);
  const instance = new WebAssembly.Instance(compiled);
  const ctor: unknown = Object.getOwnPropertyDescriptor(
    instance.exports,
    "__wasm_call_ctors",
  )?.value;
  if (isInitializer(ctor)) {
    ctor();
  }
  const ex = instance.exports;
  return {
    yuki_pair_deadline: pickExport(ex, "yuki_pair_deadline"),
    yuki_relay_invite: pickExport(ex, "yuki_relay_invite"),
    yuki_route: pickExport(ex, "yuki_route"),
    yuki_retry: pickExport(ex, "yuki_retry"),
    yuki_relay_tick: pickExport(ex, "yuki_relay_tick"),
    yuki_relay_control: pickExport(ex, "yuki_relay_control"),
    yuki_relay_admit: pickExport(ex, "yuki_relay_admit"),
    yuki_relay_attach: pickExport(ex, "yuki_relay_attach"),
    yuki_relay_queue: pickExport(ex, "yuki_relay_queue"),
    yuki_relay_flow: pickExport(ex, "yuki_relay_flow"),
    yuki_relay_credit: pickExport(ex, "yuki_relay_credit"),
  };
}

class StubWorkerEvent implements CfCloseEvent, CfMessageEvent {
  readonly type: string;
  readonly code: number;
  readonly reason: string;
  readonly wasClean = true;
  readonly data: string | ArrayBuffer;
  readonly origin = "";
  readonly lastEventId = "";
  readonly source = null;
  readonly ports: CfMessageEvent["ports"] = [];
  readonly bubbles = false;
  readonly cancelBubble = false;
  readonly cancelable = false;
  readonly composed = false;
  readonly currentTarget = undefined;
  readonly defaultPrevented = false;
  readonly eventPhase = 0;
  readonly isTrusted = true;
  readonly returnValue = true;
  readonly srcElement = undefined;
  readonly target = undefined;
  readonly timeStamp = Date.now();

  constructor(
    type: string,
    init: { code?: number; reason?: string; data?: string | ArrayBuffer },
  ) {
    this.type = type;
    this.code = init.code ?? 1000;
    this.reason = init.reason ?? "";
    this.data = init.data ?? "";
  }

  composedPath(): ReturnType<CfEvent["composedPath"]> {
    return [];
  }
  preventDefault(): void {}
  stopImmediatePropagation(): void {}
  stopPropagation(): void {}
}

interface ListenerEntry {
  readonly listener: EventListenerOrEventListenerObject;
  readonly once: boolean;
}

interface StubWorkerSocketHandle {
  readonly ws: CfWebSocket;
  readonly sentText: string[];
  readonly sentBinary: Buffer[];
  readonly closed: Promise<{ readonly code: number; readonly reason: string }>;
  closedInfo(): { readonly code: number; readonly reason: string } | undefined;
  waitForText(index: number): Promise<string>;
  emitMessage(data: string | ArrayBuffer): void;
}

function createStubWorkerWebSocket(): StubWorkerSocketHandle {
  const sentText: string[] = [];
  const sentBinary: Buffer[] = [];
  let closedWith:
    | { readonly code: number; readonly reason: string }
    | undefined = undefined;
  const listeners = new Map<string, Set<ListenerEntry>>();
  const closed = Promise.withResolvers<{
    readonly code: number;
    readonly reason: string;
  }>();
  const textWaiters = new Set<{
    readonly index: number;
    readonly resolve: (text: string) => void;
  }>();

  function addEventListener<Type extends keyof WebSocketEventMap>(
    type: Type,
    listener: EventListenerOrEventListenerObject<WebSocketEventMap[Type]>,
    options?: boolean | { once?: boolean },
  ): void;
  function addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | { once?: boolean },
  ): void;
  function addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | { once?: boolean },
  ): void {
    const once = typeof options === "object" && options.once === true;
    let set = listeners.get(type);
    if (set === undefined) {
      set = new Set();
      listeners.set(type, set);
    }
    set.add({ listener, once });
  }

  const ws: CfWebSocket = {
    readyState: 1,
    url: null,
    protocol: null,
    extensions: null,
    binaryType: "blob",
    accept(): void {},
    serializeAttachment(): void {},
    deserializeAttachment(): null {
      return null;
    },
    addEventListener,
    removeEventListener(
      type: string,
      listener: EventListenerOrEventListenerObject,
    ): void {
      const set = listeners.get(type);
      if (set === undefined) {
        return;
      }
      for (const entry of set) {
        if (entry.listener === listener) {
          set.delete(entry);
        }
      }
    },
    dispatchEvent(event: CfEvent): boolean {
      const set = listeners.get(event.type);
      if (set === undefined) {
        return true;
      }
      for (const entry of set) {
        if (entry.once) {
          set.delete(entry);
        }
        if (typeof entry.listener === "function") {
          entry.listener(event);
        } else {
          entry.listener.handleEvent(event);
        }
      }
      return true;
    },
    send(message: ArrayBuffer | ArrayBufferView | string): void {
      if (typeof message === "string") {
        const idx = sentText.length;
        sentText.push(message);
        for (const waiter of textWaiters) {
          if (waiter.index === idx) {
            textWaiters.delete(waiter);
            waiter.resolve(message);
          }
        }
        return;
      }
      if (message instanceof ArrayBuffer) {
        sentBinary.push(Buffer.from(message));
        return;
      }
      sentBinary.push(
        Buffer.from(message.buffer, message.byteOffset, message.byteLength),
      );
    },
    close(code = 1000, reason = ""): void {
      if (ws.readyState === 3) {
        return;
      }
      ws.readyState = 3;
      closedWith = { code, reason };
      closed.resolve(closedWith);
      ws.dispatchEvent(new StubWorkerEvent("close", { code, reason }));
    },
  };

  return {
    ws,
    sentText,
    sentBinary,
    closed: closed.promise,
    closedInfo: () => closedWith,
    async waitForText(index: number): Promise<string> {
      const existing = sentText[index];
      if (existing !== undefined) {
        return existing;
      }
      const next = await new Promise<string>((resolve) => {
        textWaiters.add({ index, resolve });
      });
      return next;
    },
    emitMessage(data: string | ArrayBuffer): void {
      ws.dispatchEvent(new StubWorkerEvent("message", { data }));
    },
  };
}

/** Mirror apps/relay-cloudflare/src/worker.ts Durable Object SqlStorage adapter on SQLite. */
function createWorkerSqlDatabase(): RelayDatabase {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  return {
    exec(query) {
      db.exec(query);
    },
    prepare(query) {
      return {
        get: (...values) => db.prepare(query).get(...values),
        run: (...values) => ({
          changes: Number(db.prepare(query).run(...values).changes),
        }),
      };
    },
    close() {
      db.close();
    },
  };
}

const workerHarness: EngineHarness = {
  createDatabase: createWorkerSqlDatabase,
  createPeer(maxPayload: number): MockPeer {
    const raw = createStubWorkerWebSocket();
    const socket = new WorkerSocket(raw.ws, maxPayload);
    return {
      socket,
      sentText: raw.sentText,
      sentBinary: raw.sentBinary,
      closed: raw.closed,
      waitForText: async (index: number) => {
        const text = await raw.waitForText(index);
        return text;
      },
      closedInfo: () => raw.closedInfo(),
      deliverText(text: string): void {
        raw.emitMessage(text);
      },
      deliverBinary(data: Uint8Array): void {
        const copy = new Uint8Array(data.byteLength);
        copy.set(data);
        raw.emitMessage(copy.buffer);
      },
      drop(code = 1000, reason = "dropped"): void {
        raw.ws.close(code, reason);
      },
    };
  },
};

afterEach(() => {
  vi.useRealTimers();
});

describe("Worker host affinity", () => {
  it("routes control, client and host data to the same Durable Object", () => {
    const routes = [
      [`/v1/host/control?hostId=${hostId}`, "control"],
      [`/v1/connect/${hostId}`, "client"],
      [`/v1/host/data/${connId}?hostId=0123456789abcdef`, "data"],
    ] as const;
    for (const [path, kind] of routes) {
      expect(relayRoute(new URL(path, "https://relay.invalid"))).toMatchObject({
        kind,
        hostId,
      });
    }
  });

  it.each([
    "/v1/host/control",
    "/v1/host/control?hostId=wrong",
    "/v1/connect/invalid",
    `/v1/host/data/${hostId}`,
    `/v1/host/data/${connId}.extra`,
  ])("rejects ambiguous or incomplete path %s", (path) => {
    expect(relayRoute(new URL(path, "https://relay.invalid"))).toBeUndefined();
  });

  it("admits a maximum-size ciphertext frame and bounds bursts", () => {
    const limit = RELAY_LIMITS.spliceMaxQueueBytes;
    const credit = transport.yuki_relay_credit(
      limit,
      0,
      limit,
      RELAY_LIMITS.maxDataFrameBytes,
    );
    expect(credit).toBeGreaterThanOrEqual(0);
    expect(transport.yuki_relay_credit(credit, 0, limit, credit + 1)).toBe(-1);
    expect(transport.yuki_relay_credit(credit, 2000, limit, limit)).toBe(0);
  });

  it("matches every shared Blood golden vector on the unpacked Worker Wasm artifact", () => {
    assertTransportGoldenVectors(loadWorkerWasmTransport());
  });
});

describe("WorkerSocket backpressure and rate limiting", () => {
  it("closes with 4429 frame_limit when a single payload exceeds maxPayload", () => {
    const raw = createStubWorkerWebSocket();
    const socket = new WorkerSocket(raw.ws, 64);
    const received: Buffer[] = [];
    socket.on("message", (frame: Buffer) => {
      received.push(frame);
    });

    raw.emitMessage(new ArrayBuffer(65));
    expect(received).toHaveLength(0);
    expect(raw.closedInfo()).toEqual({
      code: RelayCloseCode.OverloadedOrWedged,
      reason: "frame_limit",
    });
  });

  it("enforces byte and frame token buckets with refill recovery and 4429 rate_limit", () => {
    vi.useFakeTimers({ now: 100_000 });
    const rawBytes = createStubWorkerWebSocket();
    const byteSocket = new WorkerSocket(
      rawBytes.ws,
      RELAY_LIMITS.maxDataFrameBytes,
    );
    let delivered = 0;
    byteSocket.on("message", () => {
      delivered += 1;
    });

    const bigFrame = new ArrayBuffer(RELAY_LIMITS.maxDataFrameBytes);
    rawBytes.emitMessage(bigFrame);
    expect(delivered).toBe(1);
    expect(rawBytes.closedInfo()).toBeUndefined();

    vi.advanceTimersByTime(1000);
    rawBytes.emitMessage(bigFrame);
    expect(delivered).toBe(2);
    expect(rawBytes.closedInfo()).toBeUndefined();

    rawBytes.emitMessage(bigFrame);
    expect(delivered).toBe(2);
    expect(rawBytes.closedInfo()).toEqual({
      code: RelayCloseCode.OverloadedOrWedged,
      reason: "rate_limit",
    });

    const rawFrames = createStubWorkerWebSocket();
    const frameSocket = new WorkerSocket(
      rawFrames.ws,
      RELAY_LIMITS.maxDataFrameBytes,
    );
    let frameCount = 0;
    frameSocket.on("message", () => {
      frameCount += 1;
    });
    const tiny = new ArrayBuffer(1);
    for (let i = 0; i < RELAY_LIMITS.spliceMaxQueueFrames; i += 1) {
      rawFrames.emitMessage(tiny);
    }
    expect(frameCount).toBe(RELAY_LIMITS.spliceMaxQueueFrames);
    expect(rawFrames.closedInfo()).toBeUndefined();

    rawFrames.emitMessage(tiny);
    expect(frameCount).toBe(RELAY_LIMITS.spliceMaxQueueFrames);
    expect(rawFrames.closedInfo()).toEqual({
      code: RelayCloseCode.OverloadedOrWedged,
      reason: "rate_limit",
    });
  });

  it("closes with 4429 backpressure_limit if pause() is requested on WorkerSocket", () => {
    const raw = createStubWorkerWebSocket();
    const socket = new WorkerSocket(raw.ws, RELAY_LIMITS.maxDataFrameBytes);
    socket.pause();
    expect(raw.closedInfo()).toEqual({
      code: RelayCloseCode.OverloadedOrWedged,
      reason: "backpressure_limit",
    });
  });
});

runSharedEngineGoldenSuite("Cloudflare Worker relay engine", workerHarness);
