/**
 * The shared wire across reconnects: what is subscribed again, what is kept on screen meanwhile,
 * what is rejected, and how long it waits. Transport authentication and protocol
 * negotiation are separate steps on web, desktop and mobile.
 */
import { expectPresent } from "../../../test/expect-present";
import {
  PROTOCOL_VERSION,
  decodeClientFrame,
  type ClientFrame,
} from "@yuki/client-wire-proto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  initialWireState,
  wakeOnPageEvents,
  Wire,
  WireError,
  type WireOptions,
  type WireSocketEvents,
  type WireState,
} from "../src/index";

class Socket {
  readonly sent: ClientFrame[] = [];
  closed = false;
  readonly events: WireSocketEvents;
  constructor(events: WireSocketEvents) {
    this.events = events;
  }
  send(text: string): void {
    this.sent.push(decodeClientFrame(text));
  }
  close(): void {
    this.closed = true;
  }
  receive(frame: object): void {
    this.events.message(JSON.stringify(frame));
  }
  subscribed(): string[] {
    return this.sent.flatMap((frame) =>
      frame.op === "subscribe" ? [frame.target] : [],
    );
  }
}

const hello = (
  state: Record<string, object> = {},
  extra: { heartbeat?: true } = {},
) => ({
  type: "hello",
  protocolVersion: PROTOCOL_VERSION,
  ops: [{ name: "a.go", target: "a", action: "go" }],
  mounted: [],
  state,
  ...extra,
});

const snapshot = (value: unknown, revision = "1") => ({
  sections: { s: value },
  revisions: { s: revision },
});

