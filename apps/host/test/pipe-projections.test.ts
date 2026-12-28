import type { ServerFrame } from "@yuki/client-wire-proto";
import { afterEach, expect, it, vi } from "vitest";
import { createWire } from "@yuki/host-core/pipe/wire-service";
import { immutableSection, publishRaw } from "@yuki/host-core/wire";

afterEach(() => {
  vi.useRealTimers();
});

it("reuses only immutable section revisions and detects changes to ordinary objects", () => {
  const wire = createWire({ backgroundIntervalMs: 0 });
  const mutable = { name: "one" };
  let snapshot = immutableSection(mutable);
  publishRaw(wire, "activity", {
    snapshot: () => snapshot,
    mutable: () => mutable,
  });
  const sent: ServerFrame[] = [];
  wire.attachSink(({ frame }) => {
    sent.push(frame);
  });
  const encode = vi.spyOn(JSON, "stringify");
  try {
    wire.subscribe(1, "activity");
    mutable.name = "two";
    wire.pushNow("activity");
    expect(snapshot.name).toBe("one");
    expect(encode.mock.calls.some(([input]) => input === snapshot)).toBe(false);
    expect(sent[1]).toMatchObject({ patch: { sections: { mutable } } });
    snapshot = immutableSection(mutable);
    wire.pushNow("activity");
    expect(sent[2]).toMatchObject({ patch: { sections: { snapshot } } });
  } finally {
    encode.mockRestore();
    wire.dispose();
  }
});

it.each(["push", "pushNow"] as const)(
  "%s reads and hashes a section once for four ready subscribers",
  (push) => {
    vi.useFakeTimers();
    const wire = createWire({ backgroundIntervalMs: 10 });
    let revision = 1;
    const hashInput = vi.fn();
    const read = vi.fn(() => ({
      toJSON(key: string): number {
        if (key === "") {
          hashInput();
        }
        return revision;
      },
    }));
    publishRaw(wire, "activity", { rows: read });
    const sent: string[] = [];
    wire.attachSink(({ frame }) => {
      sent.push(JSON.stringify(frame));
    });
    for (const id of [1, 2, 3, 4]) {
      wire.subscribe(id, "activity", id === 1 ? "focus" : "other");
    }
    sent.length = 0;
    read.mockClear();
    hashInput.mockClear();
    vi.advanceTimersByTime(100);
    revision++;
    wire[push]("activity");
    expect(sent).toHaveLength(4);
    expect(new Set(sent).size).toBe(1);
    expect(read).toHaveBeenCalledTimes(1);
    expect(hashInput).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(100);
    read.mockClear();
    hashInput.mockClear();
    wire[push]("activity");
    expect(read).toHaveBeenCalledTimes(1);
    expect(hashInput).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(4);
    wire.dispose();
  },
);

it("keeps a queued subscriber on its own baseline and reads the latest value at its deadline", () => {
  vi.useFakeTimers();
  const wire = createWire({ backgroundIntervalMs: 100 });
  let rows = 1;
  let title = "one";
  const read = vi.fn(() => rows);
  publishRaw(wire, "activity", { rows: read, title: () => title });
  const sent: ServerFrame[] = [];
  wire.attachSink(({ frame }) => {
    sent.push(frame);
  });
  wire.subscribe(1, "activity");
  vi.advanceTimersByTime(50);
  wire.subscribe(2, "activity");
  sent.length = 0;
  read.mockClear();
  rows++;
  wire.push("activity");
  expect(read).not.toHaveBeenCalled();
  vi.advanceTimersByTime(50);
  expect(sent).toMatchObject([{ patch: { sections: { rows: 2 } } }]);
  title = "two";
  wire.push("activity");
  expect(read).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(50);
  expect(sent[1]).toMatchObject({
    patch: { sections: { rows: 2, title: "two" } },
  });
  vi.advanceTimersByTime(50);
  expect(sent[2]).toMatchObject({ patch: { sections: { title: "two" } } });
  expect(read).toHaveBeenCalledTimes(3);
  wire.dispose();
});

