import { describe, expect, it, vi } from "vitest";
import { Running } from "../src/conversations/execution";

describe("controls for one conversation turn", () => {
  it("finishes without waiting for an unfinished upload and never dispatches it later", async () => {
    const upload = Promise.withResolvers<{ text: string }>();
    const sessions = {
      steer: vi.fn(async () => true),
      stop: vi.fn(async () => {}),
    };
    const running = new Running(sessions, "reply", "session");
    const started = Promise.withResolvers<void>();
    const first = running.steerPrepared(async () => {
      started.resolve();
      return upload.promise;
    });
    const second = running.steer("later");
    await started.promise;
    await running.finish();
    upload.resolve({ text: "late" });
    expect(await first).toBe(false);
    expect(await second).toBe(false);
    expect(sessions.steer).not.toHaveBeenCalled();
  });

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
    expect(running.stopped).toBe(true);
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
    expect(running.stopped).toBe(false);
    expect(sessions.stop).not.toHaveBeenCalled();
  });

  it("keeps undelivered input eligible for recovery during host shutdown", async () => {
    const sessions = {
      steer: vi.fn(async () => true),
      stop: vi.fn(async () => {}),
    };
    const running = new Running(sessions, "reply", "session", {
      started: false,
    });
    const sent = running.steer("before shutdown");
    running.stop("closing");
    await running.finish();
    expect(await sent).toBe(false);
    expect(running.stopped).toBe(false);
    expect(sessions.stop).toHaveBeenCalledExactlyOnceWith("session");
  });

  it("holds steers until markStarted updates the live session id", async () => {
    const sessions = {
      steer: vi.fn(async () => true),
      stop: vi.fn(async () => {}),
    };
    const running = new Running(sessions, "reply", "initial", {
      started: false,
    });
    const waiting = running.waitStarted();
    const early = running.steer("early");
    await Promise.resolve();
    expect(sessions.steer).not.toHaveBeenCalled();

    running.markStarted("replacement");
    expect(await waiting).toBe(true);
    expect(await early).toBe(true);
    expect(sessions.steer).toHaveBeenCalledExactlyOnceWith(
      "replacement",
      "early",
      undefined,
    );
  });

  it("unblocks waiting steers as false without deadlocking when stopped or finished before start", async () => {
    const sessions = {
      steer: vi.fn(async () => true),
      stop: vi.fn(async () => {}),
    };
    const stopped = new Running(sessions, "reply-1", "session-1", {
      started: false,
    });
    const stoppedWait = stopped.waitStarted();
    const stoppedSteer = stopped.steer("before-stop");
    stopped.stop();
    expect(await stoppedWait).toBe(false);
    expect(await stoppedSteer).toBe(false);
    await stopped.finish();

    const failed = new Running(sessions, "reply-2", "session-2", {
      started: false,
    });
    const failedWait = failed.waitStarted();
    const failedSteer = failed.steer("before-fail");
    await failed.finish();
    expect(await failedWait).toBe(false);
    expect(await failedSteer).toBe(false);
    expect(sessions.steer).not.toHaveBeenCalled();
  });
});