function setup(
  timing: Pick<
    WireOptions,
    "heartbeatMs" | "heartbeatTimeoutMs" | "retryDelayMs" | "compactState"
  > = {},
) {
  let state = initialWireState();
  const store = {
    getState: () => state,
    setState: (
      update: Partial<WireState> | ((s: WireState) => Partial<WireState>),
    ) => {
      state = {
        ...state,
        ...(typeof update === "function" ? update(state) : update),
      };
    },
  };
  const sockets: Socket[] = [];
  const seen: string[] = [];
  const wire = new Wire({
    store,
    initialRetryMs: 100,
    maxRetryMs: 400,
    ...timing,
    open: (events) => {
      const socket = new Socket(events);
      sockets.push(socket);
      return socket;
    },
    observer: {
      hello: () => {
        seen.push("hello");
      },
      attemptFailed: () => {
        seen.push("failed");
      },
      dropped: () => {
        seen.push("dropped");
      },
    },
  });
  wire.connect();
  const last = () => expectPresent(sockets.at(-1));
  return { wire, sockets, seen, last, state: () => state };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

it("shares a task subscription and requests its compact state again on reconnect", () => {
  const { wire, last } = setup({
    compactState: (target): boolean => target.startsWith("tasks."),
  });
  last().events.open();
  last().receive(hello());
  const leave = wire.subscribe("tasks.t");
  wire.subscribe("tasks.t");
  wire.subscribe("conversations.c");
  leave();
  const expected = [
    { op: "hello", protocolVersion: PROTOCOL_VERSION },
    { op: "subscribe", target: "tasks.t", compact: true },
    { op: "subscribe", target: "conversations.c" },
  ];
  expect(last().sent).toEqual(expected);
  last().events.close();
  vi.advanceTimersByTime(100);
  last().events.open();
  expect(last().subscribed()).toEqual([]);
  last().receive(hello());
  expect(last().sent).toEqual(expected);
  wire.close();
});

it("accepts a replacement operation list only from a greeted connection and resets it on reconnect", () => {
  const { last, wire, seen } = setup();
  const update = {
    type: "ops",
    ops: [{ name: "p.show", target: "p", action: "show" }],
  };
  last().events.open();
  last().receive(update);
  expect(wire.can("p.show")).toBe(false);
  last().receive(hello());
  expect(wire.can("a.go")).toBe(true);
  last().receive(update);
  expect(wire.can("a.go")).toBe(false);
  expect(wire.can("p.show")).toBe(true);
  expect(seen).toEqual(["hello"]);
  last().receive({ type: "ops", ops: [] });
  expect(wire.can("p.show")).toBe(false);
  last().receive(update);
  last().events.close();
  vi.advanceTimersByTime(100);
  last().events.open();
  last().receive(hello());
  expect(wire.can("a.go")).toBe(true);
  expect(wire.can("p.show")).toBe(false);
  wire.close();
});

describe("a dropped connection", () => {
  it("subscribes again to what still has users, and keeps it on screen until the snapshot", () => {
    const { wire, sockets, last, state } = setup();
    last().events.open();
    last().receive(hello());
    wire.subscribe("kept");
    const release = wire.subscribe("released");
    last().receive({
      type: "state",
      target: "kept",
      version: 1,
      snapshot: snapshot("old"),
    });
    release();

    last().events.close();
    expect(state().status).toBe("reconnecting");
    vi.advanceTimersByTime(100);
    expect(sockets).toHaveLength(2);
    last().events.open();
    expect(last().subscribed()).toEqual([]);

    last().receive(hello());
    expect(state().status).toBe("open");
    expect(state().targets.kept?.sections.s).toBe("old");
    last().receive({
      type: "state",
      target: "kept",
      version: 1,
      snapshot: snapshot("new", "2"),
    });
    expect(state().targets.kept?.sections.s).toBe("new");
    // Subscribed once after both version checks.
    expect(last().subscribed()).toEqual(["kept"]);
  });

  it("rejects the calls waiting on it, and does not send them again", async () => {
    const { wire, last } = setup();
    last().events.open();
    last().receive(hello());
    const waiting = wire.call("a", "go");
    last().events.close();
    await expect(waiting).rejects.toBeInstanceOf(WireError);
    await expect(waiting).rejects.toMatchObject({ code: "disconnected" });
    await expect(wire.call("a", "go")).rejects.toMatchObject({
      code: "disconnected",
      message: "not connected",
    });
    vi.advanceTimersByTime(100);
    last().events.open();
    expect(last().sent.filter((frame) => frame.op === "call")).toEqual([]);
  });

  it("waits a doubling pause up to the cap, back to the first one after a hello", () => {
    const { sockets, last, seen } = setup();
    const gaps: number[] = [];
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const before = sockets.length;
      last().events.close();
      let waited = 0;
      while (sockets.length === before) {
        vi.advanceTimersByTime(50);
        waited += 50;
      }
      gaps.push(waited);
    }
    expect(gaps).toEqual([100, 200, 400, 400]);
    expect(seen).toEqual(["failed", "failed", "failed", "failed"]);

    last().events.open();
    last().receive(hello());
    last().events.close();
    expect(seen.slice(-2)).toEqual(["hello", "dropped"]);
    vi.advanceTimersByTime(99);
    const count = sockets.length;
    vi.advanceTimersByTime(1);
    expect(sockets.length).toBe(count + 1);
  });

  it("can be retried at once", () => {
    const { wire, sockets, last } = setup();
    last().events.close();
    wire.retryNow();
    expect(sockets).toHaveLength(2);
    // The pending pause was cancelled: no third socket when it would have run out.
    vi.advanceTimersByTime(1000);
    expect(sockets).toHaveLength(2);
  });

  it("is not retried once closed, and a closed socket's frames are ignored", () => {
    const { wire, sockets, last, state } = setup();
    const socket = last();
    socket.events.open();
    socket.receive(hello());
    wire.close();
    expect(socket.closed).toBe(true);
    socket.receive({
      type: "event",
      target: "x",
      name: "target:missing",
      data: null,
    });
    socket.events.close();
    vi.advanceTimersByTime(10_000);
    expect(sockets).toHaveLength(1);
    expect(state().missing).toEqual({});
  });
});

describe("a socket that opens after a subscription", () => {
  it("queues subscriptions until the version handshake completes", async () => {
    const { wire, last } = setup();
    wire.subscribe("t");
    await expect(wire.call("a", "go")).rejects.toMatchObject({
      code: "disconnected",
    });
    expect(last().sent).toEqual([]);
    last().events.open();
    last().receive(hello());
    expect(last().subscribed()).toEqual(["t"]);

    last().events.close();
    vi.advanceTimersByTime(100);
    expect(last().sent).toEqual([]);
    last().events.open();
    last().receive(hello());
    expect(last().subscribed()).toEqual(["t"]);
  });
});

