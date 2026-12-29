/*
 * Pure unit & golden-fixture tests for Blood SSH management connection recovery,
 * readiness poll/clock, and status phase rules (`native/core/ssh.blood` via `@yuki/native`),
 * Host clock holder (`ssh/connection-policy.ts`), OpenSSH failure classification
 * (`ssh/failure.ts`), and Devbox direct-to-Relay routing (`native/transport/route.blood`).
 *
 * Runs completely headless without OpenSSH, Host, SQLite, filesystem, or wall-clock timers.
 */
import {
  sshAttemptFailure,
  sshConnectionDrop,
  sshIsRetryableFailureKind,
  sshNextLadderDelayMs,
  sshReadyPoll,
  sshStatusFlags,
} from "@yuki/native";
import { transport } from "@yuki/native/transport";
import { describe, expect, it } from "vitest";
import { LADDER, PauseableClock } from "../src/ssh/connection-policy";
import {
  classify,
  DECLINED,
  failureOfDrop,
  TOO_SLOW,
} from "../src/ssh/failure";

/** Mirror of Devbox connector's transport network predicate (`apps/host/src/devbox/connector.ts`). */
function isDevboxNetworkFallback(exitCode: number, stderr: string): boolean {
  const kind = classify(stderr).kind;
  const network =
    exitCode === 255 &&
    (kind === "refused" ||
      kind === "host-name" ||
      kind === "unreachable" ||
      kind === "timeout");
  return transport.yuki_route(1, 0, Number(network)) === 1;
}

describe("SSH recovery ladder, exhaustion, and status phase flags", () => {
  it("climbs the 9-rung deterministic ladder and gives up on the 9th consecutive failure", () => {
    let attempts = 0;
    let delayIndex = 0;
    const waits: number[] = [];

    for (let i = 1; i < LADDER.length; i += 1) {
      const decision = sshAttemptFailure({
        attempts,
        delayIndex,
        retryable: true,
        kind: "refused",
        ladder: LADDER,
      });
      expect(decision.action).toBe("retry");
      if (decision.action !== "retry") {
        return;
      }
      waits.push(decision.waitMs);
      attempts = decision.attempts;
      delayIndex = decision.nextDelayIndex;
    }

    expect(waits).toEqual([
      1000, 2000, 5000, 5000, 10_000, 10_000, 10_000, 30_000,
    ]);

    const exhausted = sshAttemptFailure({
      attempts,
      delayIndex,
      retryable: true,
      kind: "refused",
      ladder: LADDER,
    });
    expect(exhausted).toEqual({
      action: "exhausted",
      nextStatus: "reconnection-failed",
      attempts: 9,
    });
    expect(sshNextLadderDelayMs(-5, LADDER)).toBe(1000);
    expect(sshNextLadderDelayMs(99, LADDER)).toBe(30_000);
    expect(sshNextLadderDelayMs(0, [])).toBe(0);
    // Empty ladder exhausts immediately rather than looping at 0ms.
    expect(
      sshAttemptFailure({
        attempts: 0,
        delayIndex: 0,
        retryable: true,
        kind: "timeout",
        ladder: [],
      }),
    ).toEqual({
      action: "exhausted",
      nextStatus: "reconnection-failed",
      attempts: 1,
    });
    // Huge attempts past u32::MAX saturate to exhausted, never wrap back to retry.
    expect(
      sshAttemptFailure({
        attempts: 4_294_967_295,
        delayIndex: 0,
        retryable: true,
        kind: "refused",
        ladder: LADDER,
      }),
    ).toEqual({
      action: "exhausted",
      nextStatus: "reconnection-failed",
      attempts: 4_294_967_296,
    });
  });

  it("classifies status phase flags across all connection statuses", () => {
    expect(sshStatusFlags("auth-failed")).toEqual({
      kept: true,
      beingMade: false,
      promotesToDeploying: false,
    });
    expect(sshStatusFlags("reconnection-failed")).toEqual({
      kept: true,
      beingMade: false,
      promotesToDeploying: false,
    });
    expect(sshStatusFlags("error")).toEqual({
      kept: true,
      beingMade: false,
      promotesToDeploying: false,
    });
    expect(sshStatusFlags("connecting")).toEqual({
      kept: false,
      beingMade: true,
      promotesToDeploying: false,
    });
    expect(sshStatusFlags("deploying")).toEqual({
      kept: false,
      beingMade: true,
      promotesToDeploying: true,
    });
    expect(sshStatusFlags("connected")).toEqual({
      kept: false,
      beingMade: false,
      promotesToDeploying: true,
    });
    expect(sshStatusFlags("reconnecting")).toEqual({
      kept: false,
      beingMade: true,
      promotesToDeploying: false,
    });
    expect(sshStatusFlags("disconnected")).toEqual({
      kept: false,
      beingMade: false,
      promotesToDeploying: false,
    });
  });
});

