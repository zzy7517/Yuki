import { expect, it, vi } from "vitest";
import { TurnQueue } from "../src/conversations/turn-queue";

it("reports a failed turn to its caller and notifies only after the next turn finishes", async () => {
  const settled = vi.fn();
  const queue = new TurnQueue(settled);
  const failure = new Error("failed to open");
  const first = queue.run("chat", "alice", async () => {
    throw failure;
  });
  const second = queue.run("chat", "alice", async () => {
    expect(settled).not.toHaveBeenCalled();
    expect(queue.has("chat", "alice")).toBe(true);
    return "sent";
  });
  const drained = queue.tail("chat", "alice");

  await expect(first).rejects.toBe(failure);
  await expect(second).resolves.toBe("sent");
  await drained;
  expect(settled).toHaveBeenCalledExactlyOnceWith("chat", "alice");
  expect(queue.has("chat")).toBe(false);
});

it("serializes one member's turns while another member runs independently", async () => {
  const queue = new TurnQueue();
  const hold = Promise.withResolvers<void>();
  const next = vi.fn(async () => {});
  const first = queue.run("chat", "alice", () => hold.promise);
  const second = queue.run("chat", "alice", next);
  const other = queue.run("chat", "bob", async () => "done");
  try {
    await expect(other).resolves.toBe("done");
    await queue.tail("chat", "bob");
    expect(queue.has("chat", "bob")).toBe(false);
    expect(queue.has("chat", "alice")).toBe(true);
    expect(next).not.toHaveBeenCalled();
  } finally {
    hold.resolve();
    await Promise.all([first, second]);
  }
  expect(next).toHaveBeenCalledOnce();
});

it("drains only the selected chat even when the same agent is busy elsewhere", async () => {
  const queue = new TurnQueue();
  const hold = Promise.withResolvers<void>();
  const pending = queue.run("other", "alice", () => hold.promise);
  const here = queue.run("chat", "alice", async () => {});
  try {
    await queue.drain("chat");
    expect(queue.has("chat")).toBe(false);
    expect(queue.has("other")).toBe(true);
  } finally {
    hold.resolve();
    await queue.drain();
    await Promise.all([here, pending]);
  }
  expect(queue.has("other")).toBe(false);
});