describe("hello", () => {
  it("replaces the eager targets, forgets the missing ones, and keeps a released eager target unfollowed", () => {
    const { wire, last, state } = setup();
    last().events.open();
    last().receive(hello({ settings: snapshot("a") }));
    wire.subscribe("gone");
    last().receive({
      type: "event",
      target: "gone",
      name: "target:missing",
      data: null,
    });
    expect(state().missing).toEqual({ gone: true });

    const missing = state().missing;
    const release = wire.subscribe("settings");
    last().receive({
      type: "state",
      target: "settings",
      version: 3,
      snapshot: snapshot("b", "2"),
    });
    // State for another target leaves the missing ones as they were, the same object.
    expect(state().missing).toBe(missing);
    release();
    expect(state().targets.settings).toMatchObject({
      version: 0,
      sections: { s: "b" },
    });

    last().events.close();
    vi.advanceTimersByTime(100);
    last().events.open();
    last().receive(hello({ settings: snapshot("c", "3") }));
    expect(state().missing).toEqual({});
    expect(state().targets.settings?.sections.s).toBe("c");
  });
});

const pings = (socket: Socket) =>
  socket.sent.filter((frame) => frame.op === "ping").length;

describe("the heartbeat", () => {
  function greeted() {
    const world = setup({ heartbeatMs: 1000, heartbeatTimeoutMs: 500 });
    world.last().events.open();
    world.last().receive(hello({}, { heartbeat: true }));
    return world;
  }

  it("pings a host that answers pings, and an answer keeps the connection", () => {
    const { sockets, last, state } = greeted();
    vi.advanceTimersByTime(1000);
    expect(pings(last())).toBe(1);
    last().receive({ type: "pong" });
    vi.advanceTimersByTime(1000);
    expect(pings(last())).toBe(2);
    // Any frame is an answer, not only a pong.
    vi.advanceTimersByTime(400);
    last().receive({ type: "event", target: "a", name: "x", data: null });
    vi.advanceTimersByTime(600);
    expect(pings(last())).toBe(3);
    expect(state().status).toBe("open");
    expect(sockets).toHaveLength(1);
  });

  it("keeps a delete queued behind a synchronous SSH inventory until the host replies", async () => {
    const { wire, last, state } = greeted();
    const socket = last();
    const inventory = wire.call(
      "agents",
      "runtimes",
      { machineId: "lab" },
      { timeoutMs: 3000, blocksHeartbeat: true },
    );
    const removal = wire.call("agents", "delete", { agentId: "alice" });
    vi.advanceTimersByTime(1600);
    expect(pings(socket)).toBe(1);
    socket.receive({
      type: "reply",
      requestId: "c1",
      ok: true,
      result: { runtimes: [] },
    });
    socket.receive({
      type: "reply",
      requestId: "c2",
      ok: true,
      result: { deleted: true },
    });
    await expect(Promise.all([inventory, removal])).resolves.toEqual([
      { runtimes: [] },
      { deleted: true },
    ]);
    expect(state().status).toBe("open");
    expect(socket.sent.filter((frame) => frame.op === "call")).toHaveLength(2);
    vi.advanceTimersByTime(1500);
    expect(state().status).toBe("reconnecting");
  });

  it("a silent blocking call cannot extend a ping beyond its original request deadline", async () => {
    const { wire, state } = greeted();
    const waiting = wire.call(
      "agents",
      "runtimes",
      {},
      { timeoutMs: 2500, blocksHeartbeat: true },
    );
    vi.advanceTimersByTime(2499);
    expect(state().status).toBe("open");
    vi.advanceTimersByTime(1);
    await expect(waiting).rejects.toMatchObject({ code: "timeout" });
    expect(state().status).toBe("reconnecting");
  });

  it("a real close still rejects a blocking request immediately", async () => {
    const { wire, last, state } = greeted();
    const waiting = wire.call(
      "agents",
      "delete",
      {},
      { blocksHeartbeat: true },
    );
    vi.advanceTimersByTime(1000);
    last().events.close();
    await expect(waiting).rejects.toMatchObject({ code: "disconnected" });
    expect(state().status).toBe("reconnecting");
  });

  it("counts a connection that stops answering as dropped, and reconnects", async () => {
    const { wire, sockets, last, state, seen } = greeted();
    const socket = last();
    const waiting = wire.call("a", "go");
    vi.advanceTimersByTime(1000);
    expect(pings(socket)).toBe(1);
    vi.advanceTimersByTime(499);
    expect(state().status).toBe("open");
    vi.advanceTimersByTime(1);
    expect(state().status).toBe("reconnecting");
    expect(socket.closed).toBe(true);
    expect(seen.at(-1)).toBe("dropped");
    // The call it was waiting on is rejected, not sent again.
    await expect(waiting).rejects.toMatchObject({ code: "disconnected" });
    // Its late close changes nothing.
    socket.events.close();
    vi.advanceTimersByTime(100);
    expect(sockets).toHaveLength(2);
    expect(last().sent.filter((frame) => frame.op === "call")).toEqual([]);
  });

  it("never pings a host whose hello does not offer it, so its silence is no drop", () => {
    const { sockets, last, state } = setup({
      heartbeatMs: 1000,
      heartbeatTimeoutMs: 500,
    });
    last().events.open();
    last().receive(hello());
    vi.advanceTimersByTime(60_000);
    expect(pings(last())).toBe(0);
    expect(state().status).toBe("open");
    expect(sockets).toHaveLength(1);
  });
});

