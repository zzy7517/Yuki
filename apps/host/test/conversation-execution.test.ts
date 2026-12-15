import { describe, expect, it, vi } from "vitest";
import { Running } from "../src/conversations/execution";

describe("controls for one conversation turn", () => {
  it("stops once and drains an in-flight steer without sending the next into a reused session", async () => {
    const pending = Promise.withResolvers<boolean>();
    const sessions = {
      steer: vi.fn(() => pending.promise),
      stop: vi.fn(async () => {}),
    };
    const running = new Running(sessions, "reply", "session");
    const first = running.steer("first");
    const queued = running.steer("second");
    await Promise.resolve();
    expect(sessions.steer).toHaveBeenCalledTimes(1);
    running.stop();
    running.stop();
    const drained = vi.fn();
    const finished = running.finish().then(drained);
    await Promise.resolve();
    expect(drained).not.toHaveBeenCalled();
    pending.resolve(true);
    await finished;
    expect(await first).toBe(true);
    expect(await queued).toBe(false);
    expect(await running.steer("late")).toBe(false);
    expect(sessions.steer).toHaveBeenCalledTimes(1);
    expect(sessions.stop).toHaveBeenCalledExactlyOnceWith("session");
  });

  it("keeps later steers in order after an error and ignores a late stop", async () => {
    const sessions = {
      steer: vi
        .fn(async () => true)
        .mockRejectedValueOnce(new Error("refused")),
      stop: vi.fn(async () => {}),
    };
    const running = new Running(sessions, "reply", "original");
    running.sessionId = "replacement";
    const first = running.steer("first");
    const second = running.steer("second", []);
    await expect(first).rejects.toThrow("refused");
    expect(await second).toBe(true);
    expect(sessions.steer).toHaveBeenNthCalledWith(
      2,
      "replacement",
      "second",
      [],
    );
    await running.finish();
    running.stop();
    expect(sessions.stop).not.toHaveBeenCalled();
  });
});
