import { assert, expect, it } from "vitest";
import { RemoteRefusal, type RemoteProgram } from "../src/ssh/remote";
import { ErrorCode } from "@yuki/remote/protocol";
import { Mirror, RemoteRuntimes } from "../src/ssh/runtimes";
import { Ring } from "../../remote/src/daemon/records";
import type { RawEvent } from "@botiverse/oar";

it("accepts a replay starting at the daemon's first retained seq", async () => {
  const ring = new Ring(1);
  for (const seq of [0, 1])
    ring.push({
      sessionId: "s",
      seq,
      agentPath: [],
      receivedAt: 100,
      kind: "frame",
      body: { type: "demo", native: {}, events: [] },
    } as RawEvent);
  expect(ring.firstSeq).toBe(1);
  expect(ring.has(ring.firstSeq - 1)).toBe(true);
  const mirror = new Mirror("s", ring.firstSeq);
  const frame = ring.next(ring.firstSeq - 1);
  assert.isDefined(frame);
  expect(mirror.apply(frame)).toBe(true);
  expect(mirror.lastSeq).toBe(1);
  expect(mirror.apply(frame)).toBe(false);
  const seen: number[] = [];
  const off = mirror.kernel.rawEvents((event) => seen.push(event.seq), {
    sessionId: "s",
    afterSeq: 0,
  });
  try {
    expect(mirror.apply({ ...frame, seq: 2 })).toBe(true);
    await mirror.until(2);
    expect(seen).toEqual([1, 2]);
    expect(mirror.kernel.records().map((event) => event.seq)).toEqual([1, 2]);
    expect(() => mirror.apply({ ...frame, seq: 4 })).toThrow(/after seq 2/);
    await expect(mirror.until(4)).rejects.toThrow(/after seq 2/);
  } finally {
    off();
  }
});

it("does not expose an incomplete replay when the remote stream stalls", async () => {
  const mirror = new Mirror("s", 5);
  await expect(mirror.until(5, 1)).rejects.toThrow(/timed out/);
  mirror.markClosed("connection lost");
  await expect(mirror.until(5)).rejects.toThrow("connection lost");
});

it("installs the retained cursor before the resume reply arrives", async () => {
  const remote = new RemoteRuntimes("host", { warn: () => undefined });
  const cursors: number[] = [];
  let emit: ((params: Record<string, unknown>) => void) | undefined;
  const program = {
    hello: { runtimes: [] },
    on: (name: string, fn: typeof emit) => {
      if (name === "session.record") emit = fn;
      return () => undefined;
    },
    onEnd: () => () => undefined,
    adopt: () => undefined,
    forget: () => undefined,
    request: async (method: string, { afterSeq }: { afterSeq: number }) => {
      expect(method).toBe("session.attach");
      cursors.push(afterSeq);
      if (afterSeq === -1)
        throw new RemoteRefusal(ErrorCode.gap, "truncated", {
          earliestSeq: 17,
        });
      emit?.({
        sessionId: "s",
        record: {
          sessionId: "s",
          seq: 17,
          agentPath: [],
          receivedAt: 100,
          kind: "frame",
          body: { type: "demo", native: {}, events: [] },
        },
      });
      return {
        sessionId: "s",
        hostId: "host",
        runtimeId: "demo",
        capabilities: {},
        members: {},
        fromSeq: afterSeq,
        toSeq: 17,
        replayed: 1,
        dead: false,
        reason: null,
        bridges: [],
      };
    },
  };
  remote.joinedBy(program as unknown as RemoteProgram);
  const taken = await remote.resume("s");
  expect(cursors).toEqual([-1, 16]);
  expect(taken.session.records().map((record) => record.seq)).toEqual([17]);
});
