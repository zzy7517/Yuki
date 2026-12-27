/**
 * Crash-safe resume credential rotation state machine (pending -> committed -> grace).
 *
 * Invariants:
 * 1. Client mints a fresh 32-byte token and persists `pending` BEFORE sending install RPC.
 * 2. Only a server-confirmed `committed: true` response promotes `pending` to `current`
 *    (moving the previous `current` into `grace` for 24h).
 * 3. On crash mid-rotation, client tries `pending` first; if rejected (4401), it falls back
 *    to `current` (or `invite` during initial pairing within invite TTL).
 */
import { RELAY_LIMITS } from "./protocol";

export interface ResumeTokenEntry {
  readonly token: string;
  readonly expiresAt: number;
}

export interface PendingRotation {
  readonly reqId: string;
  readonly token: string;
  readonly createdAt: number;
}

export interface ResumeBundle {
  readonly current?: ResumeTokenEntry;
  readonly grace?: ResumeTokenEntry;
  readonly pending?: PendingRotation;
}

export interface DialCandidate {
  readonly kind: "pending" | "current" | "grace";
  readonly token: string;
}

/** Step 1: persist `pending` locally before making any network install call. */
export function beginRotation(
  bundle: ResumeBundle,
  pending: PendingRotation,
): ResumeBundle {
  return {
    ...(bundle.current === undefined ? {} : { current: bundle.current }),
    ...(bundle.grace === undefined ? {} : { grace: bundle.grace }),
    pending,
  };
}

/** Step 2: promote `pending` to `current` ONLY when server confirms committed. */
export function commitRotation(
  bundle: ResumeBundle,
  reqId: string,
  expiresAt: number,
  now = Date.now(),
  graceTtlMs = RELAY_LIMITS.graceTtlMs,
): ResumeBundle {
  if (bundle.pending === undefined || bundle.pending.reqId !== reqId) {
    return bundle;
  }
  const previous = bundle.current;
  const grace =
    previous !== undefined && previous.expiresAt > now
      ? {
          token: previous.token,
          expiresAt: Math.min(previous.expiresAt, now + graceTtlMs),
        }
      : undefined;
  return {
    current: { token: bundle.pending.token, expiresAt },
    ...(grace === undefined ? {} : { grace }),
  };
}

/** Ordered list of credentials to try when dialing the relay (pending first to recover crashes). */
export function dialCandidates(
  bundle: ResumeBundle,
  now = Date.now(),
): DialCandidate[] {
  const list: DialCandidate[] = [];
  if (bundle.pending !== undefined) {
    list.push({ kind: "pending", token: bundle.pending.token });
  }
  if (bundle.current !== undefined && bundle.current.expiresAt > now) {
    list.push({ kind: "current", token: bundle.current.token });
  }
  if (bundle.grace !== undefined && bundle.grace.expiresAt > now) {
    list.push({ kind: "grace", token: bundle.grace.token });
  }
  return list;
}

/** When dialing with `pending` succeeds, promote it locally as committed. */
export function promoteAcceptedPending(
  bundle: ResumeBundle,
  expiresAt: number,
  now = Date.now(),
): ResumeBundle {
  if (bundle.pending === undefined) {
    return bundle;
  }
  return commitRotation(bundle, bundle.pending.reqId, expiresAt, now);
}

/** When dialing with `pending` is rejected (4401), clear stale pending so `current` can proceed. */
export function discardRejectedPending(bundle: ResumeBundle): ResumeBundle {
  if (bundle.pending === undefined) {
    return bundle;
  }
  return {
    ...(bundle.current === undefined ? {} : { current: bundle.current }),
    ...(bundle.grace === undefined ? {} : { grace: bundle.grace }),
  };
}

/** Whether the current credential is past half its lifetime and should be rotated. */
export function needsRotation(
  bundle: ResumeBundle,
  now = Date.now(),
  rotateBeforeExpiryMs = RELAY_LIMITS.resumeTtlMs / 2,
): boolean {
  if (bundle.pending !== undefined) {
    return true;
  }
  if (bundle.current === undefined) {
    return false;
  }
  return bundle.current.expiresAt - now <= rotateBeforeExpiryMs;
}
