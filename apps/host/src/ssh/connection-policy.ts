/*
 * Pure SSH management connection recovery rules: bounded deterministic backoff ladder,
 * failure retry/exhaustion policy, post-established drop decision, readiness poll
 * decision, and pauseable readiness clock. Zero OS/fs/SQLite/process/timer I/O.
 *
 * Distinct from `native/transport/route.blood` (Devbox SSH->Relay fallback gating and
 * public Relay unbounded jittered exponential backoff) and `native/transport/relay.blood`.
 */
import type {
  SshConnectionStatus,
  SshFailureKind,
} from "@yuki/client-contracts";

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

const KEPT_STATUSES: ReadonlySet<SshConnectionStatus> = new Set([
  "auth-failed",
  "reconnection-failed",
  "error",
]);

/** Terminal statuses preserved across host restarts. */
export function isKeptStatus(status: SshConnectionStatus): boolean {
  return KEPT_STATUSES.has(status);
}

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

/** Whether retrying a master-startup failure of `kind` may mend it (auth and host-key never retry). */
export function isRetryableFailureKind(kind: SshFailureKind): boolean {
  return kind !== "auth" && kind !== "host-key";
}

/** Look up the next wait duration in `ladder` at `delayIndex`, clamping to the last rung. */
export function nextLadderDelayMs(
  delayIndex: number,
  ladder: readonly number[],
): number {
  if (ladder.length === 0) {
    return 0;
  }
  const index = Math.min(Math.max(0, delayIndex), ladder.length - 1);
  return ladder[index] ?? 0;
}

export type AttemptFailureDecision =
  | {
      readonly action: "stop";
      readonly nextStatus: "auth-failed" | "error";
      readonly attempts: number;
    }
  | {
      readonly action: "exhausted";
      readonly nextStatus: "reconnection-failed";
      readonly attempts: number;
    }
  | {
      readonly action: "retry";
      readonly nextStatus: "reconnecting";
      readonly attempts: number;
      readonly nextDelayIndex: number;
      readonly waitMs: number;
    };

/**
 * Decide outcome after an attempt fails before becoming connected.
 * Auth failures (including declined askpass) and host-key failures NEVER retry.
 * Retryable failures climb `ladder` up to `ladder.length` consecutive attempts, then give up.
 */
export function decideAttemptFailure(input: {
  readonly attempts: number;
  readonly delayIndex: number;
  readonly retryable: boolean;
  readonly kind: SshFailureKind;
  readonly ladder: readonly number[];
}): AttemptFailureDecision {
  const attempts = input.attempts + 1;
  const mendable = input.retryable && isRetryableFailureKind(input.kind);
  if (!mendable) {
    return {
      action: "stop",
      nextStatus: input.kind === "auth" ? "auth-failed" : "error",
      attempts,
    };
  }
  if (attempts >= input.ladder.length) {
    return {
      action: "exhausted",
      nextStatus: "reconnection-failed",
      attempts,
    };
  }
  return {
    action: "retry",
    nextStatus: "reconnecting",
    attempts,
    nextDelayIndex: input.delayIndex + 1,
    waitMs: nextLadderDelayMs(input.delayIndex, input.ladder),
  };
}

export type ConnectionDropDecision =
  | { readonly action: "ignore" }
  | { readonly action: "torn-down"; readonly nextGeneration: number }
  | {
      readonly action: "retry";
      readonly nextGeneration: number;
      readonly nextDelayIndex: number;
      readonly waitMs: number;
    };

/**
 * Decide outcome when an established master or remote program ends.
 * Stale generations are ignored; wanted links reconnect from the current ladder rung
 * without incrementing `attempts`.
 */
export function decideConnectionDrop(input: {
  readonly eventGeneration: number;
  readonly currentGeneration: number;
  readonly want: boolean;
  readonly delayIndex: number;
  readonly ladder: readonly number[];
}): ConnectionDropDecision {
  if (input.eventGeneration !== input.currentGeneration) {
    return { action: "ignore" };
  }
  const nextGeneration = input.currentGeneration + 1;
  if (!input.want) {
    return { action: "torn-down", nextGeneration };
  }
  return {
    action: "retry",
    nextGeneration,
    nextDelayIndex: input.delayIndex + 1,
    waitMs: nextLadderDelayMs(input.delayIndex, input.ladder),
  };
}

export type ReadyPostCheckDecision =
  | "stale"
  | "ready"
  | "declined"
  | "master-ended"
  | "timeout"
  | "sleep";

/** Priority order after `-O check` returns during master startup. */
export function decideReadyPostCheck(input: {
  readonly eventGeneration: number;
  readonly currentGeneration: number;
  readonly checkOk: boolean;
  readonly declined: boolean;
  readonly masterEnded: boolean;
  readonly clockExpired: boolean;
}): ReadyPostCheckDecision {
  if (input.eventGeneration !== input.currentGeneration) {
    return "stale";
  }
  if (input.checkOk) {
    return "ready";
  }
  if (input.declined) {
    return "declined";
  }
  if (input.masterEnded) {
    return "master-ended";
  }
  if (input.clockExpired) {
    return "timeout";
  }
  return "sleep";
}

/**
 * Readiness clock that pauses while askpass waits for user input.
 * `expired()` inspects remaining budget without stopping a running clock so
 * subsequent poll iterations keep counting elapsed time until `readyMs` expires.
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
    this.#running = false;
    this.#left -= this.#now() - this.#since;
  }

  start(): void {
    if (this.#running) {
      return;
    }
    this.#running = true;
    this.#since = this.#now();
  }

  remainingMs(): number {
    return this.#running
      ? this.#left - (this.#now() - this.#since)
      : this.#left;
  }

  expired(): boolean {
    return this.remainingMs() <= 0;
  }
}
