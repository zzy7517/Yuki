/*
 * Pure unit & golden-fixture tests for SSH management connection recovery rules
 * (`ssh/connection-policy.ts`) and their boundary against OpenSSH failure classification
 * (`ssh/failure.ts`) and Devbox direct-to-Relay routing (`native/transport/route.blood`).
 *
 * Runs completely headless without OpenSSH, Host, SQLite, filesystem, or wall-clock timers.
 */
import { transport } from "@yuki/native/transport";
import { describe, expect, it } from "vitest";
import {
  decideAttemptFailure,
  decideConnectionDrop,
  decideReadyPostCheck,
  isKeptStatus,
  isRetryableFailureKind,
  LADDER,
  nextLadderDelayMs,
  PauseableClock,
} from "../src/ssh/connection-policy";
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

describe("SSH recovery ladder, exhaustion, and kept statuses", () => {
  it("climbs the 9-rung deterministic ladder and gives up on the 9th consecutive failure", () => {
    let attempts = 0;
    let delayIndex = 0;
    const waits: number[] = [];

    for (let i = 1; i < LADDER.length; i += 1) {
      const decision = decideAttemptFailure({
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

    const exhausted = decideAttemptFailure({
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
    expect(nextLadderDelayMs(99, LADDER)).toBe(30_000);
    expect(nextLadderDelayMs(0, [])).toBe(0);
  });

  it("identifies terminal statuses preserved across host restarts", () => {
    expect(isKeptStatus("auth-failed")).toBe(true);
    expect(isKeptStatus("reconnection-failed")).toBe(true);
    expect(isKeptStatus("error")).toBe(true);
    expect(isKeptStatus("connected")).toBe(false);
    expect(isKeptStatus("reconnecting")).toBe(false);
    expect(isKeptStatus("disconnected")).toBe(false);
  });
});

describe("silent timeout and askpass-paused readiness clock", () => {
  it("keeps counting across multiple expired() polls and freezes while paused for askpass", () => {
    let now = 10_000;
    const clock = new PauseableClock(1000, () => now);
    clock.start();

    now = 10_250;
    expect(clock.expired()).toBe(false);
    expect(clock.remainingMs()).toBe(750);

    // Polling expired() repeatedly MUST NOT stop a running clock.
    now = 10_600;
    expect(clock.expired()).toBe(false);
    expect(clock.remainingMs()).toBe(400);

    // Pause for askpass: arbitrarily long user wait consumes zero readiness budget.
    clock.stop();
    now = 999_999;
    expect(clock.expired()).toBe(false);
    expect(clock.remainingMs()).toBe(400);

    // Resume after user answers: expires once the remaining 400ms elapses.
    clock.start();
    now = 1_000_398;
    expect(clock.expired()).toBe(false);
    now = 1_000_399;
    expect(clock.expired()).toBe(true);

    expect(
      decideReadyPostCheck({
        eventGeneration: 1,
        currentGeneration: 1,
        checkOk: false,
        declined: false,
        masterEnded: false,
        clockExpired: true,
      }),
    ).toBe("timeout");

    expect(
      decideAttemptFailure({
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
      expect(isRetryableFailureKind(failure.kind)).toBe(false);
      // Even if a caller passes retryable: true, auth NEVER retries.
      expect(
        decideAttemptFailure({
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
      decideAttemptFailure({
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
    expect(isRetryableFailureKind(failure.kind)).toBe(false);
    expect(
      decideAttemptFailure({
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

describe("post-established disconnect and stale-generation fencing", () => {
  it("ignores stale generations and reconnects wanted links from the current ladder rung", () => {
    expect(failureOfDrop("Timeout, server box not responding.\n").kind).toBe(
      "timeout",
    );

    // Stale drop from an earlier generation is ignored.
    expect(
      decideConnectionDrop({
        eventGeneration: 1,
        currentGeneration: 2,
        want: true,
        delayIndex: 2,
        ladder: LADDER,
      }),
    ).toEqual({ action: "ignore" });

    // Unwanted drop tears down and bumps generation without scheduling retry.
    expect(
      decideConnectionDrop({
        eventGeneration: 2,
        currentGeneration: 2,
        want: false,
        delayIndex: 2,
        ladder: LADDER,
      }),
    ).toEqual({ action: "torn-down", nextGeneration: 3 });

    // Early post-established drop preserves ladder rung (delayIndex=2 -> 5000ms) and bumps generation.
    expect(
      decideConnectionDrop({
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
      decideReadyPostCheck({
        eventGeneration: 1,
        currentGeneration: 2,
        checkOk: true,
        declined: true,
        masterEnded: true,
        clockExpired: true,
      }),
    ).toBe("stale");
    expect(
      decideReadyPostCheck({
        eventGeneration: 2,
        currentGeneration: 2,
        checkOk: true,
        declined: false,
        masterEnded: false,
        clockExpired: true,
      }),
    ).toBe("ready");
    expect(
      decideReadyPostCheck({
        eventGeneration: 2,
        currentGeneration: 2,
        checkOk: false,
        declined: true,
        masterEnded: true,
        clockExpired: true,
      }),
    ).toBe("declined");
  });
});