describe("silent timeout and askpass-paused readiness clock", () => {
  it("keeps counting across multiple expired() polls, freezes while paused for askpass, and clamps sleepMs", () => {
    let now = 10_000;
    const clock = new PauseableClock(1000, () => now);
    clock.start();

    now = 10_250;
    expect(clock.expired()).toBe(false);
    expect(clock.remainingMs()).toBe(750);

    // Polling expired() repeatedly MUST NOT stop a running clock (Postmortem 127).
    now = 10_600;
    expect(clock.expired()).toBe(false);
    expect(clock.remainingMs()).toBe(400);

    expect(
      sshReadyPoll({
        eventGeneration: 1,
        currentGeneration: 1,
        checkOk: false,
        declined: false,
        masterEnded: false,
        ...clock.snapshot(),
        pollMs: 250,
      }),
    ).toEqual({ action: "sleep", sleepMs: 250 });

    // Pause for askpass: arbitrarily long user wait consumes zero readiness budget.
    clock.stop();
    now = 999_999;
    expect(clock.expired()).toBe(false);
    expect(clock.remainingMs()).toBe(400);

    // Resume after user answers: sleep clamps to remaining (< pollMs) and expires at 0.
    clock.start();
    now = 1_000_350;
    expect(
      sshReadyPoll({
        eventGeneration: 1,
        currentGeneration: 1,
        checkOk: false,
        declined: false,
        masterEnded: false,
        ...clock.snapshot(),
        pollMs: 250,
      }),
    ).toEqual({ action: "sleep", sleepMs: 49 });

    now = 1_000_399;
    expect(clock.expired()).toBe(true);
    expect(
      sshReadyPoll({
        eventGeneration: 1,
        currentGeneration: 1,
        checkOk: false,
        declined: false,
        masterEnded: false,
        ...clock.snapshot(),
        pollMs: 250,
      }),
    ).toEqual({ action: "timeout" });

    // Non-finite clock budget fails closed to timeout so a master never hangs silently.
    expect(
      sshReadyPoll({
        eventGeneration: 1,
        currentGeneration: 1,
        checkOk: false,
        declined: false,
        masterEnded: false,
        clockLeftMs: Number.NaN,
        clockSinceMs: 0,
        clockRunning: true,
        nowMs: 100,
        pollMs: 250,
      }),
    ).toEqual({ action: "timeout" });

    expect(
      sshAttemptFailure({
        attempts: 0,
        delayIndex: 0,
        retryable: true,
        kind: TOO_SLOW.kind,
        ladder: LADDER,
      }),
    ).toEqual({
      action: "retry",
      nextStatus: "reconnecting",
      attempts: 1,
      nextDelayIndex: 1,
      waitMs: 1000,
    });
  });
});

describe("auth rejection and host identity change never retry or fall back to public relay", () => {
  it.each([
    "Permission denied (publickey).",
    "Permission denied (publickey,password).",
    "Permission denied, please try again.",
    "All configured authentication methods failed",
    'Load key "/home/alice/.ssh/id_ed25519": invalid format',
    "sign_and_send_pubkey: signing failed for ED25519",
  ])(
    "stops auth rejection (%s) without retrying or falling back to relay",
    (stderr) => {
      const failure = classify(stderr);
      expect(failure.kind).toBe("auth");
      expect(sshIsRetryableFailureKind(failure.kind)).toBe(false);
      // Even if a caller passes retryable: true, auth NEVER retries.
      expect(
        sshAttemptFailure({
          attempts: 0,
          delayIndex: 0,
          retryable: true,
          kind: failure.kind,
          ladder: LADDER,
        }),
      ).toEqual({ action: "stop", nextStatus: "auth-failed", attempts: 1 });
      expect(isDevboxNetworkFallback(255, stderr)).toBe(false);
    },
  );

  it("stops declined askpass as auth-failed and host identity change as error without relay fallback", () => {
    expect(
      sshAttemptFailure({
        attempts: 0,
        delayIndex: 0,
        retryable: false,
        kind: DECLINED.kind,
        ladder: LADDER,
      }),
    ).toEqual({ action: "stop", nextStatus: "auth-failed", attempts: 1 });

    const changedKeyStderr = [
      "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@",
      "@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @",
      "Offending ED25519 key in /home/alice/.yuki/ssh/known_hosts:1",
      "Host key verification failed.",
    ].join("\n");
    const failure = classify(
      changedKeyStderr,
      "/home/alice/.yuki/ssh/known_hosts",
    );
    expect(failure.kind).toBe("host-key");
    expect(sshIsRetryableFailureKind(failure.kind)).toBe(false);
    expect(
      sshAttemptFailure({
        attempts: 0,
        delayIndex: 0,
        retryable: true,
        kind: failure.kind,
        ladder: LADDER,
      }),
    ).toEqual({ action: "stop", nextStatus: "error", attempts: 1 });
    expect(isDevboxNetworkFallback(255, changedKeyStderr)).toBe(false);
  });

  it("permits Devbox relay fallback only before first byte on exit-255 network failures", () => {
    expect(
      isDevboxNetworkFallback(
        255,
        "ssh: connect to host devbox port 22: Connection timed out",
      ),
    ).toBe(true);
    expect(
      isDevboxNetworkFallback(
        255,
        "ssh: connect to host devbox port 22: Connection refused",
      ),
    ).toBe(true);
    expect(
      isDevboxNetworkFallback(
        255,
        "ssh: Could not resolve hostname devbox: Name or service not known",
      ),
    ).toBe(true);
    expect(
      isDevboxNetworkFallback(
        255,
        "ssh: connect to host devbox port 22: Network is unreachable",
      ),
    ).toBe(true);
    expect(isDevboxNetworkFallback(1, "Connection timed out")).toBe(false);
    // Post-established (attached=1) or fallback disabled (fallback=0) NEVER falls back.
    expect(transport.yuki_route(1, 1, 1)).toBe(0);
    expect(transport.yuki_route(0, 0, 1)).toBe(0);
  });
});

