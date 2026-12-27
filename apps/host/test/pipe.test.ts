import { expectPresent } from "../../../test/expect-present";
import { clientHello, type ServerFrame } from "@yuki/client-wire-proto";
/*
 * The connection rules with no port and no socket library (`pipe/connection.ts`, `wire-service.ts`,
 * `registry.ts`): hello, calls, order, subscriptions, and what is refused.
 */

import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { createConnection } from "../src/pipe/connection";
import { createWire } from "@yuki/host-core/pipe/wire-service";
import { Args, type publish, publishRaw, Refusal } from "@yuki/host-core/wire";

type Wire = ReturnType<typeof createWire>;

/** A wire whose frames go out as soon as they are marked (a test has no time to wait out a floor). */
const now = (): Wire =>
  createWire({
    backgroundIntervalMs: 0,
    targetBytesPerSecond: 1e12,
  });

interface Peer {
  /** What the host sent this client, since the last look. */
  fresh: () => ServerFrame[];
  /** `hello`, which came first. */
  hello: ServerFrame;
  connection: ReturnType<typeof createConnection>;
  call: (
    target: string,
    action: string,
    args?: unknown,
    requestId?: string,
  ) => Promise<void>;
}

/**
 * A host with no port: a wire whose sink hands each client its own frames. `setup` registers
 * what the host has before a client connects, as a host does before it opens its port.
 */
function host(setup: (wire: Wire) => void = () => undefined) {
  const wire = now();
  const peers = new Map<number, ServerFrame[]>();
  wire.attachSink((addressed) => {
    if (addressed.socketId === undefined) {
      for (const box of peers.values()) {
        box.push(addressed.frame);
      }
      return;
    }
    peers.get(addressed.socketId)?.push(addressed.frame);
  });
  setup(wire);
  const connect = (id: number): Peer => {
    const box: ServerFrame[] = [];
    peers.set(id, box);
    const connection = createConnection(
      {
        id,
        send: (frame) => {
          box.push(frame);
        },
      },
      { wire, mounted: () => [{ name: "one" }] },
    );
    void connection.handle(clientHello());
    const hello = expectPresent(box[0]);
    box.length = 0;
    return {
      connection,
      hello,
      fresh: () => box.splice(0),
      call: (target, action, args, requestId = `r${id}`) =>
        connection.handle(
          JSON.stringify({ op: "call", target, action, requestId, args }),
        ),
    };
  };
  return { wire, connect };
}

const tick = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 5);
  });

const states = (frames: ServerFrame[]): ServerFrame[] =>
  frames.filter((frame) => frame.type === "state");

describe("hello", () => {
  it("is the first frame, and says what can be called and what the eager targets hold", () => {
    const { connect } = host((wire) => {
      wire.handle("things", "make", () => ({ result: 1 }), {
        description: "Make one.",
      });
      publishRaw(wire, "shown", { count: () => 3 }, { eager: true });
      publishRaw(wire, "quiet", { count: () => 4 });
    });
    const peer = connect(7);
    const hello = peer.hello;
    if (hello.type !== "hello") {
      throw new Error("hello is not first");
    }
    expect(hello.heartbeat).toBe(true);
    expect(hello.mounted).toEqual([{ name: "one" }]);
    expect(hello.ops).toEqual([
      {
        name: "things.make",
        target: "things",
        action: "make",
        description: "Make one.",
      },
    ]);
    // What is eager is in hello, so a page draws before it asks; the rest is asked for.
    expect(Object.keys(hello.state)).toEqual(["shown"]);
    expect(hello.state.shown?.sections).toEqual({ count: 3 });
    expect(hello.state.shown?.revisions.count).toEqual(expect.any(String));
    // And nothing else came before the client asked.
    expect(peer.fresh()).toEqual([]);
  });
});