describe("an attempt that never hears hello", () => {
  it("is given up on and retried", () => {
    const { sockets, last, state, seen } = setup({ heartbeatTimeoutMs: 500 });
    const stuck = last();
    stuck.events.open();
    vi.advanceTimersByTime(499);
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(stuck.closed).toBe(true);
    expect(state().status).toBe("reconnecting");
    expect(seen).toEqual(["failed"]);
    vi.advanceTimersByTime(100);
    expect(sockets).toHaveLength(2);
    last().events.open();
    last().receive(hello());
    vi.advanceTimersByTime(60_000);
    expect(state().status).toBe("open");
  });
});

describe("waking", () => {
  it("resumes a paused retry with the same subscriptions, without replaying calls", async () => {
    const { wire, last, sockets } = setup({ retryDelayMs: () => 700 });
    const release = wire.subscribe("t");
    last().events.open();
    last().receive(hello());
    const call = wire.call("a", "go");
    last().events.close();
    expect(wire.pauseRetries()).toBe(true);
    await expect(call).rejects.toMatchObject({ code: "disconnected" });
    vi.advanceTimersByTime(60_000);
    expect(sockets).toHaveLength(1);
    wire.wake();
    last().events.open();
    last().receive(hello());
    expect(last().subscribed()).toEqual(["t"]);
    last().events.close();
    vi.advanceTimersByTime(699);
    expect(sockets).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(3);
    release();
    wire.close();
  });

  it("shortens an outstanding ping but repeated wakeups cannot extend it", () => {
    const { wire, last, state } = setup();
    const socket = last();
    socket.events.open();
    socket.receive(hello({}, { heartbeat: true }));
    vi.advanceTimersByTime(15_000);
    wire.wake(5000);
    vi.advanceTimersByTime(4000);
    wire.wake(5000);
    expect(pings(socket)).toBe(1);
    vi.advanceTimersByTime(1000);
    expect(socket.closed).toBe(true);
    expect(state().status).toBe("reconnecting");
    wire.close();
  });

  it("a host frame clears the short wake deadline without shortening normal heartbeats", () => {
    const { wire, last, state } = setup();
    last().events.open();
    last().receive(hello({}, { heartbeat: true }));
    wire.wake(5000);
    last().receive({ type: "pong" });
    vi.advanceTimersByTime(21_000);
    expect(pings(last())).toBe(2);
    expect(state().status).toBe("open");
    wire.close();
  });

  it("limits an old handshake on wake but leaves the new attempt its full timeout", () => {
    const { wire, last, sockets } = setup();
    const stuck = last();
    wire.wake(5000);
    vi.advanceTimersByTime(5100);
    expect(stuck.closed).toBe(true);
    expect(sockets).toHaveLength(2);
    vi.advanceTimersByTime(6000);
    expect(last().closed).toBe(false);
    wire.close();
  });

  it("reconnects at once instead of waiting out a long pause", () => {
    const { wire, sockets, last } = setup();
    // In the background: every attempt fails, and the pause grows to its cap.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const before = sockets.length;
      last().events.close();
      while (sockets.length === before) {
        vi.advanceTimersByTime(50);
      }
    }
    last().events.close();
    const before = sockets.length;
    wire.wake();
    expect(sockets).toHaveLength(before + 1);
    // And the pause starts over from the first one.
    last().events.close();
    vi.advanceTimersByTime(100);
    expect(sockets).toHaveLength(before + 2);
  });

  it("checks a connection that looks open at once, and replaces it when nobody answers", () => {
    const { wire, sockets, last, state } = setup({
      heartbeatMs: 15_000,
      heartbeatTimeoutMs: 500,
    });
    last().events.open();
    last().receive(hello({}, { heartbeat: true }));
    wire.wake();
    expect(pings(last())).toBe(1);
    vi.advanceTimersByTime(500);
    expect(state().status).toBe("reconnecting");
    vi.advanceTimersByTime(100);
    expect(sockets).toHaveLength(2);
  });

  it("follows a page: visible again, or online", () => {
    const listeners = new Map<string, () => void>();
    const source = {
      addEventListener: (type: string, listener: () => void) =>
        listeners.set(type, listener),
      removeEventListener: (type: string) => listeners.delete(type),
    };
    const document = { ...source, visibilityState: "hidden" };
    let woken = 0;
    const stop = wakeOnPageEvents(
      {
        wake: () => {
          woken += 1;
        },
      },
      { window: source, document },
    );
    expectPresent(listeners.get("visibilitychange"))();
    expect(woken).toBe(0);
    document.visibilityState = "visible";
    expectPresent(listeners.get("visibilitychange"))();
    expectPresent(listeners.get("online"))();
    expect(woken).toBe(2);
    stop();
    expect(listeners.size).toBe(0);
  });
});

