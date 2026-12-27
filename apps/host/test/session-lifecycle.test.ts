import { expect, it, vi } from "vitest";
import { SessionLifecycle } from "../src/sessions/lifecycle";
import type { Live } from "../src/sessions/live";

function processes() {
  return new SessionLifecycle({
    changed: vi.fn(),
    pushChildren: vi.fn(),
    flush: vi.fn(),
    drain: vi.fn(),
    warn: vi.fn(),
  });
}

function processOf(id: string, remote = false) {
  // Only the process boundary is simulated. No turn or database is needed to test ownership.
  return {
    record: { id },
    rejoined: null,
    remote,
    gone: false,
    detached: false,
    releasing: vi.fn(),
    release: vi.fn(async () => {}),
    detach: vi.fn(),
  } as unknown as Live;
}

it("shares a pending daemon attach with a second recovery and the next open", async () => {
  const processesHere = processes();
  const live = processOf("chat", true);
  const attach = vi.fn(async () => {
    processesHere.register(live);
    return { live, outcome: null };
  });
  const open = vi.fn(async () => processOf("chat"));
  const [first, second, third] = await Promise.all([
    processesHere.rejoin(live.record, attach),
    processesHere.rejoin(live.record, attach),
    processesHere.open(live.record, open),
  ]);
  expect(first).toEqual({ live, outcome: null });
  expect(second).toBe(first);
  expect(third).toBe(live);
  expect(attach).toHaveBeenCalledOnce();
  expect(open).not.toHaveBeenCalled();
  await processesHere.closeAll();
  expect(live.detach).toHaveBeenCalledOnce();
  expect(live.release).not.toHaveBeenCalled();
});

it("waits for only the old process of a task and ignores its stale idle callback", async () => {
  const lifecycle = processes();
  const before = processOf("task-a");
  const other = processOf("task-b");
  const after = processOf("task-a");
  const releasing = Promise.withResolvers<void>();
  vi.mocked(before.release).mockReturnValueOnce(releasing.promise);
  lifecycle.register(before);
  lifecycle.register(other);
  const done = lifecycle.release(before);
  const launch = vi.fn(async () => {
    lifecycle.register(after);
    return after;
  });
  const next = lifecycle.open(before.record, launch);
  expect(
    await lifecycle.rejoin(other.record, async () => ({
      live: await launch(),
      outcome: null,
    })),
  ).toEqual({ live: other, outcome: null });
  expect(launch).not.toHaveBeenCalled();
  releasing.resolve();
  await done;
  expect(await next).toBe(after);
  await lifecycle.release(before);
  expect(lifecycle.active.get("task-a")).toBe(after);
  expect(lifecycle.active.get("task-b")).toBe(other);
  expect(other.release).not.toHaveBeenCalled();
  await lifecycle.closeAll();
  expect(before.release).toHaveBeenCalledOnce();
  expect(after.release).toHaveBeenCalledOnce();
  expect(other.release).toHaveBeenCalledOnce();
});

it("closes a local process whose launch crossed shutdown and refuses later starts", async () => {
  const lifecycle = processes();
  const late = processOf("chat");
  const entered = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const opened = lifecycle.open(late.record, async (signal) => {
    entered.resolve();
    await ready.promise;
    if (signal.aborted) {
      await late.release();
    } else {
      lifecycle.register(late);
    }
    return late;
  });
  await entered.promise;
  const stopped = lifecycle.closeAll();
  await expect(opened).rejects.toThrow(/stopping/u);
  await stopped;
  ready.resolve();
  await Promise.resolve();
  expect(late.release).toHaveBeenCalledOnce();
  expect(lifecycle.active.size).toBe(0);
  const retry = vi.fn(async () => late);
  await expect(lifecycle.open(late.record, retry)).rejects.toThrow(/stopping/u);
  expect(retry).not.toHaveBeenCalled();
});