describe("calls", () => {
  it("limits readers to matching fields and still checks the bytes on the wire", () => {
    interface Fields {
      name?: string | null;
      count: number;
      tags: string[];
    }
    const args = new Args<Fields>({
      op: "call",
      target: "things",
      action: "make",
      args: { name: null, count: "2", tags: ["a"] },
    });
    expectTypeOf(args).toExtend<Args>();
    expectTypeOf<Args<Fields>["nullableString"]>()
      .parameter(0)
      .toEqualTypeOf<"name">();
    expectTypeOf<Args<Fields>["integer"]>()
      .parameter(0)
      .toEqualTypeOf<"count">();
    expectTypeOf<Args<Fields>["strings"]>()
      .parameter(0)
      .toEqualTypeOf<"tags">();
    expectTypeOf<Args<Fields>["raw"]>()
      .parameter(0)
      .toEqualTypeOf<keyof Fields>();
    expect(args.nullableString("name")).toBeNull();
    expect(args.strings("tags")).toEqual(["a"]);
    expect(() => args.integer("count")).toThrow(
      "things.make: count must be an integer",
    );
  });

  it("answers a call with what its handler returns, under the call's own id", async () => {
    const peer = host((wire) => {
      wire.handle("things", "make", () => ({ result: { made: true } }));
    }).connect(7);
    await peer.call("things", "make", { n: 1 }, "call-1");
    expect(peer.fresh()).toEqual([
      { type: "reply", requestId: "call-1", ok: true, result: { made: true } },
    ]);
  });

  it("names an unknown call, instead of leaving the client waiting", async () => {
    const peer = host().connect(7);
    await peer.call("things", "mak", {}, "call-2");
    expect(peer.fresh()).toEqual([
      {
        type: "reply",
        requestId: "call-2",
        ok: false,
        error: "unknown op: things.mak",
      },
    ]);
  });

  it("carries a refusal's code, so a page can translate it", async () => {
    const peer = host((wire) => {
      wire.handle("things", "refuse", () => {
        throw new Refusal("name_taken", "another is called that", {
          name: "Ada",
        });
      });
      wire.handle("things", "break", () => {
        throw new Error("it broke");
      });
    }).connect(7);
    await peer.call("things", "refuse", {}, "a");
    await peer.call("things", "break", {}, "b");
    expect(peer.fresh()).toEqual([
      {
        type: "reply",
        requestId: "a",
        ok: false,
        error: "another is called that",
        problem: { code: "name_taken", params: { name: "Ada" } },
      },
      { type: "reply", requestId: "b", ok: false, error: "it broke" },
    ]);
  });

  it("answers nothing to a call with no id, and says when a frame could not be read", async () => {
    let made = 0;
    const peer = host((wire) => {
      wire.handle("things", "make", () => ({ result: ++made }));
    }).connect(7);
    await peer.connection.handle(
      JSON.stringify({ op: "call", target: "things", action: "make" }),
    );
    expect(made).toBe(1);
    expect(peer.fresh()).toEqual([]);
    // A frame that is not a frame is an error frame, not a disconnect.
    for (const raw of ["{not json", "42", "null", "[]", '{"op":"unknown"}']) {
      await peer.connection.handle(raw);
      expect(peer.fresh(), raw).toEqual([
        { type: "error", message: "bad frame" },
      ]);
    }
    // A ping is answered at once, not after the calls before it.
    await peer.connection.handle(JSON.stringify({ op: "ping" }));
    expect(peer.fresh()).toEqual([{ type: "pong" }]);
    expect(made).toBe(1);
  });

  it("applies a connection's frames in the order they arrived", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const peer = host((wire) => {
      wire.handle("things", "slow", async () => {
        await gate;
        return { result: "slow" };
      });
      wire.handle("things", "fast", () => ({ result: "fast" }));
    }).connect(7);
    // `send` then `stop`: the stop must not land before the send has been taken.
    const slow = peer.call("things", "slow", {}, "1");
    const fast = peer.call("things", "fast", {}, "2");
    await tick();
    expect(peer.fresh()).toEqual([]);
    release();
    await Promise.all([slow, fast]);
    expect(peer.fresh()).toEqual([
      { type: "reply", requestId: "1", ok: true, result: "slow" },
      { type: "reply", requestId: "2", ok: true, result: "fast" },
    ]);
  });

  it("lets a read that may take a while answer out of turn", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const peer = host((wire) => {
      wire.handle("things", "slow", async () => {
        await gate;
        return { result: "slow" };
      });
      wire.handle("things", "lookup", async () => ({ result: "looked up" }), {
        unordered: true,
      });
    }).connect(7);
    const slow = peer.call("things", "slow", {}, "1");
    await tick();
    await peer.call("things", "lookup", {}, "2");
    expect(peer.fresh()).toEqual([
      { type: "reply", requestId: "2", ok: true, result: "looked up" },
    ]);
    release();
    await slow;
    expect(peer.fresh()).toEqual([
      { type: "reply", requestId: "1", ok: true, result: "slow" },
    ]);
  });

  it("refuses a second registration under one name, and a name that is not one", () => {
    const { wire } = host((connection) => {
      connection.handle("things", "make", () => undefined);
    });
    expect(() => wire.handle("things", "make", () => undefined)).toThrow(
      /already registered/u,
    );
    expect(() => wire.handle("Bad Name", "make", () => undefined)).toThrow(
      /invalid target name/u,
    );
  });
});

