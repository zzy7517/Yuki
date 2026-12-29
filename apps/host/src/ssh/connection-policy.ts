/*
 * SSH management connection timing constants, SQLite row guards, and Host-side
 * pauseable readiness clock holder. All multi-branch recovery, phase,
 * readiness-poll, and clock-budget rules live in Blood (`native/core/ssh.blood`)
 * via `@yuki/native`; Devbox SSH->Relay fallback and public Relay backoff stay
 * exclusively in `native/transport/route.blood`.
 */
import type {
  SshConnectionStatus,
  SshFailureKind,
} from "@yuki/client-contracts";
import { sshClockRemainingMs } from "@yuki/native";

/**
 * How long to wait before each try after one that failed, in order, the last kept for all that
 * follow (orca's `RECONNECT_BACKOFF_MS`); there are nine, and nine in a row is giving up.
 */
export const LADDER = [
  1000, 2000, 5000, 5000, 10_000, 10_000, 10_000, 30_000, 30_000,
] as const;

export interface Timings {
  ladder: readonly number[];
  /** A connection that holds this long is stable: the next drop counts from the start. */
  stableMs: number;
  /** How long a word of the user is waited for. */
  askMs: number;
  /** How often the master is asked whether it is up. */
  pollMs: number;
  /** How long a master has to come up, a word waited for aside. */
  readyMs: number;
  /** How long a file being put over the connection has before it is stopped (`ssh/deploy.ts`); left out, the fifteen minutes. */
  transferMs?: number | undefined;
}

export const TIMINGS: Timings = {
  ladder: LADDER,
  stableMs: 60_000,
  askMs: 120_000,
  pollMs: 250,
  readyMs: 60_000,
};

export function isSshConnectionStatus(
  value: unknown,
): value is SshConnectionStatus {
  return (
    value === "disconnected" ||
    value === "connecting" ||
    value === "deploying" ||
    value === "connected" ||
    value === "reconnecting" ||
    value === "reconnection-failed" ||
    value === "auth-failed" ||
    value === "error"
  );
}

export function isSshFailureKind(value: unknown): value is SshFailureKind {
  return (
    value === "host-key" ||
    value === "auth" ||
    value === "refused" ||
    value === "host-name" ||
    value === "unreachable" ||
    value === "timeout" ||
    value === "other"
  );
}

export interface ClockSnapshot {
  readonly clockLeftMs: number;
  readonly clockSinceMs: number;
  readonly clockRunning: boolean;
  readonly nowMs: number;
}

/**
 * Host-side readiness clock state holder that pauses while askpass waits for user input.
 * Budget computation delegates to Blood (`sshClockRemainingMs`) and query methods never
 * mutate `#running`, structurally preventing Postmortem #127.
 */
export class PauseableClock {
  #left: number;
  #since = 0;
  #running = false;
  readonly #now: () => number;

  constructor(ms: number, now: () => number = Date.now) {
    this.#left = ms;
    this.#now = now;
  }

  stop(): void {
    if (!this.#running) {
      return;
    }
    this.#left = sshClockRemainingMs(
      this.#left,
      this.#since,
      true,
      this.#now(),
    );
    this.#running = false;
  }

  start(): void {
    if (this.#running) {
      return;
    }
    this.#running = true;
    this.#since = this.#now();
  }

  snapshot(): ClockSnapshot {
    return {
      clockLeftMs: this.#left,
      clockSinceMs: this.#since,
      clockRunning: this.#running,
      nowMs: this.#now(),
    };
  }

  remainingMs(): number {
    return sshClockRemainingMs(
      this.#left,
      this.#since,
      this.#running,
      this.#now(),
    );
  }

  expired(): boolean {
    return this.remainingMs() <= 0;
  }
}