describe("post-established disconnect, user cancel, stale-generation fencing, and fail-closed inputs", () => {
  it("ignores stale and non-finite generations, tears down on user cancel, and reconnects wanted links", () => {
    expect(failureOfDrop("Timeout, server box not responding.\n").kind).toBe(
      "timeout",
    );

    // Stale or non-finite generation drop is ignored.
    expect(
      sshConnectionDrop({
        eventGeneration: 1,
        currentGeneration: 2,
        want: true,
        delayIndex: 2,
        ladder: LADDER,
      }),
    ).toEqual({ action: "ignore" });
    expect(
      sshConnectionDrop({
        eventGeneration: Number.NaN,
        currentGeneration: Number.NaN,
        want: true,
        delayIndex: 0,
        ladder: LADDER,
      }),
    ).toEqual({ action: "ignore" });
    expect(
      sshConnectionDrop({
        eventGeneration: Number.POSITIVE_INFINITY,
        currentGeneration: Number.POSITIVE_INFINITY,
        want: true,
        delayIndex: 0,
        ladder: LADDER,
      }),
    ).toEqual({ action: "ignore" });

    // Unwanted drop (user cancel/disconnect) tears down and bumps generation without scheduling retry.
    expect(
      sshConnectionDrop({
        eventGeneration: 2,
        currentGeneration: 2,
        want: false,
        delayIndex: 2,
        ladder: LADDER,
      }),
    ).toEqual({ action: "torn-down", nextGeneration: 3 });

    // Early post-established drop preserves ladder rung (delayIndex=2 -> 5000ms) and bumps generation.
    expect(
      sshConnectionDrop({
        eventGeneration: 2,
        currentGeneration: 2,
        want: true,
        delayIndex: 2,
        ladder: LADDER,
      }),
    ).toEqual({
      action: "retry",
      nextGeneration: 3,
      nextDelayIndex: 3,
      waitMs: 5000,
    });

    // Stale readiness poll takes priority over ready/declined/timeout.
    expect(
      sshReadyPoll({
        eventGeneration: 1,
        currentGeneration: 2,
        checkOk: true,
        declined: true,
        masterEnded: true,
        clockLeftMs: 0,
        clockSinceMs: 0,
        clockRunning: false,
        nowMs: 0,
        pollMs: 250,
      }),
    ).toEqual({ action: "stale" });
    expect(
      sshReadyPoll({
        eventGeneration: 2,
        currentGeneration: 2,
        checkOk: true,
        declined: false,
        masterEnded: false,
        clockLeftMs: 0,
        clockSinceMs: 0,
        clockRunning: false,
        nowMs: 0,
        pollMs: 250,
      }),
    ).toEqual({ action: "ready" });
    expect(
      sshReadyPoll({
        eventGeneration: 2,
        currentGeneration: 2,
        checkOk: false,
        declined: true,
        masterEnded: true,
        clockLeftMs: 0,
        clockSinceMs: 0,
        clockRunning: false,
        nowMs: 0,
        pollMs: 250,
      }),
    ).toEqual({ action: "declined" });
    expect(
      sshReadyPoll({
        eventGeneration: 2,
        currentGeneration: 2,
        checkOk: false,
        declined: false,
        masterEnded: true,
        clockLeftMs: 0,
        clockSinceMs: 0,
        clockRunning: false,
        nowMs: 0,
        pollMs: 250,
      }),
    ).toEqual({ action: "master-ended" });
  });

  it("rejects unknown enum values fail-closed with RangeError", () => {
    expect(() => {
      Reflect.apply(sshIsRetryableFailureKind, undefined, ["bogus"]);
    }).toThrow(RangeError);
    expect(() => {
      Reflect.apply(sshStatusFlags, undefined, ["bogus"]);
    }).toThrow(RangeError);
  });
});