it("charges each subscriber for its own patch and cancels the dropped socket's timer", () => {
  vi.useFakeTimers();
  const wire = createWire({
    backgroundIntervalMs: 0,
    targetBytesPerSecond: 1000,
  });
  let rows = "small";
  let title = "original";
  const read = vi.fn(() => rows);
  publishRaw(wire, "activity", { rows: read, title: () => title });
  wire.subscribe(1, "activity");
  rows = "x".repeat(5000);
  wire.subscribe(2, "activity");
  const sent = new Map<number, unknown>();
  wire.attachSink(({ socketId, frame }) => {
    if (socketId !== undefined && frame.type === "state") {
      sent.set(socketId, frame.patch?.sections);
    }
  });

  title = "changed";
  read.mockClear();
  wire.pushNow("activity");
  expect(read).toHaveBeenCalledTimes(1);
  expect(sent.get(1)).toEqual({ rows, title });
  expect(sent.get(2)).toEqual({ title });
  sent.clear();

  vi.advanceTimersByTime(1000);
  title = "latest";
  wire.push("activity");
  expect([...sent]).toEqual([[2, { title }]]);
  expect(vi.getTimerCount()).toBe(1);
  wire.dropSocket(1);
  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(10_000);
  expect(read).toHaveBeenCalledTimes(2);
  wire.dispose();
});

it("discards an old delivery's baseline when a target is replaced inside the sink", () => {
  const wire = createWire();
  let value = 1;
  const unregister = publishRaw(wire, "activity", { rows: () => value });
  wire.subscribe(1, "activity");
  wire.subscribe(2, "activity");
  const sent: ServerFrame[] = [];
  wire.attachSink(({ frame }) => {
    if (frame.type === "state") {
      sent.push(frame);
      if (sent.length === 1) {
        wire.dropSocket(2);
        unregister();
        publishRaw(wire, "activity", { rows: () => value });
      }
    }
  });
  value++;
  wire.pushNow("activity");
  wire.pushNow("activity");
  expect(sent).toMatchObject([
    { version: 1, patch: { sections: { rows: 2 } } },
    { version: 1, snapshot: { sections: { rows: 2 } } },
  ]);
  wire.dispose();
});

it("finishes the current delivery before pushing a reentrant change back to the original value", () => {
  const wire = createWire();
  let value = "before";
  publishRaw(wire, "activity", { rows: () => value });
  wire.subscribe(1, "activity");
  wire.subscribe(2, "activity");
  const sent: ServerFrame[] = [];
  wire.attachSink(({ frame }) => {
    sent.push(frame);
    if (sent.length === 1) {
      value = "before";
      wire.pushNow("activity");
    }
  });
  value = "during";
  wire.pushNow("activity");
  expect(sent).toMatchObject([
    { patch: { sections: { rows: "during" } } },
    { patch: { sections: { rows: "before" } } },
  ]);
  wire.pushNow("activity");
  expect(sent).toHaveLength(2);
  wire.dispose();
});

it("keeps complete and compact subscribers separate across pushes and view changes", () => {
  const wire = createWire();
  let value = 1;
  const read = vi.fn(() => value);
  publishRaw(wire, "items", (compact) =>
    compact ? { summary: read } : { detail: read },
  );
  for (const id of [1, 2, 3, 4]) {
    wire.subscribe(id, "items", undefined, id % 2 === 0);
  }
  const sent: ServerFrame[] = [];
  wire.attachSink(({ frame }) => {
    sent.push(frame);
  });
  read.mockClear();
  value++;
  wire.pushNow("items");
  expect(read).toHaveBeenCalledTimes(2);
  expect(sent).toMatchObject([
    { patch: { sections: { detail: 2 } } },
    { patch: { sections: { summary: 2 } } },
    { patch: { sections: { detail: 2 } } },
    { patch: { sections: { summary: 2 } } },
  ]);
  sent.length = 0;
  wire.subscribe(1, "items", undefined, true);
  wire.subscribe(1, "items", undefined, true);
  expect(sent).toMatchObject([{ snapshot: { sections: { summary: 2 } } }]);
  wire.dispose();
});