describe("state", () => {
  it("sends a target's state to whoever subscribed, and only what changed", async () => {
    let count = 1;
    const { wire, connect } = host((wire) => {
      publishRaw(wire, "thing", { count: () => count, fixed: () => "kept" });
    });
    const watcher = connect(7);
    const stranger = connect(8);
    await watcher.connection.handle(
      JSON.stringify({ op: "subscribe", target: "thing" }),
    );
    // A frame from a subscription carries version 1: to the client, that the copy is followed.
    expect(states(watcher.fresh())).toEqual([
      {
        type: "state",
        target: "thing",
        version: 1,
        snapshot: {
          sections: { count: 1, fixed: "kept" },
          revisions: { count: expect.any(String), fixed: expect.any(String) },
        },
      },
    ]);
    // A change is one frame, with the sections whose content really moved: `count`, not `fixed`.
    count = 2;
    wire.pushNow("thing");
    expect(states(watcher.fresh())).toEqual([
      {
        type: "state",
        target: "thing",
        version: 1,
        patch: {
          sections: { count: 2 },
          revisions: { count: expect.any(String), fixed: expect.any(String) },
        },
      },
    ]);
    // Saying it moved when it did not sends nothing.
    wire.pushNow("thing");
    expect(watcher.fresh()).toEqual([]);
    // A client not subscribed was told none of it.
    expect(stranger.fresh()).toEqual([]);

    // Unsubscribed: nothing more arrives.
    await watcher.connection.handle(
      JSON.stringify({ op: "unsubscribe", target: "thing" }),
    );
    count = 3;
    wire.pushNow("thing");
    expect(watcher.fresh()).toEqual([]);
    // Following again gets the state whole, as it is now.
    await watcher.connection.handle(
      JSON.stringify({ op: "subscribe", target: "thing" }),
    );
    expect(states(watcher.fresh())).toEqual([
      expect.objectContaining({
        version: 1,
        snapshot: expect.objectContaining({
          sections: { count: 3, fixed: "kept" },
        }),
      }),
    ]);
  });

  it("says a target is missing, rather than leaving a panel blank", async () => {
    const peer = host().connect(7);
    await peer.connection.handle(
      JSON.stringify({ op: "subscribe", target: "nowhere" }),
    );
    expect(peer.fresh()).toEqual([
      { type: "event", target: "nowhere", name: "target:missing", data: null },
    ]);
  });

  it("tells a watcher when the target it follows goes away, and a dropped socket is sent nothing", async () => {
    let count = 0;
    let off: () => void = () => undefined;
    const { wire, connect } = host((wire) => {
      off = publishRaw(wire, "thing", { count: () => count });
    });
    const peer = connect(7);
    await peer.connection.handle(
      JSON.stringify({ op: "subscribe", target: "thing" }),
    );
    expect(states(peer.fresh())).toHaveLength(1);
    off();
    expect(peer.fresh()).toEqual([
      { type: "event", target: "thing", name: "target:missing", data: null },
    ]);
    // Registered again: the one still following it is told, from now on.
    publishRaw(wire, "thing", { count: () => ++count });
    wire.pushNow("thing");
    expect(peer.fresh()).toEqual([
      expect.objectContaining({ type: "state", target: "thing" }),
    ]);
    // Gone: nothing after the socket is dropped, and no timer left behind for it.
    peer.connection.close();
    wire.pushNow("thing");
    expect(peer.fresh()).toEqual([]);
  });

  it("keeps the host up when a section cannot be read", () => {
    const peer = host((wire) => {
      expectTypeOf<"unlistedTarget">().not.toExtend<
        Parameters<typeof publish>[1]
      >();
      publishRaw(
        wire,
        "broken",
        {
          fine: () => 1,
          boom: () => {
            throw new Error("the disk is gone");
          },
        },
        { eager: true },
      );
    }).connect(7);
    const hello = peer.hello;
    if (hello.type !== "hello") {
      throw new Error("hello is not first");
    }
    expect(hello.state.broken).toEqual({
      sections: { error: { message: "the disk is gone" } },
      revisions: { error: expect.any(String) },
    });
  });

  it("respects warnOnMissingState when a client subscribes to an unregistered target", () => {
    const quietWarnings: string[] = [];
    const quietWire = createWire({
      warn: (message) => {
        quietWarnings.push(message);
      },
      warnOnMissingState: false,
    });
    quietWire.subscribe(1, "optional.missing");
    expect(quietWarnings).toEqual([]);

    const loudWarnings: string[] = [];
    const loudWire = createWire({
      warn: (message) => {
        loudWarnings.push(message);
      },
    });
    loudWire.subscribe(1, "optional.missing");
    expect(loudWarnings).toHaveLength(1);
  });

  it("V-17: queued subscribe behind an in-flight call does not run after close()", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { wire, connect } = host((w) => {
      w.handle("things", "slow", async () => {
        await gate;
        return { result: "ok" };
      });
      publishRaw(w, "thing", { count: () => 1 });
    });
    const peer = connect(7);
    const inFlightCall = peer.call("things", "slow", {}, "c1");
    const queuedSubscribe = peer.connection.handle(
      JSON.stringify({ op: "subscribe", target: "thing" }),
    );
    await tick();
    peer.connection.close();
    release();
    await Promise.all([inFlightCall, queuedSubscribe]);
    expect(wire.watches(7, "thing")).toBe(false);
    expect(wire.watcherCount("thing")).toBe(0);
  });

  it("V-18: re-subscribing after a missing target registers delivers its initial snapshot", async () => {
    const { wire, connect } = host();
    const peer = connect(7);
    await peer.connection.handle(
      JSON.stringify({ op: "subscribe", target: "late" }),
    );
    expect(peer.fresh()).toEqual([
      { type: "event", target: "late", name: "target:missing", data: null },
    ]);

    publishRaw(wire, "late", { count: () => 42 });
    await peer.connection.handle(
      JSON.stringify({ op: "subscribe", target: "late" }),
    );
    expect(states(peer.fresh())).toEqual([
      expect.objectContaining({
        type: "state",
        target: "late",
        snapshot: expect.objectContaining({ sections: { count: 42 } }),
      }),
    ]);
  });

  it("V-19: re-registering a target with the same revision clears missing state on push", async () => {
    let off: () => void = () => undefined;
    const { wire, connect } = host((w) => {
      off = publishRaw(w, "ephemeral", { count: () => 1 });
    });
    const peer = connect(7);
    await peer.connection.handle(
      JSON.stringify({ op: "subscribe", target: "ephemeral" }),
    );
    expect(states(peer.fresh())).toHaveLength(1);

    off();
    expect(peer.fresh()).toEqual([
      {
        type: "event",
        target: "ephemeral",
        name: "target:missing",
        data: null,
      },
    ]);

    // Re-register with the exact same value / revision: pushNow must still send a full snapshot!
    publishRaw(wire, "ephemeral", { count: () => 1 });
    wire.pushNow("ephemeral");
    expect(states(peer.fresh())).toEqual([
      expect.objectContaining({
        type: "state",
        target: "ephemeral",
        snapshot: expect.objectContaining({ sections: { count: 1 } }),
      }),
    ]);
  });

  it("V-20: transient JSON.stringify error during paced push preserves baseline for pacer retry", () => {
    let rev = "r1";
    let throwOnce = false;
    let nowMs = 0;
    let scheduled: (() => void) | undefined;
    const wire = createWire({
      backgroundIntervalMs: 10,
      now: () => nowMs,
      schedule: (run) => {
        scheduled = run;
        return 1 as unknown as ReturnType<typeof setTimeout>;
      },
      unschedule: () => {
        scheduled = undefined;
      },
    });
    const delivered: ServerFrame[] = [];
    wire.attachSink((addressed) => {
      if (addressed.socketId === 1) {
        delivered.push(addressed.frame);
      }
    });
    wire.stateOf("flaky", {
      eager: false,
      project: () => ({
        sections: {
          a: {
            value: rev,
            toJSON() {
              if (throwOnce) {
                throwOnce = false;
                throw new Error("transient stringify failure");
              }
              return { value: rev };
            },
          },
        },
        revisions: { a: rev },
      }),
    });

    wire.subscribe(1, "flaky");
    expect(delivered).toHaveLength(1);
    delivered.length = 0;

    nowMs = 1000;
    rev = "r2";
    throwOnce = true;
    wire.push("flaky");
    expect(delivered).toEqual([]);
    expect(scheduled).toBeDefined();

    nowMs = 2000;
    const retry = expectPresent(scheduled);
    scheduled = undefined;
    retry();
    expect(delivered).toEqual([
      expect.objectContaining({
        type: "state",
        target: "flaky",
        patch: expect.objectContaining({ revisions: { a: "r2" } }),
      }),
    ]);
    wire.dispose();
  });

  it("V-59: distinct dotted target/action pairs do not collide in registry", async () => {
    const { wire, connect } = host((w) => {
      w.handle("a.b", "c", () => ({ result: "from_ab_c" }), {
        unordered: true,
      });
    });
    const remove = wire.handle("a", "b.c", () => ({ result: "from_a_bc" }));
    expect(wire.isUnordered("a.b", "c")).toBe(true);
    expect(wire.isUnordered("a", "b.c")).toBe(false);

    const peer = connect(7);
    await peer.call("a.b", "c", {}, "r1");
    await peer.call("a", "b.c", {}, "r2");
    expect(peer.fresh()).toEqual([
      { type: "reply", requestId: "r1", ok: true, result: "from_ab_c" },
      { type: "reply", requestId: "r2", ok: true, result: "from_a_bc" },
    ]);

    remove();
    expect(wire.isUnordered("a.b", "c")).toBe(true);
    expect(wire.descriptors().map((d) => `${d.target}|${d.action}`)).toEqual([
      "a.b|c",
    ]);
  });

  it("V1: rejects non-string subscribe filters before registering so other clients still receive events", async () => {
    for (const [badId, goodId] of [
      [1, 2],
      [2, 1],
    ] as const) {
      for (const badFilter of [null, [], {}, 5, true]) {
        const { wire, connect } = host((w) => {
          publishRaw(w, "t", { count: () => 1 });
        });
        const bad = connect(badId);
        const good = connect(goodId);

        await good.connection.handle(
          JSON.stringify({ op: "subscribe", target: "t" }),
        );
        expect(states(good.fresh())).toHaveLength(1);

        await expect(
          bad.connection.handle(
            JSON.stringify({ op: "subscribe", target: "t", filter: badFilter }),
          ),
        ).resolves.toBeUndefined();
        expect(bad.fresh()).toEqual([{ type: "error", message: "bad frame" }]);
        expect(wire.watches(badId, "t")).toBe(false);

        expect(() => {
          wire.event("t", "tool:start", { step: 1 });
        }).not.toThrow();
        expect(good.fresh()).toEqual([
          expect.objectContaining({
            type: "event",
            target: "t",
            name: "tool:start",
            data: { step: 1 },
          }),
        ]);
        expect(bad.fresh()).toEqual([]);

        // Valid string filters (and optional boolean compact) still work after a bad frame.
        await bad.connection.handle(
          JSON.stringify({
            op: "subscribe",
            target: "t",
            filter: "tool",
            compact: true,
          }),
        );
        const initialFrames = bad.fresh();
        expect(states(initialFrames)).toHaveLength(1);
        expect(initialFrames).toContainEqual(
          expect.objectContaining({
            type: "event",
            target: "t",
            name: "tool:start",
          }),
        );
      }
    }
  });
});