describe("TLA-ts regressions (V-21, V-22, V-23)", () => {
  it("V-21: synchronous events.close() inside open() does not throw TDZ and schedules retry", () => {
    let state = initialWireState();
    const store = {
      getState: () => state,
      setState: (
        update: Partial<WireState> | ((s: WireState) => Partial<WireState>),
      ) => {
        state = {
          ...state,
          ...(typeof update === "function" ? update(state) : update),
        };
      },
    };
    const seen: string[] = [];
    const sockets: Socket[] = [];
    let attempt = 0;
    const wire = new Wire({
      store,
      initialRetryMs: 100,
      maxRetryMs: 400,
      observer: {
        attemptFailed: () => {
          seen.push("failed");
        },
        hello: () => {
          seen.push("hello");
        },
      },
      open: (events) => {
        attempt += 1;
        const socket = new Socket(events);
        sockets.push(socket);
        if (attempt === 1) {
          events.close();
        }
        return socket;
      },
    });

    expect(() => {
      wire.connect();
    }).not.toThrow();
    expect(state.status).toBe("reconnecting");
    expect(seen).toEqual(["failed"]);

    vi.advanceTimersByTime(100);
    expect(sockets).toHaveLength(2);
    expectPresent(sockets[1]).events.open();
    expectPresent(sockets[1]).receive(hello());
    expect(state.status).toBe("open");
    expect(seen).toEqual(["failed", "hello"]);
    wire.close();
  });

  it("V-22: non-hello frames before hello do not clear the handshake deadline", () => {
    const { sockets, last, state, seen } = setup({ heartbeatTimeoutMs: 500 });
    const stuck = last();
    stuck.events.open();

    vi.advanceTimersByTime(250);
    stuck.receive({ type: "pong" });
    stuck.receive({ type: "event", target: "a", name: "x", data: null });
    stuck.events.message("{not-json");

    vi.advanceTimersByTime(250);
    expect(stuck.closed).toBe(true);
    expect(state().status).toBe("reconnecting");
    expect(seen).toEqual(["failed"]);
    vi.advanceTimersByTime(100);
    expect(sockets).toHaveLength(2);
  });

  it("V-23: ignores stale patch frames on an unfollowed eager target (version 0) until a snapshot lands", () => {
    const { wire, last, state } = setup();
    last().events.open();
    last().receive(
      hello({
        t: {
          sections: { a: "a0", b: "b0" },
          revisions: { a: "0", b: "0" },
        },
      }),
    );
    expect(state().targets.t).toEqual({
      sections: { a: "a0", b: "b0" },
      revisions: { a: "0", b: "0" },
      version: 0,
    });

    wire.subscribe("t");
    // In-flight stale patch arrives before the new subscription's full snapshot:
    last().receive({
      type: "state",
      target: "t",
      version: 1,
      patch: {
        sections: { b: "b2" },
        revisions: { a: "1", b: "2" },
      },
    });
    // Must NOT synthesize impossible hybrid state (a0, b2)!
    expect(state().targets.t).toEqual({
      sections: { a: "a0", b: "b0" },
      revisions: { a: "0", b: "0" },
      version: 0,
    });

    // Fresh snapshot lands cleanly and subsequent patches apply normally.
    last().receive({
      type: "state",
      target: "t",
      version: 1,
      snapshot: {
        sections: { a: "a1", b: "b2" },
        revisions: { a: "1", b: "2" },
      },
    });
    expect(state().targets.t).toEqual({
      sections: { a: "a1", b: "b2" },
      revisions: { a: "1", b: "2" },
      version: 1,
    });
  });
});