describe("protocol negotiation", () => {
  it.each([
    { op: "call", target: "things", action: "make", requestId: "early" },
    { op: "subscribe", target: "things" },
    { op: "native", kind: "menu", action: "hit" },
    { op: "hello" },
    { op: "hello", protocolVersion: -1 },
    { op: "hello", protocolVersion: "1" },
  ])("refuses %j before exposing any state", async (frame) => {
    const wire = now();
    const box: ServerFrame[] = [];
    let calls = 0;
    wire.handle(
      "things",
      "make",
      () => {
        calls++;
        return { result: true };
      },
      { unordered: true },
    );
    const connection = createConnection(
      {
        id: 8,
        send: (sent) => {
          box.push(sent);
        },
      },
      { wire, mounted: () => [] },
    );
    connection.send({
      type: "event",
      target: "private",
      name: "moved",
      data: 1,
    });
    expect(box).toEqual([]);
    await connection.handle(JSON.stringify(frame));
    await connection.handle(
      JSON.stringify({ op: "call", target: "things", action: "make" }),
    );
    expect(box).toEqual([
      expect.objectContaining({ type: "error", code: "protocol_mismatch" }),
    ]);
    expect(calls).toBe(0);
    connection.close();
  });
});

it("releases a transport that never offers its protocol, even if it remains connected", async () => {
  vi.useFakeTimers();
  try {
    const wire = now();
    const disconnect = vi.fn();
    const send = vi.fn();
    const socket = { id: 9, send, disconnect };
    const connection = createConnection(socket, { wire, mounted: () => [] });
    vi.advanceTimersByTime(60_000);
    await connection.handle(clientHello());
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ type: "error", code: "protocol_mismatch" }),
    );
    connection.close();
  } finally {
    vi.useRealTimers();
  }
});