describe("protocol negotiation", () => {
  it("keeps calls, events and subscriptions behind hello", async () => {
    const { last, wire, state } = setup();
    const event = vi.fn<() => void>();
    wire.subscribe("private");
    wire.onEvent("private", event);
    last().events.open();
    last().receive({ type: "event", name: "changed", target: "private" });
    expect(event).not.toHaveBeenCalled();
    expect(last().sent).toEqual([
      { op: "hello", protocolVersion: PROTOCOL_VERSION },
    ]);
    await expect(wire.call("a", "go")).rejects.toMatchObject({
      code: "disconnected",
    });
    expect(state().ops).toEqual([]);
    wire.close();
  });

  it.each([undefined, -1, "1"])(
    "rejects unsupported version %j and stops retrying",
    (protocolVersion) => {
      const { last, wire, state, sockets } = setup();
      last().events.open();
      last().receive({
        ...hello({ private: snapshot("secret") }),
        protocolVersion,
      });
      expect(state()).toMatchObject({
        status: "incompatible",
        targets: {},
        ops: [],
      });
      expect(last().closed).toBe(true);
      last().receive(hello());
      last().events.close();
      wire.wake();
      vi.advanceTimersByTime(60_000);
      expect(sockets).toHaveLength(1);
      expect(wire.can("a.go")).toBe(false);
    },
  );
});

describe("checking the host envelope before publishing state", () => {
  it.each([
    { state: null },
    { state: { eager: { sections: {}, revisions: { field: 1 } } } },
    { ops: [{ name: "a.go", target: "other", action: "go" }] },
    { mounted: [{ name: "plugin", source: "unknown" }] },
  ])(
    "rejects a malformed hello %j without opening calls or crashing",
    async (fields) => {
      const { wire, state, last } = setup();
      last().events.open();
      last().receive({ ...hello(), ...fields });
      expect(state().status).not.toBe("open");
      expect(wire.can("a.go")).toBe(false);
      await expect(wire.call("a", "go")).rejects.toMatchObject({
        code: "disconnected",
      });
      wire.close();
    },
  );
  it("ignores malformed operation replacements without changing the current capabilities", () => {
    const { wire, state, last } = setup();
    last().events.open();
    last().receive(hello());
    last().receive({ type: "ops", ops: [{ name: "p.unregistered" }] });
    expect(state().ops).toEqual(["a.go"]);
    wire.close();
  });

  it("preserves unchanged sections named after Object.prototype keys when applying state patches", () => {
    const { wire, state, last } = setup();
    last().events.open();
    last().receive(hello());
    const unsub = wire.subscribe("constructor");
    last().receive({
      type: "state",
      target: "constructor",
      version: 1,
      snapshot: {
        sections: { toString: "custom-value", other: 1 },
        revisions: { toString: "r1", other: "o1" },
      },
    });
    const missingBefore = state().missing;
    // Patch updates `other` while leaving `toString` unchanged (omitted from patch.sections).
    last().receive({
      type: "state",
      target: "constructor",
      version: 2,
      patch: {
        sections: { other: 2 },
        revisions: { toString: "r1", other: "o2" },
      },
    });
    const targetName = "constructor";
    const sectionName = "toString";
    const target = state().targets[targetName];
    expect(target?.sections[sectionName]).toBe("custom-value");
    expect(target?.sections.other).toBe(2);
    // `missing` reference must remain unchanged when `constructor` was not an own key of `missing`.
    expect(state().missing).toBe(missingBefore);
    unsub();
    wire.close();
  });
});
